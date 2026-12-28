import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { getSharedMongoConnection } from '@fastgpt/dal/db/mongo/runtime';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import {
  SandboxArchiveInfoReadSchema,
  SandboxInstanceReadSchema
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { SystemMigrationStateRepoToken } from '@fastgpt/dal/db/repos/systemMigrationState/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ENTITY_ID_REGEX, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import {
  SANDBOX_PROVIDER,
  SandboxInstanceStatusEnum
} from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { parseTarZstStream } from '@fastgpt/service/common/file/tarZst';
import { getS3SandboxSource } from '@fastgpt/service/common/s3/sources/sandbox';
import { isFileNotFoundError } from '@fastgpt/service/common/s3/utils/assert';
import {
  archiveSandboxResource,
  parseRestorableSandboxArchive
} from '@fastgpt/service/core/ai/sandbox/application/archive';
import { withSandboxLease } from '@fastgpt/service/core/ai/sandbox/application/lease';
import { deleteSandboxResourceWithinLease } from '@fastgpt/service/core/ai/sandbox/application/resource';
import { extractSandboxErrorDiagnostic } from '@fastgpt/service/core/ai/sandbox/observability/diagnostic';
import {
  getRunningSandboxId,
  ISOLATED_SANDBOX_USER_ID_RE,
  resolveAppSandboxUserId,
  SANDBOX_CHANNEL_CHAT_SOURCES
} from '@fastgpt/service/core/ai/sandbox/utils/id';
import { Types } from 'mongoose';

const PRIMARY_READ = { readPreference: 'primary' } as const;
const CONFLICT_LEASE_WAIT_TIMEOUT_MS = 30_000;
const UNIQUE_CONFLICT_MSG =
  'Target isolated sandbox identity conflicted concurrently; retry required';
const MISSING_ARCHIVE_MSG = 'Sandbox archive object is missing in S3';
// 仅排除精确 24-hex 成员 ID（保留 `$` 锚点以免误跳 32-hex 外部 UID）与已隔离前缀（outlink:/channel:/app-apikey:）。
const LEGACY_EXCLUDE_RE = new RegExp(
  `^(?:${ENTITY_ID_REGEX.source.slice(1, -1)}$|${ISOLATED_SANDBOX_USER_ID_RE.source.slice(1)})`
);
const { app } = ChatSourceTypeEnum;
const { archived } = SandboxInstanceStatusEnum;
const { api, share, mcpPublish } = ChatSourceEnum;
const RAW_FIELDS = '_id,provider,sandboxId,sourceType,sourceId,userId,status,storage,operation';
const projectPrimary = (fields: string) => ({
  ...PRIMARY_READ,
  projection: Object.fromEntries(fields.split(',').map((k) => [k, 1]))
});
const FIND_OPTS = projectPrimary(RAW_FIELDS);
const RESOURCE_FIND_OPTS = projectPrimary(
  `${RAW_FIELDS},instanceId,lastActiveAt,createdAt,limit,teamId,image,versionId`
);

export type RawSandboxCandidateDoc = {
  _id: Types.ObjectId;
  provider?: string;
  sandboxId: string;
  sourceType: string;
  sourceId: string;
  userId: string;
  status: string;
  storage?: unknown;
  operation?: { id?: string; type?: string; phase?: string } | null;
};

const sandboxCol = () =>
  getSharedMongoConnection().connection.collection('agent_sandbox_instances_v3');
const chatCol = () => getSharedMongoConnection().connection.collection('chats');
const findSandboxById = (id: Types.ObjectId) =>
  sandboxCol().findOne<RawSandboxCandidateDoc>({ _id: id }, FIND_OPTS);
const findSandboxResourceBySandboxId = async (sandboxId: string) => {
  const filter = { provider: SANDBOX_PROVIDER, sandboxId };
  const doc = await sandboxCol().findOne(filter, RESOURCE_FIND_OPTS);
  return doc ? SandboxInstanceReadSchema.parse(doc) : null;
};
const isLegacyExternalUserId = (userId: string) =>
  Boolean(userId) && !isValidEntityId(userId) && !ISOLATED_SANDBOX_USER_ID_RE.test(userId);
const parsePositiveArchive = (storage: unknown) => {
  if (typeof storage !== 'object' || storage === null || !('archive' in storage)) return null;
  const parsed = SandboxArchiveInfoReadSchema.safeParse(storage.archive);
  const archive = parsed.success ? parseRestorableSandboxArchive(parsed.data) : null;
  return archive && archive.sizeBytes > 0 ? archive : null;
};
const mapMissingS3Error = (error: unknown): never => {
  if (error === CommonErrEnum.fileNotFound || isFileNotFoundError(error))
    throw new Error(MISSING_ARCHIVE_MSG);
  throw error;
};

/** 核验归档元数据、S3 对象真实存在与大小，并全流 O(1) 内存验证 `.tar.zst` 可解压性与条目完整性。 */
const assertRestorableArchiveObject = async (doc: RawSandboxCandidateDoc, signal: AbortSignal) => {
  const archive = parsePositiveArchive(doc.storage);
  if (!archive)
    throw new Error('Sandbox archive metadata is missing or has non-positive sizeBytes');
  const s3 = getS3SandboxSource();
  signal.throwIfAborted();
  const meta = await s3.getFileMetadata(archive.objectKey).catch(mapMissingS3Error);
  signal.throwIfAborted();
  if (!meta) throw new Error(MISSING_ARCHIVE_MSG);
  if (meta.contentLength !== archive.sizeBytes)
    throw new Error('Sandbox archive size in S3 is missing or does not match metadata');
  const stream = await s3
    .downloadArchiveStream({ key: archive.objectKey, sandboxId: doc.sandboxId, signal })
    .catch(mapMissingS3Error);
  try {
    await parseTarZstStream({
      stream,
      signal,
      maxEntries: Number.POSITIVE_INFINITY,
      onEntry: async () => undefined
    });
  } catch (error) {
    mapMissingS3Error(error);
  } finally {
    if (!stream.destroyed) stream.destroy();
  }
  return archive;
};

export const readLegacyExternalSandboxBatch = (params: { lastId: string | null; limit: number }) =>
  sandboxCol()
    .find<RawSandboxCandidateDoc>(
      {
        sourceType: app,
        userId: { $type: 'string', $ne: '', $not: LEGACY_EXCLUDE_RE },
        ...(params.lastId ? { _id: { $gt: new Types.ObjectId(params.lastId) } } : {})
      },
      FIND_OPTS
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(params.limit)
    .toArray();

export const readSandboxCandidatesByIds = async (ids: readonly string[]) => {
  const objectIds = ids.filter(isValidEntityId).map((id) => new Types.ObjectId(id));
  if (objectIds.length === 0) return new Map<string, RawSandboxCandidateDoc>();
  const docs = await sandboxCol()
    .find<RawSandboxCandidateDoc>({ _id: { $in: objectIds } }, FIND_OPTS)
    .toArray();
  return new Map(docs.map((doc) => [String(doc._id), doc]));
};

const resolveTargetIdentity = async (sourceId: string, legacyUserId: string) => {
  if (!isValidEntityId(sourceId)) return null;
  // 同 `(appId, outLinkUid)` 下：仅已知第三方渠道白名单归并 `__channel__`、带非空 `publishSource.id` 的 `api` 归并 `__api__`；
  // 未回填历史非白名单 source、跨平面混用或多 `share` 外链严格 fail-closed 保守跳过。
  const effType = { $ifNull: ['$publishSource.type', '$source'] };
  const effSource = { $ifNull: ['$source', '$publishSource.type'] };
  const isChannel = {
    $and: [{ $in: [effType, [...SANDBOX_CHANNEL_CHAT_SOURCES]] }, { $eq: [effSource, effType] }]
  };
  const psIdFold = {
    $cond: [
      {
        $and: [
          { $eq: ['$publishSource.type', api] },
          { $ne: [{ $ifNull: ['$publishSource.id', ''] }, ''] }
        ]
      },
      '__api__',
      '$publishSource.id'
    ]
  };
  const match = {
    appId: new Types.ObjectId(sourceId),
    outLinkUid: legacyUserId,
    $or: [{ sourceType: app }, { sourceType: { $exists: false } }]
  };
  const groupId = {
    psType: { $cond: [isChannel, '__channel__', '$publishSource.type'] },
    psId: { $cond: [isChannel, '__channel__', psIdFold] },
    source: { $cond: [isChannel, '__channel__', effSource] }
  };
  const groups = await chatCol()
    .aggregate<{ _id: { psType?: unknown; psId?: unknown; source?: unknown } }>(
      [{ $match: match }, { $group: { _id: groupId } }, { $limit: 3 }],
      PRIMARY_READ
    )
    .toArray();
  if (groups.length !== 1) return null;
  const { psType, psId, source } = groups[0]._id;
  if (typeof psType !== 'string' || !psType || source !== psType) return null;
  let newUserId: string | null = null;
  if (psType === '__channel__' && legacyUserId.trim()) {
    newUserId = resolveAppSandboxUserId({ type: 'channel', appId: sourceId, uid: legacyUserId });
  } else if (psType === api && psId === '__api__') {
    newUserId = resolveAppSandboxUserId({
      type: 'appApiKey',
      appId: sourceId,
      customUid: legacyUserId
    });
  } else if ((psType === share || psType === mcpPublish) && psId) {
    newUserId = resolveAppSandboxUserId({
      type: 'outlink',
      outLinkId: String(psId),
      ...(psType === share ? { uid: legacyUserId } : {})
    });
  }
  if (!newUserId) return null;
  return {
    newUserId,
    newSandboxId: getRunningSandboxId({ sourceType: app, sourceId, userId: newUserId })
  };
};

/** 迁移单条存量站外 App 沙盒：热态归档并校验 S3 `.tar.zst` 可恢复后，持短租约按 `_id` 围栏清冲突并在同短 Mongo 事务 CAS 改名。 */
export const migrateSingleLegacySandbox = async ({
  doc,
  signal,
  assertActive,
  beforeCommit,
  onRenameInTx
}: {
  doc: RawSandboxCandidateDoc;
  signal: AbortSignal;
  assertActive: () => Promise<void>;
  beforeCommit?: () => Promise<void>;
  onRenameInTx: (tx: DbSession) => Promise<void>;
}): Promise<'migrated' | 'skipped' | 'alreadyMigrated' | { failed: string }> => {
  if (doc.sourceType !== app || doc.operation?.type === 'delete') return 'skipped';
  if (!isLegacyExternalUserId(doc.userId)) return 'alreadyMigrated';
  const target = await resolveTargetIdentity(doc.sourceId, doc.userId);
  if (!target) return 'skipped';

  let current: RawSandboxCandidateDoc | null = doc;
  let archive: Awaited<ReturnType<typeof assertRestorableArchiveObject>>;
  let leaseLostError: unknown;
  const checkActive = async () => {
    signal.throwIfAborted();
    try {
      await assertActive();
    } catch (error) {
      leaseLostError = error;
      throw error;
    }
  };
  try {
    if (current.status !== archived || current.operation) {
      const resource = await findSandboxResourceBySandboxId(current.sandboxId);
      if (!resource) return 'skipped';
      if (resource.status !== archived || resource.operation) {
        const res = await archiveSandboxResource(resource);
        if (res.status !== 'success')
          return { failed: res.status === 'failed' ? res.error : res.reason };
      }
      current = await findSandboxById(doc._id);
      if (!current || current.operation?.type === 'delete') return 'skipped';
      if (!isLegacyExternalUserId(current.userId)) return 'alreadyMigrated';
      if (current.status !== archived || current.operation)
        return { failed: 'Sandbox is not archived after archival' };
    }
    archive = await assertRestorableArchiveObject(current, signal);

    const conflictFilter = {
      _id: { $ne: current._id },
      $or: [
        { provider: current.provider || SANDBOX_PROVIDER, sandboxId: target.newSandboxId },
        { sourceType: app, sourceId: current.sourceId, userId: target.newUserId }
      ]
    };
    const conflicts = await sandboxCol()
      .find<Pick<RawSandboxCandidateDoc, '_id' | 'sandboxId'>>(conflictFilter, {
        ...PRIMARY_READ,
        projection: { _id: 1, sandboxId: 1 }
      })
      .toArray();
    for (const conflict of conflicts) {
      await checkActive();
      const conflictId = String(conflict._id);
      const currentId = String(current._id);
      await withSandboxLease({
        sandboxId: conflict.sandboxId,
        label: `migrate-delete-conflict:${conflict.sandboxId}`,
        waitTimeoutMs: CONFLICT_LEASE_WAIT_TIMEOUT_MS,
        signal,
        fn: async (lease) => {
          await checkActive();
          const loaded = await findSandboxResourceBySandboxId(conflict.sandboxId);
          if (!loaded || String(loaded._id) !== conflictId || String(loaded._id) === currentId) {
            return;
          }
          await deleteSandboxResourceWithinLease({ current: loaded, lease });
        }
      });
    }
  } catch (error) {
    if (signal.aborted || leaseLostError !== undefined) throw leaseLostError ?? error;
    return { failed: extractSandboxErrorDiagnostic(error).message };
  }

  await beforeCommit?.();
  signal.throwIfAborted();
  try {
    const committed = await runInTransaction(
      async (tx) => {
        signal.throwIfAborted();
        const updated = await sandboxCol().updateOne(
          {
            _id: current._id,
            status: archived,
            operation: null,
            userId: current.userId,
            sandboxId: current.sandboxId,
            'storage.archive.objectKey': archive.objectKey,
            'storage.archive.format': 'tar.zst',
            'storage.archive.sizeBytes': archive.sizeBytes
          },
          { $set: { userId: target.newUserId, sandboxId: target.newSandboxId } },
          { session: unwrapMongoSession(tx, 'main') }
        );
        if (updated.matchedCount !== 1) return false;
        await onRenameInTx(tx);
        return true;
      },
      { dialect: 'mongo', repos: [SystemMigrationStateRepoToken] }
    );
    if (committed) return 'migrated';
  } catch (error) {
    if (isDbUniqueConflictError(error)) return { failed: UNIQUE_CONFLICT_MSG };
    throw error;
  }

  const latest = await findSandboxById(current._id);
  if (!latest || latest.operation?.type === 'delete') return 'skipped';
  return latest.userId === target.newUserId && latest.sandboxId === target.newSandboxId
    ? 'alreadyMigrated'
    : { failed: 'Sandbox state changed concurrently during migration' };
};
