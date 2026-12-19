import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { fallbackEnum } from '@fastgpt/global/common/zod/enum';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillTypeEnum,
  type AgentSkillCategoryEnum,
  type AgentSkillSourceEnum
} from '@fastgpt/global/core/ai/skill/constants';
import {
  AgentSkillCategoryReadSchema,
  AgentSkillCategoryWriteSchema,
  AgentSkillCreationStatusReadSchema,
  AgentSkillCreationStatusWriteSchema,
  AgentSkillSourceReadSchema,
  AgentSkillSourceWriteSchema,
  AgentSkillTypeReadSchema,
  AgentSkillTypeWriteSchema,
  RuntimeSkillMetadataSchema
} from '@fastgpt/global/core/ai/skill/type';
import type { AppListSortEnum } from '@fastgpt/global/core/app/constants';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';
import { RuntimeSkillMetadataWriteSchema } from '../_shared/agentSkill';

/** 子 Skill 运行时元数据读路径归一化 Schema（兼容历史缺省或 `null` 描述）。 */
const AgentSkillRuntimeSkillReadSchema = RuntimeSkillMetadataSchema.extend({
  description: nullishToDefault(z.string(), '')
});

/**
 * AgentSkill 领域完整读模型契约：
 * - `teamId`/`tmbId` 对全局 `system` 技能与历史缺失归属记录宽容允许 `undefined`；
 * - 历史缺失或 `null` 的 `parentId`/`type`/`inheritPermission`/`description`/`category`/`creationStatus`/`currentRuntimeSkills`/`deleteTime`
 *   均在读出口归一化为安全默认值。
 */
export const AgentSkillReadSchema = z.object({
  _id: EntityIdSchema,
  parentId: nullishToDefault(EntityIdSchema.nullable(), null),
  type: nullishToDefault(AgentSkillTypeReadSchema, AgentSkillTypeEnum.skill),
  inheritPermission: nullishToDefault(z.boolean(), true),
  source: AgentSkillSourceReadSchema,
  name: z.string(),
  description: nullishToDefault(z.string(), ''),
  avatar: optionalNullToUndefined(z.string()),
  teamId: optionalNullToUndefined(EntityIdSchema),
  tmbId: optionalNullToUndefined(EntityIdSchema),
  category: nullishToDefault(z.array(AgentSkillCategoryReadSchema), () => []),
  createTime: nullishToDefault(PersistedDateSchema, () => new Date(0)),
  updateTime: nullishToDefault(PersistedDateSchema, () => new Date(0)),
  deleteTime: nullishToDefault(PersistedDateSchema.nullable(), null),
  currentVersionId: optionalNullToUndefined(EntityIdSchema),
  currentRuntimeSkills: nullishToDefault(z.array(AgentSkillRuntimeSkillReadSchema), () => []),
  creationStatus: nullishToDefault(
    AgentSkillCreationStatusReadSchema,
    AgentSkillCreationStatusEnum.ready
  ),
  creationError: optionalNullToUndefined(z.string())
});
export type AgentSkillDTO = z.infer<typeof AgentSkillReadSchema>;

/** `AgentSkillDTO` 的合法领域字段白名单（直接派生自 `AgentSkillReadSchema`，供子树按需投影与服务边界校验复用）。 */
export const AgentSkillFieldNames: readonly (keyof AgentSkillDTO)[] = Object.freeze([
  ...AgentSkillReadSchema.keyof().options
]);
export type AgentSkillField = (typeof AgentSkillFieldNames)[number];

/** 列表查询读模型：`includeRuntimeSkills` 未开启时不投影 `currentRuntimeSkills`，降低传输并隔离数组历史脏数据。 */
export const AgentSkillListItemReadSchema = AgentSkillReadSchema.omit({
  currentRuntimeSkills: true
}).extend({
  currentRuntimeSkills: optionalNullToUndefined(z.array(AgentSkillRuntimeSkillReadSchema))
});
export type AgentSkillListItemDTO = z.infer<typeof AgentSkillListItemReadSchema>;

/** 鉴权与删除入口共用的轻量节点窄视图（排除描述、分类与运行时子技能数组）。 */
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

/** 展示/回表用可选字符串容错归一化：仅保留真实 `string`，缺失、`null` 或非字符串历史脏值降级为 `undefined`，防止存活记录被丢行或误标已删。 */
const TolerantOptionalDisplayStringSchema = z
  .unknown()
  .optional()
  .transform((value): string | undefined => (typeof value === 'string' ? value : undefined));

/** 展示/回表用必填名称容错归一化：仅保留真实 `string`，缺失、`null` 或非字符串历史脏值降级为 `''`。 */
const TolerantDisplayNameSchema = z
  .unknown()
  .optional()
  .transform((value): string => (typeof value === 'string' ? value : ''));

/** 目录父链/深度校验与权限树级联共用的极窄结构边视图，不读取 `source`/`name`/`teamId`/`tmbId`/`deleteTime`。 */
export const AgentSkillTreeLinkReadSchema = AgentSkillReadSchema.pick({
  _id: true,
  parentId: true,
  type: true,
  inheritPermission: true
});
export type AgentSkillTreeLinkDTO = z.infer<typeof AgentSkillTreeLinkReadSchema>;

/** 个人目录树加载窄视图（仅 `_id`/`parentId`/`name`/`avatar`），隔离 `tmbId`/`inheritPermission`/`source` 等未消费历史字段。 */
export const AgentSkillFolderListItemReadSchema = AgentSkillReadSchema.pick({
  _id: true,
  parentId: true
}).extend({
  name: TolerantDisplayNameSchema,
  avatar: TolerantOptionalDisplayStringSchema
});
export type AgentSkillFolderListItemDTO = z.infer<typeof AgentSkillFolderListItemReadSchema>;

/** 目录面包屑极窄路径节点视图（仅 `_id`/`parentId`/`name`），隔离 `avatar`/`tmbId`/`source`/`inheritPermission` 等未消费历史字段。 */
export const AgentSkillFolderPathNodeReadSchema = AgentSkillFolderListItemReadSchema.omit({
  avatar: true
});
export type AgentSkillFolderPathNodeDTO = z.infer<typeof AgentSkillFolderPathNodeReadSchema>;

/**
 * 审计补查使用的 5 字段展示摘要视图，隔离 `source`/`teamId`/`tmbId`/`parentId` 等无关历史脏字段；
 * 非关键展示字段（`name`/`avatar`/`type`）容错归一化，`_id`/`deleteTime` 严格校验，避免存活记录被丢行误标已删除。
 */
export const AgentSkillSummaryReadSchema = AgentSkillReadSchema.pick({
  _id: true,
  deleteTime: true
}).extend({
  name: TolerantDisplayNameSchema,
  avatar: TolerantOptionalDisplayStringSchema,
  type: fallbackEnum(AgentSkillTypeEnum, AgentSkillTypeEnum.skill)
});
export type AgentSkillSummaryDTO = z.infer<typeof AgentSkillSummaryReadSchema>;

/** 成员离职转移共用的 4 字段窄视图（仅 `_id`/`name`/`type`/`deleteTime`），隔离 `avatar` 等无关历史脏字段。 */
export const AgentSkillTransferItemReadSchema = AgentSkillSummaryReadSchema.omit({
  avatar: true
});
export type AgentSkillTransferItemDTO = z.infer<typeof AgentSkillTransferItemReadSchema>;

/**
 * 名称与删除态极窄回表视图（仅 `_id`/`name`/`deleteTime`），供运维名称映射与父目录名查询使用；
 * 隔离 `avatar`/`type` 脏值并对 `name` 容错归一化，`_id`/`deleteTime` 严格校验，防止存活技能被丢行误判 `sourceDeleted: true`。
 */
export const AgentSkillNameStatusReadSchema = AgentSkillReadSchema.pick({
  _id: true,
  deleteTime: true
}).extend({
  name: TolerantOptionalDisplayStringSchema
});
export type AgentSkillNameStatusDTO = z.infer<typeof AgentSkillNameStatusReadSchema>;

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
  type: AgentSkillTypeWriteSchema.optional(),
  inheritPermission: z.boolean().optional(),
  source: AgentSkillSourceWriteSchema,
  name: z.string().min(1),
  description: z.string().optional(),
  avatar: z.string().optional(),
  teamId: EntityIdStringSchema.optional(),
  tmbId: EntityIdStringSchema.optional(),
  category: z.array(AgentSkillCategoryWriteSchema).optional(),
  currentVersionId: EntityIdStringSchema.optional(),
  currentRuntimeSkills: z.array(RuntimeSkillMetadataWriteSchema).optional(),
  creationStatus: AgentSkillCreationStatusWriteSchema.optional(),
  creationError: z.string().optional(),
  createTime: PersistedDateSchema.optional(),
  updateTime: PersistedDateSchema.optional()
});
export type CreateAgentSkillWriteInput = z.input<typeof CreateAgentSkillWriteSchema>;

/** 局部更新 Skill 基础元数据写契约：仅写入调用方显式传入的字段，严禁覆写未传存量字段。 */
export const UpdateAgentSkillMetadataWriteSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  category: z.array(AgentSkillCategoryWriteSchema).optional(),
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
  /** 为 true 时仅允许处于 `creating`/`failed` 且尚未绑定版本的个人 skill 原子绑定，防止异步创建任务覆盖未来版本状态或已有版本。 */
  onlyInitialCreation: z.boolean().optional(),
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
  /** 精确限定单个或多个已知来源，用于在分页与计数前过滤未知跨版本来源。 */
  source?: AgentSkillSourceEnum | readonly AgentSkillSourceEnum[];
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
  /** 为 true 时按 `offset`/`limit` 分页；为 false 时返回全量匹配项。 */
  paged?: boolean;
  /** `paged: true` 时是否同步统计 `total`（默认 `true`；导航目录二次按 ID 分页可设 `false` 跳过多余计数）。 */
  includeTotal?: boolean;
  includeRuntimeSkills?: boolean;
} & DbReadOptions;

/** AgentSkill 公开领域仓储契约（DB 无关，供业务服务与权限适配器消费）。 */
export type AgentSkillRepository = {
  /** 按游标返回已标记的删除根节点（可选限定 `teamId` 并在严格模式下校验结构字段），包含父节点已不存在的孤立记录。 */
  iterateDeletionRoots: (params?: { teamId?: string }) => AsyncGenerator<{
    _id: string;
    teamId: string;
  }>;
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
    } & DbReadOptions
  ) => Promise<AgentSkillNodeDTO | null>;

  /** 极窄目录面包屑节点读取（仅投影 `_id`/`parentId`/`name`），隔离 `source`/`avatar`/`tmbId`/`inheritPermission` 等未消费历史字段。 */
  findFolderPathNodeById: (
    params: {
      id: string;
      teamId: string;
      type?: AgentSkillTypeEnum;
      source?: AgentSkillSourceEnum;
    } & DbReadOptions
  ) => Promise<AgentSkillFolderPathNodeDTO | null>;

  /** 极窄树结构单点读取（仅 `_id`/`parentId`/`type`/`inheritPermission`），用于父级类型与目录深度检查。 */
  findTreeLinkById: (
    params: {
      id: string;
      teamId?: string;
      includeDeleted?: boolean;
    } & DbReadOptions
  ) => Promise<AgentSkillTreeLinkDTO | null>;

  /** 批量 5 字段展示摘要回表，供审计日志补查使用（消费 `_id`/`name`/`avatar`/`type`/`deleteTime`）。 */
  findSummariesByIds: (
    params: {
      ids: readonly string[];
      teamId?: string;
      includeDeleted?: boolean;
    } & DbReadOptions
  ) => Promise<AgentSkillSummaryDTO[]>;

  /** 批量极窄名称与删除态回表（仅投影 `_id`/`name`/`deleteTime`），供运维名称映射与父目录名查询使用，隔离 `avatar`/`type` 脏值。 */
  findNameStatusesByIds: (
    params: {
      ids: readonly string[];
      includeDeleted?: boolean;
    } & DbReadOptions
  ) => Promise<AgentSkillNameStatusDTO[]>;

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

  /** 极窄树结构子节点批量读取（仅 `_id`/`parentId`/`type`/`inheritPermission`），用于权限树级联与移动深度检查。 */
  findChildrenLinksByParentIds: (
    params: {
      teamId: string;
      parentIds: readonly string[];
      includeDeleted?: boolean;
    } & DbReadOptions
  ) => Promise<AgentSkillTreeLinkDTO[]>;

  /**
   * 按层批查并按统一顺序返回指定节点及其全部后代（直接子节点按 `_id` 升序，防环、事务串行）。
   * 显式传入 `fields` 时仅投影并解析 `_id` 与指定字段，隔离未消费的历史脏字段；
   * 省略 `fields` 时返回完整 `AgentSkillDTO`。
   * `maxDepth` 默认 `defaultSubtreeMaxDepth`（20），超限抛错且绝不返回残缺子树；
   * 仅后台删除清理等需收敛存量超深树的场景显式传入 `null`（仍保留按层批查与 `visited` 防环）。
   */
  findSubtree: {
    <TField extends AgentSkillField>(
      params: {
        teamId: string;
        skillId: string;
        fields: readonly [TField, ...TField[]];
        includeDeleted?: boolean;
        maxDepth?: number | null;
      } & DbReadOptions
    ): Promise<Array<Pick<AgentSkillDTO, '_id' | TField>>>;
    (
      params: {
        teamId: string;
        skillId: string;
        fields?: undefined;
        includeDeleted?: boolean;
        maxDepth?: number | null;
      } & DbReadOptions
    ): Promise<AgentSkillDTO[]>;
    (
      params: {
        teamId: string;
        skillId: string;
        fields?: readonly AgentSkillField[];
        includeDeleted?: boolean;
        maxDepth?: number | null;
      } & DbReadOptions
    ): Promise<Array<Partial<AgentSkillDTO> & { _id: string }>>;
  };

  /** 极窄个人文件夹列表读取（仅投影 `_id`/`parentId`/`name`/`avatar`），隔离未消费的历史字段。 */
  listActivePersonalFolders: (
    params: { teamId: string } & DbReadOptions
  ) => Promise<AgentSkillFolderListItemDTO[]>;

  /** 查询团队或指定成员的全部技能转移窄视图（仅 `_id`/`name`/`type`/`deleteTime`，含已软删记录），供成员离职转移使用。 */
  listTeamTransferItems: (
    params: { teamId: string; tmbId?: string; includeDeleted?: boolean } & DbReadOptions
  ) => Promise<AgentSkillTransferItemDTO[]>;

  /** 查询团队全部技能 ID（仅投影 `_id`，含已软删记录），供团队级批量换主使用。 */
  listTeamIds: (
    params: { teamId: string; includeDeleted?: boolean } & DbReadOptions
  ) => Promise<string[]>;

  /** 统计指定团队下全部技能与目录数量（含已软删记录，供团队级联删除等待清理收尾）。 */
  countByTeam: (params: { teamId: string } & DbReadOptions) => Promise<number>;

  iteratePendingCreationSkills: (params?: DbReadOptions) => AsyncGenerator<AgentSkillScopeDTO>;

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
      teamId?: string;
      parentId: string | null;
      inheritPermission?: boolean;
      /** 可选 CAS 条件：仅当当前 `parentId` 匹配时才移动（`null` 表示根节点）。 */
      expectedParentId?: string | null;
      /** 可选 CAS 条件：仅当当前 `inheritPermission` 语义一致时才移动（`true` 兼容历史缺省/`null`）。 */
      expectedInheritPermission?: boolean;
      updateTime?: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;

  setInheritPermission: (
    params: {
      id: string;
      teamId?: string;
      inheritPermission: boolean;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 原子刷新节点 `updateTime` 并返回其窄父链快照，用于沿目录链向上刷新更新时间。 */
  touchUpdateTimeById: (
    params: { id: string; teamId?: string; updateTime?: Date } & DbWriteOptions
  ) => Promise<AgentSkillScopeDTO | null>;

  /**
   * 更新技能负责人与权限继承标记。
   * - `fromTmbId === undefined`：兼容旧调用，不校验旧负责人；
   * - `fromTmbId === null`：显式要求当前无负责人（缺失或 `null`）；
   * - `typeof fromTmbId === 'string'`：要求当前负责人严格匹配该 ID。
   */
  updateOwnerAndInheritPermission: (
    params: {
      id: string;
      teamId?: string;
      fromTmbId?: string | null;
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

  /** 按团队分批将未删除的 Skill 与目录标记为待删除，限制单批读写占用。 */
  markDeletedByTeam: (
    params: {
      teamId: string;
      deleteTime?: Date;
      batchSize?: number;
    } & DbWriteOptions
  ) => Promise<number>;

  deleteByIds: (
    params: { ids: readonly string[]; teamId: string } & DbWriteOptions
  ) => Promise<number>;
};
