import { createHash, randomUUID } from 'node:crypto';
import {
  expressionBuilder,
  sql,
  type Expression,
  type ExpressionBuilder,
  type SqlBool,
  type UpdateObject
} from 'kysely';
import z from 'zod';
import { isSandboxSourceType } from '@fastgpt/global/common/chat/source';
import { MAX_OPS_EVENT_KEYWORD_LENGTH } from '@fastgpt/global/common/opsEvent/constants';
import { createEntityId, EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  SANDBOX_PROVIDER,
  sandboxActiveStatusList,
  SandboxInstanceStatusEnum,
  sandboxInstanceStatusList,
  SandboxOperationTypeEnum,
  sandboxOperationTypeList,
  sandboxSourceTypeList,
  sandboxStableStatusList,
  sandboxTransitionalStatusList
} from '@fastgpt/global/core/ai/sandbox/constants';
import type {
  SandboxImageStoredForm,
  SandboxInstanceStatusType,
  SandboxStableStatusType,
  SandboxTransitionalStatusType
} from '@fastgpt/global/core/ai/sandbox/type';
import { SANDBOX_WORKSPACE_VOLUME_NAME } from '@fastgpt/global/core/ai/sandbox/volume';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { DbTransactionConflictError, isDbUniqueConflictError } from '../../../errors';
import {
  escapeOceanBaseLikePattern,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlLikeWithEscape
} from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  dedupeNonEmptyStrings,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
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
  type SandboxUnsetField,
  type UpdateRunningSandboxBySandboxIdInput
} from '../repo.type';
import {
  assertOperationMatchesStatus,
  assertSandboxLifecycleInvariant,
  extractWorkspaceClaimNameFromStorage,
  getWorkspaceClaimName,
  SandboxOpsGlobalSummaryRowSchema,
  stripCheckpointStorage
} from '../../_shared/sandboxInstance';
import {
  SandboxInstanceTableName,
  type SandboxInstanceDatabase,
  type SandboxInstanceOceanBaseRow
} from './table';

const stableStatuses = new Set<string>(sandboxStableStatusList);
const isSandboxStableStatus = (status: unknown): status is SandboxStableStatusType =>
  typeof status === 'string' && stableStatuses.has(status);

const DEFAULT_ARCHIVE_CANDIDATE_LIMIT = 50;
const MAX_ARCHIVE_CANDIDATE_LIMIT = 500;
const DEFAULT_OPS_PAGE_SIZE = 20;
const DEFAULT_TOP_TEAMS_LIMIT = 10;
const MAX_TOP_TEAMS_LIMIT = 100;

const SANDBOX_UNIQUE_KEY_NAMES = ['fg_sb_v3_provider_sandbox', 'fg_sb_v3_source_unique'] as const;

const SANDBOX_SELECT_COLUMNS = [
  '_id',
  'provider',
  'instance_id',
  'sandbox_id',
  'source_type',
  'source_id',
  'user_id',
  'status',
  'last_active_at',
  'created_at',
  'limit_json',
  'storage_json',
  'team_id',
  'version_id',
  'operation_id',
  'operation_type',
  'operation_phase',
  'operation_previous_status',
  'operation_started_at',
  'operation_heartbeat_at',
  'operation_failed_at',
  'operation_retry_after',
  'operation_error'
] as const;

// `image` 走 CAST(... AS CHAR) 单次读取原始 JSON 文本，避免 mysql2 预解码标量（如字面量镜像名 "123"）后再被二次 JSON.parse。
const SANDBOX_SELECT_FIELDS = [
  ...SANDBOX_SELECT_COLUMNS,
  sql<string | null>`CAST(image AS CHAR)`.as('image')
] as const;

type SandboxSelectRow = Omit<
  SandboxInstanceOceanBaseRow,
  'workspace_claim_name' | 'has_extra_volume_claims' | 'user_id_hash' | 'image'
> & {
  image: string | null;
};

const hashUserId = (userId: string): string =>
  createHash('sha256').update(userId, 'utf8').digest('hex');

const SANDBOX_ARCHIVE_CANDIDATE_COLUMNS = [
  '_id',
  'sandbox_id',
  'status',
  'last_active_at'
] as const;

const SANDBOX_ORPHAN_RECONCILE_COLUMNS = [
  'sandbox_id',
  'status',
  'instance_id',
  'operation_id',
  'operation_type',
  'operation_phase',
  'operation_previous_status',
  'operation_started_at',
  'operation_heartbeat_at',
  'operation_failed_at',
  'operation_retry_after',
  'operation_error',
  'storage_json'
] as const;

const SandboxOpsTeamRowSchema = z.object({
  teamId: z.string(),
  activeCount: z.number(),
  totalCount: z.number()
});

type SandboxCheckpointColumns = UpdateObject<
  SandboxInstanceDatabase,
  typeof SandboxInstanceTableName
>;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);

/**
 * 计算 `storage` 是否包含无法仅靠 `workspace_claim_name` 精确覆盖的持久卷引用（返回 `0 | 1`）。
 * 与原 `has_extra_volume_claims` 生成列及 MongoDB 点路径查询语义完全对称：
 * 仅当 `storage` 为空，或为对象且 `volumes` 缺省/`null`/空数组/单个 `name === 'workspace'` 且
 * `claimName` 为缺省/`null`/`''`/精确等于 `workspaceClaimName`（区分尾空格与大小写）的对象时返回 `0`，其余返回 `1`。
 */
const computeHasExtraVolumeClaims = (
  storage: unknown,
  workspaceClaimName: string | null
): 0 | 1 => {
  if (storage === undefined || storage === null) return 0;
  if (!isPlainRecord(storage)) return 1;

  const volumes = Object.hasOwn(storage, 'volumes') ? storage.volumes : undefined;
  if (volumes === undefined || volumes === null) return 0;
  if (!Array.isArray(volumes)) return 1;
  if (volumes.length === 0) return 0;
  if (volumes.length !== 1) return 1;

  const first = volumes[0];
  if (!isPlainRecord(first)) return 1;
  const volumeName = Object.hasOwn(first, 'name') ? first.name : undefined;
  if (volumeName !== SANDBOX_WORKSPACE_VOLUME_NAME) return 1;

  const claimName = Object.hasOwn(first, 'claimName') ? first.claimName : undefined;
  if (claimName === undefined || claimName === null || claimName === '') return 0;
  if (
    typeof claimName === 'string' &&
    workspaceClaimName !== null &&
    claimName === workspaceClaimName
  ) {
    return 0;
  }
  return 1;
};

const buildCheckpointUpdateColumns = (
  patch?: SandboxCheckpointPatch
): {
  parsed?: z.output<typeof SandboxCheckpointPatchSchema>;
  columns: SandboxCheckpointColumns;
} => {
  if (patch === undefined) {
    return { columns: {} };
  }
  const parsed = SandboxCheckpointPatchSchema.parse(patch);
  const columns: SandboxCheckpointColumns = {};
  if (parsed.storage !== undefined) {
    const stripped = stripCheckpointStorage(parsed.storage);
    const workspaceClaimName = extractWorkspaceClaimNameFromStorage(stripped);
    columns.storage_json = JSON.stringify(stripped);
    columns.workspace_claim_name = workspaceClaimName;
    columns.has_extra_volume_claims = computeHasExtraVolumeClaims(stripped, workspaceClaimName);
  }
  if (parsed.image !== undefined) {
    columns.image = JSON.stringify(parsed.image);
  }
  if (parsed.versionId !== undefined) {
    columns.version_id = parsed.versionId;
  }
  if (parsed.instanceId !== undefined) {
    columns.instance_id = parsed.instanceId;
  }
  if (parsed.limit !== undefined) {
    columns.limit_json = JSON.stringify(parsed.limit);
  }
  return { parsed, columns };
};

const applyUnsetColumns = ({
  columns,
  parsedSet,
  unset
}: {
  columns: SandboxCheckpointColumns;
  parsedSet?: z.output<typeof SandboxCheckpointPatchSchema>;
  unset?: readonly SandboxUnsetField[];
}): void => {
  if (!unset?.length) return;
  const unsetSet = new Set<SandboxUnsetField>(unset);

  if (unsetSet.has('instanceId') && parsedSet?.instanceId === undefined) {
    columns.instance_id = null;
  }

  // 与 Mongo buildSandboxUnsetFields 对称：若本轮同时覆写整个 storage，则忽略子路径 unset 避免路径冲突
  if (parsedSet?.storage !== undefined) {
    return;
  }

  const removeVolumes = unsetSet.has('storage.volumes');
  const removeMountPath = unsetSet.has('storage.mountPath');
  if (removeVolumes && removeMountPath) {
    columns.workspace_claim_name = null;
    // 先于 storage_json 更新判定：NULL 或 OBJECT 移除 volumes 后无残留卷引用置 0，非 OBJECT 原样保留故保持 1。
    columns.has_extra_volume_claims = sql<number>`CASE WHEN storage_json IS NULL OR JSON_TYPE(storage_json) = 'OBJECT' THEN 0 ELSE 1 END`;
    columns.storage_json = sql`CASE WHEN storage_json IS NOT NULL AND JSON_TYPE(storage_json) = 'OBJECT' THEN JSON_REMOVE(storage_json, '$.volumes', '$.mountPath') ELSE storage_json END`;
  } else if (removeVolumes) {
    columns.workspace_claim_name = null;
    columns.has_extra_volume_claims = sql<number>`CASE WHEN storage_json IS NULL OR JSON_TYPE(storage_json) = 'OBJECT' THEN 0 ELSE 1 END`;
    columns.storage_json = sql`CASE WHEN storage_json IS NOT NULL AND JSON_TYPE(storage_json) = 'OBJECT' THEN JSON_REMOVE(storage_json, '$.volumes') ELSE storage_json END`;
  } else if (removeMountPath) {
    columns.storage_json = sql`CASE WHEN storage_json IS NOT NULL AND JSON_TYPE(storage_json) = 'OBJECT' THEN JSON_REMOVE(storage_json, '$.mountPath') ELSE storage_json END`;
  }
};

const buildWorkspaceVolumeExistsSql = (claimName?: string): Expression<SqlBool> => {
  const claimComparison =
    claimName !== undefined
      ? sql`AND CAST(JSON_UNQUOTE(jt.vclaim_raw) AS BINARY) = CAST(${claimName} AS BINARY)`
      : sql`AND CAST(JSON_UNQUOTE(jt.vclaim_raw) AS BINARY) != CAST('' AS BINARY)`;

  // 显式以 JSON 投影并通过 CAST(... AS BINARY) 逐字节比对，避免默认 utf8mb4_general_ci 与 PAD SPACE 漂移。
  return sql<SqlBool>`(
    storage_json IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM JSON_TABLE(
        CASE
          WHEN JSON_TYPE(JSON_EXTRACT(storage_json, '$.volumes')) = 'ARRAY'
            THEN JSON_EXTRACT(storage_json, '$.volumes')
          WHEN JSON_TYPE(JSON_EXTRACT(storage_json, '$.volumes')) = 'OBJECT'
            THEN JSON_ARRAY(JSON_EXTRACT(storage_json, '$.volumes'))
          ELSE JSON_ARRAY()
        END,
        '$[*]' COLUMNS(
          vname_raw JSON PATH '$.name',
          vclaim_raw JSON PATH '$.claimName'
        )
      ) AS jt
      WHERE jt.vname_raw IS NOT NULL
        AND JSON_TYPE(jt.vname_raw) = 'STRING'
        AND CAST(JSON_UNQUOTE(jt.vname_raw) AS BINARY) = CAST(${SANDBOX_WORKSPACE_VOLUME_NAME} AS BINARY)
        AND jt.vclaim_raw IS NOT NULL
        AND JSON_TYPE(jt.vclaim_raw) = 'STRING'
        ${claimComparison}
    )
  )`;
};

const buildWorkspaceClaimWhere = (claimName?: string): Expression<SqlBool> | undefined => {
  if (!claimName) {
    return undefined;
  }
  return buildWorkspaceVolumeExistsSql(claimName);
};

const buildSandboxOpsErrorExpr = (
  eb: ExpressionBuilder<SandboxInstanceDatabase, typeof SandboxInstanceTableName>,
  now: Date,
  policy: SandboxOpsStaleErrorPolicy
): Expression<SqlBool> => {
  const defaultStaleBefore = new Date(now.getTime() - policy.staleOperationTimeoutMs);
  const createStaleBefore = new Date(now.getTime() - policy.createUncertainTimeoutMs);
  const noRetryAfter = eb('operation_retry_after', 'is', null);
  const hasHeartbeat = eb('operation_heartbeat_at', 'is not', null);

  const staleDefaultBranch =
    policy.inFlightCreatePhases.length > 0
      ? eb.and([
          noRetryAfter,
          hasHeartbeat,
          eb('operation_heartbeat_at', '<=', defaultStaleBefore),
          eb.not(
            eb.or(
              policy.inFlightCreatePhases.map((item) =>
                eb.and([
                  eb('status', '=', item.status),
                  eb('operation_phase', 'is not', null),
                  eb('operation_phase', '=', item.phase),
                  ...(item.previousStatus !== undefined
                    ? [
                        eb('operation_previous_status', 'is not', null),
                        eb('operation_previous_status', '=', item.previousStatus)
                      ]
                    : [])
                ])
              )
            )
          )
        ])
      : eb.and([
          noRetryAfter,
          hasHeartbeat,
          eb('operation_heartbeat_at', '<=', defaultStaleBefore)
        ]);

  return eb.or([
    eb.and([eb('operation_error', 'is not', null), eb('operation_error', '!=', '')]),
    eb('operation_failed_at', 'is not', null),
    eb.and([eb('operation_retry_after', 'is not', null), eb('operation_retry_after', '<=', now)]),
    eb.and([noRetryAfter, hasHeartbeat, eb('operation_heartbeat_at', '<=', createStaleBefore)]),
    staleDefaultBranch
  ]);
};

const buildSandboxImageMatchSql = (
  imageForms: readonly SandboxImageStoredForm[]
): Expression<SqlBool> => {
  const branches = imageForms.map((form) =>
    typeof form === 'string'
      ? sql<SqlBool>`(image IS NOT NULL AND JSON_TYPE(image) = 'STRING' AND CAST(JSON_UNQUOTE(image) AS BINARY) = CAST(${form} AS BINARY))`
      : sql<SqlBool>`(
          image IS NOT NULL
          AND JSON_TYPE(image) = 'OBJECT'
          AND JSON_TYPE(JSON_EXTRACT(image, '$.repository')) = 'STRING'
          AND CAST(JSON_UNQUOTE(JSON_EXTRACT(image, '$.repository')) AS BINARY) = CAST(${form.repository} AS BINARY)
          AND CAST((
            CASE
              WHEN JSON_EXTRACT(image, '$.tag') IS NULL OR JSON_TYPE(JSON_EXTRACT(image, '$.tag')) = 'NULL'
                THEN ''
              WHEN JSON_TYPE(JSON_EXTRACT(image, '$.tag')) = 'STRING'
                THEN JSON_UNQUOTE(JSON_EXTRACT(image, '$.tag'))
              ELSE '__sandbox_non_string_tag__'
            END
          ) AS BINARY) = CAST(${form.tag ?? ''} AS BINARY)
        )`
  );
  // 历史对象缺失 repository 时 JSON_EXTRACT/JSON_TYPE 返回 NULL，外层 COALESCE 将 UNKNOWN 归一为 FALSE，
  // 确保 NOT (...) 与 Mongo/展示层一致，将 image = {} 等不完整对象计为旧镜像。
  return sql<SqlBool>`COALESCE((${sql.join(branches, sql` OR `)}), FALSE)`;
};

const hasAnyOperationColumn = (row: {
  operation_id: string | null;
  operation_type: string | null;
  operation_phase: string | null;
  operation_previous_status: string | null;
  operation_started_at: Date | null;
  operation_heartbeat_at: Date | null;
  operation_failed_at: Date | null;
  operation_retry_after: Date | null;
  operation_error: string | null;
}): boolean =>
  row.operation_id !== null ||
  row.operation_type !== null ||
  row.operation_phase !== null ||
  row.operation_previous_status !== null ||
  row.operation_started_at !== null ||
  row.operation_heartbeat_at !== null ||
  row.operation_failed_at !== null ||
  row.operation_retry_after !== null ||
  row.operation_error !== null;

/** SandboxInstance 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseSandboxInstanceRepository
  extends OceanBaseRepositoryBase<
    SandboxInstanceDatabase,
    typeof SandboxInstanceTableName,
    typeof SandboxInstanceReadSchema
  >
  implements SandboxInstanceRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: SandboxInstanceTableName,
      readSchema: SandboxInstanceReadSchema,
      runtime
    });
  }

  private mapRow(row: SandboxSelectRow) {
    return {
      _id: row._id,
      provider: row.provider,
      instanceId: row.instance_id,
      sandboxId: row.sandbox_id,
      sourceType: row.source_type,
      sourceId: row.source_id,
      userId: row.user_id,
      status: row.status,
      lastActiveAt: row.last_active_at,
      createdAt: row.created_at,
      limit: parseOceanBaseJsonColumn(row.limit_json),
      storage: parseOceanBaseJsonColumn(row.storage_json),
      teamId: row.team_id,
      image: parseOceanBaseJsonColumn(row.image),
      versionId: row.version_id,
      operation: hasAnyOperationColumn(row)
        ? {
            id: row.operation_id,
            type: row.operation_type,
            phase: row.operation_phase,
            previousStatus: row.operation_previous_status,
            startedAt: row.operation_started_at,
            heartbeatAt: row.operation_heartbeat_at,
            failedAt: row.operation_failed_at,
            retryAfter: row.operation_retry_after,
            error: row.operation_error
          }
        : undefined
    };
  }

  private mapArchiveCandidateRow(
    row: Pick<SandboxInstanceOceanBaseRow, (typeof SANDBOX_ARCHIVE_CANDIDATE_COLUMNS)[number]>
  ) {
    return {
      _id: row._id,
      sandboxId: row.sandbox_id,
      status: row.status,
      lastActiveAt: row.last_active_at
    };
  }

  private mapOrphanSnapshotRow(
    row: Pick<SandboxInstanceOceanBaseRow, (typeof SANDBOX_ORPHAN_RECONCILE_COLUMNS)[number]>
  ) {
    return {
      sandboxId: row.sandbox_id,
      status: row.status,
      instanceId: row.instance_id,
      operation: hasAnyOperationColumn(row) ? { id: row.operation_id } : undefined,
      storage: parseOceanBaseJsonColumn(row.storage_json)
    };
  }

  private resolveRecordFilter(
    resource: SandboxResourceRef
  ): { byId: string } | { provider: string; sandboxId: string } | null {
    if (resource._id !== undefined) {
      const normalizedId = this.tryNormalizeId(resource._id);
      if (normalizedId === null) {
        return null;
      }
      return { byId: normalizedId };
    }
    return {
      provider: resource.provider ?? SANDBOX_PROVIDER,
      sandboxId: resource.sandboxId
    };
  }

  private buildRecordWhere(
    eb: ExpressionBuilder<SandboxInstanceDatabase, typeof SandboxInstanceTableName>,
    filter: { byId: string } | { provider: string; sandboxId: string }
  ): Expression<SqlBool> {
    if ('byId' in filter) {
      return eb('_id', '=', filter.byId);
    }
    return eb.and([eb('provider', '=', filter.provider), eb('sandbox_id', '=', filter.sandboxId)]);
  }

  async createProvisioning({
    data,
    tx
  }: { data: CreateSandboxProvisioningWriteInput } & DbWriteOptions): Promise<{
    instance: SandboxInstanceDTO | null;
    created: boolean;
  }> {
    const executor = this.db(tx);
    const parsed = CreateSandboxProvisioningWriteSchema.parse(data);
    const id = createEntityId();
    const now = new Date();
    const operationId = randomUUID();
    const strippedStorage =
      parsed.storage !== undefined ? stripCheckpointStorage(parsed.storage) : undefined;
    const workspaceClaimName = extractWorkspaceClaimNameFromStorage(strippedStorage);
    const hasExtraVolumeClaims = computeHasExtraVolumeClaims(strippedStorage, workspaceClaimName);

    assertSandboxLifecycleInvariant({
      status: SandboxInstanceStatusEnum.provisioning,
      operationType: SandboxOperationTypeEnum.provision
    });

    try {
      await this.withUniqueConflict(
        () =>
          executor
            .insertInto(SandboxInstanceTableName)
            .values({
              _id: id,
              provider: SANDBOX_PROVIDER,
              instance_id: parsed.instanceId ?? null,
              sandbox_id: parsed.sandboxId,
              source_type: parsed.sourceType,
              source_id: parsed.sourceId,
              user_id: parsed.userId,
              status: SandboxInstanceStatusEnum.provisioning,
              last_active_at: now,
              created_at: now,
              limit_json: parsed.limit !== undefined ? JSON.stringify(parsed.limit) : null,
              storage_json: strippedStorage !== undefined ? JSON.stringify(strippedStorage) : null,
              workspace_claim_name: workspaceClaimName,
              has_extra_volume_claims: hasExtraVolumeClaims,
              team_id: parsed.teamId,
              image: parsed.image !== undefined ? JSON.stringify(parsed.image) : null,
              version_id: parsed.versionId ?? null,
              operation_id: operationId,
              operation_type: SandboxOperationTypeEnum.provision,
              operation_phase: 'claimed',
              operation_previous_status: null,
              operation_started_at: now,
              operation_heartbeat_at: now,
              operation_failed_at: null,
              operation_retry_after: null,
              operation_error: null
            })
            .execute(),
        { table: SandboxInstanceTableName }
      );

      const instance = this.parseRow({
        _id: id,
        provider: SANDBOX_PROVIDER,
        instanceId: parsed.instanceId,
        sandboxId: parsed.sandboxId,
        sourceType: parsed.sourceType,
        sourceId: parsed.sourceId,
        userId: parsed.userId,
        status: SandboxInstanceStatusEnum.provisioning,
        lastActiveAt: now,
        createdAt: now,
        limit: parsed.limit,
        storage: strippedStorage,
        teamId: parsed.teamId,
        image: parsed.image,
        versionId: parsed.versionId,
        operation: {
          id: operationId,
          type: SandboxOperationTypeEnum.provision,
          phase: 'claimed',
          startedAt: now,
          heartbeatAt: now
        }
      });

      return { instance, created: true };
    } catch (error) {
      if (!isDbUniqueConflictError(error)) {
        throw error;
      }
      const isBusinessConflict = this.isUniqueConflictOnKey({
        error,
        table: SandboxInstanceTableName,
        keyNames: SANDBOX_UNIQUE_KEY_NAMES
      });
      if (!isBusinessConflict) {
        throw error;
      }
      if (tx !== undefined) {
        throw new DbTransactionConflictError(
          error,
          `${this.tableName} concurrent createProvisioning conflict inside transaction`
        );
      }
      const existing = await this.findBySource({
        sourceType: parsed.sourceType,
        sourceId: parsed.sourceId,
        userId: parsed.userId
      });
      return { instance: existing, created: false };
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
    const writeTx = this.prepareWriteTx(tx);
    assertOperationMatchesStatus(status, type);
    const recordFilter = this.resolveRecordFilter(resource);
    if (recordFilter === null) return null;

    if (
      resource.status === UNKNOWN_ENUM_VALUE ||
      (resource.sourceType !== undefined && !isSandboxSourceType(resource.sourceType)) ||
      resource.operation?.type === UNKNOWN_ENUM_VALUE ||
      resource.operation?.previousStatus === UNKNOWN_ENUM_VALUE
    ) {
      return null;
    }

    const now = new Date();
    const operationId = randomUUID();
    const prevOpStatus = resource.operation?.previousStatus;
    const derivedPreviousStatus: SandboxStableStatusType | undefined =
      previousStatus ??
      (isSandboxStableStatus(resource.status)
        ? resource.status
        : isSandboxStableStatus(prevOpStatus)
          ? prevOpStatus
          : undefined);
    const nextPhase =
      phase ??
      (resource.status === status && resource.operation?.type === type
        ? resource.operation.phase
        : 'claimed');
    const { columns: setColumns } = buildCheckpointUpdateColumns(set);

    const workspaceClaimName =
      matchInstanceIdentity && resource.status === SandboxInstanceStatusEnum.running
        ? getWorkspaceClaimName(resource.storage)
        : undefined;
    const workspaceWhere = buildWorkspaceClaimWhere(workspaceClaimName);

    return writeTx.run(async (db) => {
      let query = db
        .updateTable(SandboxInstanceTableName)
        .set({
          ...setColumns,
          status,
          operation_id: operationId,
          operation_type: type,
          operation_phase: nextPhase,
          operation_previous_status: derivedPreviousStatus ?? null,
          operation_started_at: now,
          operation_heartbeat_at: now,
          operation_failed_at: null,
          operation_retry_after: null,
          operation_error: null
        })
        .where((eb) => this.buildRecordWhere(eb, recordFilter));

      if (resource.status !== undefined) {
        query = query.where('status', '=', resource.status);
      } else {
        query = query.where('status', 'in', [...sandboxInstanceStatusList]);
      }

      if (resource.sourceType !== undefined) {
        query = query.where('source_type', '=', resource.sourceType);
      } else {
        query = query.where('source_type', 'in', [...sandboxSourceTypeList]);
      }

      if (!resource.operation?.id) {
        query = query.where('operation_id', 'is', null);
      } else {
        const expectedOpId = resource.operation.id;
        const expectedOpType =
          resource.operation.type && resource.operation.type !== UNKNOWN_ENUM_VALUE
            ? resource.operation.type
            : undefined;
        const expectedPrevStatus =
          resource.operation.previousStatus &&
          resource.operation.previousStatus !== UNKNOWN_ENUM_VALUE
            ? resource.operation.previousStatus
            : undefined;

        query = query.where('operation_id', '=', expectedOpId);
        if (expectedOpType !== undefined) {
          query = query.where('operation_type', '=', expectedOpType);
        } else {
          query = query.where('operation_type', 'in', [...sandboxOperationTypeList]);
        }
        if (expectedPrevStatus !== undefined) {
          query = query.where('operation_previous_status', '=', expectedPrevStatus);
        } else {
          query = query.where((eb) =>
            eb.or([
              eb('operation_previous_status', 'is', null),
              eb('operation_previous_status', 'in', [...sandboxStableStatusList])
            ])
          );
        }
      }

      if (matchLastActiveAt && resource.lastActiveAt) {
        query = query.where('last_active_at', '=', resource.lastActiveAt);
      }

      if (matchInstanceIdentity && resource.status === SandboxInstanceStatusEnum.running) {
        if (resource.instanceId) {
          query = query.where('instance_id', '=', resource.instanceId);
        } else {
          query = query.where((eb) =>
            eb.or([eb('instance_id', 'is', null), eb('instance_id', '=', '')])
          );
        }
        if (workspaceWhere !== undefined) {
          query = query.where(workspaceWhere);
        }
      }

      const updateRes = await query.executeTakeFirst();
      if (Number(updateRes.numUpdatedRows ?? 0n) === 0) {
        return null;
      }

      const updatedRow = await db
        .selectFrom(SandboxInstanceTableName)
        .select([...SANDBOX_SELECT_FIELDS])
        .where((eb) => this.buildRecordWhere(eb, recordFilter))
        .limit(1)
        .executeTakeFirst();

      return updatedRow !== undefined ? this.parseRow(this.mapRow(updatedRow)) : null;
    });
  }

  async advanceOperation({
    resource,
    operationId,
    status,
    phase,
    set,
    tx
  }: AdvanceSandboxOperationInput & DbWriteOptions): Promise<SandboxInstanceDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const recordFilter = this.resolveRecordFilter(resource);
    if (recordFilter === null) return null;

    const { columns: setColumns } = buildCheckpointUpdateColumns(set);

    return writeTx.run(async (db) => {
      const updateRes = await db
        .updateTable(SandboxInstanceTableName)
        .set({
          ...setColumns,
          operation_phase: phase,
          operation_heartbeat_at: new Date(),
          operation_failed_at: null,
          operation_retry_after: null,
          operation_error: null
        })
        .where((eb) => this.buildRecordWhere(eb, recordFilter))
        .where('status', '=', status)
        .where('operation_id', '=', operationId)
        .executeTakeFirst();

      if (Number(updateRes.numUpdatedRows ?? 0n) === 0) {
        return null;
      }

      const updatedRow = await db
        .selectFrom(SandboxInstanceTableName)
        .select([...SANDBOX_SELECT_FIELDS])
        .where((eb) => this.buildRecordWhere(eb, recordFilter))
        .limit(1)
        .executeTakeFirst();

      return updatedRow !== undefined ? this.parseRow(this.mapRow(updatedRow)) : null;
    });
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
    const executor = this.db(tx);
    const recordFilter = this.resolveRecordFilter(resource);
    if (recordFilter === null) return false;

    const res = await executor
      .updateTable(SandboxInstanceTableName)
      .set({ operation_heartbeat_at: new Date() })
      .where((eb) => this.buildRecordWhere(eb, recordFilter))
      .where('status', '=', status)
      .where('operation_id', '=', operationId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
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
    const executor = this.db(tx);
    const validRetryAfter = PersistedDateSchema.parse(retryAfter);
    const recordFilter = this.resolveRecordFilter(resource);
    if (recordFilter === null) return false;

    const now = new Date();
    const res = await executor
      .updateTable(SandboxInstanceTableName)
      .set({
        operation_failed_at: now,
        operation_error: error,
        operation_retry_after: validRetryAfter,
        operation_heartbeat_at: now
      })
      .where((eb) => this.buildRecordWhere(eb, recordFilter))
      .where('status', '=', status)
      .where('operation_id', '=', operationId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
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
    const writeTx = this.prepareWriteTx(tx);
    assertSandboxLifecycleInvariant({ status, operationType: undefined });
    const recordFilter = this.resolveRecordFilter(resource);
    if (recordFilter === null) return null;

    const { parsed: parsedSet, columns: setColumns } = buildCheckpointUpdateColumns(set);
    applyUnsetColumns({ columns: setColumns, parsedSet, unset });

    return writeTx.run(async (db) => {
      const updateRes = await db
        .updateTable(SandboxInstanceTableName)
        .set({
          ...setColumns,
          status,
          ...(touchActive ? { last_active_at: new Date() } : {}),
          operation_id: null,
          operation_type: null,
          operation_phase: null,
          operation_previous_status: null,
          operation_started_at: null,
          operation_heartbeat_at: null,
          operation_failed_at: null,
          operation_retry_after: null,
          operation_error: null
        })
        .where((eb) => this.buildRecordWhere(eb, recordFilter))
        .where('status', '=', fromStatus)
        .where('operation_id', '=', operationId)
        .executeTakeFirst();

      if (Number(updateRes.numUpdatedRows ?? 0n) === 0) {
        return null;
      }

      const updatedRow = await db
        .selectFrom(SandboxInstanceTableName)
        .select([...SANDBOX_SELECT_FIELDS])
        .where((eb) => this.buildRecordWhere(eb, recordFilter))
        .limit(1)
        .executeTakeFirst();

      return updatedRow !== undefined ? this.parseRow(this.mapRow(updatedRow)) : null;
    });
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
    const executor = this.db(tx);
    const recordFilter = this.resolveRecordFilter(resource);
    if (recordFilter === null) return 0;

    const res = await executor
      .deleteFrom(SandboxInstanceTableName)
      .where((eb) => this.buildRecordWhere(eb, recordFilter))
      .where('status', '=', status ?? SandboxInstanceStatusEnum.deleting)
      .where('operation_id', '=', operationId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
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
    const writeTx = this.prepareWriteTx(tx);
    const workspaceWhere = buildWorkspaceClaimWhere(expectedWorkspaceClaimName);

    return writeTx.run(async (db) => {
      let updateQuery = db
        .updateTable(SandboxInstanceTableName)
        .set({ last_active_at: new Date() })
        .where('provider', '=', SANDBOX_PROVIDER)
        .where('sandbox_id', '=', sandboxId)
        .where('source_type', '=', sourceType)
        .where('source_id', '=', sourceId)
        .where('user_id_hash', '=', hashUserId(userId))
        .where('user_id', '=', userId)
        .where('status', '=', SandboxInstanceStatusEnum.running)
        .where('operation_id', 'is', null);

      if (workspaceWhere !== undefined) {
        updateQuery = updateQuery.where(workspaceWhere);
      }

      const updateRes = await updateQuery.executeTakeFirst();
      if (Number(updateRes.numUpdatedRows ?? 0n) === 0) {
        return null;
      }

      const updatedRow = await db
        .selectFrom(SandboxInstanceTableName)
        .select([...SANDBOX_SELECT_FIELDS])
        .where('provider', '=', SANDBOX_PROVIDER)
        .where('sandbox_id', '=', sandboxId)
        .limit(1)
        .executeTakeFirst();

      return updatedRow !== undefined ? this.parseRow(this.mapRow(updatedRow)) : null;
    });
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
    const writeTx = this.prepareWriteTx(tx);

    return writeTx.run(async (db) => {
      const updateRes = await this.withUniqueConflict(
        () =>
          db
            .updateTable(SandboxInstanceTableName)
            .set({
              source_type: sourceType,
              source_id: sourceId,
              user_id: userId,
              ...(teamId !== undefined ? { team_id: teamId } : {}),
              ...(instanceId !== undefined ? { instance_id: instanceId } : {}),
              ...(image !== undefined ? { image: JSON.stringify(image.trim()) } : {}),
              ...(versionId !== undefined ? { version_id: versionId } : {}),
              ...(touchActive ? { last_active_at: new Date() } : {})
            })
            .where('provider', '=', SANDBOX_PROVIDER)
            .where('sandbox_id', '=', sandboxId)
            .where('status', '=', SandboxInstanceStatusEnum.running)
            .where('operation_id', 'is', null)
            .executeTakeFirst(),
        { table: SandboxInstanceTableName }
      );

      if (Number(updateRes.numUpdatedRows ?? 0n) === 0) {
        return null;
      }

      const updatedRow = await db
        .selectFrom(SandboxInstanceTableName)
        .select([...SANDBOX_SELECT_FIELDS])
        .where('provider', '=', SANDBOX_PROVIDER)
        .where('sandbox_id', '=', sandboxId)
        .limit(1)
        .executeTakeFirst();

      return updatedRow !== undefined ? this.parseRow(this.mapRow(updatedRow)) : null;
    });
  }

  async backfillTeamId({
    sandboxId,
    teamId,
    tx
  }: { sandboxId: string; teamId: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const res = await executor
      .updateTable(SandboxInstanceTableName)
      .set({ team_id: teamId })
      .where('provider', '=', SANDBOX_PROVIDER)
      .where('sandbox_id', '=', sandboxId)
      .where('team_id', 'is', null)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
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
    const executor = this.readDb({ tx, useReadReplica });
    let query = executor
      .selectFrom(SandboxInstanceTableName)
      .select([...SANDBOX_SELECT_FIELDS])
      .where('provider', '=', SANDBOX_PROVIDER)
      .where('sandbox_id', '=', sandboxId);

    if (status !== undefined) {
      query = query.where('status', '=', status);
    }

    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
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
    const executor = this.readDb({ tx, useReadReplica });
    let query = executor
      .selectFrom(SandboxInstanceTableName)
      .select([...SANDBOX_SELECT_FIELDS])
      .where('provider', '=', SANDBOX_PROVIDER)
      .where('sandbox_id', '=', sandboxId)
      .where('source_type', '=', sourceType)
      .where('source_id', '=', sourceId);

    if (status !== undefined) {
      query = query.where('status', '=', status);
    }

    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async existsBySandboxId({
    sandboxId,
    tx,
    useReadReplica
  }: { sandboxId: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const row = await executor
      .selectFrom(SandboxInstanceTableName)
      .select('_id')
      .where('provider', '=', SANDBOX_PROVIDER)
      .where('sandbox_id', '=', sandboxId)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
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
    const executor = this.readDb({ tx, useReadReplica });
    let query = executor
      .selectFrom(SandboxInstanceTableName)
      .select([...SANDBOX_SELECT_FIELDS])
      .where('source_type', '=', sourceType)
      .where('source_id', '=', sourceId)
      .where('user_id_hash', '=', hashUserId(userId))
      .where('user_id', '=', userId);

    if (status !== undefined) {
      query = query.where('status', '=', status);
    }

    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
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
    const executor = this.readDb({ tx, useReadReplica });
    if (sourceType === ChatSourceTypeEnum.chatAgentHelper) {
      throw new Error('ChatAgentHelper source does not support sandbox resources');
    }
    if (!isSandboxSourceType(sourceType)) {
      const exhaustiveCheck: never = sourceType;
      throw new Error(`Unsupported sandbox source type: ${exhaustiveCheck}`);
    }

    const rows = await executor
      .selectFrom(SandboxInstanceTableName)
      .select([...SANDBOX_SELECT_FIELDS])
      .where('source_type', '=', sourceType)
      .where('source_id', '=', sourceId)
      .$if(Boolean(userId), (qb) =>
        qb.where('user_id_hash', '=', hashUserId(userId!)).where('user_id', '=', userId!)
      )
      .execute();
    return this.parseList(rows.map((row) => this.mapRow(row)));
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
    const executor = this.readDb({ tx, useReadReplica });
    const row = await executor
      .selectFrom(SandboxInstanceTableName)
      .select('_id')
      .where((eb) =>
        eb.or([
          eb.and([
            eb('source_type', '=', source.sourceType),
            eb('source_id', '=', source.sourceId),
            eb('user_id_hash', '=', hashUserId(source.userId)),
            eb('user_id', '=', source.userId)
          ]),
          eb.and([eb('provider', '=', SANDBOX_PROVIDER), eb('sandbox_id', '=', sandboxId)])
        ])
      )
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async findInactiveRunning({
    inactiveBefore,
    tx,
    useReadReplica
  }: { inactiveBefore: Date } & DbReadOptions): Promise<SandboxInstanceDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const validBefore = PersistedDateSchema.parse(inactiveBefore);
    const rows = await executor
      .selectFrom(SandboxInstanceTableName)
      .select([...SANDBOX_SELECT_FIELDS])
      .where('status', '=', SandboxInstanceStatusEnum.running)
      .where('last_active_at', '<', validBefore)
      .where('operation_id', 'is', null)
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  private buildArchiveCandidateWhere(
    eb: ExpressionBuilder<SandboxInstanceDatabase, typeof SandboxInstanceTableName>,
    params: {
      statuses: readonly SandboxArchiveCandidateStatus[];
      inactiveBefore?: Date;
      activeAtOrBefore?: Date;
    }
  ): Expression<SqlBool> {
    const validInactiveBefore =
      params.inactiveBefore !== undefined
        ? PersistedDateSchema.parse(params.inactiveBefore)
        : undefined;
    const validActiveAtOrBefore =
      params.activeAtOrBefore !== undefined
        ? PersistedDateSchema.parse(params.activeAtOrBefore)
        : undefined;

    const conditions: Expression<SqlBool>[] = [
      eb('status', 'in', [...params.statuses]),
      eb('operation_id', 'is', null)
    ];
    if (validInactiveBefore !== undefined) {
      conditions.push(eb('last_active_at', '<', validInactiveBefore));
    }
    if (validActiveAtOrBefore !== undefined) {
      conditions.push(eb('last_active_at', '<=', validActiveAtOrBefore));
    }
    return eb.and(conditions);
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
    const executor = this.readDb({ tx, useReadReplica });
    if (statuses.length === 0) return 0;

    const row = await executor
      .selectFrom(SandboxInstanceTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where((eb) =>
        this.buildArchiveCandidateWhere(eb, { statuses, inactiveBefore, activeAtOrBefore })
      )
      .executeTakeFirstOrThrow();

    return Number(row.count);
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
    const executor = this.readDb({ tx, useReadReplica });
    if (statuses.length === 0) return { items: [] };

    const validCursor =
      cursor !== undefined ? SandboxArchiveCandidateCursorSchema.parse(cursor) : undefined;
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_ARCHIVE_CANDIDATE_LIMIT,
      maxLimit: MAX_ARCHIVE_CANDIDATE_LIMIT
    });
    const normalizedCursorId =
      validCursor !== undefined ? this.normalizeId(validCursor.id) : undefined;

    const rows = await executor
      .selectFrom(SandboxInstanceTableName)
      .select([...SANDBOX_ARCHIVE_CANDIDATE_COLUMNS])
      .where((eb) => {
        const baseWhere = this.buildArchiveCandidateWhere(eb, {
          statuses,
          inactiveBefore,
          activeAtOrBefore
        });
        if (validCursor === undefined || normalizedCursorId === undefined) {
          return baseWhere;
        }
        return eb.and([
          baseWhere,
          eb.or([
            eb('last_active_at', '>', validCursor.lastActiveAt),
            eb.and([
              eb('last_active_at', '=', validCursor.lastActiveAt),
              eb('_id', '>', normalizedCursorId)
            ])
          ])
        ]);
      })
      .orderBy('last_active_at', 'asc')
      .orderBy('_id', 'asc')
      .limit(safeLimit + 1)
      .execute();

    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    const items = this.parseList(
      pageRows.map((row) => this.mapArchiveCandidateRow(row)),
      SandboxArchiveCandidateReadSchema
    );
    const lastRawRow = hasMore ? pageRows[pageRows.length - 1] : undefined;
    const nextCursor =
      lastRawRow !== undefined
        ? {
            lastActiveAt: PersistedDateSchema.parse(lastRawRow.last_active_at),
            id: EntityIdSchema.parse(lastRawRow._id)
          }
        : undefined;

    return nextCursor !== undefined ? { items, nextCursor } : { items };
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
    const executor = this.readDb({ tx, useReadReplica });
    if (statuses.length === 0) return [];
    const validHeartbeatBefore = PersistedDateSchema.parse(heartbeatBefore);
    const validNow = now !== undefined ? PersistedDateSchema.parse(now) : new Date();
    const uniqueRetryPhases = retryPhases ? dedupeNonEmptyStrings(retryPhases) : [];

    const rows = await executor
      .selectFrom(SandboxInstanceTableName)
      .select([...SANDBOX_SELECT_FIELDS])
      .where('status', 'in', [...statuses])
      .where((eb) =>
        eb.or([
          eb.and([
            eb('operation_heartbeat_at', 'is not', null),
            eb('operation_heartbeat_at', '<=', validHeartbeatBefore),
            eb('operation_retry_after', 'is', null)
          ]),
          eb.and([
            eb('operation_retry_after', 'is not', null),
            eb('operation_retry_after', '<=', validNow)
          ]),
          ...(uniqueRetryPhases.length > 0
            ? [
                eb.and([
                  eb('operation_phase', 'in', uniqueRetryPhases),
                  eb('operation_retry_after', 'is', null)
                ])
              ]
            : [])
        ])
      )
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async countActive(params?: { teamId?: string } & DbReadOptions): Promise<number> {
    const executor = this.readDb({
      tx: params?.tx,
      useReadReplica: params?.useReadReplica
    });

    let query = executor
      .selectFrom(SandboxInstanceTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('status', 'in', [...sandboxActiveStatusList]);

    if (params?.teamId) {
      query = query.where('team_id', '=', params.teamId);
    }

    const row = await query.executeTakeFirstOrThrow();
    return Number(row.count);
  }

  async findOrphanReconcileSnapshotsBySandboxIds({
    sandboxIds,
    tx,
    useReadReplica
  }: { sandboxIds: readonly string[] } & DbReadOptions): Promise<
    SandboxOrphanReconcileSnapshotDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = dedupeNonEmptyStrings(sandboxIds);
    if (uniqueIds.length === 0) return [];

    const snapshots: SandboxOrphanReconcileSnapshotDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(SandboxInstanceTableName)
        .select([...SANDBOX_ORPHAN_RECONCILE_COLUMNS])
        .where('provider', '=', SANDBOX_PROVIDER)
        .where('sandbox_id', 'in', chunk)
        .execute();

      for (const row of rows) {
        const parsed = SandboxOrphanReconcileSnapshotReadSchema.safeParse(
          this.mapOrphanSnapshotRow(row)
        );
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
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueClaimNames = dedupeNonEmptyStrings(claimNames);
    if (uniqueClaimNames.length === 0) return [];

    const targetSet = new Set(uniqueClaimNames);
    const matched = new Set<string>();

    for (const chunk of this.chunkBatch(uniqueClaimNames)) {
      const chunkJsonBytes = Buffer.from(JSON.stringify(chunk), 'utf8');
      const boundClaims = chunk.map(
        (claimName) =>
          sql`CONVERT(${Buffer.from(claimName, 'utf8')} USING utf8mb4) COLLATE utf8mb4_bin`
      );
      // 拆为两条独立索引查询：常规单卷走 fg_sb_v3_ws_claim，异构/多卷走 fg_sb_v3_extra_claims，
      // 避免 OR 无索引 JSON 谓词导致 fg_sb_v3_ws_claim 失效并退化为 TABLE FULL SCAN；
      // IN 参数经 Buffer + CONVERT 无损绑定，防止 mysql2 文本协议在 NO_BACKSLASH_ESCAPES 下翻倍反斜杠。
      const directRows = await executor
        .selectFrom(SandboxInstanceTableName)
        .select('storage_json')
        .where(sql<SqlBool>`\`workspace_claim_name\` IN (${sql.join(boundClaims)})`)
        .execute();
      const extraRows = await executor
        .selectFrom(SandboxInstanceTableName)
        .select('storage_json')
        .where('has_extra_volume_claims', '=', 1)
        .where((eb) =>
          eb.and([
            eb('storage_json', 'is not', null),
            eb.or([
              sql<SqlBool>`JSON_OVERLAPS(JSON_EXTRACT(storage_json, '$**.claimName'), CAST(CONVERT(${chunkJsonBytes} USING utf8mb4) AS JSON))`,
              sql<SqlBool>`JSON_OVERLAPS(JSON_EXTRACT(storage_json, '$**.claimName[*]'), CAST(CONVERT(${chunkJsonBytes} USING utf8mb4) AS JSON))`,
              sqlLikeWithEscape(sql`CAST(storage_json AS CHAR)`, '%"claimName": [%'),
              sqlLikeWithEscape(sql`CAST(storage_json AS CHAR)`, '%"claimName":[%')
            ])
          ])
        )
        .execute();

      for (const row of [...directRows, ...extraRows]) {
        const storage = parseOceanBaseJsonColumn(row.storage_json);
        for (const claimName of extractSandboxVolumeClaimNamesFromDoc({ storage })) {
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
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueSkillIds = dedupeNonEmptyStrings(skillIds);
    if (uniqueSkillIds.length === 0) return [];

    const rows: SandboxSelectRow[] = [];
    for (const chunk of this.chunkBatch(uniqueSkillIds)) {
      const batchRows = await executor
        .selectFrom(SandboxInstanceTableName)
        .select([...SANDBOX_SELECT_FIELDS])
        .where('source_type', '=', ChatSourceTypeEnum.skillEdit)
        .where('source_id', 'in', chunk)
        .execute();
      rows.push(...batchRows);
    }

    return this.parseList(rows.map((row) => this.mapRow(row)));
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
    const executor = this.readDb({ tx, useReadReplica: useReadReplica ?? true });
    const validNow = PersistedDateSchema.parse(now);
    const safeTopTeamsLimit = clampQueryLimit(topTeamsLimit, {
      defaultLimit: DEFAULT_TOP_TEAMS_LIMIT,
      maxLimit: MAX_TOP_TEAMS_LIMIT
    });
    const sbEb = expressionBuilder<SandboxInstanceDatabase, typeof SandboxInstanceTableName>();
    const isErrorExpr = buildSandboxOpsErrorExpr(sbEb, validNow, staleErrorPolicy);

    const outdatedImageSelect =
      currentImageForms && currentImageForms.length > 0
        ? sql<
            string | number
          >`SUM(CASE WHEN status IN (${sql.join([SandboxInstanceStatusEnum.running, SandboxInstanceStatusEnum.stopped])}) AND NOT ${buildSandboxImageMatchSql(currentImageForms)} THEN 1 ELSE 0 END)`
        : sql<number>`0`;

    const activeStatusesSql = sql.join([...sandboxActiveStatusList]);
    const transitionalStatusesSql = sql.join([...sandboxTransitionalStatusList]);

    const [globalRow, teamResult] = await this.runReadPair({
      tx,
      runFirst: () =>
        executor
          .selectFrom(SandboxInstanceTableName)
          .select((eb) => [
            eb.fn.countAll<string>().as('total'),
            sql<
              string | number
            >`SUM(CASE WHEN status IN (${activeStatusesSql}) THEN 1 ELSE 0 END)`.as('active_count'),
            sql<
              string | number
            >`SUM(CASE WHEN status = ${SandboxInstanceStatusEnum.running} THEN 1 ELSE 0 END)`.as(
              'running'
            ),
            sql<
              string | number
            >`SUM(CASE WHEN status = ${SandboxInstanceStatusEnum.stopped} THEN 1 ELSE 0 END)`.as(
              'stopped'
            ),
            sql<
              string | number
            >`SUM(CASE WHEN status = ${SandboxInstanceStatusEnum.archived} THEN 1 ELSE 0 END)`.as(
              'archived'
            ),
            sql<
              string | number
            >`SUM(CASE WHEN status IN (${transitionalStatusesSql}) THEN 1 ELSE 0 END)`.as(
              'transitional'
            ),
            sql<
              string | number
            >`SUM(CASE WHEN status IN (${transitionalStatusesSql}) AND (${isErrorExpr}) THEN 1 ELSE 0 END)`.as(
              'error_count'
            ),
            // SeekDB 对 >= 2^32 的 JSON 整数返回 'UNSIGNED INTEGER'，漏判会让大归档字节数静默归零
            sql<string | number>`SUM(
              CASE
                WHEN storage_json IS NOT NULL
                  AND JSON_TYPE(storage_json) = 'OBJECT'
                  AND JSON_TYPE(JSON_EXTRACT(storage_json, '$.archive')) = 'OBJECT'
                  AND JSON_TYPE(JSON_EXTRACT(storage_json, '$.archive.sizeBytes')) IN ('INTEGER', 'UNSIGNED INTEGER', 'DOUBLE', 'DECIMAL')
                  AND CAST(JSON_EXTRACT(storage_json, '$.archive.sizeBytes') AS DOUBLE) > 0
                THEN CAST(JSON_EXTRACT(storage_json, '$.archive.sizeBytes') AS DOUBLE)
                ELSE 0
              END
            )`.as('total_archive_size_bytes'),
            sql<string | number>`SUM(
              CASE
                WHEN ${buildWorkspaceVolumeExistsSql()} THEN 1 ELSE 0
              END
            )`.as('warm_volume_count'),
            outdatedImageSelect.as('outdated_image_count')
          ])
          .executeTakeFirst(),
      runSecond: async () => {
        const teamRows = await executor
          .selectFrom(SandboxInstanceTableName)
          .select((eb) => [
            'team_id',
            eb.fn.countAll<string>().as('total_count'),
            sql<
              string | number
            >`SUM(CASE WHEN status IN (${activeStatusesSql}) THEN 1 ELSE 0 END)`.as('active_count')
          ])
          .where('team_id', 'is not', null)
          .where('team_id', '!=', '')
          .groupBy('team_id')
          .having(sql`SUM(CASE WHEN status IN (${activeStatusesSql}) THEN 1 ELSE 0 END)`, '>', 0)
          .orderBy('active_count', 'desc')
          .orderBy('total_count', 'desc')
          .orderBy('team_id', 'asc')
          .limit(safeTopTeamsLimit)
          .execute();

        const topTeams = z.array(SandboxOpsTeamRowSchema).parse(
          teamRows.map((row) => ({
            teamId: row.team_id,
            activeCount: Number(row.active_count ?? 0),
            totalCount: Number(row.total_count ?? 0)
          }))
        );

        let teamsAtLimitCount = 0;
        if (maxPerTeam !== null) {
          const countRow = await executor
            .selectFrom((eb) =>
              eb
                .selectFrom(SandboxInstanceTableName)
                .select('team_id')
                .where('team_id', 'is not', null)
                .where('team_id', '!=', '')
                .groupBy('team_id')
                .having(
                  sql<SqlBool>`SUM(CASE WHEN status IN (${activeStatusesSql}) THEN 1 ELSE 0 END) >= ${maxPerTeam} AND SUM(CASE WHEN status IN (${activeStatusesSql}) THEN 1 ELSE 0 END) > 0`
                )
                .as('limit_teams')
            )
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .executeTakeFirst();
          teamsAtLimitCount = Number(countRow?.count ?? 0);
        }

        return { topTeams, teamsAtLimitCount };
      }
    });

    const summary =
      globalRow !== undefined
        ? SandboxOpsGlobalSummaryRowSchema.parse({
            total: Number(globalRow.total ?? 0),
            activeCount: Number(globalRow.active_count ?? 0),
            running: Number(globalRow.running ?? 0),
            stopped: Number(globalRow.stopped ?? 0),
            archived: Number(globalRow.archived ?? 0),
            transitional: Number(globalRow.transitional ?? 0),
            errorCount: Number(globalRow.error_count ?? 0),
            totalArchiveSizeBytes: Number(globalRow.total_archive_size_bytes ?? 0),
            warmVolumeCount: Number(globalRow.warm_volume_count ?? 0),
            outdatedImageCount: Number(globalRow.outdated_image_count ?? 0)
          })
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
      topTeams: teamResult.topTeams
    };
  }

  async findOpsInstancesPage({
    status,
    sourceType,
    teamId,
    keyword,
    matchedUserIds,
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
    const executor = this.readDb({ tx, useReadReplica });
    const validNow = PersistedDateSchema.parse(now);

    if (onlyOutdatedImage && (!currentImageForms || currentImageForms.length === 0)) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(pageSize, {
      defaultLimit: DEFAULT_OPS_PAGE_SIZE,
      maxLimit: PaginationPageSizeLimit
    });

    const trimmedKeyword = keyword?.trim().slice(0, MAX_OPS_EVENT_KEYWORD_LENGTH);
    const likePattern = trimmedKeyword
      ? `%${escapeOceanBaseLikePattern(trimmedKeyword.toLowerCase())}%`
      : undefined;
    const normalizedMatchedUserIds = matchedUserIds ? dedupeNonEmptyStrings(matchedUserIds) : [];

    const buildOpsWhere = (
      eb: ExpressionBuilder<SandboxInstanceDatabase, typeof SandboxInstanceTableName>
    ): Expression<SqlBool> => {
      const conditions: Expression<SqlBool>[] = [];

      if (status === 'transitional') {
        conditions.push(eb('status', 'in', [...sandboxTransitionalStatusList]));
      } else if (status) {
        conditions.push(eb('status', '=', status));
      }

      if (sourceType) {
        conditions.push(eb('source_type', '=', sourceType));
      }

      if (teamId) {
        conditions.push(eb('team_id', '=', teamId));
      }

      if (likePattern !== undefined || normalizedMatchedUserIds.length > 0) {
        const branches: Expression<SqlBool>[] = [];
        if (likePattern !== undefined) {
          branches.push(
            sqlLikeWithEscape(sql`LOWER(sandbox_id)`, likePattern),
            sqlLikeWithEscape(sql`LOWER(source_id)`, likePattern)
          );
        }
        if (normalizedMatchedUserIds.length > 0) {
          // 单参数 JSON_TABLE EXISTS 替代无界双 IN，避免宽查询触发 SeekDB 占位符/内存上限；
          // Buffer + CONVERT(? USING utf8mb4) 避免 mysql2 文本协议在 NO_BACKSLASH_ESCAPES 下翻倍反斜杠。
          const matchedUsersJsonBytes = Buffer.from(
            JSON.stringify(normalizedMatchedUserIds.map((u) => ({ h: hashUserId(u), u }))),
            'utf8'
          );
          branches.push(
            sql<SqlBool>`EXISTS (
              SELECT 1 FROM JSON_TABLE(
                CONVERT(${matchedUsersJsonBytes} USING utf8mb4),
                '$[*]' COLUMNS (
                  h CHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PATH '$.h',
                  u MEDIUMTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PATH '$.u'
                )
              ) AS matched_users
              WHERE matched_users.h = user_id_hash
                AND CAST(matched_users.u AS BINARY) = CAST(user_id AS BINARY)
            )`
          );
        }
        conditions.push(eb.or(branches));
      }

      if (onlyError) {
        conditions.push(
          eb('status', 'in', [...sandboxTransitionalStatusList]),
          buildSandboxOpsErrorExpr(eb, validNow, staleErrorPolicy)
        );
      }

      if (onlyOutdatedImage && currentImageForms && currentImageForms.length > 0) {
        conditions.push(
          eb('status', 'in', [
            SandboxInstanceStatusEnum.running,
            SandboxInstanceStatusEnum.stopped
          ]),
          sql<SqlBool>`NOT (${buildSandboxImageMatchSql(currentImageForms)})`
        );
      }

      return conditions.length > 0 ? eb.and(conditions) : sql<SqlBool>`TRUE`;
    };

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        executor
          .selectFrom(SandboxInstanceTableName)
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .where(buildOpsWhere)
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        executor
          .selectFrom(SandboxInstanceTableName)
          .select([...SANDBOX_SELECT_FIELDS])
          .where(buildOpsWhere)
          .orderBy('last_active_at', 'desc')
          .orderBy('_id', 'desc')
          .limit(safeLimit)
          .offset(safeOffset)
          .execute()
    });

    return {
      total: Number(countRow.count),
      list: this.parseList(rows.map((row) => this.mapRow(row)))
    };
  }
}
