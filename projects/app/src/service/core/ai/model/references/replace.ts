import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AIModelDataType, ModelReferenceType } from '@fastgpt/global/core/ai/model/schema';
import type { DatasetModelSlot } from '@fastgpt/global/core/ai/model/issue';
import type { AppResourcesType } from '@fastgpt/global/core/app/type';
import { DatasetConfigAuditItemEnum } from '@fastgpt/global/core/dataset/audit/constants/config';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import { datasetModelSlots } from '@fastgpt/global/core/dataset/constants';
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
import type { ModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { computeDatasetModelIssues } from '@fastgpt/service/core/ai/model/issue';
import {
  createPublishedAppVersionIfCurrent,
  PublishedAppVersionConflictError,
  updatePublishedAppVersionResourcesIfCurrent
} from '@fastgpt/service/core/app/entity';
import {
  createSystemToolResourceKeyCache,
  resolveSelectedToolModelKeysResolver
} from '@fastgpt/service/core/app/resource/service';
import {
  getAppResourceModelIds,
  mergeAppResources
} from '@fastgpt/service/core/app/resource/utils';
import {
  findAppVersionResources,
  findAppVersionWorkflow,
  findPublishedAppVersionId
} from '@fastgpt/service/core/app/resourceLookup';
import { normalizeAppWorkflow } from '@fastgpt/service/core/app/version/controller';
import { resolveDatasetAuditModel } from '@fastgpt/service/core/dataset/audit/config';
import { buildDatasetConfigAuditChanges } from '@fastgpt/service/core/dataset/audit/utils';
import {
  findDatasetModelReplacementRow,
  getDatasetReferenceId,
  getDatasetStoredModelId,
  iterateDatasetModelReferences,
  iterateDatasetModelReplacementRows,
  updateDatasetLanguageModelReferences,
  type DatasetModelReferenceRow
} from '@fastgpt/service/core/dataset/entity';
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
  forEachPublishedModelReplacementCandidatePage,
  type PublishedModelReplacementCandidate
} from './impact';
import { rewritePublishedWorkflow, type ModelReplacement } from './rewriteWorkflow';
import { computeCurrentAppModelIssues } from './issueWrites';

type Actor = Awaited<ReturnType<typeof authTeamModelReferences>>;
type ReplacementPlan = Awaited<ReturnType<typeof prepareTeamModelReplacement>>;
export type ReplacementContext = {
  actor: Pick<Actor, 'teamId' | 'tmbId'>;
  handle: ModelHandle;
  lookup: ReplacementPlan['lookup'];
  assertWritable: () => Promise<void>;
  recordReplacement: (replacement: ModelReplacement) => void;
};

type AppReplacementPlan = Pick<ReplacementPlan, 'resolveTarget' | 'matchesAppModelId'>;
export type ResolveDatasetTarget = (
  row: DatasetModelReferenceRow,
  slot: DatasetModelSlot
) => AIModelDataType | undefined;

export class ReferenceConflictError extends Error {}
export class ReplacementConditionsChangedError extends Error {}
class UnreplacedModelReferenceError extends Error {}

const logger = getLogger(LogCategories.MODULE.AI.CONFIG);
const maxConflictRetries = 3;
const writeBatchSize = 50;
export const modelReferenceWriteConcurrency = 10;
const visionErrorMessage = i18nT('config_model:replace_target_requires_vision');
const audioErrorMessage = i18nT('config_model:replace_target_requires_audio');
const videoErrorMessage = i18nT('config_model:replace_target_requires_video');
const datasetCapabilityChecks = [
  { slot: 'vlm', flag: 'vision', errorMessage: visionErrorMessage },
  { slot: 'audio', flag: 'audio', errorMessage: audioErrorMessage },
  { slot: 'video', flag: 'video', errorMessage: videoErrorMessage }
] as const;

/** 汇总已确认提交的映射，供两种批量入口写入同一种审计事件。 */
export const createModelReplacementAudit = (
  actor: ReplacementContext['actor'],
  getSourceName: (reference: ModelReferenceType) => string | undefined
) => {
  const committedMappings = new Map<string, string>();
  return {
    recordReplacement: ({ source, target }: ModelReplacement) => {
      const sourceId = source.modelId ?? source.model;
      if (!sourceId) return;
      const key = JSON.stringify([sourceId, target.modelId]);
      if (committedMappings.has(key)) return;
      const name = getSourceName(source);
      const label = name ? `${name} (${sourceId})` : sourceId;
      committedMappings.set(key, `${label} → ${target.name} (${target.modelId})`);
    },
    writeAuditLog: async (completed: boolean) => {
      if (committedMappings.size === 0) return;
      await addAuditLog({
        teamId: actor.teamId,
        tmbId: actor.tmbId,
        event: AuditEventEnum.REPLACE_MODEL_REFERENCES,
        params: {
          replacements: [...committedMappings.values()],
          result: completed ? 'completed' : 'partial'
        }
      });
    }
  };
};

/** 按同一模型目录流式替换团队引用，并为已确认的变更写入批次审计。 */
export const replaceTeamModelReferences = async (
  actor: Actor,
  body: ReplaceModelReferencesBody
): Promise<ReplaceModelReferencesResponse> => {
  const { teamId } = actor;
  const plan = await prepareTeamModelReplacement(actor, body);
  const resolveDatasetTarget: ResolveDatasetTarget = (row, slot) => {
    const modelId = getDatasetReferenceId(row[datasetModelSlots[slot]]);
    if (!modelId) return;
    return plan.resolveTarget(
      { modelId },
      slot === 'embedding' ? ModelTypeEnum.embedding : ModelTypeEnum.llm
    );
  };

  const activePreflightChecks = datasetCapabilityChecks.filter(({ flag }) =>
    flag === 'vision'
      ? plan.needsVisionPreflight
      : flag === 'audio'
        ? plan.needsAudioPreflight
        : plan.needsVideoPreflight
  );
  if (activePreflightChecks.length > 0) {
    for await (const dataset of iterateDatasetModelReferences({
      teamId,
      modelIds: plan.modelIds
    })) {
      for (const { slot, flag, errorMessage } of activePreflightChecks) {
        const target = resolveDatasetTarget(dataset, slot);
        if (target?.type === ModelTypeEnum.llm && !target.config[flag]) {
          throw new UserConfigError(errorMessage);
        }
      }
    }
  }

  const toolModelKeyCache = createSystemToolResourceKeyCache();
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
    unknownOutcomes: 0
  };
  const failedSamples: Array<{
    resourceType: 'app' | 'dataset';
    resourceId: string;
    reason: string;
  }> = [];
  let stopped: ReplacementConditionsChangedError | undefined;
  const { recordReplacement, writeAuditLog } = createModelReplacementAudit(
    actor,
    plan.findSourceName
  );

  const assertWritable = async () => {
    if (stopped) throw stopped;
    try {
      await plan.assertCanContinue();
    } catch (cause) {
      stopped ??= new ReplacementConditionsChangedError(
        i18nT('config_model:replace_conditions_changed'),
        { cause }
      );
    }
    if (stopped) throw stopped;
  };

  const context: ReplacementContext = {
    actor,
    handle: plan.handle,
    lookup: plan.lookup,
    assertWritable,
    recordReplacement
  };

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
    for (let offset = 0; offset < batch.length; offset += modelReferenceWriteConcurrency) {
      await assertWritable();
      await Promise.all(
        batch.slice(offset, offset + modelReferenceWriteConcurrency).map(async (row) => {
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
            } else if (error instanceof UnreplacedModelReferenceError) {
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
              context,
              resolveTarget: resolveDatasetTarget
            });
            if (
              await replaceDatasetIndexModel({ row, context, resolveTarget: resolveDatasetTarget })
            ) {
              counts.rebuiltDatasets++;
            }
          }
        });
      };

      for await (const dataset of iterateDatasetModelReplacementRows(teamId, plan.modelIds)) {
        counts.scannedDatasets++;
        const matched = (['agent', 'vlm', 'audio', 'video', 'embedding'] as const).some((slot) =>
          resolveDatasetTarget(dataset, slot)
        );
        if (!matched) continue;
        counts.matchedDatasets++;
        datasetBatch.push(dataset);
        if (datasetBatch.length >= writeBatchSize) {
          await flushDatasetBatch();
        }
      }
      await flushDatasetBatch();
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
              plan,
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
        modelIds: plan.modelIds,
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
      error = i18nT('config_model:replace_outcomes_unconfirmed');
    } else if (counts.failed > 0) {
      error = i18nT('config_model:replace_references_failed');
    }
  } catch (cause) {
    logger.error('Team model replacement interrupted', { teamId, mode: body.mode, error: cause });
    error = stopped?.message ?? i18nT('config_model:replace_incomplete');
  }

  const completed = error === undefined;
  await writeAuditLog(completed);
  logger.info('Team model replacement finished', {
    teamId,
    mode: body.mode,
    completed,
    counts,
    failedSamples
  });
  return completed ? { completed } : { completed, error };
};

const addDatasetLanguageModelAuditLogs = ({
  actor,
  handle,
  dataset,
  agent,
  vlm,
  audio,
  video
}: {
  actor: ReplacementContext['actor'];
  handle: ModelHandle;
  dataset: DatasetModelReferenceRow;
  agent?: AIModelDataType;
  vlm?: AIModelDataType;
  audio?: AIModelDataType;
  video?: AIModelDataType;
}) => {
  const oldAgentId = getDatasetReferenceId(dataset.agentModelId);
  const oldAgentModel = resolveDatasetAuditModel({
    reference: { modelId: oldAgentId },
    modelData: oldAgentId
      ? handle.findModelData({ modelId: oldAgentId }, { type: 'llm', vision: false })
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
      ? handle.findModelData({ modelId: oldVlmId }, { type: 'llm', vision: true })
      : undefined
  });
  const newVlmModel = vlm
    ? resolveDatasetAuditModel({
        reference: { modelId: vlm.modelId, model: vlm.model },
        modelData: vlm
      })
    : undefined;

  const oldAudioId = getDatasetReferenceId(dataset.audioModelId);
  const oldAudioModel = resolveDatasetAuditModel({
    reference: { modelId: oldAudioId },
    modelData: oldAudioId
      ? handle.findModelData({ modelId: oldAudioId }, { type: 'llm', audio: true })
      : undefined
  });
  const newAudioModel = audio
    ? resolveDatasetAuditModel({
        reference: { modelId: audio.modelId, model: audio.model },
        modelData: audio
      })
    : undefined;

  const oldVideoId = getDatasetReferenceId(dataset.videoModelId);
  const oldVideoModel = resolveDatasetAuditModel({
    reference: { modelId: oldVideoId },
    modelData: oldVideoId
      ? handle.findModelData({ modelId: oldVideoId }, { type: 'llm', video: true })
      : undefined
  });
  const newVideoModel = video
    ? resolveDatasetAuditModel({
        reference: { modelId: video.modelId, model: video.model },
        modelData: video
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
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.AUDIO_MODEL,
      oldValue: oldAudioModel.modelName,
      newValue: newAudioModel?.modelName,
      compareValues: {
        oldValue: oldAudioModel.modelId,
        newValue: newAudioModel?.modelId ?? ''
      },
      valueSources: {
        oldValue: oldAudioModel.valueSource,
        newValue: newAudioModel?.valueSource
      },
      enabled: Boolean(audio)
    }),
    ...buildDatasetConfigAuditChanges({
      item: DatasetConfigAuditItemEnum.VIDEO_MODEL,
      oldValue: oldVideoModel.modelName,
      newValue: newVideoModel?.modelName,
      compareValues: {
        oldValue: oldVideoModel.modelId,
        newValue: newVideoModel?.modelId ?? ''
      },
      valueSources: {
        oldValue: oldVideoModel.valueSource,
        newValue: newVideoModel?.valueSource
      },
      enabled: Boolean(video)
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

/** 按带 CAS 的最新知识库快照替换文本和图片语言模型。 */
export const replaceDatasetLanguageModels = async ({
  row,
  resolveTarget,
  authorizeWrite,
  context: { actor, handle, lookup, recordReplacement }
}: {
  row: DatasetModelReferenceRow;
  resolveTarget: ResolveDatasetTarget;
  authorizeWrite?: (row: DatasetModelReferenceRow) => Promise<void>;
  context: ReplacementContext;
}) => {
  const replaced = await retryDatasetWrite({
    initial: row,
    teamId: actor.teamId,
    write: async (current) => {
      const agent = resolveTarget(current, 'agent');
      const vlm = resolveTarget(current, 'vlm');
      const audio = resolveTarget(current, 'audio');
      const video = resolveTarget(current, 'video');
      const slotTargets = { vlm, audio, video };
      for (const { slot, flag, errorMessage } of datasetCapabilityChecks) {
        const target = slotTargets[slot];
        if (target?.type === ModelTypeEnum.llm && !target.config[flag]) {
          // 预检后并发新增了命中的多模态引用，仍需阻止写入不具备对应能力的目标模型。
          throw new ReplacementConditionsChangedError(errorMessage);
        }
      }
      if (!agent && !vlm && !audio && !video) return 0;

      await authorizeWrite?.(current);
      const updated = await updateDatasetLanguageModelReferences({
        teamId: actor.teamId,
        expected: current,
        computeModelIssues: (dataset) => computeDatasetModelIssues(dataset, lookup),
        next: {
          ...(agent && { agentModelId: agent.modelId }),
          ...(vlm && { vlmModelId: vlm.modelId }),
          ...(audio && { audioModelId: audio.modelId }),
          ...(video && { videoModelId: video.modelId })
        }
      });
      if (!updated) throw new ReferenceConflictError('Dataset language models changed');
      if (agent) {
        recordReplacement({
          source: { modelId: getDatasetReferenceId(current.agentModelId) },
          target: agent
        });
      }
      if (vlm) {
        recordReplacement({
          source: { modelId: getDatasetReferenceId(current.vlmModelId) },
          target: vlm
        });
      }
      if (audio) {
        recordReplacement({
          source: { modelId: getDatasetReferenceId(current.audioModelId) },
          target: audio
        });
      }
      if (video) {
        recordReplacement({
          source: { modelId: getDatasetReferenceId(current.videoModelId) },
          target: video
        });
      }
      addDatasetLanguageModelAuditLogs({
        actor,
        handle,
        dataset: current,
        agent,
        vlm,
        audio,
        video
      });
      return (
        Number(Boolean(agent)) +
        Number(Boolean(vlm)) +
        Number(Boolean(audio)) +
        Number(Boolean(video))
      );
    }
  });
  return replaced ?? 0;
};

/** 索引模型切换沿用重建事务、审计及冲突重试。 */
export const replaceDatasetIndexModel = async ({
  row,
  resolveTarget,
  context: { actor, handle, assertWritable, recordReplacement }
}: {
  row: DatasetModelReferenceRow;
  resolveTarget: ResolveDatasetTarget;
  context: ReplacementContext;
}) =>
  retryDatasetWrite({
    initial: row,
    teamId: actor.teamId,
    write: async (current) => {
      const target = resolveTarget(current, 'embedding');
      const expectedModelId = getDatasetStoredModelId(current.vectorModelId);
      if (
        target?.type !== ModelTypeEnum.embedding ||
        expectedModelId === undefined ||
        expectedModelId === target.modelId
      ) {
        return false;
      }
      await assertWritable();
      // 重建审计在提交确认后写入，提交结果未知时交给批量入口处理。
      await rebuildDatasetEmbedding({
        teamId: actor.teamId,
        tmbId: actor.tmbId,
        datasetId: String(current._id),
        vectorModel: target,
        modelHandle: handle,
        expectedModelId,
        onRegistered: () =>
          recordReplacement({
            source: { modelId: getDatasetReferenceId(current.vectorModelId) },
            target
          })
      });
      return true;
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
      current = await findDatasetModelReplacementRow({ teamId, datasetId: String(initial._id) });
    }
  }
};

/**
 * 基于旧发布快照生成替换后的资源快照：
 * 1. 非模型资源及未涉及的有效模型原样保留，避免模型替换改动或提权其他资源；
 * 2. 移除命中 `matchesModelId` 的失效/源模型，以及本次被改写且不再被任何生效槽位引用的源模型（如跨类型错配）；
 * 3. 仅将生效槽位写入的目标模型补入快照，与正常发布的功能启用规则保持一致。
 */
const buildReplacedAppResources = ({
  previousResources,
  matchesModelId,
  replacements,
  activeModelIdsAfterRewrite
}: {
  previousResources: AppResourcesType | undefined;
  matchesModelId: (modelId: string) => boolean;
  replacements: readonly ModelReplacement[];
  activeModelIdsAfterRewrite: ReadonlySet<string>;
}): AppResourcesType => {
  const baseline = Array.isArray(previousResources) ? mergeAppResources(previousResources) : [];
  const replacedSourceIds = new Set(
    replacements.flatMap(({ source }) =>
      source.modelId ? [normalizeEntityId(source.modelId)] : []
    )
  );
  const retained = baseline.filter((resource) => {
    if (resource.type !== 'model') return true;
    const id = normalizeEntityId(resource.id);
    if (matchesModelId(id)) return false;
    if (replacedSourceIds.has(id) && !activeModelIdsAfterRewrite.has(id)) return false;
    return true;
  });
  const addedModels = replacements.flatMap(({ target, isEnabled }) =>
    isEnabled === false
      ? []
      : [
          {
            type: 'model' as const,
            id: normalizeEntityId(target.modelId)
          }
        ]
  );
  return mergeAppResources([...retained, ...addedModels]);
};

/** 按当前发布版本精确改写引用，重新发布或原地清理旧资源快照。 */
export const replacePublishedApp = async ({
  candidate: { appId, publishedVersionId: initialVersionId },
  context: { actor, lookup, assertWritable, recordReplacement },
  plan,
  toolModelKeyCache
}: {
  candidate: PublishedModelReplacementCandidate;
  context: ReplacementContext;
  plan: AppReplacementPlan;
  toolModelKeyCache: ReturnType<typeof createSystemToolResourceKeyCache>;
}) => {
  let publishedVersionId = initialVersionId;
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) {
      const latestVersionId = await findPublishedAppVersionId({ teamId: actor.teamId, appId });
      if (!latestVersionId) return;
      publishedVersionId = latestVersionId;
      const resources = await findAppVersionResources({ appId, versionId: publishedVersionId });
      if (!getAppResourceModelIds(resources).some(plan.matchesAppModelId)) return;
    }

    const version = await findAppVersionWorkflow({ appId, versionId: publishedVersionId });
    if (!version) throw new ReferenceConflictError('Published version was removed');

    const nodes = Array.isArray(version.nodes) ? version.nodes : [];
    const candidateModelIds = new Set(getAppResourceModelIds(version.resources));
    const { getSelectedToolModelKeys } = await resolveSelectedToolModelKeysResolver({
      nodes,
      teamId: actor.teamId,
      tmbId: actor.tmbId,
      cache: toolModelKeyCache,
      onToolDetailError: 'throw',
      candidateModelIds
    });
    const next = rewritePublishedWorkflow({
      nodes,
      chatConfig: version.chatConfig,
      referenceNodes: normalizeAppWorkflow({ ...version, nodes }).nodes,
      resolveTarget: plan.resolveTarget,
      matchesModelId: plan.matchesAppModelId,
      getSelectedToolModelKeys
    });
    const { replacedReferences, skippedReferences, unreplacedModelIds } = next;
    if (unreplacedModelIds.length > 0) {
      throw new UnreplacedModelReferenceError(
        `Unreplaced model references remain: ${[...new Set(unreplacedModelIds)].join(', ')}`
      );
    }

    const applyResources = (previousResources: AppResourcesType | undefined) =>
      buildReplacedAppResources({
        previousResources,
        matchesModelId: plan.matchesAppModelId,
        replacements: next.replacements,
        activeModelIdsAfterRewrite: next.activeModelIdsAfterRewrite
      });

    try {
      if (replacedReferences === 0) {
        if (![...candidateModelIds].some(plan.matchesAppModelId))
          return { replacedReferences, skippedReferences };
        // 工作流本身无改写，仅在事务内基于最新快照原地应用差量，避免伪造新版本或并发覆盖已删模型。
        await runInTransaction(
          async (tx) => {
            await assertWritable();
            await updatePublishedAppVersionResourcesIfCurrent({
              appId,
              teamId: actor.teamId,
              expectedVersionId: publishedVersionId,
              updateResources: applyResources,
              computeModelIssues: (resources, tx) =>
                computeCurrentAppModelIssues({
                  teamId: actor.teamId,
                  resources,
                  lookup,
                  tx
                }),
              tx
            });
          },
          { repos: [AppRepoToken, AppVersionRepoToken, AIModelRepoToken] }
        );
        return { replacedReferences, skippedReferences };
      }

      const derivedNodes = next.nodes;
      if (!derivedNodes.every(isPlainRecord)) {
        throw new Error('Published workflow contains invalid node record');
      }

      const publishedApp = await runInTransaction(
        async (tx) => {
          // 工作流准备期间目录可能变化，发布事务及其重试均在写入前复验。
          await assertWritable();
          return createPublishedAppVersionIfCurrent({
            appId,
            teamId: actor.teamId,
            expectedVersionId: publishedVersionId,
            version: {
              tmbId: actor.tmbId,
              nodes: derivedNodes,
              chatConfig: next.chatConfig,
              versionName: i18nT('config_model:replace_modal_title')
            },
            updateResources: applyResources,
            computeModelIssues: (resources, tx) =>
              computeCurrentAppModelIssues({
                teamId: actor.teamId,
                resources,
                lookup,
                tx
              }),
            tx
          });
        },
        { repos: [AppRepoToken, AppVersionRepoToken, AIModelRepoToken] }
      );
      next.replacements.forEach(recordReplacement);
      await addAuditLog({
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
      if (!(error instanceof PublishedAppVersionConflictError)) throw error;
      // 指针冲突已回滚，重试时重新按当前发布快照匹配。
      if (attempt === maxConflictRetries) throw new ReferenceConflictError(error.message);
    }
  }
};
