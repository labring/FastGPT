import { createHash, randomUUID } from 'node:crypto';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  isLegacyV1Workflow,
  migrateWorkflowToCurrent,
  type CanonicalWorkflowData
} from '@fastgpt/global/core/workflow/migration';
import { Types } from '@fastgpt/service/common/mongo';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import {
  decodeToolSetNodesFromStorage,
  encodeHttpToolSetNodesForStorage,
  encodeMcpToolSetNodesForStorage
} from '@fastgpt/service/core/app/jsonSchemaStorage';
import { resolveStoredAppResources } from '@fastgpt/service/core/app/resource/utils';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { filterAuthorizedAppResources } from '@fastgpt/service/support/permission/app/resource';
import pLimit from 'p-limit';
import { normalizeMigrationFailure } from '@/migration/utils';

const MIGRATION_ID = '20261216_backfill_legacy_app_drafts';
const TRANSIENT_LOCK_FIELD = '_legacyDraftMigrationLock';
const MAX_STALE_RECOMPUTE_ATTEMPTS = 2;
const DB_CONCURRENCY = 20;

/**
 * 仅允许带工作流编辑器的应用类型进入草稿恢复。
 * mcpToolSet / httpToolSet 会原地更新 app_versions.nodes 而不改 time，严禁纳入候选。
 */
const LEGACY_DRAFT_APP_TYPES = [
  AppTypeEnum.simple,
  AppTypeEnum.workflow,
  AppTypeEnum.workflowTool
] as const;

const LEGACY_DRAFT_APP_TYPE_SET = new Set<string>(LEGACY_DRAFT_APP_TYPES);

const CANDIDATE_APP_FILTER = {
  deleteTime: null,
  type: { $in: [...LEGACY_DRAFT_APP_TYPES] },
  'modules.0': { $exists: true }
};

const CANDIDATE_APP_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  type: 1,
  modules: 1,
  edges: 1,
  chatConfig: 1,
  'resourceRefs.skillIds': 1,
  updateTime: 1
} as const;

const LATEST_VERSION_PROJECTION = {
  _id: 1,
  time: 1,
  nodes: 1,
  edges: 1,
  chatConfig: 1
} as const;

export type LegacyAppDraftCandidate = {
  _id: Types.ObjectId;
  teamId?: unknown;
  tmbId?: unknown;
  type?: unknown;
  modules?: unknown;
  edges?: unknown;
  chatConfig?: unknown;
  resourceRefs?: unknown;
  updateTime?: unknown;
};

export type LegacyAppDraftFailure = {
  appId: string;
  message: string;
};

type LatestAppVersionRecord = {
  _id: unknown;
  time?: unknown;
  nodes?: unknown;
  edges?: unknown;
  chatConfig?: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isObjectIdLike = (value: unknown): value is { toHexString: () => string } =>
  value instanceof Types.ObjectId ||
  (typeof value === 'object' &&
    value !== null &&
    '_bsontype' in value &&
    value._bsontype === 'ObjectId' &&
    'toHexString' in value &&
    typeof value.toHexString === 'function');

const toObjectId = (value: unknown): Types.ObjectId | undefined => {
  if (value instanceof Types.ObjectId) return value;
  const text = String(value ?? '');
  if (!Types.ObjectId.isValid(text)) return undefined;
  const id = new Types.ObjectId(text);
  return String(id) === text ? id : undefined;
};

/** 基于迁移 ID 与应用 ID 确定性生成恢复草稿版本 _id，保证重放与并发写入由主键天然去重。 */
const buildRecoveredDraftVersionId = (appId: Types.ObjectId): Types.ObjectId =>
  new Types.ObjectId(
    createHash('sha256')
      .update(`${MIGRATION_ID}:${String(appId)}`)
      .digest()
      .subarray(0, 12)
  );

const canonicalize = (value: unknown): unknown => {
  if (value instanceof Date) return value.toISOString();
  if (isObjectIdLike(value)) return value.toHexString();
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )) {
      if (entry === undefined) continue;
      sorted[key] = canonicalize(entry);
    }
    return sorted;
  }
  return value;
};

const canonicalizeJson = (value: unknown): string => JSON.stringify(canonicalize(value));

const isSameNormalizedWorkflow = (
  left: CanonicalWorkflowData,
  right: CanonicalWorkflowData
): boolean => {
  // Mongoose 在 AppVersion.create 时会给 variables/entryPoints 填默认空数组，
  // 比较时将空数组归一化为 undefined，避免误判已同步应用；不修改写入数据库的 chatConfig。
  const normalizeChatConfigForCompare = (chatConfig: CanonicalWorkflowData['chatConfig']) => ({
    ...chatConfig,
    variables: chatConfig.variables?.length ? chatConfig.variables : undefined,
    entryPoints: chatConfig.entryPoints?.length ? chatConfig.entryPoints : undefined
  });

  return (
    canonicalizeJson({
      nodes: left.nodes,
      edges: left.edges,
      chatConfig: normalizeChatConfigForCompare(left.chatConfig)
    }) ===
    canonicalizeJson({
      nodes: right.nodes,
      edges: right.edges,
      chatConfig: normalizeChatConfigForCompare(right.chatConfig)
    })
  );
};

const isMongoDuplicateKeyError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;

const hasUnknownTransactionCommitResult = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'hasErrorLabel' in error &&
  typeof error.hasErrorLabel === 'function' &&
  Boolean(error.hasErrorLabel('UnknownTransactionCommitResult'));

const buildAppSnapshotFingerprint = (app: LegacyAppDraftCandidate): string =>
  canonicalizeJson({
    modules: app.modules,
    edges: app.edges,
    chatConfig: app.chatConfig,
    legacySkillIds: isRecord(app.resourceRefs) ? app.resourceRefs.skillIds : undefined,
    tmbId: app.tmbId,
    teamId: app.teamId
  });

const buildVersionSnapshotFingerprint = (version: LatestAppVersionRecord): string =>
  canonicalizeJson({
    _id: version._id,
    time: version.time,
    nodes: version.nodes,
    edges: version.edges,
    chatConfig: version.chatConfig
  });

/** 固定候选集合的 ObjectId 扫描上界与总数，保证分页稳定且可断点续跑。 */
export const initializeLegacyDraftSnapshot = async (): Promise<{
  endId: string | null;
  total: number;
}> => {
  const lastRecord = await MongoApp.collection.findOne<{ _id: Types.ObjectId }>(
    { _id: { $type: 'objectId' }, ...CANDIDATE_APP_FILTER },
    { projection: { _id: 1 }, sort: { _id: -1 } }
  );
  const endId = toObjectId(lastRecord?._id);
  if (!endId) {
    return { endId: null, total: 0 };
  }

  const total = await MongoApp.collection.countDocuments({
    _id: { $type: 'objectId', $lte: endId },
    ...CANDIDATE_APP_FILTER
  });

  return { endId: String(endId), total };
};

/** 按不可变 ObjectId 游标分批读取候选应用。 */
export const readLegacyDraftCandidateBatch = ({
  lastId,
  endId,
  limit
}: {
  lastId: string | null;
  endId: string;
  limit: number;
}): Promise<LegacyAppDraftCandidate[]> =>
  MongoApp.collection
    .find<LegacyAppDraftCandidate>(
      {
        _id: {
          $type: 'objectId',
          ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {}),
          $lte: new Types.ObjectId(endId)
        },
        ...CANDIDATE_APP_FILTER
      },
      { projection: CANDIDATE_APP_PROJECTION }
    )
    .sort({ _id: 1 })
    .limit(limit)
    .toArray();

/** 按失败记录中的 ID 重读仍符合候选条件的应用，已删除或不再符合条件的自动过滤。 */
export const readLegacyDraftCandidateRecordsByIds = (
  appIds: string[]
): Promise<LegacyAppDraftCandidate[]> => {
  const objectIds = Array.from(new Set(appIds))
    .map(toObjectId)
    .filter((id): id is Types.ObjectId => id !== undefined);
  if (objectIds.length === 0) return Promise.resolve([]);

  return MongoApp.collection
    .find<LegacyAppDraftCandidate>(
      {
        _id: { $in: objectIds },
        ...CANDIDATE_APP_FILTER
      },
      { projection: CANDIDATE_APP_PROJECTION }
    )
    .toArray();
};

/**
 * 分页读取扫描范围内应用 _id，再按 app_versions 主键批量统计确定性恢复草稿数。
 * 统计范围只使用不可变上界与非空 modules（不附加 deleteTime 或 type），
 * 避免应用在恢复后、收尾统计前被软删导致恢复计数回落漏计。
 */
export const countRecoveredDraftVersionsInRange = async ({
  endId,
  limit,
  signal
}: {
  endId: string | null;
  limit: number;
  signal?: AbortSignal;
}): Promise<number> => {
  if (!endId) return 0;

  let lastId: string | null = null;
  let totalRecovered = 0;

  while (lastId !== endId) {
    signal?.throwIfAborted();
    const idDocs = await MongoApp.collection
      .find<{ _id: Types.ObjectId }>(
        {
          _id: {
            $type: 'objectId',
            ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {}),
            $lte: new Types.ObjectId(endId)
          },
          'modules.0': { $exists: true }
        },
        { projection: { _id: 1 } }
      )
      .sort({ _id: 1 })
      .limit(limit)
      .toArray();
    if (idDocs.length === 0) break;

    const recoveredIds = idDocs.map((doc) => buildRecoveredDraftVersionId(doc._id));
    totalRecovered += await MongoAppVersion.collection.countDocuments({
      _id: { $in: recoveredIds }
    });
    lastId = String(idDocs.at(-1)!._id);
  }

  return totalRecovered;
};

const backfillSingleLegacyAppDraft = async ({
  app,
  upgradeCutoffAt,
  signal
}: {
  app: LegacyAppDraftCandidate;
  upgradeCutoffAt: Date;
  signal?: AbortSignal;
}): Promise<LegacyAppDraftFailure | undefined> => {
  const recoveredVersionId = buildRecoveredDraftVersionId(app._id);
  const normalizeWorkflow = ({
    nodes,
    edges,
    chatConfig
  }: {
    nodes: unknown;
    edges: unknown;
    chatConfig: unknown;
  }): CanonicalWorkflowData =>
    migrateWorkflowToCurrent({
      nodes: decodeToolSetNodesFromStorage(Array.isArray(nodes) ? nodes : []),
      edges: Array.isArray(edges) ? edges : [],
      chatConfig
    });

  try {
    // 事务前若源文档或最新版本发生原地变更（如失效模型引用替换），允许最多重读重算 1 次。
    for (let attempt = 0; attempt < MAX_STALE_RECOMPUTE_ATTEMPTS; attempt += 1) {
      signal?.throwIfAborted();

      const currentApp =
        attempt === 0
          ? app
          : await MongoApp.collection.findOne<LegacyAppDraftCandidate>(
              { _id: app._id, ...CANDIDATE_APP_FILTER },
              { projection: CANDIDATE_APP_PROJECTION }
            );
      if (!currentApp) {
        return undefined;
      }

      // 1. 过滤不满足工作流编辑器类型或历史 V1 结构的记录。
      if (
        typeof currentApp.type !== 'string' ||
        !LEGACY_DRAFT_APP_TYPE_SET.has(currentApp.type) ||
        !Array.isArray(currentApp.modules) ||
        currentApp.modules.length === 0 ||
        isLegacyV1Workflow(currentApp.modules)
      ) {
        return undefined;
      }

      // 2. 读取最新一条版本；无版本交给前置 4.17.1 迁移，已有恢复版本或升级后新编辑直接跳过。
      const latestVersion = await MongoAppVersion.collection.findOne<LatestAppVersionRecord>(
        { appId: currentApp._id },
        { projection: LATEST_VERSION_PROJECTION, sort: { time: -1, _id: -1 } }
      );
      if (!latestVersion) {
        return undefined;
      }
      if (String(latestVersion._id) === String(recoveredVersionId)) {
        return undefined;
      }
      if (!(latestVersion.time instanceof Date) || Number.isNaN(latestVersion.time.getTime())) {
        throw new Error('Latest app version has invalid time');
      }
      if (latestVersion.time.getTime() >= upgradeCutoffAt.getTime()) {
        return undefined;
      }

      // 3. 规范化深比较，一致则跳过（兼顾改名、默认空数组与重跑幂等）。
      const legacyWorkflow = normalizeWorkflow({
        nodes: currentApp.modules,
        edges: currentApp.edges,
        chatConfig: currentApp.chatConfig
      });
      const latestWorkflow = normalizeWorkflow({
        nodes: latestVersion.nodes,
        edges: latestVersion.edges,
        chatConfig: latestVersion.chatConfig
      });
      if (isSameNormalizedWorkflow(legacyWorkflow, latestWorkflow)) {
        return undefined;
      }

      // 4. 校验应用所有者 tmbId 与归属 teamId 为有效 ObjectId，按租户边界过滤资源快照。
      const ownerTmbId = toObjectId(currentApp.tmbId);
      if (!ownerTmbId) {
        throw new Error('App has missing or invalid tmbId');
      }
      const appTeamId = toObjectId(currentApp.teamId);
      if (!appTeamId) {
        throw new Error('App has missing or invalid teamId');
      }
      const tmbId = String(ownerTmbId);
      const teamId = String(appTeamId);

      const resources = resolveStoredAppResources({
        nodes: legacyWorkflow.nodes,
        chatConfig: legacyWorkflow.chatConfig,
        resourceRefs: currentApp.resourceRefs
      });
      const authorizedResources = await filterAuthorizedAppResources({
        resources,
        tmbId,
        teamId
      });

      const preTxAppFingerprint = buildAppSnapshotFingerprint(currentApp);
      const preTxVersionFingerprint = buildVersionSnapshotFingerprint(latestVersion);
      signal?.throwIfAborted();

      // 5. 事务内通过瞬态字段 $set/$unset 获取 WiredTiger 文档级写锁并校验完整快照，
      // 再以确定性 _id 插入单条未发布草稿，不修改任何业务字段。
      let txOutcome: 'done' | 'stale';
      try {
        txOutcome = await mongoSessionRun(async (session) => {
          signal?.throwIfAborted();

          const existingRecovered = await MongoAppVersion.collection.findOne(
            { _id: recoveredVersionId },
            { projection: { _id: 1 }, session }
          );
          if (existingRecovered) {
            return 'done';
          }

          const lockToken = randomUUID();
          const lockedApp = await MongoApp.collection.findOneAndUpdate(
            { _id: currentApp._id, ...CANDIDATE_APP_FILTER },
            { $set: { [TRANSIENT_LOCK_FIELD]: lockToken } },
            { session, returnDocument: 'after', projection: CANDIDATE_APP_PROJECTION }
          );
          if (!lockedApp) {
            return 'done';
          }
          await MongoApp.collection.updateOne(
            { _id: currentApp._id },
            { $unset: { [TRANSIENT_LOCK_FIELD]: '' } },
            { session }
          );

          const currentLatestVersion =
            await MongoAppVersion.collection.findOne<LatestAppVersionRecord>(
              { appId: currentApp._id },
              { projection: LATEST_VERSION_PROJECTION, sort: { time: -1, _id: -1 }, session }
            );
          if (!currentLatestVersion) {
            return 'done';
          }
          if (String(currentLatestVersion._id) === String(recoveredVersionId)) {
            return 'done';
          }
          if (
            !(currentLatestVersion.time instanceof Date) ||
            Number.isNaN(currentLatestVersion.time.getTime())
          ) {
            throw new Error('Latest app version has invalid time');
          }
          if (currentLatestVersion.time.getTime() >= upgradeCutoffAt.getTime()) {
            return 'done';
          }

          const versionFilter: Record<string, unknown> = { _id: currentLatestVersion._id };
          const lockedVersion = await MongoAppVersion.collection.findOneAndUpdate(
            versionFilter,
            { $set: { [TRANSIENT_LOCK_FIELD]: lockToken } },
            { session, returnDocument: 'after', projection: LATEST_VERSION_PROJECTION }
          );
          if (!lockedVersion) {
            return 'stale';
          }
          await MongoAppVersion.collection.updateOne(
            versionFilter,
            { $unset: { [TRANSIENT_LOCK_FIELD]: '' } },
            { session }
          );

          if (!(lockedVersion.time instanceof Date) || Number.isNaN(lockedVersion.time.getTime())) {
            throw new Error('Latest app version has invalid time');
          }
          if (lockedVersion.time.getTime() >= upgradeCutoffAt.getTime()) {
            return 'done';
          }

          if (
            buildAppSnapshotFingerprint({
              _id: currentApp._id,
              teamId: lockedApp.teamId,
              tmbId: lockedApp.tmbId,
              type: lockedApp.type,
              modules: lockedApp.modules,
              edges: lockedApp.edges,
              chatConfig: lockedApp.chatConfig,
              resourceRefs: lockedApp.resourceRefs,
              updateTime: lockedApp.updateTime
            }) !== preTxAppFingerprint ||
            buildVersionSnapshotFingerprint(lockedVersion) !== preTxVersionFingerprint
          ) {
            return 'stale';
          }

          signal?.throwIfAborted();

          const appUpdateTimeMs =
            lockedApp.updateTime instanceof Date && !Number.isNaN(lockedApp.updateTime.getTime())
              ? lockedApp.updateTime.getTime()
              : 0;
          const draftTime = new Date(
            Math.max(Math.min(appUpdateTimeMs, Date.now()), lockedVersion.time.getTime() + 1)
          );

          await MongoAppVersion.collection.insertOne(
            {
              _id: recoveredVersionId,
              tmbId,
              appId: currentApp._id,
              time: draftTime,
              nodes: encodeHttpToolSetNodesForStorage(
                encodeMcpToolSetNodesForStorage(legacyWorkflow.nodes)
              ),
              edges: legacyWorkflow.edges,
              chatConfig: legacyWorkflow.chatConfig,
              isPublish: false,
              isAutoSave: false,
              resources: authorizedResources
            },
            { session }
          );

          return 'done';
        });
      } catch (error) {
        if (isMongoDuplicateKeyError(error)) {
          const existing = await MongoAppVersion.collection.findOne(
            { _id: recoveredVersionId },
            { projection: { _id: 1 } }
          );
          if (existing) {
            return undefined;
          }
        }
        throw error;
      }

      if (txOutcome === 'done') {
        return undefined;
      }
    }

    throw new Error('App or latest version changed concurrently during legacy draft recovery');
  } catch (error) {
    // 租约丢失、外部中止或事务提交结果未知必须立即向上传播，避免被误记为单条坏数据。
    signal?.throwIfAborted();
    if (hasUnknownTransactionCommitResult(error)) {
      throw error;
    }
    return {
      appId: String(app._id),
      message: normalizeMigrationFailure(error).message
    };
  }
};

/**
 * 限制批次并发度执行草稿恢复，仅返回本批失败记录。
 * 使用批次级 AbortController 联动外层租约信号：任一致命错误或中止立即停止派发排队任务，
 * 并通过 Promise.allSettled 等待已在事务中的任务自然排空后再抛出首个致命异常。
 */
export const backfillLegacyAppDraftBatch = async ({
  apps,
  upgradeCutoffAt,
  signal
}: {
  apps: LegacyAppDraftCandidate[];
  upgradeCutoffAt: Date;
  signal?: AbortSignal;
}): Promise<LegacyAppDraftFailure[]> => {
  if (apps.length === 0) {
    return [];
  }
  signal?.throwIfAborted();

  const batchController = new AbortController();
  let firstFatalError: unknown;
  const triggerAbort = (reason: unknown) => {
    if (firstFatalError === undefined) {
      firstFatalError = reason;
    }
    if (!batchController.signal.aborted) {
      batchController.abort(reason);
    }
  };

  const onExternalAbort = () => {
    triggerAbort(signal?.reason ?? new Error('System migration aborted'));
  };
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  const limit = pLimit(DB_CONCURRENCY);
  try {
    const settled = await Promise.allSettled(
      apps.map((app) =>
        limit(async () => {
          if (batchController.signal.aborted) {
            return undefined;
          }
          try {
            return await backfillSingleLegacyAppDraft({
              app,
              upgradeCutoffAt,
              signal: batchController.signal
            });
          } catch (error) {
            triggerAbort(error);
            throw error;
          }
        })
      )
    );

    if (firstFatalError !== undefined) {
      throw firstFatalError;
    }
    signal?.throwIfAborted();

    const failures: LegacyAppDraftFailure[] = [];
    for (const entry of settled) {
      if (entry.status === 'rejected') {
        throw entry.reason;
      }
      if (entry.value) failures.push(entry.value);
    }

    return failures;
  } finally {
    signal?.removeEventListener('abort', onExternalAbort);
  }
};
