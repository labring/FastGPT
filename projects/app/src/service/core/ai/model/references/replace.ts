import { chunk } from 'lodash-es';
import pLimit from 'p-limit';
import { formatTime2YMDHM } from '@fastgpt/global/common/string/time';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  ReplaceModelReferencesBody,
  ReplaceModelReferencesResponse
} from '@fastgpt/global/openapi/core/ai/model/references';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { updateModelStatus } from '@fastgpt/service/core/ai/model/service';
import {
  createSystemToolModelKeyCache,
  extractAppResourcesWithToolModels,
  resolveSelectedToolModelKeysResolver
} from '@fastgpt/service/core/app/resource/service';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { normalizeAppWorkflow } from '@fastgpt/service/core/app/version/controller';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import {
  DatasetEmbeddingReferenceChangedError,
  datasetEmbeddingRebuildInProgress
} from '@fastgpt/service/core/dataset/training/orchestration';
import { rebuildDatasetEmbedding } from '@/service/core/dataset/training/rebuildDatasetEmbedding';
import { prepareTeamModelReplacement, type authTeamModelReferences } from './auth';
import {
  datasetModelReferenceProjection,
  datasetModelReferenceScope,
  findDatasetModelReferences,
  findPublishedModelReplacementCandidates,
  getAppResourceModelIds,
  publishedModelReferenceAppScope,
  type DatasetModelReferenceRow
} from './impact';
import { getStaticModelReference } from './reference';
import { rewritePublishedWorkflow } from './rewriteWorkflow';

type Actor = Awaited<ReturnType<typeof authTeamModelReferences>>;
type ReplacementPlan = Awaited<ReturnType<typeof prepareTeamModelReplacement>>;
type ReplacementContext = {
  actor: Actor;
  plan: ReplacementPlan;
  assertWritable: () => Promise<void>;
};
type PublishedAppCandidate = Awaited<
  ReturnType<typeof findPublishedModelReplacementCandidates>
>[number];

class ReferenceConflictError extends Error {}
class ReplacementConditionsChangedError extends Error {}

const logger = getLogger(LogCategories.MODULE.AI.CONFIG);
const maxConflictRetries = 3;
const visionErrorMessage = 'Replacement LLM must support vision for dataset image models';

/** 用同一模型目录匹配团队资源，逐条提交写入，详细执行结果只进入服务端日志。 */
export const replaceTeamModelReferences = async (
  actor: Actor,
  body: ReplaceModelReferencesBody
): Promise<ReplaceModelReferencesResponse> => {
  const { teamId } = actor;
  const plan = await prepareTeamModelReplacement(actor, body);

  const datasets = plan.affectsDatasets ? await findDatasetModelReferences(teamId) : [];
  if (
    plan.needsVisionPreflight &&
    datasets.some((dataset) => {
      const target = getDatasetTarget(dataset, 'vlm', plan);
      return target?.type === ModelTypeEnum.llm && !target.config.vision;
    })
  ) {
    throw new UserError(visionErrorMessage);
  }

  const limit = pLimit(10);
  const toolModelKeyCache = createSystemToolModelKeyCache();
  const counts = {
    scannedDatasets: datasets.length,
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
    disabledModels: 0
  };
  const failedSamples: Array<{
    resourceType: 'app' | 'dataset';
    resourceId: string;
    reason: string;
  }> = [];
  let stopped: ReplacementConditionsChangedError | undefined;
  const context: ReplacementContext = {
    actor,
    plan,
    assertWritable: async () => {
      if (stopped) throw stopped;
      try {
        await plan.assertCanContinue();
      } catch (cause) {
        stopped ??= new ReplacementConditionsChangedError('Replacement conditions changed', {
          cause
        });
      }
      if (stopped) throw stopped;
    }
  };

  const runBatches = async <T>(
    resourceType: 'app' | 'dataset',
    rows: T[],
    getId: (row: T) => string,
    replace: (row: T) => Promise<void>
  ) => {
    for (const batch of chunk(rows, 50)) {
      await Promise.all(
        batch.map((row) =>
          limit(async () => {
            if (stopped) return;
            try {
              await replace(row);
            } catch (error) {
              if (error instanceof ReplacementConditionsChangedError) {
                stopped ??= error;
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
              if (failedSamples.length < 20)
                failedSamples.push({ resourceType, resourceId: getId(row), reason });
            }
          })
        )
      );
      logger.info('Team model replacement batch finished', {
        teamId,
        mode: body.mode,
        resourceType,
        batchSize: batch.length,
        counts
      });
      if (stopped) throw stopped;
    }
  };

  let error: string | undefined;
  try {
    const apps = plan.affectsApps
      ? await findPublishedModelReplacementCandidates(teamId, plan.matchesAppModelId)
      : [];
    const matchedDatasets = datasets.filter((dataset) =>
      (['agent', 'vlm', 'embedding'] as const).some((slot) => getDatasetTarget(dataset, slot, plan))
    );
    counts.matchedApps = apps.length;
    counts.matchedDatasets = matchedDatasets.length;

    await runBatches(
      'dataset',
      matchedDatasets,
      (row) => String(row._id),
      async (row) => {
        counts.datasetLanguageReferences += await replaceDatasetLanguageModels(row, context);
        if (await replaceDatasetIndexModel(row, context)) counts.rebuiltDatasets++;
      }
    );

    await runBatches(
      'app',
      apps,
      (app) => app.appId,
      async (app) => {
        const result = await replacePublishedApp(app, context, toolModelKeyCache);
        if (!result) return;
        counts.skippedAppReferences += result.skippedReferences;
        counts.replacedAppReferences += result.replacedReferences;
        if (result.replacedReferences > 0) counts.publishedApps++;
      }
    );

    if (counts.failed > 0) {
      error = 'Some model references could not be replaced';
    } else if (plan.disableModelIds.length > 0) {
      await context.assertWritable();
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

const getDatasetTarget = (
  row: DatasetModelReferenceRow,
  slot: 'agent' | 'vlm' | 'embedding',
  plan: ReplacementPlan
) => {
  const reference = getStaticModelReference(getDatasetModelReference(row, slot));
  return (
    reference &&
    plan.resolveTarget(
      reference,
      slot === 'embedding' ? ModelTypeEnum.embedding : ModelTypeEnum.llm,
      slot === 'vlm'
    )
  );
};

const replaceDatasetLanguageModels = async (
  row: DatasetModelReferenceRow,
  { actor, plan, assertWritable }: ReplacementContext
) => {
  const replaced = await retryDatasetWrite(row, actor.teamId, async (current) => {
    const agent = getDatasetTarget(current, 'agent', plan);
    const vlm = getDatasetTarget(current, 'vlm', plan);
    if (vlm?.type === ModelTypeEnum.llm && !vlm.config.vision) {
      // 预检后并发新增了命中的图片理解引用，仍需阻止写入非视觉模型。
      throw new ReplacementConditionsChangedError(visionErrorMessage);
    }
    if (!agent && !vlm) return 0;

    const fieldMatch = (key: string, value: unknown) =>
      value === undefined ? { [key]: { $exists: false } } : { [key]: value };
    await assertWritable();
    // 原生更新保留 CAS 比较中的 BSON 模型 ID，避免 schema 将其隐式转为字符串。
    const { modifiedCount } = await MongoDataset.collection.updateOne(
      {
        ...datasetModelReferenceScope(actor.teamId),
        _id: new Types.ObjectId(String(current._id)),
        teamId: new Types.ObjectId(actor.teamId),
        ...fieldMatch('agentModelId', current.agentModelId),
        ...fieldMatch('agentModel', current.agentModel),
        ...fieldMatch('vlmModelId', current.vlmModelId),
        ...fieldMatch('vlmModel', current.vlmModel)
      },
      {
        $set: {
          ...(agent && { agentModelId: agent.modelId, agentModel: agent.model }),
          ...(vlm && { vlmModelId: vlm.modelId, vlmModel: vlm.model })
        }
      }
    );
    if (modifiedCount !== 1) throw new ReferenceConflictError('Dataset language models changed');
    return Number(Boolean(agent)) + Number(Boolean(vlm));
  });
  return replaced ?? 0;
};

const replaceDatasetIndexModel = async (
  row: DatasetModelReferenceRow,
  { actor, plan, assertWritable }: ReplacementContext
) =>
  retryDatasetWrite(row, actor.teamId, async (current) => {
    const target = getDatasetTarget(current, 'embedding', plan);
    const expectedReference = getDatasetModelReference(current, 'embedding');
    if (target?.type !== ModelTypeEnum.embedding || expectedReference.modelId === target.modelId) {
      return false;
    }
    await assertWritable();
    await rebuildDatasetEmbedding({
      teamId: actor.teamId,
      tmbId: actor.tmbId,
      datasetId: String(current._id),
      vectorModel: target,
      modelHandle: plan.handle,
      expectedReference
    });
    return true;
  });

const retryDatasetWrite = async <T>(
  initial: DatasetModelReferenceRow,
  teamId: string,
  write: (row: DatasetModelReferenceRow) => Promise<T>
): Promise<T | undefined> => {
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
      current = await MongoDataset.findOne(
        {
          ...datasetModelReferenceScope(teamId),
          _id: initial._id
        },
        datasetModelReferenceProjection
      ).lean();
    }
  }
};

const replacePublishedApp = async (
  { appId, publishedVersionId: initialVersionId }: PublishedAppCandidate,
  { actor, plan, assertWritable }: ReplacementContext,
  toolModelKeyCache: ReturnType<typeof createSystemToolModelKeyCache>
) => {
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
    await assertWritable();
    try {
      await mongoSessionRun(async (session) => {
        const expected = { ...appScope, publishedVersionId };
        const current = await MongoApp.findOne(expected, { _id: 1 }).session(session).lean();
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
              versionName: `模型替换 - ${formatTime2YMDHM(time)}`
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
      });
      return { replacedReferences, skippedReferences };
    } catch (error) {
      if (!(error instanceof ReferenceConflictError) || attempt === maxConflictRetries) throw error;
    }
  }
};
