import { z } from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  AppTemplateUserGuideOptionalReadSchema,
  AppTemplateUserGuideSchema
} from '@fastgpt/global/core/app/type';
import { UserTagsSchema, type UserTagsType } from '@fastgpt/global/support/user/type';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import type { WorkflowTemplateBasicType } from '@fastgpt/global/core/workflow/type';
import type { DbSession } from '../../types';

/** 应用模板全量读取的默认及最大单批大小，防止单次游标查询负载过大。 */
export const MAX_APP_TEMPLATE_LIST_LIMIT = 1000;

export const AppTemplateUnsettableFieldSchema = strictEnum(
  ['name', 'intro', 'avatar', 'author', 'tags', 'type', 'userGuide', 'workflow'] as const,
  {
    reason: '应用模板 $unset 字段白名单，写路径强校验禁止非法字段清理'
  }
);

export type AppTemplateUnsettableField = z.output<typeof AppTemplateUnsettableFieldSchema>;

// 兼容历史空值 `null` 以及未来已下线的枚举标签，过滤保留仍有效的 UserTags
const AppTemplateUserTagListReadSchema = optionalNullToUndefined(
  z
    .array(UserTagsSchema.optional().catch(undefined))
    .transform((items) => items.filter((item): item is UserTagsType => item !== undefined))
);

const AppTemplateWorkflowReadSchema = z.custom<WorkflowTemplateBasicType>(
  (val) => typeof val === 'object' && val !== null && !Array.isArray(val)
);

const AppTemplateWorkflowWriteSchema = z.custom<WorkflowTemplateBasicType | AppFormEditFormType>(
  (val) => typeof val === 'object' && val !== null && !Array.isArray(val)
);

/**
 * 宽读窄出 Schema：
 * 社区/插件模板仅在库中存覆写字段（并 `$unset` 内容字段）或仅由 `updateOrder` upsert 写入排序值，
 * 因此除 `_id` 与 `templateId` 外均允许缺省，同时将历史 `null` 归一化为 `undefined`。
 */
export const AppTemplateReadSchema = z.object({
  _id: EntityIdSchema,
  templateId: z.string(),
  name: optionalNullToUndefined(z.string()),
  intro: optionalNullToUndefined(z.string()),
  avatar: optionalNullToUndefined(z.string()),
  tags: optionalNullToUndefined(z.array(z.string())),
  type: optionalNullToUndefined(z.string()),
  author: optionalNullToUndefined(z.string()),
  isActive: optionalNullToUndefined(z.boolean()),
  isPromoted: optionalNullToUndefined(z.boolean()),
  promoteTags: AppTemplateUserTagListReadSchema,
  hideTags: AppTemplateUserTagListReadSchema,
  recommendText: optionalNullToUndefined(z.string()),
  experienceUrl: optionalNullToUndefined(z.string()),
  userGuide: AppTemplateUserGuideOptionalReadSchema,
  isQuickTemplate: optionalNullToUndefined(z.boolean()),
  order: optionalNullToUndefined(z.number()),
  workflow: optionalNullToUndefined(AppTemplateWorkflowReadSchema)
});

export const AppTemplateMetaReadSchema = AppTemplateReadSchema.pick({
  _id: true,
  templateId: true,
  name: true,
  avatar: true
});

export const AppTemplateIdReadSchema = AppTemplateReadSchema.pick({
  templateId: true
});

export type AppTemplateRecord = z.output<typeof AppTemplateReadSchema>;
export type AppTemplateMetaRecord = z.output<typeof AppTemplateMetaReadSchema>;

/** 按标签统计同步级联删除影响的模板父行与标签子行数量（供编排层写前限额校验）。 */
export const AppTemplateDeleteImpactReadSchema = z.object({
  templateCount: z.number().int().nonnegative(),
  tagCount: z.number().int().nonnegative()
});
export type AppTemplateDeleteImpactDTO = z.output<typeof AppTemplateDeleteImpactReadSchema>;

export const CreateAppTemplateWriteSchema = z.object({
  templateId: z.string(),
  name: z.string(),
  intro: z.string().nullish(),
  avatar: z.string().nullish(),
  tags: z.array(z.string()).optional(),
  type: z.string(),
  author: z.string().optional(),
  isActive: z.boolean().optional(),
  isPromoted: z.boolean().optional(),
  promoteTags: z.array(UserTagsSchema).optional(),
  hideTags: z.array(UserTagsSchema).optional(),
  recommendText: z.string().optional(),
  experienceUrl: z.string().optional(),
  userGuide: AppTemplateUserGuideSchema.optional(),
  isQuickTemplate: z.boolean().optional(),
  order: z.number().optional(),
  workflow: AppTemplateWorkflowWriteSchema
});

export const UpsertAppTemplateWriteSchema = z.object({
  templateId: z.string(),
  name: z.string().optional(),
  intro: z.string().nullish(),
  avatar: z.string().nullish(),
  tags: z.array(z.string()).optional(),
  type: z.string().optional(),
  author: z.string().optional(),
  isActive: z.boolean().optional(),
  isPromoted: z.boolean().optional(),
  promoteTags: z.array(UserTagsSchema).optional(),
  hideTags: z.array(UserTagsSchema).optional(),
  recommendText: z.string().optional(),
  experienceUrl: z.string().optional(),
  userGuide: AppTemplateUserGuideSchema.nullish(),
  isQuickTemplate: z.boolean().optional(),
  order: z.number().optional(),
  workflow: AppTemplateWorkflowWriteSchema.optional(),
  unsetFields: z.array(AppTemplateUnsettableFieldSchema).optional()
});

export const UpdateAppTemplateOrdersWriteSchema = z.object({
  items: z.array(
    z.object({
      templateId: z.string(),
      order: z.number(),
      unsetFields: z.array(AppTemplateUnsettableFieldSchema).optional()
    })
  )
});

export const UpdateQuickAppTemplatesWriteSchema = z.object({
  updates: z.array(
    z.object({
      templateId: z.string(),
      isQuickTemplate: z.boolean(),
      upsert: z.boolean().optional(),
      unsetFields: z.array(AppTemplateUnsettableFieldSchema).optional()
    })
  )
});

export type CreateAppTemplateInput = z.input<typeof CreateAppTemplateWriteSchema> & {
  tx?: DbSession;
};

export type UpsertAppTemplateInput = z.input<typeof UpsertAppTemplateWriteSchema> & {
  tx?: DbSession;
};

export type UpdateAppTemplateOrdersInput = z.input<typeof UpdateAppTemplateOrdersWriteSchema> & {
  tx?: DbSession;
};

export type UpdateQuickAppTemplatesInput = z.input<typeof UpdateQuickAppTemplatesWriteSchema> & {
  tx?: DbSession;
};

/**
 * 按标签级联删除模板的入参。
 * 传入 `maxRows` 时限定为「调用方已在同一活跃 `tx` 内完成 `countByTag` 预检后的删除约束上限」，
 * 必须同时传入该活跃 `tx`；这不是独立于预检的仓储侧计数校验契约：
 * - OceanBase 仓储在锁定待删父行后按父子行累计复核，超限时抛 `DbBoundedDeleteBudgetError` 交由外层事务整体回滚；
 * - Mongo 仓储保持直接按标签删除，不追加二次计数。
 */
export type DeleteAppTemplateByTagParams =
  | {
      tag: string;
      maxRows?: undefined;
      tx?: DbSession;
    }
  | {
      tag: string;
      maxRows: number;
      tx: DbSession;
    };

export type AppTemplateRepository = {
  /**
   * 按 `order` 升序、`_id` 升序分批游标读取全量应用模板（单批上限 `MAX_APP_TEMPLATE_LIST_LIMIT`，
   * 默认优先主库以支撑缓存强一致加载）。
   */
  listAll(input?: {
    batchSize?: number;
    useReadReplica?: boolean;
    tx?: DbSession;
  }): Promise<AppTemplateRecord[]>;

  /** 按 `_id` 升序分批游标读取数据库中全部已存在的 `templateId` 列表，用于快捷模板全量对齐。 */
  listTemplateIds(input?: {
    batchSize?: number;
    useReadReplica?: boolean;
    tx?: DbSession;
  }): Promise<string[]>;

  /**
   * 按标签统计同步级联删除将展开的模板父行数及这些模板的全部标签子行总数，不拉取模板正文大字段。
   * 统计口径需与 `deleteByTag` 一致（双引擎均返回非负整数）。
   */
  countByTag(input: { tag: string; tx?: DbSession }): Promise<AppTemplateDeleteImpactDTO>;

  /** 按 `templateId` 查询单条完整模板存储记录，不存在返回 `null`。 */
  findByTemplateId(input: {
    templateId: string;
    useReadReplica?: boolean;
    tx?: DbSession;
  }): Promise<AppTemplateRecord | null>;

  /** 按 `templateId` 查询模板基础元信息（`_id`、`templateId`、`name`、`avatar`），不存在返回 `null`。 */
  findMetaByTemplateId(input: {
    templateId: string;
    useReadReplica?: boolean;
    tx?: DbSession;
  }): Promise<AppTemplateMetaRecord | null>;

  /** 创建一条新的商业版应用模板记录；未传 `order` 时默认 `-1`，未传 `tags` 时保持缺省。 */
  create(input: CreateAppTemplateInput): Promise<AppTemplateRecord>;

  /**
   * 按 `templateId` 幂等写入或更新模板配置；
   * 若传入 `unsetFields`，将对应字段 `$unset` 且避免与 `$set` 冲突（用于社区模板剥离内容字段）；
   * 返回更新前元信息快照（首次 upsert 插入时返回 `null`）。
   */
  upsertByTemplateId(input: UpsertAppTemplateInput): Promise<AppTemplateMetaRecord | null>;

  /** 批量 upsert 更新模板 `order` 排序值（覆盖尚无数据库记录的社区/插件模板）。 */
  updateOrders(input: UpdateAppTemplateOrdersInput): Promise<void>;

  /** 批量更新模板的 `isQuickTemplate` 标记，支持按项控制是否 upsert 与剥离内容字段。 */
  updateQuickTemplateFlags(input: UpdateQuickAppTemplatesInput): Promise<void>;

  /** 按 `templateId` 删除单条模板记录并返回被删前元信息快照，未命中返回 `null`。 */
  deleteByTemplateId(input: {
    templateId: string;
    tx?: DbSession;
  }): Promise<AppTemplateMetaRecord | null>;

  /**
   * 级联删除包含指定分类标签 `tag` 的模板记录，返回删除的模板父行数。
   * 调用方（Service）负责在同一事务内先以 `countByTag` 完成写前限额预检，再调用本方法；
   * 传入正安全整数 `maxRows` 时限定为「同一事务已完成预检后的删除约束上限」，必须同时传入该活跃 `tx`：
   * - OceanBase 仓储在锁定待删父行后按父子行累计复核受影响行数（跨页累计），超限时抛 `DbBoundedDeleteBudgetError`
   *   交由外层事务整体回滚（零部分提交），防止预检后并发追加标签绕过限额；
   * - Mongo 仓储保持按标签直接删除语义，不重复执行聚合计数；
   * 未传 `maxRows` 时保留按页分批清理语义（无 `tx` 时每批独立提交）。
   */
  deleteByTag(input: DeleteAppTemplateByTagParams): Promise<number>;
};
