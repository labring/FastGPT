import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AIModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { DatasetConfigAuditItemEnum } from '@fastgpt/global/core/dataset/audit/constants/config';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import type {
  ReplaceModelReferencesBody,
  ReplaceModelReferencesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  buildAppAuditResource,
  buildDatasetAuditResource
} from '@fastgpt/global/support/user/audit/type';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import { updateModelStatus } from '@fastgpt/service/core/ai/model/service';
import {
  createSystemToolModelKeyCache,
  extractAppResourcesWithToolModels,
  resolveSelectedToolModelKeysResolver
} from '@fastgpt/service/core/app/resource/service';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { normalizeAppWorkflow } from '@fastgpt/service/core/app/version/controller';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { resolveDatasetAuditModel } from '@fastgpt/service/core/dataset/audit/config';
import { buildDatasetConfigAuditChanges } from '@fastgpt/service/core/dataset/audit/utils';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import {
  DatasetEmbeddingReferenceChangedError,
  datasetEmbeddingRebuildInProgress
} from '@fastgpt/service/core/dataset/training/orchestration';
import {
  addAuditLog,
  addAuditLogs,
  getI18nAppType
} from '@fastgpt/service/support/user/audit/util';
import { rebuildDatasetEmbedding } from '@/service/core/dataset/training/rebuildDatasetEmbedding';
import { prepareTeamModelReplacement, type authTeamModelReferences } from './auth';
import {
  datasetModelReferenceScope,
  datasetModelReplacementProjection,
  datasetModelSlots,
  findDatasetModelReferences,
  forEachPublishedModelReplacementCandidatePage,
  getAppResourceModelIds,
  getDatasetReferenceId,
  publishedModelReferenceAppScope,
  type DatasetModelReferenceRow,
  type PublishedModelReplacementCandidate
} from './impact';
import { rewritePublishedWorkflow } from './rewriteWorkflow';

type Actor = Awaited<ReturnType<typeof authTeamModelReferences>>;
type ReplacementPlan = Awaited<ReturnType<typeof prepareTeamModelReplacement>>;
type ReplacementContext = {
  actor: Actor;
  plan: ReplacementPlan;
  assertWritable: () => Promise<void>;
};

class ReferenceConflictError extends Error {}
class ReplacementConditionsChangedError extends Error {}

const logger = getLogger(LogCategories.MODULE.AI.CONFIG);
const maxConflictRetries = 3;
const writeBatchSize = 50;
const writeConcurrency = 10;
const visionErrorMessage = 'Replacement LLM must support vision for dataset image models';

/** 用同一模型目录匹配团队资源，按游标分页流式提交写入，详细执行结果只进入服务端日志。 */
export const replaceTeamModelReferences = async (
  actor: Actor,
  body: ReplaceModelReferencesBody
): Promise<ReplaceModelReferencesResponse> => {
  const { teamId } = actor;
  const plan = await prepareTeamModelReplacement(actor, body);

  // 视觉能力预检单独流式遍历，命中不兼容引用立即关闭游标并拒绝写入。
  if (plan.affectsDatasets && plan.needsVisionPreflight) {
    const preflightCursor = findDatasetModelReferences({ teamId });
    try {
      for await (const dataset of preflightCursor) {
        const target = getDatasetTarget({ row: dataset, slot: 'vlm', plan });
        if (target?.type === ModelTypeEnum.llm && !target.config.vision) {
          throw new UserConfigError(visionErrorMessage);
        }
      }
    } finally {
      await preflightCursor.close();
    }
  }

  const toolModelKeyCache = createSystemToolModelKeyCache();
  const counts = {
    scannedDatasets: 0,
    matchedDatasets: 0,
    matchedApps: 0,
    publishedApps: 0,
    datasetLanguageReferences: 0,
    rebuiltDatasets: 0,
    replacedAppReferences: 0,
    skippedAppReferences: 0,
    busyDatasets: 0,
    conflicts: 0,
    failed: 0,
    unknownOutcomes: 0,
    disabledModels: 0
  };
  const failedSamples: Array<{
    resourceType: 'app' | 'dataset';
    resourceId: string;
    reason: string;
  }> = [];
  let stopped: ReplacementConditionsChangedError | undefined;

  const assertWritable = async () => {
    if (stopped) throw stopped;
    try {
      await plan.assertCanContinue();
    } catch (cause) {
      stopped ??= new ReplacementConditionsChangedError('Replacement conditions changed', {
        cause
      });
    }
    if (stopped) throw stopped;
  };

  const context: ReplacementContext = { actor, plan, assertWritable };

  /** 每组并发写入前重验权限，撤权后停止启动尚未执行的写入。 */
  const runBatch = async <T>({
    resourceType,
    batch,
    getId,
    replace
  }: {
    resourceType: 'app' | 'dataset';
    batch: T[];
    getId: (row: T) => string;
    replace: (row: T) => Promise<void>;
  }) => {
    if (batch.length === 0) return;
    for (let offset = 0; offset < batch.length; offset += writeConcurrency) {
      await assertWritable();
      await Promise.all(
        batch.slice(offset, offset + writeConcurrency).map(async (row) => {
          if (stopped) return;
          try {
            await replace(row);
          } catch (error) {
            if (error instanceof ReplacementConditionsChangedError) {
              stopped ??= error;
              return;
            }

            if (isDbTransactionOutcomeUnknownError(error)) {
              counts.unknownOutcomes++;
              if (failedSamples.length < 20) {
                failedSamples.push({
                  resourceType,
                  resourceId: getId(row),
                  reason: 'Transaction outcome unknown'
                });
              }
              return;
            }

            counts.failed++;
            let reason = error instanceof Error ? error.name : 'Write failed';
            if (error === datasetEmbeddingRebuildInProgress) {
              counts.busyDatasets++;
              reason = error;
            } else if (error instanceof ReferenceConflictError) {
              counts.conflicts++;
              reason = error.message;
            }
            if (failedSamples.length < 20) {
              failedSamples.push({ resourceType, resourceId: getId(row), reason });
            }
          }
        })
      );
    }
    logger.info('Team model replacement batch finished', {
      teamId,
      mode: body.mode,
      resourceType,
      batchSize: batch.length,
      counts
    });
    if (stopped) throw stopped;
  };

  let error: string | undefined;
  try {
    if (plan.affectsDatasets) {
      const datasetCursor = findDatasetModelReferences({
        teamId,
        projection: datasetModelReplacementProjection
      });
      let datasetBatch: DatasetModelReferenceRow[] = [];
      const flushDatasetBatch = async () => {
        if (datasetBatch.length === 0) return;
        const batch = datasetBatch;
        datasetBatch = [];
        await runBatch({
          resourceType: 'dataset',
          batch,
          getId: (row) => String(row._id),
          replace: async (row) => {
            counts.datasetLanguageReferences += await replaceDatasetLanguageModels({
              row,
              context
            });
            if (await replaceDatasetIndexModel({ row, context })) counts.rebuiltDatasets++;
          }
        });
      };

      try {
        for await (const dataset of datasetCursor) {
          counts.scannedDatasets++;
          const matched = (['agent', 'vlm', 'embedding'] as const).some((slot) =>
            getDatasetTarget({ row: dataset, slot, plan })
          );
          if (!matched) continue;
          counts.matchedDatasets++;
          datasetBatch.push(dataset);
          if (datasetBatch.length >= writeBatchSize) {
            await flushDatasetBatch();
          }
        }
        await flushDatasetBatch();
      } finally {
        await datasetCursor.close();
      }
    }

    if (plan.affectsApps) {
      let appBatch: PublishedModelReplacementCandidate[] = [];
      const flushAppBatch = async () => {
        if (appBatch.length === 0) return;
        const batch = appBatch;
        appBatch = [];
        await runBatch({
          resourceType: 'app',
          batch,
          getId: (app) => app.appId,
          replace: async (app) => {
            const result = await replacePublishedApp({
              candidate: app,
              context,
              toolModelKeyCache
            });
            if (!result) return;
            counts.skippedAppReferences += result.skippedReferences;
            counts.replacedAppReferences += result.replacedReferences;
            if (result.replacedReferences > 0) counts.publishedApps++;
          }
        });
      };

      await forEachPublishedModelReplacementCandidatePage({
        teamId,
        matchesId: plan.matchesAppModelId,
        onPage: async (candidates) => {
          counts.matchedApps += candidates.length;
          for (const candidate of candidates) {
            appBatch.push(candidate);
            if (appBatch.length >= writeBatchSize) {
              await flushAppBatch();
            }
          }
        }
      });
      await flushAppBatch();
    }

    if (counts.unknownOutcomes > 0) {
      error = 'Some model replacement outcomes could not be confirmed';
    } else if (counts.failed > 0) {
      error = 'Some model references could not be replaced';
    } else if (plan.disableModelIds.length > 0) {
      await assertWritable();
      await updateModelStatus({
        allTeamMembers: true,
        teamId,
        modelIds: plan.disableModelIds,
        isActive: false
      });
      counts.disabledModels = plan.disableModelIds.length;
    }
  } catch (cause) {
    logger.error('Team model replacement interrupted', { teamId, mode: body.mode, error: cause });
    error = stopped?.message ?? 'Model reference replacement could not be completed';
  }

  const completed = error === undefined;
  logger.info('Team model replacement finished', {
    teamId,
    mode: body.mode,
    completed,
    counts,
    failedSamples
  });
  return completed ? { completed } : { completed, error };
};

const getDatasetTarget = ({
  row,
  slot,
  plan
}: {
  row: DatasetModelReferenceRow;
  slot: keyof typeof datasetModelSlots;
  plan: ReplacementPlan;
}) => {
  const modelId = getDatasetReferenceId(row[datasetModelSlots[slot]]);
  if (!modelId) return;
  return plan.resolveTarget(
    { modelId },
    slot === 'embedding' ? ModelTypeEnum.embedding : ModelTypeEnum.llm
  );
};

const addDatasetLanguageModelAuditLogs = ({
  actor,
  plan,
  dataset,
  agent,
  vlm
}: {
  actor: Actor;
  plan: ReplacementPlan;
  dataset: DatasetModelReferenceRow;
  agent?: AIModelDataType;
  vlm?: AIModelDataType;
}) => {
  const oldAgentId = getDatasetReferenceId(dataset.agentModelId);
  const oldAgentModel = resolveDatasetAuditModel({
    reference: { modelId: oldAgentId },
    modelData: oldAgentId
      ? plan.handle.findModelData({ modelId: oldAgentId }, { type: 'llm', vision: false })
      : undefined
  });
  const newAgentModel = agent
    ? resolveDatasetAuditModel({
        reference: { modelId: agent.modelId, model: agent.model },
        modelData: agent
      })
    : undefined;

  const oldVlmId = getDatasetReferenceId(dataset.vlmModelId);
  const oldVlmModel = resolveDatasetAuditModel({
    reference: { modelId: oldVlmId },
    modelData: oldVlmId
      ? plan.handle.findModelData({ modelId: oldVlmId }, { type: 'llm', vision: true })
      : undefined
  });
  const newVlmModel = vlm
    ? resolveDatasetAuditModel({
        reference: { modelId: vlm.modelId, model: vlm.model },
        modelData: vlm
      })
    : undefined;

  const changes = [
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.AGENT_MODEL,
      oldValue: oldAgentModel.modelName,
      newValue: newAgentModel?.modelName,
      compareValues: {
        oldValue: oldAgentModel.modelId,
        newValue: newAgentModel?.modelId ?? ''
      },
      valueSources: {
        oldValue: oldAgentModel.valueSource,
        newValue: newAgentModel?.valueSource
      },
      enabled: Boolean(agent)
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.VLM_MODEL,
      oldValue: oldVlmModel.modelName,
      newValue: newVlmModel?.modelName,
      compareValues: {
        oldValue: oldVlmModel.modelId,
        newValue: newVlmModel?.modelId ?? ''
      },
      valueSources: {
        oldValue: oldVlmModel.valueSource,
        newValue: newVlmModel?.valueSource
      },
      enabled: Boolean(vlm)
    })
  ];
  if (changes.length === 0) return;

  const datasetName = dataset.name ?? '';
  const resource = buildDatasetAuditResource({
    _id: String(dataset._id),
    name: datasetName,
    avatar: dataset.avatar,
    type: dataset.type
  });
  void addAuditLogs(
    changes.map(({ changeItem, oldValue, newValue, oldValueSource, newValueSource }) => ({
      tmbId: actor.tmbId,
      teamId: actor.teamId,
      event: DatasetAuditEventEnum.DATASET_CONFIG_UPDATE,
      resources: [resource],
      params: {
        datasetName,
        changeItem,
        ...(oldValue !== undefined && { oldValue }),
        ...(newValue !== undefined && { newValue }),
        ...(oldValueSource !== undefined && { oldValueSource }),
        ...(newValueSource !== undefined && { newValueSource })
      }
    }))
  );
};

const replaceDatasetLanguageModels = async ({
  row,
  context: { actor, plan }
}: {
  row: DatasetModelReferenceRow;
  context: ReplacementContext;
}) => {
  const replaced = await retryDatasetWrite({
    initial: row,
    teamId: actor.teamId,
    write: async (current) => {
      const agent = getDatasetTarget({ row: current, slot: 'agent', plan });
      const vlm = getDatasetTarget({ row: current, slot: 'vlm', plan });
      if (vlm?.type === ModelTypeEnum.llm && !vlm.config.vision) {
        // 预检后并发新增了命中的图片理解引用，仍需阻止写入非视觉模型。
        throw new ReplacementConditionsChangedError(visionErrorMessage);
      }
      if (!agent && !vlm) return 0;

      const fieldMatch = (key: string, value: unknown) =>
        value === undefined ? { [key]: { $exists: false } } : { [key]: value };
      // 原生更新保留 CAS 比较中的 BSON 模型 ID，避免 schema 将其隐式转为字符串。
      const { modifiedCount } = await MongoDataset.collection.updateOne(
        {
          ...datasetModelReferenceScope(actor.teamId),
          _id: current._id,
          ...fieldMatch('agentModelId', current.agentModelId),
          ...fieldMatch('vlmModelId', current.vlmModelId)
        },
        {
          $set: {
            ...(agent && { agentModelId: agent.modelId }),
            ...(vlm && { vlmModelId: vlm.modelId })
          }
        }
      );
      if (modifiedCount !== 1) throw new ReferenceConflictError('Dataset language models changed');
      addDatasetLanguageModelAuditLogs({ actor, plan, dataset: current, agent, vlm });
      return Number(Boolean(agent)) + Number(Boolean(vlm));
    }
  });
  return replaced ?? 0;
};

const replaceDatasetIndexModel = async ({
  row,
  context: { actor, plan, assertWritable }
}: {
  row: DatasetModelReferenceRow;
  context: ReplacementContext;
}) =>
  retryDatasetWrite({
    initial: row,
    teamId: actor.teamId,
    write: async (current) => {
      const target = getDatasetTarget({ row: current, slot: 'embedding', plan });
      const expectedModelId = current.vectorModelId?.toString();
      if (
        target?.type !== ModelTypeEnum.embedding ||
        expectedModelId === undefined ||
        expectedModelId === target.modelId
      ) {
        return false;
      }
      await assertWritable();
      try {
        await rebuildDatasetEmbedding({
          teamId: actor.teamId,
          tmbId: actor.tmbId,
          datasetId: String(current._id),
          vectorModel: target,
          modelHandle: plan.handle,
          expectedModelId
        });
        return true;
      } catch (error) {
        if (!isDbTransactionOutcomeUnknownError(error)) throw error;
        // 提交应答丢失时先查询持久化终态：若目标向量模型已落库则确认为成功，否则保留未知状态向上抛出。
        const persisted = await MongoDataset.collection
          .findOne<
            Pick<DatasetModelReferenceRow, 'vectorModelId'>
          >({ ...datasetModelReferenceScope(actor.teamId), _id: current._id }, { projection: { vectorModelId: 1 } })
          .catch(() => null);
        if (persisted?.vectorModelId?.toString() === target.modelId) {
          return true;
        }
        throw error;
      }
    }
  });

const retryDatasetWrite = async <T>({
  initial,
  teamId,
  write
}: {
  initial: DatasetModelReferenceRow;
  teamId: string;
  write: (row: DatasetModelReferenceRow) => Promise<T>;
}): Promise<T | undefined> => {
  let current: DatasetModelReferenceRow | null = initial;
  for (let attempt = 0; current; attempt++) {
    try {
      return await write(current);
    } catch (error) {
      if (
        !(
          error instanceof ReferenceConflictError ||
          error instanceof DatasetEmbeddingReferenceChangedError
        )
      ) {
        throw error;
      }
      if (attempt === maxConflictRetries) throw new ReferenceConflictError(error.message);
      current = await MongoDataset.collection.findOne<DatasetModelReferenceRow>(
        {
          ...datasetModelReferenceScope(teamId),
          _id: initial._id
        },
        { projection: datasetModelReplacementProjection }
      );
    }
  }
};

const replacePublishedApp = async ({
  candidate: { appId, publishedVersionId: initialVersionId },
  context: { actor, plan },
  toolModelKeyCache
}: {
  candidate: PublishedModelReplacementCandidate;
  context: ReplacementContext;
  toolModelKeyCache: ReturnType<typeof createSystemToolModelKeyCache>;
}) => {
  const appScope = { ...publishedModelReferenceAppScope(actor.teamId), _id: appId };
  let publishedVersionId = initialVersionId;
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) {
      const latest = await MongoApp.findOne(appScope, { _id: 0, publishedVersionId: 1 }).lean();
      if (!latest?.publishedVersionId) return;
      publishedVersionId = String(latest.publishedVersionId);
      const snapshot = await MongoAppVersion.findOne(
        { _id: publishedVersionId, appId },
        { _id: 1, resources: 1 }
      ).lean();
      if (!getAppResourceModelIds(snapshot?.resources).some(plan.matchesAppModelId)) return;
    }

    const version = await MongoAppVersion.findOne(
      { _id: publishedVersionId, appId },
      { nodes: 1, edges: 1, chatConfig: 1, referenceSnapshots: 1 }
    ).lean();
    if (!version) throw new ReferenceConflictError('Published version was removed');

    const nodes = Array.isArray(version.nodes) ? version.nodes : [];
    const { getSelectedToolModelKeys } = await resolveSelectedToolModelKeysResolver({
      nodes,
      teamId: actor.teamId,
      cache: toolModelKeyCache,
      onToolDetailError: 'throw'
    });
    const next = rewritePublishedWorkflow({
      nodes,
      chatConfig: version.chatConfig,
      referenceNodes: normalizeAppWorkflow({ ...version, nodes }).nodes,
      resolveTarget: plan.resolveTarget,
      isKnownModelId: plan.isKnownModelId,
      getSelectedToolModelKeys
    });
    const { replacedReferences, skippedReferences } = next;
    if (replacedReferences === 0) return { replacedReferences, skippedReferences };

    const normalized = normalizeAppWorkflow({
      ...version,
      nodes: next.nodes,
      chatConfig: next.chatConfig
    });
    // 与发布入口相同，从修改后的图完整提取 resources，包括 Agent 工具模型。
    const resources = await extractAppResourcesWithToolModels({
      nodes: normalized.nodes,
      chatConfig: normalized.chatConfig,
      teamId: actor.teamId,
      modelHandle: plan.handle,
      onToolDetailError: 'throw'
    });
    try {
      const publishedApp = await runInTransaction(
        async (tx) => {
          const session = bridgeDbSessionToClientSession(tx);
          const expected = { ...appScope, publishedVersionId };
          const current = await MongoApp.findOne(expected, {
            _id: 1,
            name: 1,
            avatar: 1,
            type: 1
          })
            .session(session ?? null)
            .lean();
          if (!current) throw new ReferenceConflictError('Published version changed');
          const time = new Date();
          const [created] = await MongoAppVersion.create(
            [
              {
                appId,
                tmbId: actor.tmbId,
                nodes: next.nodes,
                edges: version.edges,
                chatConfig: next.chatConfig,
                referenceSnapshots: version.referenceSnapshots,
                resources,
                isPublish: true,
                time,
                versionName: i18nT('config_model:replace_modal_title')
              }
            ],
            { session, ordered: true }
          );

          const { modifiedCount } = await MongoApp.updateOne(
            expected,
            {
              $set: {
                publishedVersionId: created._id,
                updateTime: time,
                'pluginData.nodeVersion': created._id
              }
            },
            { session }
          );
          // CAS 冲突时抛出并回滚插入，下一轮重新按最新发布版本的 resources 匹配。
          if (modifiedCount !== 1) throw new ReferenceConflictError('Published version changed');
          return current;
        },
        { dialect: 'mongo' }
      );
      addAuditLog({
        tmbId: actor.tmbId,
        teamId: actor.teamId,
        event: AuditEventEnum.PUBLISH_APP,
        resources: [buildAppAuditResource(publishedApp)],
        params: {
          appName: publishedApp.name,
          appId: String(publishedApp._id),
          appType: getI18nAppType(publishedApp.type)
        }
      });
      return { replacedReferences, skippedReferences };
    } catch (error) {
      if (!(error instanceof ReferenceConflictError) || attempt === maxConflictRetries) throw error;
    }
  }
};
