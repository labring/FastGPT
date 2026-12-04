/**
 * Sandbox 实例原子层。
 *
 * Repository 只负责 v3 记录查询和 `status + operation.id` CAS，以及只读查询 v2/迁移状态用于门禁与对账保护，不执行任何远端副作用。
 */
import type { DbSession } from '@fastgpt/dal/db/types';
import type { MongoDeleteResult } from '../../../../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../../../../common/mongo/sessionRun';
import { readFromSecondary } from '../../../../../common/mongo/utils';
import { sandboxStableStatusList } from '@fastgpt/global/core/ai/sandbox/constants';
import type {
  SandboxInstanceStatusType,
  SandboxOperationType,
  SandboxSourceType,
  SandboxStableStatusType
} from '@fastgpt/global/core/ai/sandbox/type';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { subDays, subMinutes } from 'date-fns';
import {
  SANDBOX_CREATE_UNCERTAIN_TIMEOUT_MS,
  SANDBOX_IN_FLIGHT_CREATE_PHASES,
  SANDBOX_STALE_OPERATION_TIMEOUT_MS,
  SandboxInstanceStatusEnum,
  SandboxOperationTypeEnum,
  expectedOperationByStatus,
  sandboxActiveStatusList,
  sandboxTransitionalStatusList
} from '../../constants';
import { randomUUID } from 'node:crypto';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { isSandboxSourceType } from '@fastgpt/global/common/chat/source';
import {
  sandboxMigrationId,
  systemMigrationStateCollectionName,
  SystemMigrationStatusEnum
} from '@fastgpt/global/migration/constants';
import { SANDBOX_WORKSPACE_VOLUME_NAME } from '@fastgpt/global/core/ai/sandbox/volume';
import { getLegacySandboxInstanceCollection, MongoSandboxInstance } from './schema';
import {
  SANDBOX_PROVIDER,
  type SandboxImageStoredForm,
  type SandboxInstanceSchemaType
} from '../../type';

const stableStatuses = new Set<SandboxInstanceStatusType>(sandboxStableStatusList);

export type SandboxResourceDoc = Pick<
  SandboxInstanceSchemaType,
  | 'provider'
  | 'instanceId'
  | 'sandboxId'
  | 'sourceType'
  | 'sourceId'
  | 'userId'
  | 'status'
  | 'lastActiveAt'
  | 'createdAt'
  | 'limit'
  | 'storage'
  | 'teamId'
  | 'image'
  | 'versionId'
  | 'operation'
> & {
  _id: unknown;
};

export type SandboxResourceRef = Partial<
  Pick<
    SandboxResourceDoc,
    | 'provider'
    | 'status'
    | 'lastActiveAt'
    | 'sourceType'
    | 'sourceId'
    | 'userId'
    | 'teamId'
    | 'instanceId'
    | 'image'
    | 'versionId'
    | 'storage'
    | 'operation'
  >
> & {
  sandboxId: string;
  _id?: unknown;
};

export type SandboxSourceParams = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId?: string;
};

export type SandboxUnsetField = 'instanceId' | 'storage.volumes' | 'storage.mountPath';

export type ClaimSandboxOperationParams = {
  resource: SandboxResourceRef;
  status: Exclude<SandboxInstanceStatusType, SandboxStableStatusType>;
  type: SandboxOperationType;
  phase?: string;
  set?: Record<string, unknown>;
  previousStatus?: SandboxStableStatusType;
  matchLastActiveAt?: boolean;
  matchInstanceIdentity?: boolean;
};

const getWorkspaceClaimName = (storage?: SandboxResourceRef['storage']) =>
  storage?.volumes?.find((volume) => volume.name === SANDBOX_WORKSPACE_VOLUME_NAME)?.claimName;

const buildWorkspaceClaimFilter = (claimName?: string) =>
  claimName
    ? {
        'storage.volumes': {
          $elemMatch: {
            name: SANDBOX_WORKSPACE_VOLUME_NAME,
            claimName
          }
        }
      }
    : {};

const buildRunningInstanceIdentityFilter = (resource: SandboxResourceRef) => ({
  ...(resource.instanceId
    ? { instanceId: resource.instanceId }
    : { instanceId: { $in: [null, ''] } }),
  ...buildWorkspaceClaimFilter(getWorkspaceClaimName(resource.storage))
});

const isMongoDuplicateKeyError = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === 11000;

const buildSandboxResourceRecordFilter = (resource: SandboxResourceRef) =>
  resource._id !== undefined
    ? { _id: resource._id }
    : { provider: resource.provider ?? SANDBOX_PROVIDER, sandboxId: resource.sandboxId };

const buildCurrentOperationFilter = (resource: SandboxResourceRef) => {
  const operationId = resource.operation?.id;
  return operationId ? { 'operation.id': operationId } : { operation: { $exists: false } };
};

const buildSandboxResourceSourceQuery = ({ sourceType, sourceId, userId }: SandboxSourceParams) => {
  if (isSandboxSourceType(sourceType)) {
    return { sourceType, sourceId, ...(userId ? { userId } : {}) };
  }
  if (sourceType === ChatSourceTypeEnum.chatAgentHelper) {
    throw new Error('ChatAgentHelper source does not support sandbox resources');
  }

  const exhaustiveCheck: never = sourceType;
  throw new Error(`Unsupported sandbox source type: ${exhaustiveCheck}`);
};

type SandboxStableFields = Pick<
  SandboxInstanceSchemaType,
  'teamId' | 'instanceId' | 'image' | 'versionId'
>;

const buildSandboxStableFieldsSet = (fields: SandboxStableFields) => ({
  ...(fields.teamId !== undefined ? { teamId: fields.teamId } : {}),
  ...(fields.instanceId !== undefined ? { instanceId: fields.instanceId } : {}),
  ...(fields.image !== undefined ? { image: fields.image } : {}),
  ...(fields.versionId !== undefined ? { versionId: fields.versionId } : {})
});

const hasMongoPathConflict = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

/**
 * 规整 `$set` / `$unset`，避免祖先或子孙路径同时出现在两处触发 Mongo 路径冲突。
 */
const buildSandboxUnsetFields = ({
  set,
  unset
}: {
  set?: Record<string, unknown>;
  unset?: readonly string[];
}): Record<string, ''> => {
  if (!unset?.length) return {};
  const setKeys = set ? Object.keys(set) : [];

  const unsetDoc: Record<string, ''> = {};
  for (const field of unset) {
    if (setKeys.some((setKey) => hasMongoPathConflict(field, setKey))) continue;
    unsetDoc[field] = '';
  }
  return unsetDoc;
};

const assertOperationMatchesStatus = (
  status: Exclude<SandboxInstanceStatusType, SandboxStableStatusType>,
  type: SandboxOperationType
) => {
  if (expectedOperationByStatus[status] !== type) {
    throw new Error(`Status ${status} requires ${expectedOperationByStatus[status]} operation`);
  }
};

/** 原子抢占一条记录进入过渡态，并为本轮操作生成唯一 fencing token。 */
export async function claimSandboxOperation(params: ClaimSandboxOperationParams) {
  const {
    resource,
    status,
    type,
    phase,
    set,
    previousStatus,
    matchLastActiveAt = false,
    matchInstanceIdentity = false
  } = params;
  assertOperationMatchesStatus(status, type);
  const now = new Date();
  const operationId = randomUUID();
  const derivedPreviousStatus =
    previousStatus ??
    (resource.status && stableStatuses.has(resource.status)
      ? (resource.status as SandboxStableStatusType)
      : resource.operation?.previousStatus);
  const nextPhase =
    phase ??
    (resource.status === status && resource.operation?.type === type
      ? resource.operation.phase
      : 'claimed');

  return MongoSandboxInstance.findOneAndUpdate(
    {
      ...buildSandboxResourceRecordFilter(resource),
      ...(resource.status ? { status: resource.status } : {}),
      ...buildCurrentOperationFilter(resource),
      ...(matchLastActiveAt && resource.lastActiveAt
        ? { lastActiveAt: resource.lastActiveAt }
        : {}),
      ...(matchInstanceIdentity && resource.status === SandboxInstanceStatusEnum.running
        ? buildRunningInstanceIdentityFilter(resource)
        : {})
    },
    {
      $set: {
        ...(set ?? {}),
        status,
        operation: {
          id: operationId,
          type,
          phase: nextPhase,
          ...(derivedPreviousStatus ? { previousStatus: derivedPreviousStatus } : {}),
          startedAt: now,
          heartbeatAt: now
        }
      }
    },
    { new: true }
  ).lean<SandboxResourceDoc | null>();
}

/** 按 operation token 持久化一个幂等阶段，旧执行者无法推进新 operation；支持通过可选 `tx` 加入事务。 */
export async function advanceSandboxOperation(params: {
  resource: SandboxResourceRef;
  operationId: string;
  status: Exclude<SandboxInstanceStatusType, SandboxStableStatusType>;
  phase: string;
  set?: Record<string, unknown>;
  tx?: DbSession;
}) {
  const session = bridgeDbSessionToClientSession(params.tx, 'main');
  return MongoSandboxInstance.findOneAndUpdate(
    {
      ...buildSandboxResourceRecordFilter(params.resource),
      status: params.status,
      'operation.id': params.operationId
    },
    {
      $set: {
        ...(params.set ?? {}),
        'operation.phase': params.phase,
        'operation.heartbeatAt': new Date()
      },
      $unset: {
        'operation.failedAt': '',
        'operation.retryAfter': '',
        'operation.error': ''
      }
    },
    { new: true, ...(session ? { session } : {}) }
  ).lean<SandboxResourceDoc | null>();
}

/** 在持有有效租约执行长耗时步骤期间刷新 operation 心跳，防止正常长任务超过孤儿接管阈值。 */
export async function touchSandboxOperationHeartbeat(params: {
  resource: SandboxResourceRef;
  operationId: string;
  status: Exclude<SandboxInstanceStatusType, SandboxStableStatusType>;
}) {
  return MongoSandboxInstance.updateOne(
    {
      ...buildSandboxResourceRecordFilter(params.resource),
      status: params.status,
      'operation.id': params.operationId
    },
    {
      $set: {
        'operation.heartbeatAt': new Date()
      }
    }
  );
}

/** 保留过渡态并记录错误，供同一操作重试或 stale recovery 接管。 */
export async function markSandboxOperationFailed(params: {
  resource: SandboxResourceRef;
  operationId: string;
  status: Exclude<SandboxInstanceStatusType, SandboxStableStatusType>;
  error: string;
  retryAfter: Date;
}) {
  return MongoSandboxInstance.updateOne(
    {
      ...buildSandboxResourceRecordFilter(params.resource),
      status: params.status,
      'operation.id': params.operationId
    },
    {
      $set: {
        'operation.failedAt': new Date(),
        'operation.error': params.error,
        'operation.retryAfter': params.retryAfter,
        'operation.heartbeatAt': new Date()
      }
    }
  );
}

/** 按 operation token 提交稳定态并清除临时 operation。 */
export async function completeSandboxOperation(params: {
  resource: SandboxResourceRef;
  operationId: string;
  fromStatus: Exclude<SandboxInstanceStatusType, SandboxStableStatusType>;
  status: SandboxStableStatusType;
  set?: Record<string, unknown>;
  unset?: readonly SandboxUnsetField[];
  touchActive?: boolean;
}) {
  const extraUnset = buildSandboxUnsetFields({ set: params.set, unset: params.unset });

  return MongoSandboxInstance.findOneAndUpdate(
    {
      ...buildSandboxResourceRecordFilter(params.resource),
      status: params.fromStatus,
      'operation.id': params.operationId
    },
    {
      $set: {
        status: params.status,
        ...(params.touchActive ? { lastActiveAt: new Date() } : {}),
        ...(params.set ?? {})
      },
      $unset: {
        ...extraUnset,
        operation: ''
      }
    },
    { new: true }
  ).lean<SandboxResourceDoc | null>();
}

/** 仅在当前 operation 仍持有 token 时删除记录（默认 deleting，也支持撤回尚未产生副作用的 provisioning 占位）；支持通过可选 `tx` 加入事务。 */
export async function deleteClaimedSandboxRecord(params: {
  resource: SandboxResourceRef;
  operationId: string;
  status?: Exclude<SandboxInstanceStatusType, SandboxStableStatusType>;
  tx?: DbSession;
}): Promise<MongoDeleteResult> {
  const session = bridgeDbSessionToClientSession(params.tx, 'main');
  return MongoSandboxInstance.deleteOne(
    {
      ...buildSandboxResourceRecordFilter(params.resource),
      status: params.status ?? SandboxInstanceStatusEnum.deleting,
      'operation.id': params.operationId
    },
    session ? { session } : undefined
  );
}

/** 创建带团队归属的首次 provisioning 占位；唯一键冲突时返回已经存在的逻辑记录。 */
export async function createSandboxProvisioningInstance(
  params: {
    sandboxId: string;
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    userId: string;
    teamId: string;
    storage?: SandboxInstanceSchemaType['storage'];
    limit?: Partial<NonNullable<SandboxInstanceSchemaType['limit']>>;
  } & SandboxStableFields
) {
  const now = new Date();
  const operationId = randomUUID();

  try {
    const created = await MongoSandboxInstance.create({
      provider: SANDBOX_PROVIDER,
      sandboxId: params.sandboxId,
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      userId: params.userId,
      status: SandboxInstanceStatusEnum.provisioning,
      lastActiveAt: now,
      createdAt: now,
      storage: params.storage,
      limit: params.limit,
      ...buildSandboxStableFieldsSet(params),
      operation: {
        id: operationId,
        type: SandboxOperationTypeEnum.provision,
        phase: 'claimed',
        startedAt: now,
        heartbeatAt: now
      }
    });
    return { instance: created.toObject() as SandboxResourceDoc, created: true };
  } catch (error) {
    if (!isMongoDuplicateKeyError(error)) throw error;
    const existing = await findSandboxInstanceBySource({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      userId: params.userId
    });
    return { instance: existing, created: false };
  }
}

/**
 * 仅刷新已经发布的 running 记录；不存在或处于过渡态时绝不 upsert。
 *
 * OpenSandbox 可传入预期 workspace claimName 做 CAS，防止 lease 外构造的旧 client 在 restore
 * 提交新 generation 后继续命中快路径。storage 只能由 lifecycle checkpoint 写入，touch 不回写。
 */
export async function touchRunningSandboxInstance(params: {
  sandboxId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId: string;
  expectedWorkspaceClaimName?: string;
}) {
  return MongoSandboxInstance.findOneAndUpdate(
    {
      provider: SANDBOX_PROVIDER,
      sandboxId: params.sandboxId,
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      userId: params.userId,
      status: SandboxInstanceStatusEnum.running,
      operation: { $exists: false },
      ...buildWorkspaceClaimFilter(params.expectedWorkspaceClaimName)
    },
    {
      $set: {
        lastActiveAt: new Date()
      }
    },
    { new: true }
  ).lean<SandboxResourceDoc | null>();
}

/** 查询可被 stop cron 抢占的 running 记录。 */
export async function findInactiveRunningSandboxResources(inactiveBefore: Date) {
  return MongoSandboxInstance.find({
    status: SandboxInstanceStatusEnum.running,
    lastActiveAt: { $lt: inactiveBefore },
    operation: { $exists: false }
  }).lean<SandboxResourceDoc[]>();
}

type SandboxArchiveCandidateStatus =
  | typeof SandboxInstanceStatusEnum.stopped
  | typeof SandboxInstanceStatusEnum.running;

export type SandboxArchiveCandidateSnapshot = {
  _id: unknown;
  sandboxId: string;
  status: SandboxArchiveCandidateStatus;
  lastActiveAt: Date;
};

function buildSandboxArchiveCandidateFilter(params: {
  statuses: readonly SandboxArchiveCandidateStatus[];
  inactiveBefore?: Date;
  activeAtOrBefore?: Date;
}): Record<string, unknown> {
  const lastActiveAt = {
    ...(params.inactiveBefore ? { $lt: params.inactiveBefore } : {}),
    ...(params.activeAtOrBefore ? { $lte: params.activeAtOrBefore } : {})
  };
  return {
    status: params.statuses.length === 1 ? params.statuses[0] : { $in: [...params.statuses] },
    ...(Object.keys(lastActiveAt).length > 0 ? { lastActiveAt } : {}),
    operation: { $exists: false }
  };
}

/** 统计符合归档筛选条件的候选总数（与 keyset 扫盘共享同一过滤口径，命中 `{ status, lastActiveAt }` 索引）。 */
export async function countSandboxArchiveCandidates(params: {
  statuses: readonly SandboxArchiveCandidateStatus[];
  inactiveBefore?: Date;
  activeAtOrBefore?: Date;
}): Promise<number> {
  return MongoSandboxInstance.countDocuments(buildSandboxArchiveCandidateFilter(params));
}

/**
 * 按 `(lastActiveAt, _id)` 升序无状态 keyset 分批查询归档候选的轻量快照（最久未活跃优先），
 * 仅投影 `{ _id, sandboxId, status, lastActiveAt }`；供定时闲置归档与管理员批量归档共用，
 * 避免长 Mongo 游标 10 分钟空闲超时与大字段拉取。
 */
export async function findSandboxArchiveCandidates(params: {
  statuses: readonly SandboxArchiveCandidateStatus[];
  inactiveBefore?: Date;
  activeAtOrBefore?: Date;
  after?: { lastActiveAt: Date; _id: unknown };
  limit: number;
}): Promise<SandboxArchiveCandidateSnapshot[]> {
  const baseFilter = buildSandboxArchiveCandidateFilter(params);
  const filter = params.after
    ? {
        $and: [
          baseFilter,
          {
            $or: [
              { lastActiveAt: { $gt: params.after.lastActiveAt } },
              { lastActiveAt: params.after.lastActiveAt, _id: { $gt: params.after._id } }
            ]
          }
        ]
      }
    : baseFilter;

  return MongoSandboxInstance.find(filter, {
    _id: 1,
    sandboxId: 1,
    status: 1,
    lastActiveAt: 1
  })
    .sort({ lastActiveAt: 1, _id: 1 })
    .limit(params.limit)
    .allowDiskUse(true)
    .lean<SandboxArchiveCandidateSnapshot[]>();
}

/** 查询超过隔离窗口、可由恢复任务接管的过渡态记录。 */
export async function findStaleSandboxOperations(params: {
  statuses: Exclude<SandboxInstanceStatusType, SandboxStableStatusType>[];
  heartbeatBefore: Date;
  /** 已进入幂等回滚的阶段可以每轮重试；调用方仍须取得租约并重新读取记录。 */
  retryPhases?: readonly string[];
  now?: Date;
}) {
  const heartbeatFilter = { 'operation.heartbeatAt': { $lte: params.heartbeatBefore } };
  return MongoSandboxInstance.find({
    status: { $in: params.statuses },
    $or: [
      { ...heartbeatFilter, 'operation.retryAfter': { $exists: false } },
      { 'operation.retryAfter': { $lte: params.now ?? new Date() } },
      ...(params.retryPhases?.length
        ? [
            {
              'operation.phase': { $in: params.retryPhases },
              'operation.retryAfter': { $exists: false }
            }
          ]
        : [])
    ]
  }).lean<SandboxResourceDoc[]>();
}

export async function findSandboxResourcesBySource(params: SandboxSourceParams) {
  return MongoSandboxInstance.find(buildSandboxResourceSourceQuery(params)).lean<
    SandboxResourceDoc[]
  >();
}

export async function findSandboxInstanceBySandboxId(params: {
  sandboxId: string;
  status?: SandboxInstanceStatusType;
}) {
  return MongoSandboxInstance.findOne({
    provider: SANDBOX_PROVIDER,
    sandboxId: params.sandboxId,
    ...(params.status ? { status: params.status } : {})
  }).lean<SandboxResourceDoc | null>();
}

export async function findSandboxInstanceBySandboxIdAndSource(params: {
  sandboxId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  status?: SandboxInstanceStatusType;
}) {
  return MongoSandboxInstance.findOne({
    provider: SANDBOX_PROVIDER,
    sandboxId: params.sandboxId,
    sourceType: params.sourceType,
    sourceId: params.sourceId,
    ...(params.status ? { status: params.status } : {})
  }).lean<SandboxResourceDoc | null>();
}

export async function existsSandboxInstanceBySandboxId(params: { sandboxId: string }) {
  return Boolean(
    await MongoSandboxInstance.exists({
      provider: SANDBOX_PROVIDER,
      sandboxId: params.sandboxId
    })
  );
}

export async function findSandboxInstanceBySource(params: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId: string;
  status?: SandboxInstanceStatusType;
}) {
  return MongoSandboxInstance.findOne({
    sourceType: params.sourceType,
    sourceId: params.sourceId,
    userId: params.userId,
    ...(params.status ? { status: params.status } : {})
  }).lean<SandboxResourceDoc | null>();
}

/**
 * 统计计入 Quota 的活跃实例；不传 teamId 时统计系统总量。
 *
 * `v3` 集合仅包含 opensandbox 实例（忽略 sourceType；未迁移的 4.17.x `v2` 记录不占新池配额），
 * 计数包含 provisioning/restoring 等过渡态，因此不能按 operation 是否存在过滤。
 * 缺失 teamId 的历史记录不计入任何团队，但仍计入系统总量。
 */
export async function countActiveSandboxInstances(params: { teamId?: string } = {}) {
  return MongoSandboxInstance.countDocuments({
    status: { $in: [...sandboxActiveStatusList] },
    ...(params.teamId ? { teamId: params.teamId } : {})
  });
}

/** 只为历史缺失 teamId 的记录补齐归属；已有 teamId 的记录绝不覆写。 */
export async function backfillSandboxInstanceTeamId(params: { sandboxId: string; teamId: string }) {
  return MongoSandboxInstance.updateOne(
    {
      provider: SANDBOX_PROVIDER,
      sandboxId: params.sandboxId,
      $or: [{ teamId: { $exists: false } }, { teamId: null }]
    },
    { $set: { teamId: params.teamId } }
  );
}

/** 批量按逻辑 `sandboxId` 查询 v3 记录，供孤儿容器反向对账 GC 使用。 */
export async function findSandboxInstancesBySandboxIds(sandboxIds: string[]) {
  if (sandboxIds.length === 0) return [];
  return MongoSandboxInstance.find({
    provider: SANDBOX_PROVIDER,
    sandboxId: { $in: sandboxIds }
  }).lean<SandboxResourceDoc[]>();
}

/** 批量按逻辑 `sandboxId` 只读查询 v2 遗留记录，仅用于孤儿容器反向对账保护未迁移实例。 */
export async function findLegacySandboxInstancesBySandboxIds(
  sandboxIds: string[]
): Promise<SandboxResourceDoc[]> {
  if (sandboxIds.length === 0) return [];
  return getLegacySandboxInstanceCollection()
    .find<SandboxResourceDoc>({ sandboxId: { $in: sandboxIds } })
    .toArray();
}

/** 按逻辑 `sandboxId` 只读查询单条 v2 遗留记录，仅用于孤儿容器反向对账锁内复核。 */
export async function findLegacySandboxInstanceBySandboxId(params: {
  sandboxId: string;
}): Promise<SandboxResourceDoc | null> {
  return (
    (await getLegacySandboxInstanceCollection().findOne<SandboxResourceDoc>({
      sandboxId: params.sandboxId
    })) ?? null
  );
}

/**
 * 判断 source 是否仍在 v2 中持有尚未迁移完成的遗留实例。
 *
 * - 若 v2 无匹配且非 `deleting` 的记录，直接放行；
 * - 若 v2 存在非 `deleting` 记录且 `20261117_migrate_sandbox_to_opensandbox` 尚未成功完成，
 *   返回 `true` 以触发 409 门禁阻断，避免在 v3 误建空白同名沙盒导致数据割裂；
 * - 一旦迁移任务已 `succeeded`（即便尚未执行 Step 8 清理 v2），若用户随后主动删除了 v3 记录，再次创建应放行。
 */
export async function hasPendingLegacySandboxInstance(params: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId?: string;
}): Promise<boolean> {
  const legacyDoc = await getLegacySandboxInstanceCollection().findOne(
    {
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      ...(params.userId !== undefined ? { userId: params.userId } : {}),
      status: { $ne: SandboxInstanceStatusEnum.deleting }
    },
    { projection: { _id: 1 } }
  );
  if (!legacyDoc) return false;

  const migrationSucceeded = await MongoSandboxInstance.db
    .collection<{
      _id: string;
      status: SystemMigrationStatusEnum;
    }>(systemMigrationStateCollectionName)
    .findOne(
      {
        _id: sandboxMigrationId,
        status: SystemMigrationStatusEnum.succeeded
      },
      { projection: { _id: 1 } }
    );
  return !migrationSucceeded;
}

type VolumeClaimRow = { storage?: { volumes?: Array<{ claimName?: string }> } | null };

/** 查询给定持久卷名中仍被 v3 或只读 v2 实例记录引用的集合，供孤儿持久卷反向对账 GC 保护未迁移 PVC。 */
export async function findExistingSandboxVolumeClaimNames(
  claimNames: string[]
): Promise<Set<string>> {
  if (claimNames.length === 0) return new Set();
  const targetSet = new Set(claimNames);
  const filter = { 'storage.volumes.claimName': { $in: claimNames } };
  const projection = { 'storage.volumes.claimName': 1 };

  const [v3Rows, v2Rows] = await Promise.all([
    MongoSandboxInstance.find(filter, projection).lean<VolumeClaimRow[]>(),
    getLegacySandboxInstanceCollection().find(filter, { projection }).toArray() as Promise<
      VolumeClaimRow[]
    >
  ]);

  const matched = new Set<string>();
  for (const row of [...v3Rows, ...v2Rows]) {
    for (const volume of row.storage?.volumes ?? []) {
      if (volume.claimName && targetSet.has(volume.claimName)) {
        matched.add(volume.claimName);
      }
    }
  }
  return matched;
}

/** 在 running 稳定态更新业务归属或稳定字段，不允许唤醒或污染过渡态。 */
export async function updateSandboxInstanceRecordBySandboxId(
  params: {
    sandboxId: string;
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    userId: string;
    touchActive?: boolean;
  } & SandboxStableFields
): Promise<SandboxResourceDoc | null> {
  return MongoSandboxInstance.findOneAndUpdate(
    {
      provider: SANDBOX_PROVIDER,
      sandboxId: params.sandboxId,
      status: SandboxInstanceStatusEnum.running,
      operation: { $exists: false }
    },
    {
      $set: {
        sourceType: params.sourceType,
        sourceId: params.sourceId,
        userId: params.userId,
        ...buildSandboxStableFieldsSet(params),
        ...(params.touchActive ? { lastActiveAt: new Date() } : {})
      }
    },
    { new: true }
  ).lean<SandboxResourceDoc | null>();
}

export async function findSkillRelatedSandboxResources(skillIds: string[]) {
  return MongoSandboxInstance.find({
    sourceType: ChatSourceTypeEnum.skillEdit,
    sourceId: { $in: skillIds }
  }).lean<SandboxResourceDoc[]>();
}

/**
 * 构造运维视图的「异常/卡死过渡态」统一聚合判断表达式（需与 `status ∈ sandboxTransitionalStatusList` 组合），
 * 确保总览 `errorCount` 与列表 `onlyError` 共享单一事实源。
 */
function buildSandboxOpsErrorExpr(now: Date): Record<string, unknown> {
  const defaultStaleBefore = new Date(now.getTime() - SANDBOX_STALE_OPERATION_TIMEOUT_MS);
  const createStaleBefore = new Date(now.getTime() - SANDBOX_CREATE_UNCERTAIN_TIMEOUT_MS);
  const isInFlightCreateExpr = {
    $or: SANDBOX_IN_FLIGHT_CREATE_PHASES.map((item) => ({
      $and: [
        { $eq: ['$status', item.status] },
        { $eq: ['$operation.phase', item.phase] },
        ...(item.previousStatus
          ? [{ $eq: ['$operation.previousStatus', item.previousStatus] }]
          : [])
      ]
    }))
  };
  const noRetryAfterExpr = { $in: [{ $type: '$operation.retryAfter' }, ['missing', 'null']] };
  const heartbeatAtIsDateExpr = { $eq: [{ $type: '$operation.heartbeatAt' }, 'date'] };

  return {
    $or: [
      { $ne: [{ $ifNull: ['$operation.error', ''] }, ''] },
      {
        $and: [
          { $ne: [{ $type: '$operation.failedAt' }, 'missing'] },
          { $ne: [{ $type: '$operation.failedAt' }, 'null'] }
        ]
      },
      {
        $and: [
          { $eq: [{ $type: '$operation.retryAfter' }, 'date'] },
          { $lte: ['$operation.retryAfter', now] }
        ]
      },
      {
        $and: [
          noRetryAfterExpr,
          heartbeatAtIsDateExpr,
          { $lte: ['$operation.heartbeatAt', createStaleBefore] }
        ]
      },
      {
        $and: [
          noRetryAfterExpr,
          heartbeatAtIsDateExpr,
          { $lte: ['$operation.heartbeatAt', defaultStaleBefore] },
          { $not: [isInFlightCreateExpr] }
        ]
      }
    ]
  };
}

export type SandboxOpsOverviewStats = {
  total: number;
  activeCount: number;
  running: number;
  stopped: number;
  archived: number;
  transitional: number;
  errorCount: number;
  totalArchiveSizeBytes: number;
  warmVolumeCount: number;
  pendingSuspendCount: number;
  pendingArchiveCount: number;
  outdatedImageCount: number;
  teamsAtLimitCount: number;
  topTeams: Array<{
    teamId: string;
    activeCount: number;
    totalCount: number;
  }>;
};

type OverviewGlobalSummaryRow = Omit<SandboxOpsOverviewStats, 'teamsAtLimitCount' | 'topTeams'>;

type TeamAggregateRow = {
  _id: string;
  activeCount: number;
  totalCount: number;
};

/**
 * 构造判断 Mongo `$image` 是否等价于目标镜像的单一 `$expr` 表达式（兼容标准字符串与 4.18.0 早期 `{ repository, tag? }` 对象），
 * 由总览聚合 `outdatedImageCount` 与列表 `onlyOutdatedImage` 共同消费。
 */
function buildSandboxImageMatchExpr(
  imageForms: readonly SandboxImageStoredForm[]
): Record<string, unknown> {
  return {
    $or: imageForms.map((form) =>
      typeof form === 'string'
        ? { $eq: ['$image', form] }
        : {
            $and: [
              { $eq: [{ $type: '$image' }, 'object'] },
              { $eq: ['$image.repository', form.repository] },
              { $eq: [{ $ifNull: ['$image.tag', ''] }, form.tag ?? ''] }
            ]
          }
    )
  };
}

/**
 * 聚合 Agent 沙盒运维总览统计（纯 Mongo v3 只读从库聚合，不穿透容器或 volume-manager）。
 * 合并为 1 次全量 `$group`（状态、存储、积压、异常、旧镜像）+ 1 次按团队聚合，避免多次全表扫描。
 */
export async function getSandboxOpsOverviewStats(params: {
  now: Date;
  suspendMinutes: number;
  archiveInactiveDays: number;
  currentImageForms?: readonly SandboxImageStoredForm[];
  maxPerTeam: number | null;
  topTeamsLimit?: number;
}): Promise<SandboxOpsOverviewStats> {
  const { now, suspendMinutes, archiveInactiveDays, currentImageForms, maxPerTeam } = params;
  const topTeamsLimit = params.topTeamsLimit ?? 10;
  const suspendBefore = subMinutes(now, suspendMinutes);
  const archiveBefore = subDays(now, archiveInactiveDays);
  const isErrorExpr = {
    $and: [{ $in: ['$status', [...sandboxTransitionalStatusList]] }, buildSandboxOpsErrorExpr(now)]
  };

  const outdatedImageAccumulator =
    currentImageForms && currentImageForms.length > 0
      ? {
          $sum: {
            $cond: [
              {
                $and: [
                  {
                    $in: [
                      '$status',
                      [SandboxInstanceStatusEnum.running, SandboxInstanceStatusEnum.stopped]
                    ]
                  },
                  { $not: [buildSandboxImageMatchExpr(currentImageForms)] }
                ]
              },
              1,
              0
            ]
          }
        }
      : { $sum: 0 };

  const teamBasePipeline = [
    {
      $match: {
        // `$gt: ''` 依赖 BSON 类型边界仅匹配非空字符串，可命中 `{ teamId: 1, status: 1 }` 覆盖索引范围扫描。
        teamId: { $gt: '' }
      }
    },
    {
      $group: {
        _id: '$teamId',
        totalCount: { $sum: 1 },
        activeCount: {
          $sum: {
            $cond: [{ $in: ['$status', [...sandboxActiveStatusList]] }, 1, 0]
          }
        }
      }
    },
    { $match: { activeCount: { $gt: 0 } } },
    { $sort: { activeCount: -1 as const, totalCount: -1 as const, _id: 1 as const } }
  ];

  const [globalRows, teamResult] = await Promise.all([
    MongoSandboxInstance.aggregate<OverviewGlobalSummaryRow>(
      [
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            activeCount: {
              $sum: { $cond: [{ $in: ['$status', [...sandboxActiveStatusList]] }, 1, 0] }
            },
            running: {
              $sum: { $cond: [{ $eq: ['$status', SandboxInstanceStatusEnum.running] }, 1, 0] }
            },
            stopped: {
              $sum: { $cond: [{ $eq: ['$status', SandboxInstanceStatusEnum.stopped] }, 1, 0] }
            },
            archived: {
              $sum: { $cond: [{ $eq: ['$status', SandboxInstanceStatusEnum.archived] }, 1, 0] }
            },
            transitional: {
              $sum: { $cond: [{ $in: ['$status', [...sandboxTransitionalStatusList]] }, 1, 0] }
            },
            errorCount: { $sum: { $cond: [isErrorExpr, 1, 0] } },
            totalArchiveSizeBytes: { $sum: { $ifNull: ['$storage.archive.sizeBytes', 0] } },
            warmVolumeCount: {
              $sum: {
                $cond: [
                  {
                    $gt: [
                      {
                        $size: {
                          $filter: {
                            input: { $ifNull: ['$storage.volumes', []] },
                            as: 'vol',
                            cond: {
                              $and: [
                                { $eq: ['$$vol.name', SANDBOX_WORKSPACE_VOLUME_NAME] },
                                { $ne: [{ $ifNull: ['$$vol.claimName', ''] }, ''] }
                              ]
                            }
                          }
                        }
                      },
                      0
                    ]
                  },
                  1,
                  0
                ]
              }
            },
            pendingSuspendCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ['$status', SandboxInstanceStatusEnum.running] },
                      { $eq: [{ $type: '$lastActiveAt' }, 'date'] },
                      { $lt: ['$lastActiveAt', suspendBefore] },
                      { $eq: [{ $type: '$operation' }, 'missing'] }
                    ]
                  },
                  1,
                  0
                ]
              }
            },
            pendingArchiveCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ['$status', SandboxInstanceStatusEnum.stopped] },
                      { $eq: [{ $type: '$lastActiveAt' }, 'date'] },
                      { $lt: ['$lastActiveAt', archiveBefore] },
                      { $eq: [{ $type: '$operation' }, 'missing'] }
                    ]
                  },
                  1,
                  0
                ]
              }
            },
            outdatedImageCount: outdatedImageAccumulator
          }
        }
      ],
      { ...readFromSecondary }
    ),
    maxPerTeam !== null
      ? MongoSandboxInstance.aggregate<{
          topTeams: TeamAggregateRow[];
          teamsAtLimit: Array<{ count: number }>;
        }>(
          [
            ...teamBasePipeline,
            {
              $facet: {
                topTeams: [{ $limit: topTeamsLimit }],
                teamsAtLimit: [
                  { $match: { activeCount: { $gte: maxPerTeam } } },
                  { $count: 'count' }
                ]
              }
            }
          ],
          { ...readFromSecondary }
        ).then((rows) => ({
          topTeams: rows[0]?.topTeams ?? [],
          teamsAtLimitCount: rows[0]?.teamsAtLimit[0]?.count ?? 0
        }))
      : MongoSandboxInstance.aggregate<TeamAggregateRow>(
          [...teamBasePipeline, { $limit: topTeamsLimit }],
          { ...readFromSecondary }
        ).then((rows) => ({
          topTeams: rows,
          teamsAtLimitCount: 0
        }))
  ]);

  const summary = globalRows[0];
  return {
    total: summary?.total ?? 0,
    activeCount: summary?.activeCount ?? 0,
    running: summary?.running ?? 0,
    stopped: summary?.stopped ?? 0,
    archived: summary?.archived ?? 0,
    transitional: summary?.transitional ?? 0,
    errorCount: summary?.errorCount ?? 0,
    totalArchiveSizeBytes: Number.isFinite(summary?.totalArchiveSizeBytes)
      ? Math.max(0, Math.round(summary!.totalArchiveSizeBytes))
      : 0,
    warmVolumeCount: summary?.warmVolumeCount ?? 0,
    pendingSuspendCount: summary?.pendingSuspendCount ?? 0,
    pendingArchiveCount: summary?.pendingArchiveCount ?? 0,
    outdatedImageCount: summary?.outdatedImageCount ?? 0,
    teamsAtLimitCount: teamResult.teamsAtLimitCount,
    topTeams: teamResult.topTeams.map((item) => ({
      teamId: item._id,
      activeCount: item.activeCount,
      totalCount: item.totalCount
    }))
  };
}

/**
 * 分页检索 Agent 沙盒实例列表；排序固定附带 `_id: -1` 副键保证跨页结果确定。
 */
export async function findSandboxOpsInstancesPage(params: {
  status?: SandboxInstanceStatusType | 'transitional';
  sourceType?: SandboxSourceType;
  teamId?: string;
  keyword?: string;
  onlyError?: boolean;
  onlyOutdatedImage?: boolean;
  currentImageForms?: readonly SandboxImageStoredForm[];
  offset: number;
  pageSize: number;
  now: Date;
}): Promise<{ total: number; list: SandboxResourceDoc[] }> {
  const conditions: Record<string, unknown>[] = [];

  if (params.status === 'transitional') {
    conditions.push({ status: { $in: [...sandboxTransitionalStatusList] } });
  } else if (params.status) {
    conditions.push({ status: params.status });
  }

  if (params.sourceType) {
    conditions.push({ sourceType: params.sourceType });
  }

  if (params.teamId) {
    conditions.push({ teamId: params.teamId });
  }

  if (params.keyword) {
    const regex = new RegExp(replaceRegChars(params.keyword), 'i');
    conditions.push({
      $or: [
        { sandboxId: regex },
        { instanceId: regex },
        { sourceId: regex },
        { teamId: regex },
        { userId: regex },
        { 'storage.volumes.claimName': regex }
      ]
    });
  }

  if (params.onlyError) {
    conditions.push({
      status: { $in: [...sandboxTransitionalStatusList] },
      $expr: buildSandboxOpsErrorExpr(params.now)
    });
  }

  if (params.onlyOutdatedImage) {
    if (!params.currentImageForms || params.currentImageForms.length === 0) {
      return { total: 0, list: [] };
    }
    conditions.push({
      status: { $in: [SandboxInstanceStatusEnum.running, SandboxInstanceStatusEnum.stopped] },
      $expr: { $not: [buildSandboxImageMatchExpr(params.currentImageForms)] }
    });
  }

  const filter =
    conditions.length === 0 ? {} : conditions.length === 1 ? conditions[0] : { $and: conditions };

  const [total, list] = await Promise.all([
    MongoSandboxInstance.countDocuments(filter),
    MongoSandboxInstance.find(filter)
      .sort({ lastActiveAt: -1, _id: -1 })
      .skip(params.offset)
      .limit(params.pageSize)
      .allowDiskUse(true)
      .lean<SandboxResourceDoc[]>()
  ]);

  return { total, list };
}
