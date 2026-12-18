import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/**
 * 团队组织（部门）领域读模型契约：
 * - 将 MongoDB `ObjectId` 归一化为小写 24-hex `EntityId`
 * - 可选 `avatar`/`description` 经 `optionalNullToUndefined` 归一为 `string | undefined`
 * - 历史文档若缺省 `updateTime` 或为 `null`，宽容归约为纪元零点而非阻断查询
 */
export const OrgReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  pathId: z.string(),
  path: z.string(),
  name: z.string(),
  avatar: optionalNullToUndefined(z.string()),
  description: optionalNullToUndefined(z.string()),
  updateTime: nullishToDefault(PersistedDateSchema, () => new Date(0))
});
export type OrgDTO = z.infer<typeof OrgReadSchema>;

/** 组织存在性校验与祖先 ID 解析窄读模型（仅提取权威 `_id`，隔离无关历史脏字段）。 */
export const OrgIdReadSchema = OrgReadSchema.pick({
  _id: true
});
export type OrgIdDTO = z.infer<typeof OrgIdReadSchema>;

/** 组织路径窄读模型（仅提取 `_id`/`path`，供祖先提取与子树移动重写路径使用）。 */
export const OrgPathReadSchema = OrgReadSchema.pick({
  _id: true,
  path: true
});
export type OrgPathDTO = z.infer<typeof OrgPathReadSchema>;

/** 组织路径标识窄读模型（仅提取 `_id`/`pathId`，供全量同步映射旧组织权限使用）。 */
export const OrgPathIdReadSchema = OrgReadSchema.pick({
  _id: true,
  pathId: true
});
export type OrgPathIdDTO = z.infer<typeof OrgPathIdReadSchema>;

/** 组织名称窄读模型（仅提取 `_id`/`name`，隔离 `avatar`/`description`/`updateTime` 历史脏字段）。 */
export const OrgNameReadSchema = OrgReadSchema.pick({
  _id: true,
  name: true
});
export type OrgNameDTO = z.infer<typeof OrgNameReadSchema>;

/** 插件用户信息部门列表窄读模型（仅提取 `_id`/`name`/`pathId`，隔离 `path`/`teamId`/`updateTime` 等历史脏字段）。 */
export const OrgNamePathIdReadSchema = OrgReadSchema.pick({
  _id: true,
  name: true,
  pathId: true
});
export type OrgNamePathIdDTO = z.infer<typeof OrgNamePathIdReadSchema>;

/** 组织展示资料窄读模型（仅提取 `_id`/`name`/`avatar`，隔离历史损坏 `updateTime`/`description`）。 */
export const OrgDisplayReadSchema = OrgReadSchema.pick({
  _id: true,
  name: true,
  avatar: true
});
export type OrgDisplayDTO = z.infer<typeof OrgDisplayReadSchema>;

const optionalAuditDisplayStringSchema = z
  .unknown()
  .optional()
  .transform((value): string | undefined => (typeof value === 'string' ? value : undefined));

/**
 * 审计日志资源补查容错 Read Schema：
 * 始终保留命中记录的身份（`_id`），对 `name`/`avatar` 展示字段独立降级，
 * 绝不因历史非字符串展示脏值丢弃整行而使审计补查误标 `deleted: true`。
 */
export const OrgAuditDisplayReadSchema = z.object({
  _id: EntityIdSchema,
  name: optionalAuditDisplayStringSchema,
  avatar: optionalAuditDisplayStringSchema
});
export type OrgAuditDisplayDTO = z.infer<typeof OrgAuditDisplayReadSchema>;

/** 组织树节点窄读模型（仅提取 `_id`/`teamId`/`pathId`/`path`/`name`，供层级路径拼装、权限与删除校验使用）。 */
export const OrgTreeNodeReadSchema = OrgReadSchema.pick({
  _id: true,
  teamId: true,
  pathId: true,
  path: true,
  name: true
});
export type OrgTreeNodeDTO = z.infer<typeof OrgTreeNodeReadSchema>;

/** 用量筛选部门树展示窄读模型（仅提取 `_id`/`path`/`pathId`/`name`/`avatar`，与原 5 字段投影严格对齐）。 */
export const OrgTreeDisplayReadSchema = OrgReadSchema.pick({
  _id: true,
  path: true,
  pathId: true,
  name: true,
  avatar: true
});
export type OrgTreeDisplayDTO = z.infer<typeof OrgTreeDisplayReadSchema>;

/** 非根组织局部更新前窄读模型（仅提取 S3 头像刷新与变更审计所需的 `_id`/`name`/`avatar`/`description`）。 */
export const OrgUpdateBeforeReadSchema = OrgReadSchema.pick({
  _id: true,
  name: true,
  avatar: true,
  description: true
});
export type OrgUpdateBeforeDTO = z.infer<typeof OrgUpdateBeforeReadSchema>;

/** 新建组织严进写模型（允许 `path` 为空字符串表示团队根组织，省略 `pathId` 时由底层生成 nanoid；`name` 与显式 `pathId` 均禁止空串）。 */
export const CreateOrgWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  name: z.string().min(1),
  path: z.string(),
  pathId: z.string().min(1).optional(),
  avatar: z.string().optional(),
  description: z.string().optional()
});
export type CreateOrgWriteInput = z.input<typeof CreateOrgWriteSchema>;

/** 更新非根组织局部写模型（仅写入显式传入字段，绝不抹除存量未传字段）。 */
export const UpdateOrgWriteSchema = z.object({
  name: z.string().optional(),
  avatar: z.string().optional(),
  description: z.string().optional()
});
export type UpdateOrgWriteInput = z.input<typeof UpdateOrgWriteSchema>;

/** 组织树移动批量更新路径的单条严进写模型。 */
export const UpdateOrgPathItemWriteSchema = z.object({
  id: EntityIdStringSchema,
  path: z.string()
});
export type UpdateOrgPathItemWriteInput = z.input<typeof UpdateOrgPathItemWriteSchema>;

/** 按 `(teamId, pathIds)` 批量查询祖先组织节点的单团队筛选条件。 */
export type OrgTeamPathIdsQuery = {
  teamId: string;
  pathIds: readonly string[];
};

/** 团队组织公开仓储契约。 */
export type OrgRepository = {
  /** 按主键（可选限定团队）查询组织树展示窄视图（`_id`/`path`/`pathId`/`name`/`avatar`），隔离历史损坏 `updateTime`/`description`。 */
  findTreeDisplayById: (
    params: { id: string; teamId?: string } & DbReadOptions
  ) => Promise<OrgTreeDisplayDTO | null>;

  /** 按主键（可选限定团队）查询组织树节点窄视图，隔离历史损坏 `updateTime`/`avatar`/`description`。 */
  findTreeNodeById: (
    params: { id: string; teamId?: string } & DbReadOptions
  ) => Promise<OrgTreeNodeDTO | null>;

  /** 按主键（可选限定团队）查询组织展示资料（仅投影 `_id`/`name`/`avatar`）。 */
  findDisplayById: (
    params: { id: string; teamId?: string } & DbReadOptions
  ) => Promise<OrgDisplayDTO | null>;

  /** 按团队查询根组织树节点窄视图（`path === ''`，隔离历史损坏 `updateTime`/`avatar`/`description`）；不存在或非法 `teamId` 返回 `null`。 */
  findRootByTeam: (params: { teamId: string } & DbReadOptions) => Promise<OrgTreeNodeDTO | null>;

  /** 校验并返回指定团队内存在的组织 ID 集合；非法 ID 自动忽略。 */
  findTeamOrgIds: (
    params: { teamId: string; orgIds: readonly string[] } & DbReadOptions
  ) => Promise<Set<string>>;

  /** 按团队与 `pathId` 列表分片查询组织 ID（仅投影 `_id`，供祖先权限合并使用）。 */
  listIdsByTeamAndPathIds: (
    params: { teamId: string; pathIds: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;

  /** 按主键列表（可选限定团队）分片查询组织路径（仅投影 `_id`/`path`）。 */
  listPathsByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<OrgPathDTO[]>;

  /** 按团队与物化路径前缀查询匹配组织路径（仅投影 `_id`/`path`，命中 `{ teamId, path }` 索引）。 */
  listPathsByTeamAndPathPrefix: (
    params: { teamId: string; pathPrefix: string } & DbReadOptions
  ) => Promise<OrgPathDTO[]>;

  /** 按团队列举组织 `_id` 与 `pathId`（仅投影 `_id`/`pathId`，供全量同步映射权限使用）。 */
  listPathIdsByTeam: (params: { teamId: string } & DbReadOptions) => Promise<OrgPathIdDTO[]>;

  /** 判断团队内是否存在匹配物化路径前缀的子组织（仅探测 `_id`，隔离脏字段）。 */
  existsByTeamAndPathPrefix: (
    params: { teamId: string; pathPrefix: string } & DbReadOptions
  ) => Promise<boolean>;

  /** 按主键列表（可选限定团队）分片回表组织名称（仅投影 `_id`/`name`）。 */
  listNamesByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<OrgNameDTO[]>;

  /** 按主键列表分片回表组织名称与路径标识（仅投影 `_id`/`name`/`pathId`，隔离 `path`/`teamId` 等历史脏字段）。 */
  listNamePathIdsByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<OrgNamePathIdDTO[]>;

  /** 按团队列举组织名称（仅投影 `_id`/`name`，供成员导出使用）。 */
  listNamesByTeam: (params: { teamId: string } & DbReadOptions) => Promise<OrgNameDTO[]>;

  /** 按主键列表（可选限定团队）分片回表组织展示资料（仅投影 `_id`/`name`/`avatar`）。 */
  listDisplaysByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<OrgDisplayDTO[]>;

  /**
   * 按团队与组织 ID 列表分片回表审计展示信息（严格校验 `teamId`，防止非法 `teamId` 静默返回空数组误标已删除；
   * 对历史脏展示字段独立降级，绝不丢弃存活部门行）。
   */
  listAuditDisplaysByIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<OrgAuditDisplayDTO[]>;

  /** 按团队列举部门树展示资料（仅投影 `_id`/`path`/`pathId`/`name`/`avatar`，供用量筛选使用）。 */
  listTreeDisplaysByTeam: (
    params: { teamId: string } & DbReadOptions
  ) => Promise<OrgTreeDisplayDTO[]>;

  /** 按主键列表（可选限定单团队或多团队交集）分片查询组织树节点窄视图。 */
  listTreeNodesByIds: (
    params: {
      ids: readonly string[];
      teamId?: string;
      teamIds?: readonly string[];
    } & DbReadOptions
  ) => Promise<OrgTreeNodeDTO[]>;

  /** 按多组 `(teamId, pathIds)` 批量查询组织树节点窄视图（命中 `{ teamId, pathId }` 唯一索引）。 */
  listTreeNodesByTeamPathIds: (
    params: { queries: readonly OrgTeamPathIdsQuery[] } & DbReadOptions
  ) => Promise<OrgTreeNodeDTO[]>;

  /** 按团队列举完整组织记录，支持精确 `path` 过滤、名称子串检索与条数上限。 */
  listByTeam: (
    params: {
      teamId: string;
      path?: string;
      searchKey?: string;
      limit?: number;
    } & DbReadOptions
  ) => Promise<OrgDTO[]>;

  /** 统计指定团队与精确路径下的直接子组织数量。 */
  countByTeamAndPath: (params: { teamId: string; path: string } & DbReadOptions) => Promise<number>;

  /** 创建单个组织，违反 `(teamId, pathId)` 唯一约束时映射为 `DbUniqueConflictError`。 */
  create: (params: { data: CreateOrgWriteInput } & DbWriteOptions) => Promise<OrgDTO>;

  /** 按输入顺序分片批量创建组织，返回与入参一一对应的已创建组织列表。 */
  createMany: (
    params: { items: readonly CreateOrgWriteInput[] } & DbWriteOptions
  ) => Promise<OrgDTO[]>;

  /**
   * 局部更新非根组织（`path !== ''`）的名称、头像与/或描述，返回更新前窄快照 `{ _id, name, avatar, description }`；
   * 若组织不存在、不属于该团队或为根组织则返回 `null`。
   */
  updateNonRootById: (
    params: {
      id: string;
      teamId: string;
      data: UpdateOrgWriteInput;
    } & DbWriteOptions
  ) => Promise<OrgUpdateBeforeDTO | null>;

  /** 按团队分片批量更新组织物化路径（供部门树移动使用），返回实际更新条数。 */
  updatePaths: (
    params: {
      teamId: string;
      updates: readonly UpdateOrgPathItemWriteInput[];
    } & DbWriteOptions
  ) => Promise<number>;

  /** 按团队与主键删除单个组织，返回是否实际删除。 */
  deleteById: (params: { id: string; teamId: string } & DbWriteOptions) => Promise<boolean>;

  /** 按团队删除全部组织，返回删除条数。 */
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
};
