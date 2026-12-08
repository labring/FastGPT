import { randomUUID } from 'node:crypto';
import type { FilterQuery, PipelineStage } from 'mongoose';
import z from 'zod';
import { isSandboxSourceType } from '@fastgpt/global/common/chat/source';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import {
  expectedOperationByStatus,
  SANDBOX_PROVIDER,
  sandboxActiveStatusList,
  SandboxInstanceStatusEnum,
  SandboxOperationTypeEnum,
  sandboxStableStatusList,
  sandboxTransitionalStatusList
} from '@fastgpt/global/core/ai/sandbox/constants';
import type {
  SandboxImageStoredForm,
  SandboxInstanceStatusType,
  SandboxOperationType,
  SandboxStableStatusType,
  SandboxTransitionalStatusType
} from '@fastgpt/global/core/ai/sandbox/type';
import { SANDBOX_WORKSPACE_VOLUME_NAME } from '@fastgpt/global/core/ai/sandbox/volume';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { DbTransactionConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { applyKeysetCursor, buildEqOrInFilter, hasFieldPathOverlap } from '../../../mongo/query';
import { clampQueryLimit, dedupeNonEmptyStrings, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateSandboxArchivedWriteSchema,
  CreateSandboxProvisioningWriteSchema,
  extractSandboxVolumeClaimNamesFromDoc,
  SandboxArchiveCandidateCursorSchema,
  SandboxArchiveCandidateReadSchema,
  SandboxCheckpointPatchSchema,
  SandboxInstanceReadSchema,
  SandboxOrphanReconcileSnapshotReadSchema,
  type AdvanceSandboxOperationInput,
  type ClaimSandboxOperationInput,
  type CompleteSandboxOperationInput,
  type CreateSandboxArchivedWriteInput,
  type CreateSandboxProvisioningWriteInput,
  type FindSandboxArchiveCandidatesInput,
  type FindSandboxOpsInstancesPageInput,
  type GetSandboxOpsOverviewStatsInput,
  type SandboxArchiveCandidateCursor,
  type SandboxArchiveCandidateDTO,
  type SandboxArchiveCandidateStatus,
  type SandboxCheckpointPatch,
  type SandboxInstanceDTO,
  type SandboxInstanceRepository,
  type SandboxOpsOverviewStatsDTO,
  type SandboxOpsStaleErrorPolicy,
  type SandboxOrphanReconcileSnapshotDTO,
  type SandboxResourceRef,
  type SandboxSourceIdentity,
  type SandboxStoragePatchSchema,
  type SandboxUnsetField,
  type UpdateRunningSandboxBySandboxIdInput
} from '../repo.type';
import { sandboxInstanceMongoCollection, type SandboxInstanceMongoDoc } from './schema';

const stableStatuses = new Set<SandboxInstanceStatusType>(sandboxStableStatusList);

const DEFAULT_ARCHIVE_CANDIDATE_LIMIT = 50;
const MAX_ARCHIVE_CANDIDATE_LIMIT = 500;
const DEFAULT_OPS_PAGE_SIZE = 20;
const DEFAULT_TOP_TEAMS_LIMIT = 10;
const MAX_TOP_TEAMS_LIMIT = 100;

const SANDBOX_INSTANCE_PROJECTION = {
  _id: 1,
  provider: 1,
  instanceId: 1,
  sandboxId: 1,
  sourceType: 1,
  sourceId: 1,
  userId: 1,
  status: 1,
  lastActiveAt: 1,
  createdAt: 1,
  limit: 1,
  storage: 1,
  teamId: 1,
  image: 1,
  versionId: 1,
  operation: 1
} as const;

const SANDBOX_ARCHIVE_CANDIDATE_PROJECTION = {
  _id: 1,
  sandboxId: 1,
  status: 1,
  lastActiveAt: 1
} as const;

const SANDBOX_ORPHAN_RECONCILE_PROJECTION = {
  _id: 0,
  sandboxId: 1,
  status: 1,
  instanceId: 1,
  'operation.id': 1,
  'storage.volumes': 1
} as const;

const SANDBOX_VOLUME_CLAIM_PROJECTION = {
  _id: 0,
  'storage.volumes.claimName': 1
} as const;

const SandboxArchiveCandidateRawCursorSchema = z
  .object({
    _id: EntityIdSchema,
    lastActiveAt: PersistedDateSchema
  })
  .transform(
    (doc): SandboxArchiveCandidateCursor => ({
      id: doc._id,
      lastActiveAt: doc.lastActiveAt
    })
  );

const SandboxOpsGlobalSummaryRowSchema = z.object({
  total: z.number(),
  activeCount: z.number(),
  running: z.number(),
  stopped: z.number(),
  archived: z.number(),
  transitional: z.number(),
  errorCount: z.number(),
  totalArchiveSizeBytes: z.number(),
  warmVolumeCount: z.number(),
  outdatedImageCount: z.number()
});

const SandboxOpsTeamAggregateRowSchema = z.object({
  _id: z.string(),
  activeCount: z.number(),
  totalCount: z.number()
});

const SandboxOpsTeamFacetRowSchema = z.object({
  topTeams: z.array(SandboxOpsTeamAggregateRowSchema),
  teamsAtLimit: z.array(z.object({ count: z.number() }))
});

const getWorkspaceClaimName = (storage?: SandboxResourceRef['storage']): string | undefined =>
  storage?.volumes?.find((volume) => volume.name === SANDBOX_WORKSPACE_VOLUME_NAME)?.claimName;

/**
 * 将 `storage.volumes` 在 Mongo 聚合表达式中统一归一化为数组（兼容标准数组与历史单对象形态），
 * 与 `SandboxStorageReadSchema` 保持单一事实源，供运行态代次 CAS 与运维 `warmVolumeCount` 共用。
 */
const buildNormalizedStorageVolumesExpr = (): Record<string, unknown> => ({
  $cond: [
    { $ne: [{ $type: '$storage' }, 'object'] },
    [],
    {
      $cond: [
        { $isArray: '$storage.volumes' },
        '$storage.volumes',
        {
          $cond: [{ $eq: [{ $type: '$storage.volumes' }, 'object'] }, ['$storage.volumes'], []]
        }
      ]
    }
  ]
});

/**
 * 构造运行态 workspace PVC 代次 CAS 过滤条件：
 * 与 `SandboxStorageReadSchema` 对称，同时兼容标准数组与历史单对象 `storage.volumes`，
 * 并严格要求 `name` 与 `claimName` 位于同一卷对象（不放宽跨元素匹配或旧代次并发保护）。
 */
const buildWorkspaceClaimFilter = (claimName?: string): Record<string, unknown> =>
  claimName
    ? {
        $expr: {
          $gt: [
            {
              $size: {
                $filter: {
                  input: buildNormalizedStorageVolumesExpr(),
                  as: 'vol',
                  cond: {
                    $and: [
                      { $eq: [{ $type: '$$vol' }, 'object'] },
                      { $eq: ['$$vol.name', SANDBOX_WORKSPACE_VOLUME_NAME] },
                      { $eq: ['$$vol.claimName', { $literal: claimName }] }
                    ]
                  }
                }
              }
            },
            0
          ]
        }
      }
    : {};

const buildRunningInstanceIdentityFilter = (
  resource: SandboxResourceRef
): Record<string, unknown> => ({
  ...(resource.instanceId
    ? { instanceId: resource.instanceId }
    : { instanceId: { $in: [null, ''] } }),
  ...buildWorkspaceClaimFilter(getWorkspaceClaimName(resource.storage))
});

/** 与 `SandboxInstanceReadSchema` 空值归一保持对称：`operation: null` 同时命中缺失字段与显式 `null`。 */
const buildCurrentOperationFilter = (resource: SandboxResourceRef): Record<string, unknown> => {
  const operationId = resource.operation?.id;
  return operationId ? { 'operation.id': operationId } : { operation: null };
};

const buildSandboxResourceSourceQuery = ({
  sourceType,
  sourceId,
  userId
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId?: string;
}): FilterQuery<SandboxInstanceMongoDoc> => {
  if (isSandboxSourceType(sourceType)) {
    return { sourceType, sourceId, ...(userId ? { userId } : {}) };
  }
  if (sourceType === ChatSourceTypeEnum.chatAgentHelper) {
    throw new Error('ChatAgentHelper source does not support sandbox resources');
  }

  const exhaustiveCheck: never = sourceType;
  throw new Error(`Unsupported sandbox source type: ${exhaustiveCheck}`);
};

const assertOperationMatchesStatus = (
  status: SandboxTransitionalStatusType,
  type: SandboxOperationType
): void => {
  if (expectedOperationByStatus[status] !== type) {
    throw new Error(`Status ${status} requires ${expectedOperationByStatus[status]} operation`);
  }
};

const stripCheckpointStorage = (
  storage: z.output<typeof SandboxStoragePatchSchema>
): Record<string, unknown> => ({
  ...(storage.volumes !== undefined
    ? {
        volumes: storage.volumes.map((volume) => ({
          name: volume.name,
          ...(volume.claimName !== undefined ? { claimName: volume.claimName } : {}),
          ...(volume.mountPath !== undefined ? { mountPath: volume.mountPath } : {}),
          ...(volume.subPath !== undefined ? { subPath: volume.subPath } : {})
        }))
      }
    : {}),
  ...(storage.mountPath !== undefined ? { mountPath: storage.mountPath } : {}),
  ...(storage.archive !== undefined
    ? {
        archive: {
          ...(storage.archive.objectKey !== undefined
            ? { objectKey: storage.archive.objectKey }
            : {}),
          ...(storage.archive.generation !== undefined
            ? { generation: storage.archive.generation }
            : {}),
          ...(storage.archive.format !== undefined ? { format: storage.archive.format } : {}),
          ...(storage.archive.sizeBytes !== undefined
            ? { sizeBytes: storage.archive.sizeBytes }
            : {}),
          ...(storage.archive.archivedAt !== undefined
            ? { archivedAt: storage.archive.archivedAt }
            : {})
        }
      }
    : {})
});

/** 校验并剥离检查点补丁中的 `undefined` 键（含 `storage` 嵌套字段），防止 `$set` 将未传字段覆写为 `null` 或误触发路径冲突。 */
const buildCheckpointSetDoc = (patch?: SandboxCheckpointPatch): Record<string, unknown> => {
  if (patch === undefined) return {};
  const parsed = SandboxCheckpointPatchSchema.parse(patch);
  const setDoc: Record<string, unknown> = {};
  if (parsed.storage !== undefined) {
    setDoc.storage = stripCheckpointStorage(parsed.storage);
  }
  if (parsed.image !== undefined) {
    setDoc.image = parsed.image;
  }
  if (parsed.versionId !== undefined) {
    setDoc.versionId = parsed.versionId;
  }
  if (parsed.instanceId !== undefined) {
    setDoc.instanceId = parsed.instanceId;
  }
  if (parsed.limit !== undefined) {
    setDoc.limit = parsed.limit;
  }
  return setDoc;
};

/** 规整 `$set` / `$unset`，避免祖先或子孙路径同时出现在两处触发 Mongo 路径冲突。 */
const buildSandboxUnsetFields = ({
  setDoc,
  unset
}: {
  setDoc: Record<string, unknown>;
  unset?: readonly SandboxUnsetField[];
}): Record<string, ''> => {
  if (!unset?.length) return {};
  const setKeys = Object.keys(setDoc);
  const unsetDoc: Record<string, ''> = {};
  for (const field of unset) {
    if (setKeys.some((setKey) => hasFieldPathOverlap(field, setKey))) continue;
    unsetDoc[field] = '';
  }
  return unsetDoc;
};

const buildSandboxArchiveCandidateFilter = (params: {
  statuses: readonly SandboxArchiveCandidateStatus[];
  inactiveBefore?: Date;
  activeAtOrBefore?: Date;
}): Record<string, unknown> => {
  const validInactiveBefore =
    params.inactiveBefore !== undefined
      ? PersistedDateSchema.parse(params.inactiveBefore)
      : undefined;
  const validActiveAtOrBefore =
    params.activeAtOrBefore !== undefined
      ? PersistedDateSchema.parse(params.activeAtOrBefore)
      : undefined;

  const lastActiveAt = {
    ...(validInactiveBefore !== undefined ? { $lt: validInactiveBefore } : {}),
    ...(validActiveAtOrBefore !== undefined ? { $lte: validActiveAtOrBefore } : {})
  };
  return {
    status: buildEqOrInFilter(params.statuses),
    ...(Object.keys(lastActiveAt).length > 0 ? { lastActiveAt } : {}),
    operation: null
  };
};

/**
 * 构造运维视图的「异常/卡死过渡态」统一聚合判断表达式（需与 `status ∈ sandboxTransitionalStatusList` 组合），
 * 确保总览 `errorCount` 与列表 `onlyError` 共享单一事实源。
 */
const buildSandboxOpsErrorExpr = (
  now: Date,
  policy: SandboxOpsStaleErrorPolicy
): Record<string, unknown> => {
  const defaultStaleBefore = new Date(now.getTime() - policy.staleOperationTimeoutMs);
  const createStaleBefore = new Date(now.getTime() - policy.createUncertainTimeoutMs);
  const isInFlightCreateExpr =
    policy.inFlightCreatePhases.length > 0
      ? {
          $or: policy.inFlightCreatePhases.map((item) => ({
            $and: [
              { $eq: ['$status', item.status] },
              { $eq: ['$operation.phase', item.phase] },
              ...(item.previousStatus
                ? [{ $eq: ['$operation.previousStatus', item.previousStatus] }]
                : [])
            ]
          }))
        }
      : false;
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
};

/**
 * 构造判断 Mongo `$image` 是否等价于目标镜像的单一 `$expr` 表达式（兼容标准字符串与 4.18.0 早期 `{ repository, tag? }` 对象），
 * 由总览聚合 `outdatedImageCount` 与列表 `onlyOutdatedImage` 共同消费。
 */
const buildSandboxImageMatchExpr = (
  imageForms: readonly SandboxImageStoredForm[]
): Record<string, unknown> => ({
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
});

export class MongoSandboxInstanceRepository
  extends MongoRepositoryBase<SandboxInstanceMongoDoc, typeof SandboxInstanceReadSchema>
  implements SandboxInstanceRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: sandboxInstanceMongoCollection,
      readSchema: SandboxInstanceReadSchema,
      runtime
    });
  }

  private buildRecordFilter(
    resource: SandboxResourceRef
  ): FilterQuery<SandboxInstanceMongoDoc> | null {
    if (resource._id !== undefined) {
      const oid = this.tryOid(resource._id);
      if (oid === null) return null;
      return { _id: oid };
    }
    return {
      provider: resource.provider ?? SANDBOX_PROVIDER,
      sandboxId: resource.sandboxId
    };
  }

  async createProvisioning({
    data,
    tx
  }: { data: CreateSandboxProvisioningWriteInput } & DbWriteOptions): Promise<{
    instance: SandboxInstanceDTO | null;
    created: boolean;
  }> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateSandboxProvisioningWriteSchema.parse(data);
    const now = new Date();
    const operationId = randomUUID();

    try {
      const instance = await this.createOne({
        doc: {
          provider: SANDBOX_PROVIDER,
          sandboxId: parsed.sandboxId,
          sourceType: parsed.sourceType,
          sourceId: parsed.sourceId,
          userId: parsed.userId,
          teamId: parsed.teamId,
          status: SandboxInstanceStatusEnum.provisioning,
          lastActiveAt: now,
          createdAt: now,
          ...(parsed.instanceId !== undefined ? { instanceId: parsed.instanceId } : {}),
          ...(parsed.image !== undefined ? { image: parsed.image } : {}),
          ...(parsed.versionId !== undefined ? { versionId: parsed.versionId } : {}),
          ...(parsed.storage !== undefined ? { storage: parsed.storage } : {}),
          ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
          operation: {
            id: operationId,
            type: SandboxOperationTypeEnum.provision,
            phase: 'claimed',
            startedAt: now,
            heartbeatAt: now
          }
        },
        txOpts
      });
      return { instance, created: true };
    } catch (error) {
      if (!isDbUniqueConflictError(error)) {
        throw error;
      }
      const isBusinessConflict =
        this.isUniqueConflictOnFields({
          error,
          fields: ['sourceType', 'sourceId', 'userId'],
          strict: true
        }) ||
        this.isUniqueConflictOnFields({
          error,
          fields: ['provider', 'sandboxId'],
          strict: true
        });
      if (!isBusinessConflict) {
        throw error;
      }
      // 活跃事务内唯一键冲突会中止事务状态，严禁复用已中止会话继续回查（否则触发 251 NoSuchTransaction）。
      if (this.isInActiveTransaction(txOpts)) {
        throw new DbTransactionConflictError(
          error,
          `${this.tableName} concurrent createProvisioning conflict inside transaction`
        );
      }
      const existing = await this.findBySource({
        sourceType: parsed.sourceType,
        sourceId: parsed.sourceId,
        userId: parsed.userId,
        ...(tx ? { tx } : {})
      });
      return { instance: existing, created: false };
    }
  }

  async insertArchivedIfAbsent({
    data,
    tx
  }: { data: CreateSandboxArchivedWriteInput } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateSandboxArchivedWriteSchema.parse(data);
    const now = new Date();
    const insertDoc: Record<string, unknown> = {
      ...(parsed._id !== undefined ? { _id: this.oid(parsed._id) } : {}),
      provider: SANDBOX_PROVIDER,
      sandboxId: parsed.sandboxId,
      sourceType: parsed.sourceType,
      sourceId: parsed.sourceId,
      userId: parsed.userId,
      ...(parsed.teamId !== undefined ? { teamId: parsed.teamId } : {}),
      status: SandboxInstanceStatusEnum.archived,
      createdAt: parsed.createdAt ?? now,
      lastActiveAt: parsed.lastActiveAt ?? now,
      ...(parsed.limit !== undefined && Object.keys(parsed.limit).length > 0
        ? { limit: parsed.limit }
        : {}),
      ...(parsed.versionId !== undefined ? { versionId: parsed.versionId } : {}),
      storage: {
        archive: parsed.archive
      }
    };

    try {
      const result = await this.withUniqueConflict(() =>
        this.model.updateOne(
          {
            sourceType: parsed.sourceType,
            sourceId: parsed.sourceId,
            userId: parsed.userId
          },
          {
            $setOnInsert: insertDoc
          },
          {
            upsert: true,
            ...txOpts
          }
        )
      );
      return (result.upsertedCount ?? 0) > 0;
    } catch (error) {
      if (!isDbUniqueConflictError(error)) {
        throw error;
      }
      const isExpectedConflict =
        this.isUniqueConflictOnFields({
          error,
          fields: ['sourceType', 'sourceId', 'userId'],
          strict: true
        }) ||
        this.isUniqueConflictOnFields({
          error,
          fields: ['provider', 'sandboxId'],
          strict: true
        }) ||
        (parsed._id !== undefined &&
          this.isUniqueConflictOnFields({
            error,
            fields: ['_id'],
            strict: true
          }));
      if (!isExpectedConflict) {
        throw error;
      }
      if (this.isInActiveTransaction(txOpts)) {
        throw new DbTransactionConflictError(
          error,
          `${this.tableName} concurrent insertArchivedIfAbsent conflict inside transaction`
        );
      }
      return false;
    }
  }

  async claimOperation({
    resource,
    status,
    type,
    phase,
    set,
    previousStatus,
    matchLastActiveAt = false,
    matchInstanceIdentity = false,
    tx
  }: ClaimSandboxOperationInput & DbWriteOptions): Promise<SandboxInstanceDTO | null> {
    const txOpts = this.txOpts(tx);
    assertOperationMatchesStatus(status, type);
    const recordFilter = this.buildRecordFilter(resource);
    if (recordFilter === null) return null;

    const now = new Date();
    const operationId = randomUUID();
    const derivedPreviousStatus: SandboxStableStatusType | undefined =
      previousStatus ??
      (resource.status && stableStatuses.has(resource.status)
        ? (resource.status as SandboxStableStatusType)
        : resource.operation?.previousStatus);
    const nextPhase =
      phase ??
      (resource.status === status && resource.operation?.type === type
        ? resource.operation.phase
        : 'claimed');
    const setDoc = buildCheckpointSetDoc(set);

    const doc = await this.model
      .findOneAndUpdate(
        {
          ...recordFilter,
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
            ...setDoc,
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
        {
          returnDocument: 'after',
          projection: SANDBOX_INSTANCE_PROJECTION,
          ...txOpts
        }
      )
      .lean();

    return doc ? this.parseRow(doc) : null;
  }

  async advanceOperation({
    resource,
    operationId,
    status,
    phase,
    set,
    tx
  }: AdvanceSandboxOperationInput & DbWriteOptions): Promise<SandboxInstanceDTO | null> {
    const txOpts = this.txOpts(tx);
    const recordFilter = this.buildRecordFilter(resource);
    if (recordFilter === null) return null;

    const setDoc = buildCheckpointSetDoc(set);
    const doc = await this.model
      .findOneAndUpdate(
        {
          ...recordFilter,
          status,
          'operation.id': operationId
        },
        {
          $set: {
            ...setDoc,
            'operation.phase': phase,
            'operation.heartbeatAt': new Date()
          },
          $unset: {
            'operation.failedAt': '',
            'operation.retryAfter': '',
            'operation.error': ''
          }
        },
        {
          returnDocument: 'after',
          projection: SANDBOX_INSTANCE_PROJECTION,
          ...txOpts
        }
      )
      .lean();

    return doc ? this.parseRow(doc) : null;
  }

  async touchOperationHeartbeat({
    resource,
    operationId,
    status,
    tx
  }: {
    resource: SandboxResourceRef;
    operationId: string;
    status: SandboxTransitionalStatusType;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const recordFilter = this.buildRecordFilter(resource);
    if (recordFilter === null) return false;

    const result = await this.model.updateOne(
      {
        ...recordFilter,
        status,
        'operation.id': operationId
      },
      {
        $set: {
          'operation.heartbeatAt': new Date()
        }
      },
      txOpts
    );
    return (result.matchedCount ?? 0) > 0;
  }

  async markOperationFailed({
    resource,
    operationId,
    status,
    error,
    retryAfter,
    tx
  }: {
    resource: SandboxResourceRef;
    operationId: string;
    status: SandboxTransitionalStatusType;
    error: string;
    retryAfter: Date;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validRetryAfter = PersistedDateSchema.parse(retryAfter);
    const recordFilter = this.buildRecordFilter(resource);
    if (recordFilter === null) return false;

    const now = new Date();
    const result = await this.model.updateOne(
      {
        ...recordFilter,
        status,
        'operation.id': operationId
      },
      {
        $set: {
          'operation.failedAt': now,
          'operation.error': error,
          'operation.retryAfter': validRetryAfter,
          'operation.heartbeatAt': now
        }
      },
      txOpts
    );
    return (result.matchedCount ?? 0) > 0;
  }

  async completeOperation({
    resource,
    operationId,
    fromStatus,
    status,
    set,
    unset,
    touchActive,
    tx
  }: CompleteSandboxOperationInput & DbWriteOptions): Promise<SandboxInstanceDTO | null> {
    const txOpts = this.txOpts(tx);
    const recordFilter = this.buildRecordFilter(resource);
    if (recordFilter === null) return null;

    const setDoc = buildCheckpointSetDoc(set);
    const extraUnset = buildSandboxUnsetFields({ setDoc, unset });
    const doc = await this.model
      .findOneAndUpdate(
        {
          ...recordFilter,
          status: fromStatus,
          'operation.id': operationId
        },
        {
          $set: {
            status,
            ...(touchActive ? { lastActiveAt: new Date() } : {}),
            ...setDoc
          },
          $unset: {
            ...extraUnset,
            operation: ''
          }
        },
        {
          returnDocument: 'after',
          projection: SANDBOX_INSTANCE_PROJECTION,
          ...txOpts
        }
      )
      .lean();

    return doc ? this.parseRow(doc) : null;
  }

  async deleteClaimed({
    resource,
    operationId,
    status,
    tx
  }: {
    resource: SandboxResourceRef;
    operationId: string;
    status?: SandboxTransitionalStatusType;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const recordFilter = this.buildRecordFilter(resource);
    if (recordFilter === null) return 0;

    return this.deleteOneCount(
      {
        ...recordFilter,
        status: status ?? SandboxInstanceStatusEnum.deleting,
        'operation.id': operationId
      },
      txOpts
    );
  }

  async touchRunning({
    sandboxId,
    sourceType,
    sourceId,
    userId,
    expectedWorkspaceClaimName,
    tx
  }: {
    sandboxId: string;
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    userId: string;
    expectedWorkspaceClaimName?: string;
  } & DbWriteOptions): Promise<SandboxInstanceDTO | null> {
    const txOpts = this.txOpts(tx);
    const doc = await this.model
      .findOneAndUpdate(
        {
          provider: SANDBOX_PROVIDER,
          sandboxId,
          sourceType,
          sourceId,
          userId,
          status: SandboxInstanceStatusEnum.running,
          operation: null,
          ...buildWorkspaceClaimFilter(expectedWorkspaceClaimName)
        },
        {
          $set: {
            lastActiveAt: new Date()
          }
        },
        {
          returnDocument: 'after',
          projection: SANDBOX_INSTANCE_PROJECTION,
          ...txOpts
        }
      )
      .lean();

    return doc ? this.parseRow(doc) : null;
  }

  async updateRunningBySandboxId({
    sandboxId,
    sourceType,
    sourceId,
    userId,
    touchActive,
    teamId,
    instanceId,
    image,
    versionId,
    tx
  }: UpdateRunningSandboxBySandboxIdInput & DbWriteOptions): Promise<SandboxInstanceDTO | null> {
    const txOpts = this.txOpts(tx);
    const doc = await this.model
      .findOneAndUpdate(
        {
          provider: SANDBOX_PROVIDER,
          sandboxId,
          status: SandboxInstanceStatusEnum.running,
          operation: null
        },
        {
          $set: {
            sourceType,
            sourceId,
            userId,
            ...(teamId !== undefined ? { teamId } : {}),
            ...(instanceId !== undefined ? { instanceId } : {}),
            ...(image !== undefined ? { image } : {}),
            ...(versionId !== undefined ? { versionId } : {}),
            ...(touchActive ? { lastActiveAt: new Date() } : {})
          }
        },
        {
          returnDocument: 'after',
          projection: SANDBOX_INSTANCE_PROJECTION,
          ...txOpts
        }
      )
      .lean();

    return doc ? this.parseRow(doc) : null;
  }

  async backfillTeamId({
    sandboxId,
    teamId,
    tx
  }: { sandboxId: string; teamId: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const result = await this.model.updateOne(
      {
        provider: SANDBOX_PROVIDER,
        sandboxId,
        teamId: null
      },
      {
        $set: { teamId }
      },
      txOpts
    );
    return (result.modifiedCount ?? 0) > 0;
  }

  async findBySandboxId({
    sandboxId,
    status,
    tx,
    useReadReplica
  }: {
    sandboxId: string;
    status?: SandboxInstanceStatusType;
  } & DbReadOptions): Promise<SandboxInstanceDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const doc = await this.model
      .findOne(
        {
          provider: SANDBOX_PROVIDER,
          sandboxId,
          ...(status ? { status } : {})
        },
        SANDBOX_INSTANCE_PROJECTION,
        readOpts
      )
      .lean();
    return doc ? this.parseRow(doc) : null;
  }

  async findBySandboxIdAndSource({
    sandboxId,
    sourceType,
    sourceId,
    status,
    tx,
    useReadReplica
  }: {
    sandboxId: string;
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    status?: SandboxInstanceStatusType;
  } & DbReadOptions): Promise<SandboxInstanceDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const doc = await this.model
      .findOne(
        {
          provider: SANDBOX_PROVIDER,
          sandboxId,
          sourceType,
          sourceId,
          ...(status ? { status } : {})
        },
        SANDBOX_INSTANCE_PROJECTION,
        readOpts
      )
      .lean();
    return doc ? this.parseRow(doc) : null;
  }

  async existsBySandboxId({
    sandboxId,
    tx,
    useReadReplica
  }: { sandboxId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const doc = await this.model
      .findOne({ provider: SANDBOX_PROVIDER, sandboxId }, { _id: 1 }, readOpts)
      .lean();
    return Boolean(doc);
  }

  async findBySource({
    sourceType,
    sourceId,
    userId,
    status,
    tx,
    useReadReplica
  }: {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    userId: string;
    status?: SandboxInstanceStatusType;
  } & DbReadOptions): Promise<SandboxInstanceDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const doc = await this.model
      .findOne(
        {
          sourceType,
          sourceId,
          userId,
          ...(status ? { status } : {})
        },
        SANDBOX_INSTANCE_PROJECTION,
        readOpts
      )
      .lean();
    return doc ? this.parseRow(doc) : null;
  }

  async findManyBySource({
    sourceType,
    sourceId,
    userId,
    tx,
    useReadReplica
  }: {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    userId?: string;
  } & DbReadOptions): Promise<SandboxInstanceDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter = buildSandboxResourceSourceQuery({ sourceType, sourceId, userId });
    const docs = await this.model.find(filter, SANDBOX_INSTANCE_PROJECTION, readOpts).lean();
    return this.parseList(docs);
  }

  async findBySandboxIdOrSource({
    sandboxId,
    source,
    tx,
    useReadReplica
  }: {
    sandboxId: string;
    source?: SandboxSourceIdentity;
  } & DbReadOptions): Promise<SandboxInstanceDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter: FilterQuery<SandboxInstanceMongoDoc> = source
      ? {
          $or: [
            {
              sourceType: source.sourceType,
              sourceId: source.sourceId,
              userId: source.userId
            },
            { provider: SANDBOX_PROVIDER, sandboxId }
          ]
        }
      : { provider: SANDBOX_PROVIDER, sandboxId };

    const doc = await this.model.findOne(filter, SANDBOX_INSTANCE_PROJECTION, readOpts).lean();
    return doc ? this.parseRow(doc) : null;
  }

  async existsBySandboxIdOrSource({
    sandboxId,
    source,
    tx,
    useReadReplica
  }: {
    sandboxId: string;
    source: SandboxSourceIdentity;
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const doc = await this.model
      .findOne(
        {
          $or: [
            {
              sourceType: source.sourceType,
              sourceId: source.sourceId,
              userId: source.userId
            },
            { provider: SANDBOX_PROVIDER, sandboxId }
          ]
        },
        { _id: 1 },
        readOpts
      )
      .lean();
    return Boolean(doc);
  }

  async findInactiveRunning({
    inactiveBefore,
    tx,
    useReadReplica
  }: { inactiveBefore: Date } & DbReadOptions): Promise<SandboxInstanceDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validBefore = PersistedDateSchema.parse(inactiveBefore);
    const docs = await this.model
      .find(
        {
          status: SandboxInstanceStatusEnum.running,
          lastActiveAt: { $lt: validBefore },
          operation: null
        },
        SANDBOX_INSTANCE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs);
  }

  async countArchiveCandidates({
    statuses,
    inactiveBefore,
    activeAtOrBefore,
    tx,
    useReadReplica
  }: {
    statuses: readonly SandboxArchiveCandidateStatus[];
    inactiveBefore?: Date;
    activeAtOrBefore?: Date;
  } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (statuses.length === 0) return 0;
    const filter = buildSandboxArchiveCandidateFilter({
      statuses,
      inactiveBefore,
      activeAtOrBefore
    });
    return this.model.countDocuments(filter, readOpts);
  }

  async findArchiveCandidates({
    statuses,
    inactiveBefore,
    activeAtOrBefore,
    cursor,
    limit,
    tx,
    useReadReplica
  }: FindSandboxArchiveCandidatesInput & DbReadOptions): Promise<{
    items: SandboxArchiveCandidateDTO[];
    nextCursor?: SandboxArchiveCandidateCursor;
  }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (statuses.length === 0) return { items: [] };

    const validCursor =
      cursor !== undefined ? SandboxArchiveCandidateCursorSchema.parse(cursor) : undefined;
    const baseFilter = buildSandboxArchiveCandidateFilter({
      statuses,
      inactiveBefore,
      activeAtOrBefore
    });
    const filter = applyKeysetCursor({
      filter: baseFilter,
      cursor:
        validCursor !== undefined
          ? {
              id: validCursor.id,
              sortField: 'lastActiveAt',
              sortValue: validCursor.lastActiveAt
            }
          : undefined,
      direction: 'asc'
    });

    return this.findKeysetPage({
      filter,
      projection: SANDBOX_ARCHIVE_CANDIDATE_PROJECTION,
      sort: { lastActiveAt: 1, _id: 1 },
      limit,
      defaultLimit: DEFAULT_ARCHIVE_CANDIDATE_LIMIT,
      maxLimit: MAX_ARCHIVE_CANDIDATE_LIMIT,
      allowDiskUse: true,
      cursorSchema: SandboxArchiveCandidateRawCursorSchema,
      readSchema: SandboxArchiveCandidateReadSchema,
      readOpts
    });
  }

  async findStaleOperations({
    statuses,
    heartbeatBefore,
    retryPhases,
    now,
    tx,
    useReadReplica
  }: {
    statuses: readonly SandboxTransitionalStatusType[];
    heartbeatBefore: Date;
    retryPhases?: readonly string[];
    now?: Date;
  } & DbReadOptions): Promise<SandboxInstanceDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (statuses.length === 0) return [];
    const validHeartbeatBefore = PersistedDateSchema.parse(heartbeatBefore);
    const validNow = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const heartbeatFilter = { 'operation.heartbeatAt': { $lte: validHeartbeatBefore } };
    const uniqueRetryPhases = retryPhases ? dedupeNonEmptyStrings(retryPhases) : [];

    // 使用 `'operation.retryAfter': null` 与读契约对称，同时命中缺省字段与显式 `null`。
    const docs = await this.model
      .find(
        {
          status: buildEqOrInFilter(statuses),
          $or: [
            { ...heartbeatFilter, 'operation.retryAfter': null },
            { 'operation.retryAfter': { $lte: validNow } },
            ...(uniqueRetryPhases.length > 0
              ? [
                  {
                    'operation.phase': buildEqOrInFilter(uniqueRetryPhases),
                    'operation.retryAfter': null
                  }
                ]
              : [])
          ]
        },
        SANDBOX_INSTANCE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs);
  }

  async countActive(params?: { teamId?: string } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({
      tx: params?.tx,
      useReadReplica: params?.useReadReplica
    });
    return this.model.countDocuments(
      {
        status: { $in: [...sandboxActiveStatusList] },
        ...(params?.teamId ? { teamId: params.teamId } : {})
      },
      readOpts
    );
  }

  async findOrphanReconcileSnapshotsBySandboxIds({
    sandboxIds,
    tx,
    useReadReplica
  }: { sandboxIds: readonly string[] } & DbReadOptions): Promise<
    SandboxOrphanReconcileSnapshotDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueIds = dedupeNonEmptyStrings(sandboxIds);
    if (uniqueIds.length === 0) return [];

    // 权威对账路径绝不走 `parseList`（Warn & Skip），直接窄投影并逐行宽容解析，防止任意脏字段导致误杀存活容器。
    const snapshots: SandboxOrphanReconcileSnapshotDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const docs = await this.model
        .find(
          {
            provider: SANDBOX_PROVIDER,
            sandboxId: buildEqOrInFilter(chunk)
          },
          SANDBOX_ORPHAN_RECONCILE_PROJECTION,
          readOpts
        )
        .lean();
      for (const doc of docs) {
        const parsed = SandboxOrphanReconcileSnapshotReadSchema.safeParse(doc);
        if (parsed.success) {
          snapshots.push(parsed.data);
        }
      }
    }
    return snapshots;
  }

  async findExistingVolumeClaimNames({
    claimNames,
    tx,
    useReadReplica
  }: { claimNames: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueClaimNames = dedupeNonEmptyStrings(claimNames);
    if (uniqueClaimNames.length === 0) return [];

    const targetSet = new Set(uniqueClaimNames);
    const matched = new Set<string>();

    // 直接窄投影提取字符串，绝不走全量 DTO 解析，防止无关脏字段导致跳过仍在使用的 PVC 引用。
    for (const chunk of this.chunkBatch(uniqueClaimNames)) {
      const docs = await this.model
        .find(
          { 'storage.volumes.claimName': buildEqOrInFilter(chunk) },
          SANDBOX_VOLUME_CLAIM_PROJECTION,
          readOpts
        )
        .lean();
      for (const doc of docs) {
        for (const claimName of extractSandboxVolumeClaimNamesFromDoc(doc)) {
          if (targetSet.has(claimName)) {
            matched.add(claimName);
          }
        }
      }
    }

    return Array.from(matched);
  }

  async findBySkillIds({
    skillIds,
    tx,
    useReadReplica
  }: { skillIds: readonly string[] } & DbReadOptions): Promise<SandboxInstanceDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueSkillIds = dedupeNonEmptyStrings(skillIds);
    if (uniqueSkillIds.length === 0) return [];

    return this.findManyByInChunks({
      values: uniqueSkillIds,
      buildFilter: (sourceIdFilter) => ({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: sourceIdFilter
      }),
      projection: SANDBOX_INSTANCE_PROJECTION,
      readOpts
    });
  }

  async getOpsOverviewStats({
    now,
    staleErrorPolicy,
    currentImageForms,
    maxPerTeam,
    topTeamsLimit,
    tx,
    useReadReplica
  }: GetSandboxOpsOverviewStatsInput & DbReadOptions): Promise<SandboxOpsOverviewStatsDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica: useReadReplica ?? true });
    const validNow = PersistedDateSchema.parse(now);
    const safeTopTeamsLimit = clampQueryLimit(topTeamsLimit, {
      defaultLimit: DEFAULT_TOP_TEAMS_LIMIT,
      maxLimit: MAX_TOP_TEAMS_LIMIT
    });
    const isErrorExpr = {
      $and: [
        { $in: ['$status', [...sandboxTransitionalStatusList]] },
        buildSandboxOpsErrorExpr(validNow, staleErrorPolicy)
      ]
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

    const teamBasePipeline: PipelineStage[] = [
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
      { $sort: { activeCount: -1, totalCount: -1, _id: 1 } }
    ];

    const globalPipeline: PipelineStage[] = [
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
          // 排除历史 Mixed 脏行中的 NaN/Infinity/非数字/负数，防止单条脏数据污染全集群归档总字节统计。
          totalArchiveSizeBytes: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $isNumber: '$storage.archive.sizeBytes' },
                    { $gt: ['$storage.archive.sizeBytes', 0] },
                    { $lt: ['$storage.archive.sizeBytes', Number.POSITIVE_INFINITY] }
                  ]
                },
                '$storage.archive.sizeBytes',
                0
              ]
            }
          },
          warmVolumeCount: {
            $sum: {
              $cond: [
                {
                  $gt: [
                    {
                      $size: {
                        $filter: {
                          input: buildNormalizedStorageVolumesExpr(),
                          as: 'vol',
                          cond: {
                            $and: [
                              { $eq: [{ $type: '$$vol' }, 'object'] },
                              { $eq: ['$$vol.name', SANDBOX_WORKSPACE_VOLUME_NAME] },
                              { $eq: [{ $type: '$$vol.claimName' }, 'string'] },
                              { $ne: ['$$vol.claimName', ''] }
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
          outdatedImageCount: outdatedImageAccumulator
        }
      }
    ];

    const [globalRows, teamResult] = await this.runMongoReadPair({
      readOpts,
      runFirst: () => this.model.aggregate(globalPipeline, readOpts),
      runSecond: async () => {
        if (maxPerTeam !== null) {
          const rows = await this.model.aggregate(
            [
              ...teamBasePipeline,
              {
                $facet: {
                  topTeams: [{ $limit: safeTopTeamsLimit }],
                  teamsAtLimit: [
                    { $match: { activeCount: { $gte: maxPerTeam } } },
                    { $count: 'count' }
                  ]
                }
              }
            ],
            readOpts
          );
          const facetRow = rows[0] ? SandboxOpsTeamFacetRowSchema.parse(rows[0]) : undefined;
          return {
            topTeams: facetRow?.topTeams ?? [],
            teamsAtLimitCount: facetRow?.teamsAtLimit[0]?.count ?? 0
          };
        }

        const rows = await this.model.aggregate(
          [...teamBasePipeline, { $limit: safeTopTeamsLimit }],
          readOpts
        );
        return {
          topTeams: z.array(SandboxOpsTeamAggregateRowSchema).parse(rows),
          teamsAtLimitCount: 0
        };
      }
    });

    const summary = globalRows[0]
      ? SandboxOpsGlobalSummaryRowSchema.parse(globalRows[0])
      : undefined;
    return {
      total: summary?.total ?? 0,
      activeCount: summary?.activeCount ?? 0,
      running: summary?.running ?? 0,
      stopped: summary?.stopped ?? 0,
      archived: summary?.archived ?? 0,
      transitional: summary?.transitional ?? 0,
      errorCount: summary?.errorCount ?? 0,
      totalArchiveSizeBytes:
        summary !== undefined && Number.isFinite(summary.totalArchiveSizeBytes)
          ? Math.max(0, Math.round(summary.totalArchiveSizeBytes))
          : 0,
      warmVolumeCount: summary?.warmVolumeCount ?? 0,
      outdatedImageCount: summary?.outdatedImageCount ?? 0,
      teamsAtLimitCount: teamResult.teamsAtLimitCount,
      topTeams: teamResult.topTeams.map((item) => ({
        teamId: item._id,
        activeCount: item.activeCount,
        totalCount: item.totalCount
      }))
    };
  }

  async findOpsInstancesPage({
    status,
    sourceType,
    teamId,
    keyword,
    onlyError,
    onlyOutdatedImage,
    currentImageForms,
    staleErrorPolicy,
    offset,
    pageSize,
    now,
    tx,
    useReadReplica
  }: FindSandboxOpsInstancesPageInput & DbReadOptions): Promise<{
    total: number;
    list: SandboxInstanceDTO[];
  }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validNow = PersistedDateSchema.parse(now);
    const conditions: FilterQuery<SandboxInstanceMongoDoc>[] = [];

    if (status === 'transitional') {
      conditions.push({ status: { $in: [...sandboxTransitionalStatusList] } });
    } else if (status) {
      conditions.push({ status });
    }

    if (sourceType) {
      conditions.push({ sourceType });
    }

    if (teamId) {
      conditions.push({ teamId });
    }

    if (keyword) {
      const regex = new RegExp(replaceRegChars(keyword), 'i');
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

    if (onlyError) {
      conditions.push({
        status: { $in: [...sandboxTransitionalStatusList] },
        $expr: buildSandboxOpsErrorExpr(validNow, staleErrorPolicy)
      });
    }

    if (onlyOutdatedImage) {
      if (!currentImageForms || currentImageForms.length === 0) {
        return { total: 0, list: [] };
      }
      conditions.push({
        status: { $in: [SandboxInstanceStatusEnum.running, SandboxInstanceStatusEnum.stopped] },
        $expr: { $not: [buildSandboxImageMatchExpr(currentImageForms)] }
      });
    }

    const filter: FilterQuery<SandboxInstanceMongoDoc> =
      conditions.length === 0 ? {} : conditions.length === 1 ? conditions[0] : { $and: conditions };

    return this.findOffsetPage({
      filter,
      projection: SANDBOX_INSTANCE_PROJECTION,
      sort: { lastActiveAt: -1, _id: -1 },
      offset,
      limit: pageSize,
      defaultLimit: DEFAULT_OPS_PAGE_SIZE,
      maxLimit: PaginationPageSizeLimit,
      allowDiskUse: true,
      readOpts
    });
  }
}
