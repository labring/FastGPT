import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { getSharedMongoConnection } from '@fastgpt/dal/db/mongo/runtime';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import {
  SANDBOX_PROVIDER,
  SandboxInstanceStatusEnum as SandboxStatus
} from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { archiveSandboxResource } from '@fastgpt/service/core/ai/sandbox/application/archive';
import { deleteSandboxResource } from '@fastgpt/service/core/ai/sandbox/application/resource';
import type { SystemMigrationContext } from '@/migration/registry';
import { Types } from 'mongoose';
import {
  formatMigrationFailureMessage,
  hasRestorableArchive,
  ISOLATED_SANDBOX_USER_PREFIX_RE,
  isLegacyExternalSandboxUserId,
  LEGACY_EXTERNAL_USER_ID_EXCLUDE_RE,
  resolveMigratedSandboxIdentity,
  resolveUniqueChatPublishOrigin,
  type ChatPrincipalGroup
} from './utils';

const SANDBOX_CANDIDATE_PROJECTION = {
  _id: 1,
  provider: 1,
  sandboxId: 1,
  sourceType: 1,
  sourceId: 1,
  userId: 1,
  status: 1,
  storage: 1,
  operation: 1
};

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

export type MigrationCounterDelta = { wasHot: boolean; replacedConflict: boolean };

export type SingleSandboxMigrationOutcome =
  | { outcome: 'migrated'; wasHot: boolean; replacedConflict: boolean }
  | { outcome: 'skipped' }
  | { outcome: 'alreadyMigrated' }
  | { outcome: 'failed'; message: string };

const fail = (message: string): SingleSandboxMigrationOutcome => ({ outcome: 'failed', message });
const sandboxCol = () =>
  getSharedMongoConnection().connection.collection('agent_sandbox_instances_v3');
const chatCol = () => getSharedMongoConnection().connection.collection('chats');

const ISOLATED_SANDBOX_FILTER = {
  sourceType: ChatSourceTypeEnum.app,
  userId: { $type: 'string', $regex: ISOLATED_SANDBOX_USER_PREFIX_RE }
};

/** 按稳定 `_id` 升序游标读取下一批候选存量站外 App 沙盒实例。 */
export const readLegacyExternalSandboxBatch = ({
  lastId,
  limit
}: {
  lastId: string | null;
  limit: number;
}): Promise<RawSandboxCandidateDoc[]> =>
  sandboxCol()
    .find<RawSandboxCandidateDoc>(
      {
        sourceType: ChatSourceTypeEnum.app,
        userId: { $type: 'string', $ne: '', $not: LEGACY_EXTERNAL_USER_ID_EXCLUDE_RE },
        ...(lastId ? { _id: { $gt: new Types.ObjectId(lastId) } } : {})
      },
      { projection: SANDBOX_CANDIDATE_PROJECTION }
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(limit)
    .toArray();

/** 按 ID 批量重读历史失败候选记录，供重试阶段优先处理。 */
export const readSandboxCandidatesByIds = async (
  ids: readonly string[]
): Promise<Map<string, RawSandboxCandidateDoc>> => {
  const objectIds = ids.filter(isValidEntityId).map((id) => new Types.ObjectId(id));
  if (objectIds.length === 0) return new Map();
  const docs = await sandboxCol()
    .find<RawSandboxCandidateDoc>(
      { _id: { $in: objectIds } },
      { projection: SANDBOX_CANDIDATE_PROJECTION }
    )
    .toArray();
  return new Map(docs.map((doc) => [String(doc._id), doc]));
};

/** 统计当前库内全部隔离命名空间下的 App 沙盒记录数（供 validation 进度上报）。 */
export const countIsolatedExternalSandboxes = (): Promise<number> =>
  sandboxCol().countDocuments(ISOLATED_SANDBOX_FILTER);

/** 按稳定 `_id` 升序游标分批读取隔离命名空间下的 App 沙盒记录，供持久化全量不变量校验。 */
export const readIsolatedExternalSandboxBatch = ({
  lastId,
  limit
}: {
  lastId: string | null;
  limit: number;
}): Promise<RawSandboxCandidateDoc[]> =>
  sandboxCol()
    .find<RawSandboxCandidateDoc>(
      {
        ...ISOLATED_SANDBOX_FILTER,
        ...(lastId ? { _id: { $gt: new Types.ObjectId(lastId) } } : {})
      },
      { projection: SANDBOX_CANDIDATE_PROJECTION }
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(limit)
    .toArray();

const readDistinctChatPrincipalGroups = async ({
  sourceId,
  outLinkUid
}: {
  sourceId: string;
  outLinkUid: string;
}): Promise<ChatPrincipalGroup[]> => {
  if (!isValidEntityId(sourceId)) return [];
  const rows = await chatCol()
    .aggregate<{ _id: { source?: unknown; psType?: unknown; psId?: unknown } }>([
      {
        $match: {
          appId: new Types.ObjectId(sourceId),
          outLinkUid,
          $or: [{ sourceType: ChatSourceTypeEnum.app }, { sourceType: { $exists: false } }]
        }
      },
      {
        $group: {
          _id: { source: '$source', psType: '$publishSource.type', psId: '$publishSource.id' }
        }
      },
      { $limit: 10 }
    ])
    .toArray();
  return rows.map(({ _id }) => ({
    source: typeof _id?.source === 'string' ? _id.source : null,
    psType: typeof _id?.psType === 'string' ? _id.psType : null,
    psId: _id?.psId ? String(_id.psId) : null
  }));
};

const readSandboxCandidateById = (id: string) =>
  sandboxCol().findOne<RawSandboxCandidateDoc>(
    { _id: new Types.ObjectId(id) },
    { projection: SANDBOX_CANDIDATE_PROJECTION }
  );

/** 查找目标隔离命名空间冲突记录（带 provider 前导键命中 `{ provider: 1, sandboxId: 1 }` 唯一索引）。 */
const findTargetSandboxConflicts = ({
  excludeId,
  provider,
  sourceId,
  newUserId,
  newSandboxId
}: {
  excludeId: string;
  provider: string;
  sourceId: string;
  newUserId: string;
  newSandboxId: string;
}) =>
  sandboxCol()
    .find<{ _id: Types.ObjectId; sandboxId: string }>(
      {
        _id: { $ne: new Types.ObjectId(excludeId) },
        $or: [
          { provider, sandboxId: newSandboxId },
          { sourceType: ChatSourceTypeEnum.app, sourceId, userId: newUserId }
        ]
      },
      { projection: { _id: 1, sandboxId: 1 } }
    )
    .toArray();

/**
 * 单条存量站外沙盒迁移状态机：
 * 1. 反推唯一隔离目标；不可解/deleting 保守跳过，在途过渡态记入失败。
 * 2. 事务外先确保旧记录处于可恢复 `archived` 态（热态逐条先归档并复读确认），绝不在旧归档成功前删新记录。
 * 3. 事务外若目标命名空间已有窗口期新建沙盒，调用 `deleteSandboxResource` 完整销毁。
 * 4. 在单一 MongoDB 短事务内原子提交旧记录 CAS 改名与累计计数断点。
 */
export const migrateSingleSandboxCandidate = async ({
  candidate,
  context,
  buildNextCheckpoint
}: {
  candidate: RawSandboxCandidateDoc;
  context: SystemMigrationContext;
  buildNextCheckpoint: (delta: MigrationCounterDelta) => Record<string, unknown>;
}): Promise<SingleSandboxMigrationOutcome> => {
  if (!isLegacyExternalSandboxUserId(candidate.userId)) {
    return { outcome: 'alreadyMigrated' };
  }

  const id = String(candidate._id);
  const origin = resolveUniqueChatPublishOrigin(
    await readDistinctChatPrincipalGroups({
      sourceId: candidate.sourceId,
      outLinkUid: candidate.userId
    })
  );
  if (!origin) return { outcome: 'skipped' };

  const apiKey =
    origin.type === ChatSourceEnum.api
      ? await injectRepo(OpenApiRepoToken).findById({ id: origin.id })
      : undefined;
  const target = resolveMigratedSandboxIdentity({
    sourceId: candidate.sourceId,
    legacyUserId: candidate.userId,
    origin,
    apiKey: apiKey ? { type: apiKey.type, tmbId: apiKey.tmbId } : null
  });
  if (!target) return { outcome: 'skipped' };

  // 先判 deleting（含带 operation.type='delete' 的删除中记录），再拦截其他在途过渡操作。
  if (candidate.status === SandboxStatus.deleting) return { outcome: 'skipped' };
  if (candidate.operation) {
    return fail(
      `Sandbox has an in-flight operation (${candidate.operation.type ?? candidate.status})`
    );
  }

  const wasHot =
    candidate.status === SandboxStatus.running || candidate.status === SandboxStatus.stopped;
  if (!wasHot && candidate.status !== SandboxStatus.archived) {
    return fail(`Sandbox is in transitional or unexpected status (${candidate.status})`);
  }

  // 第一步（事务外）：确保旧记录安全归档并具备可恢复 tar.zst 归档元数据。
  if (!wasHot) {
    if (!hasRestorableArchive(candidate.storage)) return { outcome: 'skipped' };
  } else {
    await context.assertActive();
    try {
      const dto = await injectRepo(SandboxInstanceRepoToken).findBySandboxId({
        sandboxId: candidate.sandboxId
      });
      if (!dto) return fail('Sandbox record no longer exists before archive');
      const res = await archiveSandboxResource(dto);
      if (res.status !== 'success') {
        return fail(res.status === 'failed' ? res.error : `Sandbox archive skipped: ${res.reason}`);
      }
    } catch (error) {
      return fail(formatMigrationFailureMessage(error, 'Failed to archive sandbox instance'));
    }

    const archivedDoc = await readSandboxCandidateById(id);
    if (
      archivedDoc?.status !== SandboxStatus.archived ||
      archivedDoc.operation ||
      !hasRestorableArchive(archivedDoc.storage)
    ) {
      return fail('Sandbox archive finished without a restorable archived record');
    }
  }

  // 第二步（事务外）：若目标命名空间已有窗口期新建沙盒，先完整销毁再迁入旧记录。
  const conflictQuery = {
    excludeId: id,
    provider: candidate.provider || SANDBOX_PROVIDER,
    sourceId: candidate.sourceId,
    newUserId: target.userId,
    newSandboxId: target.sandboxId
  };
  const conflicts = await findTargetSandboxConflicts(conflictQuery);
  const replacedConflict = conflicts.length > 0;
  if (replacedConflict) {
    for (const conflict of conflicts) {
      await context.assertActive();
      try {
        await deleteSandboxResource({ _id: String(conflict._id), sandboxId: conflict.sandboxId });
      } catch (error) {
        return fail(
          formatMigrationFailureMessage(
            error,
            `Failed to delete conflicting target sandbox (${conflict.sandboxId})`
          )
        );
      }
    }
    if ((await findTargetSandboxConflicts(conflictQuery)).length > 0) {
      return fail('Conflicting target sandbox still exists after deletion; retry migration');
    }
  }

  // 第三步（MongoDB 短事务）：原子提交旧记录改名与累计计数断点，防止重试丢失已提交计数。
  await context.assertActive();
  const nextCheckpoint = buildNextCheckpoint({ wasHot, replacedConflict });
  const updateOutcome = await (async (): Promise<'updated' | 'conflict' | 'missed'> => {
    try {
      return await runInTransaction(
        async (tx): Promise<'updated' | 'missed'> => {
          context.signal.throwIfAborted();
          const res = await sandboxCol().updateOne(
            {
              _id: new Types.ObjectId(id),
              status: SandboxStatus.archived,
              operation: null,
              userId: candidate.userId,
              sandboxId: candidate.sandboxId,
              'storage.archive.objectKey': { $type: 'string', $ne: '' },
              'storage.archive.format': 'tar.zst',
              'storage.archive.sizeBytes': { $type: 'number', $gte: 0 }
            },
            { $set: { userId: target.userId, sandboxId: target.sandboxId } },
            { session: unwrapMongoSession(tx) }
          );
          if (res.modifiedCount !== 1) return 'missed';
          await context.saveCheckpoint(nextCheckpoint, tx);
          return 'updated';
        },
        { dialect: 'mongo' }
      );
    } catch (error) {
      if (isDbUniqueConflictError(error)) return 'conflict';
      throw error;
    }
  })();
  if (updateOutcome === 'updated') {
    return { outcome: 'migrated', wasHot, replacedConflict };
  }
  if (updateOutcome === 'conflict') {
    return fail(
      'Target sandbox was recreated concurrently before identity update; retry migration'
    );
  }
  const refreshed = await readSandboxCandidateById(id);
  if (refreshed?.userId === target.userId && refreshed.sandboxId === target.sandboxId) {
    return { outcome: 'alreadyMigrated' };
  }
  return fail(
    refreshed?.operation
      ? `Sandbox state changed concurrently (${refreshed.operation.type ?? refreshed.status})`
      : 'Archived sandbox changed concurrently before identity update'
  );
};
