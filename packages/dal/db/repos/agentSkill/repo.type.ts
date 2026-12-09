import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillTypeEnum,
  type AgentSkillCategoryEnum,
  type AgentSkillSourceEnum
} from '@fastgpt/global/core/ai/skill/constants';
import {
  AgentSkillCategorySchema,
  AgentSkillCreationStatusSchema,
  AgentSkillSourceSchema,
  AgentSkillTypeSchema,
  RuntimeSkillMetadataSchema
} from '@fastgpt/global/core/ai/skill/type';
import type { AppListSortEnum } from '@fastgpt/global/core/app/constants';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** Skill 列表分页查询默认每页条数。 */
export const DEFAULT_AGENT_SKILL_PAGE_LIMIT = 20;
/** Skill 列表分页查询单页最大条数上限（与 OpenAPI `PaginationPageSizeLimit` 对齐）。 */
export const MAX_AGENT_SKILL_PAGE_LIMIT = PaginationPageSizeLimit;

/** 子 Skill 运行时元数据读路径归一化 Schema（兼容历史缺省或 `null` 描述）。 */
const AgentSkillRuntimeSkillReadSchema = RuntimeSkillMetadataSchema.extend({
  description: nullishToDefault(z.string(), '')
});

/**
 * AgentSkill 领域完整读模型契约：
 * - `teamId`/`tmbId` 对全局 `system` 技能与历史缺失归属记录宽容允许 `undefined`；
 * - 历史缺失或 `null` 的 `parentId`/`type`/`inheritPermission`/`description`/`category`/`creationStatus`/`currentRuntimeSkills`/`deleteTime`
 *   均在读出口与服务端查询谓词保持对称归约。
 */
export const AgentSkillReadSchema = z.object({
  _id: EntityIdSchema,
  parentId: nullishToDefault(EntityIdSchema.nullable(), null),
  type: nullishToDefault(AgentSkillTypeSchema, AgentSkillTypeEnum.skill),
  inheritPermission: nullishToDefault(z.boolean(), true),
  source: AgentSkillSourceSchema,
  name: z.string(),
  description: nullishToDefault(z.string(), ''),
  avatar: optionalNullToUndefined(z.string()),
  teamId: optionalNullToUndefined(EntityIdSchema),
  tmbId: optionalNullToUndefined(EntityIdSchema),
  category: nullishToDefault(z.array(AgentSkillCategorySchema), () => []),
  createTime: nullishToDefault(PersistedDateSchema, () => new Date(0)),
  updateTime: nullishToDefault(PersistedDateSchema, () => new Date(0)),
  deleteTime: nullishToDefault(PersistedDateSchema.nullable(), null),
  currentVersionId: optionalNullToUndefined(EntityIdSchema),
  currentRuntimeSkills: nullishToDefault(z.array(AgentSkillRuntimeSkillReadSchema), () => []),
  creationStatus: nullishToDefault(
    AgentSkillCreationStatusSchema,
    AgentSkillCreationStatusEnum.ready
  ),
  creationError: optionalNullToUndefined(z.string())
});
export type AgentSkillDTO = z.infer<typeof AgentSkillReadSchema>;

/** 列表查询读模型：`includeRuntimeSkills` 未开启时不投影 `currentRuntimeSkills`，降低传输并隔离数组历史脏数据。 */
export const AgentSkillListItemReadSchema = AgentSkillReadSchema.omit({
  currentRuntimeSkills: true
}).extend({
  currentRuntimeSkills: optionalNullToUndefined(z.array(AgentSkillRuntimeSkillReadSchema))
});
export type AgentSkillListItemDTO = z.infer<typeof AgentSkillListItemReadSchema>;

/** 目录树、权限同步、批量回表、审计补查与交接共用的轻量节点窄视图（排除描述、分类与运行时子技能数组）。 */
export const AgentSkillNodeReadSchema = AgentSkillReadSchema.pick({
  _id: true,
  teamId: true,
  tmbId: true,
  parentId: true,
  type: true,
  source: true,
  name: true,
  avatar: true,
  inheritPermission: true,
  deleteTime: true
});
export type AgentSkillNodeDTO = z.infer<typeof AgentSkillNodeReadSchema>;

/** 沙盒存活围栏、祖先时间戳刷新与后台恢复共用的极窄归属/父链视图，隔离无关历史脏字段。 */
export const AgentSkillScopeReadSchema = AgentSkillReadSchema.pick({
  _id: true,
  teamId: true,
  tmbId: true,
  parentId: true
});
export type AgentSkillScopeDTO = z.infer<typeof AgentSkillScopeReadSchema>;

/** 元数据更新前返回的极窄头像快照（供 S3 头像 TTL 替换回收使用）。 */
export const AgentSkillAvatarSnapshotReadSchema = AgentSkillReadSchema.pick({
  _id: true,
  avatar: true
});
export type AgentSkillAvatarSnapshotDTO = z.infer<typeof AgentSkillAvatarSnapshotReadSchema>;

/** 创建 AgentSkill（技能或文件夹）的严格写契约。 */
export const CreateAgentSkillWriteSchema = z.object({
  id: EntityIdStringSchema.optional(),
  parentId: EntityIdStringSchema.nullable().optional(),
  type: AgentSkillTypeSchema.optional(),
  inheritPermission: z.boolean().optional(),
  source: AgentSkillSourceSchema,
  name: z.string().min(1),
  description: z.string().optional(),
  avatar: z.string().optional(),
  teamId: EntityIdStringSchema.optional(),
  tmbId: EntityIdStringSchema.optional(),
  category: z.array(AgentSkillCategorySchema).optional(),
  currentVersionId: EntityIdStringSchema.optional(),
  currentRuntimeSkills: z.array(RuntimeSkillMetadataSchema).optional(),
  creationStatus: AgentSkillCreationStatusSchema.optional(),
  creationError: z.string().optional(),
  createTime: PersistedDateSchema.optional(),
  updateTime: PersistedDateSchema.optional()
});
export type CreateAgentSkillWriteInput = z.input<typeof CreateAgentSkillWriteSchema>;

/** 局部更新 Skill 基础元数据写契约：仅写入调用方显式传入的字段，严禁覆写未传存量字段。 */
export const UpdateAgentSkillMetadataWriteSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  category: z.array(AgentSkillCategorySchema).optional(),
  avatar: z.string().optional(),
  updateTime: PersistedDateSchema.optional()
});
export type UpdateAgentSkillMetadataWriteInput = z.input<
  typeof UpdateAgentSkillMetadataWriteSchema
>;

/** 绑定/切换当前激活版本的严格写契约。 */
export const BindAgentSkillCurrentVersionWriteSchema = z.object({
  currentVersionId: EntityIdStringSchema,
  runtimeSkills: z.array(RuntimeSkillMetadataSchema),
  /** 为 true 时同步将 `creationStatus` 转为 `ready` 并清理历史 `creationError` / `creationPayload`。 */
  markReady: z.boolean().optional(),
  updateTime: PersistedDateSchema.optional()
});
export type BindAgentSkillCurrentVersionWriteInput = z.input<
  typeof BindAgentSkillCurrentVersionWriteSchema
>;

/** 目录层级过滤契约（DB 无关）。 */
export type AgentSkillParentScope =
  | { mode: 'exact'; parentId: string | null }
  | { mode: 'in'; parentIds: readonly string[]; includeRoot?: boolean };

/** 列表/检索有效 Skill 的统一查询契约。 */
export type ListActiveAgentSkillsQuery = {
  teamId?: string;
  /** 与 `teamId` 同用时同时匹配当前团队资源与全局 `system` 技能。 */
  allowSystem?: boolean;
  source?: AgentSkillSourceEnum;
  /** 精确限定结果集 ID（传入空数组或全非法 ID 时短路返回空）。 */
  ids?: readonly string[];
  /** 可读权限 ID 集合；与 `ids` 同时传入时求交集，绝不互相覆盖。 */
  allowedIds?: readonly string[];
  category?: AgentSkillCategoryEnum;
  type?: AgentSkillTypeEnum;
  tmbIds?: readonly string[];
  creationStatus?: AgentSkillCreationStatusEnum;
  searchKey?: string;
  parentScope?: AgentSkillParentScope;
  sort?: AppListSortEnum;
  offset?: number;
  limit?: number;
  /** 为 true 时计算匹配总数并按 `offset`/`limit` 分页；为 false 时返回全量匹配项。 */
  paged?: boolean;
  includeRuntimeSkills?: boolean;
} & DbReadOptions;

/** `setInheritPermission` 显式作用域契约：区分团队资源写入与全局无团队归属系统技能写入，防止缺 `teamId` 时静默回退或越权跨团队写入。 */
export type AgentSkillInheritPermissionScope =
  | { teamId: string; allowGlobalSystem?: false }
  | { teamId?: undefined; allowGlobalSystem: true };

/** AgentSkill 公开领域仓储契约（DB 无关，供业务服务与权限适配器消费）。 */
export type AgentSkillRepository = {
  create: (params: { data: CreateAgentSkillWriteInput } & DbWriteOptions) => Promise<AgentSkillDTO>;

  /**
   * 按 ID 查询有效 Skill：`includeRuntimeSkills` 默认为 `false`（不投影 `currentRuntimeSkills`），
   * 避免损坏的运行时缓存字段阻断鉴权、详情与元数据维护；仅在明确消费运行时缓存时开启 `includeRuntimeSkills: true`。
   */
  findActiveById: (
    params: {
      id: string;
      teamId?: string;
      allowSystem?: boolean;
      includeRuntimeSkills?: boolean;
    } & DbReadOptions
  ) => Promise<AgentSkillListItemDTO | null>;

  /** 沙盒存活围栏极窄读取：仅投影 `_id`/`teamId`，隔离无关历史脏字段。 */
  findActiveTeamScopeById: (
    params: { id: string } & DbReadOptions
  ) => Promise<AgentSkillScopeDTO | null>;

  findNodeById: (
    params: {
      id: string;
      teamId?: string;
      type?: AgentSkillTypeEnum;
      source?: AgentSkillSourceEnum;
      includeDeleted?: boolean;
    } & DbReadOptions
  ) => Promise<AgentSkillNodeDTO | null>;

  findNodesByIds: (
    params: {
      ids: readonly string[];
      teamId?: string;
      allowSystem?: boolean;
      includeDeleted?: boolean;
    } & DbReadOptions
  ) => Promise<AgentSkillNodeDTO[]>;

  /** 权威有效技能 ID 集合查询（仅投影 `_id`、按 ID 分片、默认主库读取），用于应用权限快照归属校验并隔离无关历史字段。 */
  findActiveIdsByIds: (
    params: {
      ids: readonly string[];
      teamId?: string;
      allowSystem?: boolean;
    } & DbReadOptions
  ) => Promise<string[]>;

  /** 权威已软删除 ID 集合查询（仅投影 `_id`，用于删除安全检查与沙盒清理围栏）。 */
  findDeletedIdsByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<string[]>;

  findChildrenNodesByParentIds: (
    params: {
      teamId: string;
      parentIds: readonly string[];
      includeDeleted?: boolean;
    } & DbReadOptions
  ) => Promise<AgentSkillNodeDTO[]>;

  /** 按层遍历并返回指定节点及其全部后代（防环、事务串行、返回 `[root, ...descendants]`）。 */
  findSubtree: (
    params: { teamId: string; skillId: string; includeDeleted?: boolean } & DbReadOptions
  ) => Promise<AgentSkillNodeDTO[]>;

  listActivePersonalFolders: (
    params: { teamId: string } & DbReadOptions
  ) => Promise<AgentSkillNodeDTO[]>;

  listTeamNodes: (
    params: { teamId: string; tmbId?: string; includeDeleted?: boolean } & DbReadOptions
  ) => Promise<AgentSkillNodeDTO[]>;

  listPendingCreationSkills: (params?: DbReadOptions) => Promise<AgentSkillScopeDTO[]>;

  listMarkedDeletedPersonalSkills: (params?: DbReadOptions) => Promise<AgentSkillScopeDTO[]>;

  existsActivePersonalSkillInFolders: (
    params: {
      teamId: string;
      skillIds: readonly string[];
      parentIds: readonly string[];
    } & DbReadOptions
  ) => Promise<boolean>;

  listActive: (
    params: ListActiveAgentSkillsQuery
  ) => Promise<{ list: AgentSkillListItemDTO[]; total: number }>;

  updateMetadataById: (
    params: {
      id: string;
      teamId?: string;
      data: UpdateAgentSkillMetadataWriteInput;
    } & DbWriteOptions
  ) => Promise<AgentSkillAvatarSnapshotDTO | null>;

  bindCurrentVersion: (
    params: {
      id: string;
      teamId?: string;
      data: BindAgentSkillCurrentVersionWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 仅当记录处于 `creating` 且尚未绑定 `currentVersionId` 时原子转为 `failed`。 */
  markCreationFailed: (
    params: {
      id: string;
      teamId?: string;
      error: string;
      updateTime?: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;

  moveById: (
    params: {
      id: string;
      teamId: string;
      parentId: string | null;
      inheritPermission?: boolean;
      updateTime?: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;

  setInheritPermission: (
    params: {
      id: string;
      inheritPermission: boolean;
    } & AgentSkillInheritPermissionScope &
      DbWriteOptions
  ) => Promise<boolean>;

  /** 原子刷新节点 `updateTime` 并返回其窄父链快照，用于沿目录链向上刷新更新时间。 */
  touchUpdateTimeById: (
    params: { id: string; teamId?: string; updateTime?: Date } & DbWriteOptions
  ) => Promise<AgentSkillScopeDTO | null>;

  updateOwnerAndInheritPermission: (
    params: {
      id: string;
      teamId: string;
      tmbId: string;
      inheritPermission: boolean;
    } & DbWriteOptions
  ) => Promise<boolean>;

  reassignOwnerByIds: (
    params: {
      teamId: string;
      ids: readonly string[];
      fromTmbId: string;
      toTmbId: string;
    } & DbWriteOptions
  ) => Promise<number>;

  markDeletedByIds: (
    params: {
      ids: readonly string[];
      teamId?: string;
      deleteTime?: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  deleteByIds: (
    params: { ids: readonly string[]; teamId: string } & DbWriteOptions
  ) => Promise<number>;
};
