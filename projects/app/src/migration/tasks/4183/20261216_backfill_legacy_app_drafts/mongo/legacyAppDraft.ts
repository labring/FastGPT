import { createHash, randomUUID } from 'node:crypto';
import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppChatConfigType, AppResourcesType } from '@fastgpt/global/core/app/type';
import { Types } from '@fastgpt/service/common/mongo';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';

const LEGACY_APP_DRAFT_MIGRATION_ID = '20261216_backfill_legacy_app_drafts';
const TRANSIENT_LOCK_FIELD = '_legacyDraftMigrationLock';

/**
 * 仅允许工作流编辑器类应用参与历史草稿恢复。
 * 显式排除 folder / toolFolder / mcpToolSet / httpToolSet / httpPlugin / chatAgent 等类型
 * （mcpToolSet/httpToolSet 原地更新 app_versions.nodes 而不推进 time，必须排除）。
 */
export const RECOVERABLE_WORKFLOW_APP_TYPES = [
  AppTypeEnum.simple,
  AppTypeEnum.workflow,
  AppTypeEnum.workflowTool
] as const;

export type RecoverableWorkflowAppType = (typeof RECOVERABLE_WORKFLOW_APP_TYPES)[number];

const RECOVERABLE_APP_TYPE_SET: ReadonlySet<string> = new Set(RECOVERABLE_WORKFLOW_APP_TYPES);

export const isRecoverableAppType = (value: unknown): value is RecoverableWorkflowAppType =>
  typeof value === 'string' && RECOVERABLE_APP_TYPE_SET.has(value);

const CANDIDATE_APP_FILTER = {
  deleteTime: null,
  type: { $in: [...RECOVERABLE_WORKFLOW_APP_TYPES] },
  'modules.0': { $exists: true }
};

const APP_RECOVERY_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  type: 1,
  deleteTime: 1,
  updateTime: 1,
  modules: 1,
  edges: 1,
  chatConfig: 1,
  resourceRefs: 1
} as const;

const LATEST_VERSION_PROJECTION = {
  _id: 1,
  appId: 1,
  time: 1,
  nodes: 1,
  edges: 1,
  chatConfig: 1
} as const;

export type RawLegacyAppDocument = {
  _id: unknown;
  teamId?: unknown;
  tmbId?: unknown;
  type?: unknown;
  deleteTime?: unknown;
  updateTime?: unknown;
  modules?: unknown;
  edges?: unknown;
  chatConfig?: unknown;
  resourceRefs?: unknown;
};

export type RawLatestAppVersionDocument = {
  _id: unknown;
  appId?: unknown;
  time?: unknown;
  nodes?: unknown;
  edges?: unknown;
  chatConfig?: unknown;
};

export type CommitRecoveredDraftOutcome = 'done' | 'stale';

/** 仅接受真实的 24 位十六进制 ObjectId，规避 Types.ObjectId.isValid 放行任意 12 字节 ASCII 字符串的陷阱。 */
export const toObjectId = (value: unknown): Types.ObjectId | undefined => {
  if (value instanceof Types.ObjectId) return value;
  if (typeof value !== 'string') return undefined;
  const parsed = ObjectIdSchema.safeParse(value);
  return parsed.success ? new Types.ObjectId(parsed.data) : undefined;
};

/**
 * 为每个应用确定性派生唯一草稿版本 ObjectId（sha256(migrationId:appId) 前 12 字节）。
 * 保证跨重试、跨节点并发回填及精确计数具备主键级幂等去重能力。
 */
export const buildRecoveredDraftVersionId = (appId: string | Types.ObjectId): Types.ObjectId =>
  new Types.ObjectId(
    createHash('sha256')
      .update(`${LEGACY_APP_DRAFT_MIGRATION_ID}:${String(appId)}`)
      .digest()
      .subarray(0, 12)
  );

/** 从主库读取候选应用的固定 ObjectId 上界与初始总量，排除非 ObjectId 历史主键以免中断游标初始化。 */
export const readCandidateAppBounds = async (): Promise<{
  endId: string | null;
  total: number;
}> => {
  const lastApp = await MongoApp.collection.findOne(
    {
      ...CANDIDATE_APP_FILTER,
      _id: { $type: 'objectId' }
    },
    {
      projection: { _id: 1 },
      sort: { _id: -1 },
      readPreference: 'primary'
    }
  );
  const endId = lastApp ? String(lastApp._id) : null;
  const total = endId
    ? await MongoApp.collection.countDocuments(
        {
          ...CANDIDATE_APP_FILTER,
          _id: { $type: 'objectId', $lte: new Types.ObjectId(endId) }
        },
        { readPreference: 'primary' }
      )
    : 0;
  return { endId, total };
};

/** 在固定 ObjectId 上界内按 `_id` 升序单次从主库读取一批待恢复候选应用文档。 */
export const readCandidateAppBatch = async ({
  endId,
  lastId,
  limit
}: {
  endId: string;
  lastId: string | null;
  limit: number;
}): Promise<RawLegacyAppDocument[]> =>
  MongoApp.collection
    .find(
      {
        ...CANDIDATE_APP_FILTER,
        _id: {
          $type: 'objectId',
          $lte: new Types.ObjectId(endId),
          ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {})
        }
      },
      { projection: APP_RECOVERY_PROJECTION, readPreference: 'primary' }
    )
    .sort({ _id: 1 })
    .limit(limit)
    .toArray();

/** 按失败记录 ID 列表从主库重读仍满足候选条件的应用；已删除或不再符合条件的记录将自然从重试集合中清除。 */
export const readCandidateAppsByIds = async (appIds: string[]): Promise<RawLegacyAppDocument[]> => {
  const objectIds = appIds
    .map((id) => toObjectId(id))
    .filter((id): id is Types.ObjectId => id !== undefined);
  if (objectIds.length === 0) return [];

  return MongoApp.collection
    .find(
      {
        ...CANDIDATE_APP_FILTER,
        _id: { $in: objectIds }
      },
      { projection: APP_RECOVERY_PROJECTION, readPreference: 'primary' }
    )
    .sort({ _id: 1 })
    .toArray();
};

/** 从主库按 ID 重读单个候选应用，用于事务检测到源文档过期后的外层重算。 */
export const readCandidateAppById = async (
  appId: Types.ObjectId
): Promise<RawLegacyAppDocument | null> =>
  MongoApp.collection.findOne(
    {
      ...CANDIDATE_APP_FILTER,
      _id: appId
    },
    { projection: APP_RECOVERY_PROJECTION, readPreference: 'primary' }
  );

/** 从主库按 `{ time: -1, _id: -1 }` 读取指定应用的最新原始 BSON 版本文档。 */
export const readLatestAppVersion = async (
  appId: Types.ObjectId
): Promise<RawLatestAppVersionDocument | null> =>
  MongoAppVersion.collection.findOne<RawLatestAppVersionDocument>(
    { appId },
    {
      projection: LATEST_VERSION_PROJECTION,
      sort: { time: -1, _id: -1 },
      readPreference: 'primary'
    }
  );

/**
 * 按不可变 ObjectId 上界与非空 `modules` 条件分页扫描应用 `_id`（不依赖可变的 `deleteTime` 或 `type` 字段），
 * 利用 `app_versions._id` 主键索引精确统计已落库的确定性恢复草稿数量，确保应用在恢复后被软删也不会漏计。
 */
export const countRecoveredDraftVersionsInRange = async ({
  endId,
  batchSize,
  signal
}: {
  endId: string | null;
  batchSize: number;
  signal?: AbortSignal;
}): Promise<number> => {
  if (!endId) return 0;

  const endObjectId = new Types.ObjectId(endId);
  let lastObjectId: Types.ObjectId | undefined;
  let count = 0;

  while (true) {
    signal?.throwIfAborted();
    const docs = await MongoApp.collection
      .find(
        {
          _id: {
            $type: 'objectId',
            $lte: endObjectId,
            ...(lastObjectId ? { $gt: lastObjectId } : {})
          },
          'modules.0': { $exists: true }
        },
        { projection: { _id: 1 }, readPreference: 'primary' }
      )
      .sort({ _id: 1 })
      .limit(batchSize)
      .toArray();
    if (docs.length === 0) break;

    const recoveredIds = docs.map((doc) => buildRecoveredDraftVersionId(doc._id));
    count += await MongoAppVersion.collection.countDocuments(
      { _id: { $in: recoveredIds } },
      { readPreference: 'primary' }
    );

    lastObjectId = docs.at(-1)!._id;
    if (String(lastObjectId) === endId) break;
  }

  return count;
};

/**
 * 在 MongoDB 事务内持双文档（`apps._id` + 最新 `app_versions._id`）真实 WiredTiger 写锁，
 * 复核源文档与最新版本的完整快照未发生变化后，以确定性 `_id` 幂等插入一条未发布草稿版本：
 * - 通过同事务内 `$set` + `$unset` 瞬态锁字段建立写锁，提交后不改动任何业务字段也不残留锁字段；
 * - 任意并发写（删除、新版本保存、原地自动保存或模型替换）都会触发真实写冲突或快照失配，绝不写入孤儿或陈旧草稿；
 * - 主键冲突（11000）在确认文档已存在后视为 `already_recovered`，保证并发/重试幂等。
 */
export const commitRecoveredLegacyAppDraft = async ({
  appId,
  recoveredVersionId,
  upgradeCutoffAt,
  draftPayload,
  isSnapshotUnchanged,
  signal
}: {
  appId: Types.ObjectId;
  recoveredVersionId: Types.ObjectId;
  upgradeCutoffAt: Date;
  draftPayload: {
    tmbId: string;
    nodes: unknown[];
    edges: unknown[];
    chatConfig: AppChatConfigType;
    resources: AppResourcesType;
  };
  isSnapshotUnchanged: (
    lockedApp: RawLegacyAppDocument,
    lockedLatestVersion: RawLatestAppVersionDocument
  ) => boolean;
  signal?: AbortSignal;
}): Promise<CommitRecoveredDraftOutcome> => {
  try {
    return await runInTransaction(
      async (tx) => {
        signal?.throwIfAborted();
        const session = bridgeDbSessionToClientSession(tx, 'main');
        if (!session) {
          throw new Error('Expected active MongoDB ClientSession inside transaction');
        }

        // 1. 确定性主键已存在则说明本应用历史草稿已恢复，直接幂等退出。
        const existingRecovered = await MongoAppVersion.collection.findOne(
          { _id: recoveredVersionId },
          { session, projection: { _id: 1 } }
        );
        if (existingRecovered) return 'done';

        // 2. 通过瞬态锁字段在同事务内先写后删，获取 apps._id 真实 WiredTiger 写锁且提交后零业务字段改动。
        const lockToken = randomUUID();
        const lockedApp = await MongoApp.collection.findOneAndUpdate(
          {
            _id: appId,
            ...CANDIDATE_APP_FILTER
          },
          { $set: { [TRANSIENT_LOCK_FIELD]: lockToken } },
          {
            session,
            returnDocument: 'after',
            projection: APP_RECOVERY_PROJECTION
          }
        );
        if (!lockedApp) return 'done';

        await MongoApp.collection.updateOne(
          { _id: appId },
          { $unset: { [TRANSIENT_LOCK_FIELD]: '' } },
          { session }
        );

        // 3. 在事务内重读最新 version 并同样获取其文档写锁，确保与原地更新（如自动保存/模型替换）互斥。
        const currentLatestVersion =
          await MongoAppVersion.collection.findOne<RawLatestAppVersionDocument>(
            { appId },
            {
              session,
              projection: LATEST_VERSION_PROJECTION,
              sort: { time: -1, _id: -1 }
            }
          );
        if (!currentLatestVersion) return 'done';
        if (String(currentLatestVersion._id) === String(recoveredVersionId)) {
          return 'done';
        }
        if (
          !(currentLatestVersion.time instanceof Date) ||
          Number.isNaN(currentLatestVersion.time.getTime())
        ) {
          throw new Error('Latest app version is missing a valid timestamp');
        }
        if (currentLatestVersion.time.getTime() >= upgradeCutoffAt.getTime()) {
          return 'done';
        }

        const latestVersionId = toObjectId(currentLatestVersion._id);
        if (!latestVersionId) {
          throw new Error('Latest app version has invalid _id');
        }
        const lockedLatestVersion = await MongoAppVersion.collection.findOneAndUpdate(
          { _id: latestVersionId, appId },
          { $set: { [TRANSIENT_LOCK_FIELD]: lockToken } },
          {
            session,
            returnDocument: 'after',
            projection: LATEST_VERSION_PROJECTION
          }
        );
        if (!lockedLatestVersion) return 'stale';

        await MongoAppVersion.collection.updateOne(
          { _id: latestVersionId },
          { $unset: { [TRANSIENT_LOCK_FIELD]: '' } },
          { session }
        );

        // 4. 校验加锁后的源文档与最新版本均未偏离预读快照；变更则返回 stale 交由外层重算。
        if (
          !(lockedLatestVersion.time instanceof Date) ||
          Number.isNaN(lockedLatestVersion.time.getTime())
        ) {
          throw new Error('Latest app version is missing a valid timestamp');
        }
        if (lockedLatestVersion.time.getTime() >= upgradeCutoffAt.getTime()) {
          return 'done';
        }
        if (!isSnapshotUnchanged(lockedApp, lockedLatestVersion)) {
          return 'stale';
        }

        // 5. 钳位异常未来时间同时保证新草稿时间严格晚于最新历史版本，插入唯一未发布草稿。
        const appUpdateTimeMs =
          lockedApp.updateTime instanceof Date && !Number.isNaN(lockedApp.updateTime.getTime())
            ? lockedApp.updateTime.getTime()
            : 0;
        const draftTime = new Date(
          Math.max(Math.min(appUpdateTimeMs, Date.now()), lockedLatestVersion.time.getTime() + 1)
        );

        signal?.throwIfAborted();
        await MongoAppVersion.collection.insertOne(
          {
            _id: recoveredVersionId,
            tmbId: draftPayload.tmbId,
            appId,
            time: draftTime,
            nodes: draftPayload.nodes,
            edges: draftPayload.edges,
            chatConfig: draftPayload.chatConfig,
            isPublish: false,
            isAutoSave: false,
            resources: draftPayload.resources
          },
          { session }
        );
        return 'done';
      },
      { dialect: 'mongo' }
    );
  } catch (error) {
    if (isDbUniqueConflictError(error)) {
      const existing = await MongoAppVersion.collection.findOne(
        { _id: recoveredVersionId },
        { projection: { _id: 1 }, readPreference: 'primary' }
      );
      if (existing) return 'done';
    }
    throw error;
  }
};
