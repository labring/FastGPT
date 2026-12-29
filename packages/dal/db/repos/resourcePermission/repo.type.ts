import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../types';

/** 资源权限类型枚举写/读强校验 Schema：列表读通过 `parseList` 跳过未知未来资源类型，防止不同未知类型碰撞为同一 ACL 键。 */
export const ResourcePermissionTypeSchema = strictEnum(PerResourceTypeEnum, {
  reason: '资源权限类型决定 ACL 隔离域与角色位映射，读写均须 fail-closed 防止跨资源键碰撞'
});
export type ResourcePermissionResourceType = z.infer<typeof ResourcePermissionTypeSchema>;

/**
 * 协作者 ACL 资源类型作用域判定结果：
 * 显式传入 `resourceType` 时仅按包含集合判定（优先于 `excludeResourceType`）；
 * 仅传入非空 `excludeResourceType` 时按排除集合判定；两者皆空则覆盖全部资源类型。
 */
export type ResourceTypeScopeFilter =
  | { mode: 'all' }
  | { mode: 'include'; types: PerResourceTypeEnum[] }
  | { mode: 'exclude'; types: PerResourceTypeEnum[] };

export const resolveResourceTypeScopeFilter = ({
  resourceType,
  excludeResourceType
}: {
  resourceType?: PerResourceTypeEnum | readonly PerResourceTypeEnum[];
  excludeResourceType?: PerResourceTypeEnum | readonly PerResourceTypeEnum[];
}): ResourceTypeScopeFilter => {
  if (resourceType !== undefined) {
    const types = Array.isArray(resourceType) ? Array.from(new Set(resourceType)) : [resourceType];
    return { mode: 'include', types };
  }
  if (excludeResourceType !== undefined) {
    const types = Array.isArray(excludeResourceType)
      ? Array.from(new Set(excludeResourceType))
      : [excludeResourceType];
    if (types.length > 0) {
      return { mode: 'exclude', types };
    }
  }
  return { mode: 'all' };
};

export const resourceTypeScopeMatches = (
  scope: ResourceTypeScopeFilter,
  target: PerResourceTypeEnum
): boolean => {
  if (scope.mode === 'include') return scope.types.includes(target);
  if (scope.mode === 'exclude') return !scope.types.includes(target);
  return true;
};

/**
 * 写边界角色值校验（保留既有非负安全整数写入契约，与 `UpdateTeamCollaboratorOneBodySchema`
 * 及 `CollaboratorItemSchema` 对齐，兼容旧契约入参及存量超 32 位 ACL 回写）。
 */
export const ResourcePermissionValueWriteSchema = z.number().int().nonnegative();

/** 写边界单一协作者身份校验（强制且仅包含 `tmbId` / `groupId` / `orgId` 之一）。 */
export const ResourcePermissionCollaboratorIdWriteSchema = z.union([
  z.object({
    tmbId: EntityIdStringSchema,
    groupId: z.undefined().optional(),
    orgId: z.undefined().optional()
  }),
  z.object({
    groupId: EntityIdStringSchema,
    tmbId: z.undefined().optional(),
    orgId: z.undefined().optional()
  }),
  z.object({
    orgId: EntityIdStringSchema,
    tmbId: z.undefined().optional(),
    groupId: z.undefined().optional()
  })
]);
export type ResourcePermissionCollaboratorIdInput = z.input<
  typeof ResourcePermissionCollaboratorIdWriteSchema
>;
export type ResourcePermissionCollaboratorIdOutput = z.output<
  typeof ResourcePermissionCollaboratorIdWriteSchema
>;

/** 写边界协作者权限项校验（单一协作者身份 + 合法角色位掩码）。 */
export const ResourcePermissionCollaboratorWriteSchema = z.union([
  z.object({
    tmbId: EntityIdStringSchema,
    groupId: z.undefined().optional(),
    orgId: z.undefined().optional(),
    permission: ResourcePermissionValueWriteSchema
  }),
  z.object({
    groupId: EntityIdStringSchema,
    tmbId: z.undefined().optional(),
    orgId: z.undefined().optional(),
    permission: ResourcePermissionValueWriteSchema
  }),
  z.object({
    orgId: EntityIdStringSchema,
    tmbId: z.undefined().optional(),
    groupId: z.undefined().optional(),
    permission: ResourcePermissionValueWriteSchema
  })
]);
export type ResourcePermissionCollaboratorWriteInput = z.input<
  typeof ResourcePermissionCollaboratorWriteSchema
>;

/** 单资源 ACL 快照写契约（用于新建批量插入或事务内快照替换）。 */
export const ResourcePermissionSnapshotWriteSchema = z.object({
  resourceId: EntityIdStringSchema,
  collaborators: z.array(ResourcePermissionCollaboratorWriteSchema)
});
export type ResourcePermissionSnapshotWriteInput = z.input<
  typeof ResourcePermissionSnapshotWriteSchema
>;

/** 批量 upsert 资源协作者权限条目写契约。 */
export const ResourcePermissionUpsertEntryWriteSchema = z.object({
  resourceId: EntityIdStringSchema,
  collaborator: ResourcePermissionCollaboratorIdWriteSchema,
  permission: ResourcePermissionValueWriteSchema
});
export type ResourcePermissionUpsertEntryWriteInput = z.input<
  typeof ResourcePermissionUpsertEntryWriteSchema
>;

/** 资源树增量补丁写契约（insert / update / delete）。 */
export const ResourcePermissionPatchWriteSchema = z.discriminatedUnion('action', [
  z.object({
    resourceId: EntityIdStringSchema,
    collaborator: ResourcePermissionCollaboratorIdWriteSchema,
    action: z.literal('insert'),
    permission: ResourcePermissionValueWriteSchema
  }),
  z.object({
    resourceId: EntityIdStringSchema,
    collaborator: ResourcePermissionCollaboratorIdWriteSchema,
    action: z.literal('update'),
    permission: ResourcePermissionValueWriteSchema
  }),
  z.object({
    resourceId: EntityIdStringSchema,
    collaborator: ResourcePermissionCollaboratorIdWriteSchema,
    action: z.literal('delete')
  })
]);
export type ResourcePermissionPatchWriteInput = z.input<typeof ResourcePermissionPatchWriteSchema>;

/** 按记录 ID 执行的租户内批量行变更契约（供离职交接与组织迁移按序原子执行）。 */
export const ResourcePermissionRowMutationWriteSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('delete'),
    id: EntityIdStringSchema
  }),
  z.object({
    action: z.literal('updatePermission'),
    id: EntityIdStringSchema,
    permission: ResourcePermissionValueWriteSchema
  }),
  z.object({
    action: z.literal('reassignTmb'),
    id: EntityIdStringSchema,
    tmbId: EntityIdStringSchema,
    permission: ResourcePermissionValueWriteSchema.optional()
  }),
  z.object({
    action: z.literal('reassignOrg'),
    id: EntityIdStringSchema,
    orgId: EntityIdStringSchema
  })
]);
export type ResourcePermissionRowMutationWriteInput = z.input<
  typeof ResourcePermissionRowMutationWriteSchema
>;

const ResourcePermissionBaseReadFields = {
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  resourceType: ResourcePermissionTypeSchema,
  permission: z.number().finite(),
  resourceId: optionalNullToUndefined(EntityIdSchema),
  resourceName: optionalNullToUndefined(z.string())
};

/**
 * 资源权限领域读契约（宽出兼容历史文档）：
 * - 兼容历史团队 ACL 缺失或为 `null` 的 `resourceId` 及旧版模型 `resourceName`；
 * - 强制归一化单一有效协作者主体（`tmbId` / `groupId` / `orgId`），确保与 `CollaboratorItemType` 类型同构。
 */
export const ResourcePermissionReadSchema = z.union([
  z.object({
    ...ResourcePermissionBaseReadFields,
    tmbId: EntityIdSchema,
    groupId: optionalNullToUndefined(z.never()),
    orgId: optionalNullToUndefined(z.never())
  }),
  z.object({
    ...ResourcePermissionBaseReadFields,
    groupId: EntityIdSchema,
    tmbId: optionalNullToUndefined(z.never()),
    orgId: optionalNullToUndefined(z.never())
  }),
  z.object({
    ...ResourcePermissionBaseReadFields,
    orgId: EntityIdSchema,
    tmbId: optionalNullToUndefined(z.never()),
    groupId: optionalNullToUndefined(z.never())
  })
]);
export type ResourcePermissionDTO = z.infer<typeof ResourcePermissionReadSchema>;

const ResourcePermissionMemberRowBaseReadFields = {
  resourceId: EntityIdSchema,
  permission: z.number().finite()
};

/** 资源-协作者窄投影读契约（批量鉴权与树传播专用，省略冗余 `_id` 与 `teamId`）。 */
export const ResourcePermissionMemberRowReadSchema = z.union([
  z.object({
    ...ResourcePermissionMemberRowBaseReadFields,
    tmbId: EntityIdSchema,
    groupId: optionalNullToUndefined(z.never()),
    orgId: optionalNullToUndefined(z.never())
  }),
  z.object({
    ...ResourcePermissionMemberRowBaseReadFields,
    groupId: EntityIdSchema,
    tmbId: optionalNullToUndefined(z.never()),
    orgId: optionalNullToUndefined(z.never())
  }),
  z.object({
    ...ResourcePermissionMemberRowBaseReadFields,
    orgId: EntityIdSchema,
    tmbId: optionalNullToUndefined(z.never()),
    groupId: optionalNullToUndefined(z.never())
  })
]);
export type ResourcePermissionMemberRowDTO = z.infer<typeof ResourcePermissionMemberRowReadSchema>;

/** 仅读取单条权限值的窄校验契约。 */
export const ResourcePermissionValueOnlyReadSchema = z.object({
  permission: z.number().finite()
});

/** 协作者资源游标分页项读契约。 */
export const ResourcePermissionCollaboratorResourceItemReadSchema = z.object({
  id: EntityIdSchema,
  resourceId: EntityIdSchema
});
export type ResourcePermissionCollaboratorResourceItemDTO = z.infer<
  typeof ResourcePermissionCollaboratorResourceItemReadSchema
>;

export type ResourcePermissionBitMatchMode = 'all' | 'any';

export type ResourcePermissionMemberBitsQuery = {
  teamId: string;
  resourceType: PerResourceTypeEnum;
  resourceIds: readonly string[];
  tmbId?: string;
  groupIds: readonly string[];
  orgIds: readonly string[];
  permissionMask: number;
};

/** `resource_permissions` 领域仓储接口（100% 数据库无关，所有 ID 为 24-hex `EntityId`）。 */
export type ResourcePermissionRepository = {
  /** 读取单个资源（或团队级 `resourceId` 缺省）的全部 ACL 行。 */
  findByResource: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      resourceId?: string;
    } & DbReadOptions
  ) => Promise<ResourcePermissionDTO[]>;

  /** 按 ACL 主键升序分批读取指定资源，供权限快照构建及发布前复核。 */
  listResourcePage: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      resourceId: string;
      afterId?: string;
      limit: number;
    } & DbReadOptions
  ) => Promise<{ items: ResourcePermissionDTO[]; nextCursor?: string }>;

  /** 批量读取同一团队同类型多个资源的全部 ACL 行（自动分片防超限）。 */
  findByResourceIds: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      resourceIds: readonly string[];
    } & DbReadOptions
  ) => Promise<ResourcePermissionDTO[]>;

  /** 按候选资源 ID 与指定协作者集合批量读取窄投影 ACL 行。 */
  findByResourceIdsAndCollaborators: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      resourceIds: readonly string[];
      collaborators: readonly ResourcePermissionCollaboratorIdInput[];
    } & DbReadOptions
  ) => Promise<ResourcePermissionMemberRowDTO[]>;

  /** 按候选资源 ID 与成员主体（个人/组/组织）查询命中任意指定角色位的窄投影 ACL 行。 */
  findByResourceIdsWithAnyPermissionBits: (
    params: ResourcePermissionMemberBitsQuery & DbReadOptions
  ) => Promise<ResourcePermissionMemberRowDTO[]>;

  /** 按候选资源 ID 与成员主体筛选命中任意指定角色位的去重资源 ID 列表（数据库侧位运算过滤）。 */
  findDistinctResourceIdsWithAnyPermissionBits: (
    params: ResourcePermissionMemberBitsQuery & DbReadOptions
  ) => Promise<string[]>;

  /** 按成员主体与可选角色位掩码（`all`/`any`）筛选命中资源的去重 `resourceId` 列表。 */
  findDistinctResourceIdsByCollaborators: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      tmbId?: string;
      groupIds?: readonly string[];
      orgIds?: readonly string[];
      roleMask?: number;
      bitMatchMode?: ResourcePermissionBitMatchMode;
    } & DbReadOptions
  ) => Promise<string[]>;

  /** 读取团队下某类含 `resourceId` 或历史 `resourceName` 的全部 ACL 行。 */
  findByTeam: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
    } & DbReadOptions
  ) => Promise<ResourcePermissionDTO[]>;

  /** 查询单个协作者对单个资源（或团队级资源）的权限位，不存在返回 `null`。 */
  findPermission: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      resourceId?: string;
      collaborator: ResourcePermissionCollaboratorIdInput;
    } & DbReadOptions
  ) => Promise<number | null>;

  /** 按资源与协作者列表读取 ACL 行（自动忽略非法协作者 ID）。 */
  findByCollaborators: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      resourceId?: string;
      collaborators: readonly ResourcePermissionCollaboratorIdInput[];
    } & DbReadOptions
  ) => Promise<ResourcePermissionDTO[]>;

  /** 按 `_id` 升序稳定游标分页读取协作者持有的资源 ACL 标识。 */
  findCollaboratorResourcePage: (
    params: {
      teamId: string;
      collaborator: ResourcePermissionCollaboratorIdInput;
      resourceType: PerResourceTypeEnum;
      afterId?: string;
      limit: number;
      onRowError?: 'strict' | 'skip';
    } & DbReadOptions
  ) => Promise<{
    items: ResourcePermissionCollaboratorResourceItemDTO[];
    nextCursor?: string;
  }>;

  /** Mongo 异步离职交接专用：窄投影 `_id` 存在性探测集合个人 ACL，避免非法 `resourceId` 坏行被过滤漏建任务。 */
  existsCollectionCollaboratorAcl?: (
    params: { teamId: string; tmbId: string } & DbReadOptions
  ) => Promise<boolean>;

  /** 读取团队内指定成员集合的个人 ACL 行（供离职交接合并权限）。 */
  listByTeamAndTmbs: (
    params: {
      teamId: string;
      tmbIds: readonly string[];
      resourceTypes?: readonly PerResourceTypeEnum[];
      resourceIds?: readonly string[];
      /** Mongo 异步交接合并权限时使用 strict，避免将损坏的个人 ACL 当成不存在。 */
      onRowError?: 'strict' | 'skip';
    } & DbReadOptions
  ) => Promise<ResourcePermissionDTO[]>;

  /** 读取团队内全部组织主体 ACL 行（供组织结构同步迁移）。 */
  listOrgRowsByTeam: (
    params: { teamId: string } & DbReadOptions
  ) => Promise<ResourcePermissionDTO[]>;

  /** 原子 upsert 单个协作者在指定资源（或团队级资源）上的权限。 */
  upsertCollaborator: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      resourceId?: string;
      collaborator: ResourcePermissionCollaboratorIdInput;
      permission: number;
    } & DbWriteOptions
  ) => Promise<void>;

  /** 批量分片 upsert 多个资源上的协作者权限行（自动收敛并发唯一键冲突）。 */
  upsertResourceCollaborators: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      entries: readonly ResourcePermissionUpsertEntryWriteInput[];
    } & DbWriteOptions
  ) => Promise<void>;

  /** 为新建资源分片直写完整 ACL 快照（无需前置删除，重复 `resourceId` 以最后一份快照为准）。 */
  insertResources: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      resources: readonly ResourcePermissionSnapshotWriteInput[];
    } & DbWriteOptions
  ) => Promise<number>;

  /** 在活跃事务内以完整快照替换单个资源的全部 ACL 行。 */
  replaceResource: (params: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resourceId: string;
    collaborators: readonly ResourcePermissionCollaboratorWriteInput[];
    tx: DbSession;
  }) => Promise<void>;

  /** 在活跃事务内批量替换多个资源的完整 ACL 快照。 */
  replaceResources: (params: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    resources: readonly ResourcePermissionSnapshotWriteInput[];
    tx: DbSession;
  }) => Promise<void>;

  /** 在活跃事务内以完整快照替换团队级 ACL 行（兼容历史 `resourceId` 缺失与 `null`）。 */
  replaceTeam: (params: {
    teamId: string;
    collaborators: readonly ResourcePermissionCollaboratorWriteInput[];
    tx: DbSession;
  }) => Promise<void>;

  /** 在活跃事务内分片执行资源树增量补丁（校验更新命中数，并发冲突抛 `DbTransactionConflictError`）。 */
  patchResources: (params: {
    teamId: string;
    resourceType: PerResourceTypeEnum;
    patches: readonly ResourcePermissionPatchWriteInput[];
    tx: DbSession;
  }) => Promise<void>;

  /** 在活跃事务内按顺序分片执行租户隔离的行级变更（离职交接与组织迁移）。 */
  applyRowMutations: (params: {
    teamId: string;
    operations: readonly ResourcePermissionRowMutationWriteInput[];
    tx: DbSession;
  }) => Promise<void>;

  /** 删除单个资源（或团队级资源）的全部 ACL 行。 */
  deleteByResource: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      resourceId?: string;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 按团队与资源 ID 列表分片批量删除 ACL 行。指定 limit 时仅删除一页，返回实际删除行数。 */
  deleteByResources: (
    params: {
      teamId: string;
      resourceType: PerResourceTypeEnum;
      resourceIds: readonly string[];
      limit?: number;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 按多团队集合与资源 ID 列表分片批量删除 ACL 行（强约束非空 `teamIds`）。 */
  deleteByResourceIdsForTeams: (
    params: {
      teamIds: readonly string[];
      resourceType: PerResourceTypeEnum;
      resourceIds: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;

  /** 全局唯一资源本体删除后的跨团队 ACL 清理（仅用于系统模型等全局唯一 ID）。 */
  deleteByResourceIdsAcrossTeams: (
    params: {
      resourceType: PerResourceTypeEnum;
      resourceIds: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;

  /** 删除整个团队的全部 ACL 行。 */
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;

  /**
   * 按协作者与指定资源类型（及可选资源 ID）查询受影响的去重团队 ID 列表。
   * - 非法 `collaborator` 或非法 `resourceIds`（无合法实体 ID）安全返回 `[]`（与 `deleteCollaborator` 保持一致）；
   * - 显式传入空数组 `resourceIds: []` 时短路返回 `[]`；省略 `resourceIds` 时扫描该协作者在目标资源类型下的全部行；
   * - 超出单批上限（1000）的 `resourceIds` 会自动分片查询并对跨片命中的团队 ID 去重；
   * - 返回规范化小写 24 位十六进制团队 ID 列表，支持透传 `tx` 与 `useReadReplica`。
   */
  findDistinctTeamIdsByCollaborator: (
    params: {
      collaborator: ResourcePermissionCollaboratorIdInput;
      resourceType: PerResourceTypeEnum;
      resourceIds?: readonly string[];
    } & DbReadOptions
  ) => Promise<string[]>;

  /** 按协作者与可选团队/资源类型/资源 ID 条件批量删除 ACL 行。 */
  deleteCollaborator: (
    params: {
      teamId?: string;
      collaborator: ResourcePermissionCollaboratorIdInput;
      resourceType?: PerResourceTypeEnum | readonly PerResourceTypeEnum[];
      excludeResourceType?: PerResourceTypeEnum | readonly PerResourceTypeEnum[];
      resourceIds?: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;
};
