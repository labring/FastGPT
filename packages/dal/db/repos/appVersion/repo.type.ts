import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  AppResourceTypeSchema,
  type AppChatConfigType,
  type AppResource,
  type AppResourceType
} from '@fastgpt/global/core/app/type';
import type { StoreEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { WorkflowReferenceSnapshot } from '@fastgpt/global/core/workflow/type/io';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 应用版本分页查询默认每页条数（与通用分页契约保持一致）。 */
export const DEFAULT_APP_VERSION_PAGE_LIMIT = 20;
/** 应用版本分页查询单页最大条数上限（与 `PaginationPageSizeLimit` 保持一致）。 */
export const MAX_APP_VERSION_PAGE_LIMIT = 500;

/**
 * 历史版本 `nodes` / `edges` / `chatConfig` / `referenceSnapshots` / `resources` 保持开放透传：
 * - 旧版本节点与对话配置包含待 `normalizeAppWorkflow` 迁移的遗留结构（如 `userGuide`、编码后 ToolSet Schema）；
 * - 缺失或损坏的 `resources` 需交由 `resolveStoredAppResources` 按节点与 `resourceRefs` 回退提取；
 * - 因此在 DAL 边界仅守住顶层容器形态（数组 / 非数组对象），避免阻断历史版本读取与迁移。
 */
const StoredNodeItemSchema = z.custom<StoreNodeItemType>(() => true);
const StoredEdgeItemSchema = z.custom<StoreEdgeItemType>(() => true);
const StoredChatConfigSchema = z.custom<AppChatConfigType>(isPlainRecord);
const StoredReferenceSnapshotSchema = z.custom<WorkflowReferenceSnapshot>(() => true);
const StoredAppResourceSchema = z.custom<AppResource>(() => true);

/**
 * AppVersion 领域读模型契约：
 * - `tmbId` 兼容物理 String 与历史原始写入的 ObjectId；
 * - `time` / `versionName` / `chatConfig` / `referenceSnapshots` / `resources` / `isPublish` / `isAutoSave` / `resourceRefs`
 *   均保留缺省 `undefined` 语义，确保版本回退提取、详情时间回显及列表映射与原行为 1:1 一致。
 */
export const AppVersionReadSchema = z.object({
  _id: EntityIdSchema,
  tmbId: EntityIdSchema,
  appId: EntityIdSchema,
  time: optionalNullToUndefined(PersistedDateSchema),
  nodes: nullishToDefault(z.array(StoredNodeItemSchema), () => []),
  edges: nullishToDefault(z.array(StoredEdgeItemSchema), () => []),
  chatConfig: optionalNullToUndefined(StoredChatConfigSchema),
  referenceSnapshots: optionalNullToUndefined(z.array(StoredReferenceSnapshotSchema)),
  isPublish: optionalNullToUndefined(z.boolean()),
  isAutoSave: optionalNullToUndefined(z.boolean()),
  versionName: optionalNullToUndefined(z.string()),
  resources: optionalNullToUndefined(z.array(StoredAppResourceSchema)),
  /** 历史废弃字段，仍由 `getVersionResourceSnapshot` 在 `resources` 缺失时读取。 */
  resourceRefs: optionalNullToUndefined(z.unknown())
});
export type AppVersionDTO = z.infer<typeof AppVersionReadSchema>;

/** 版本列表分页接口窄读契约（排除 `nodes` / `edges` / `chatConfig` / `resources` 等大字段）。 */
export const AppVersionListItemReadSchema = AppVersionReadSchema.pick({
  _id: true,
  appId: true,
  tmbId: true,
  versionName: true,
  time: true,
  isPublish: true
});
export type AppVersionListItemDTO = z.infer<typeof AppVersionListItemReadSchema>;

/** 仅读取版本 ID 与名称的极窄读契约（供日志版本名回表与工作流工具版本列表复用）。 */
export const AppVersionNameReadSchema = AppVersionReadSchema.pick({
  _id: true,
  versionName: true
});
export type AppVersionNameDTO = z.infer<typeof AppVersionNameReadSchema>;

/** 仅读取版本 ID 与资源快照的窄读契约（供发布冲突重读、模型影响统计与资源反查复用）。 */
export const AppVersionResourcesReadSchema = AppVersionReadSchema.pick({
  _id: true,
  resources: true
});
export type AppVersionResourcesDTO = z.infer<typeof AppVersionResourcesReadSchema>;

/** 仅读取版本 ID、所属应用与节点列表的窄读契约（供交互节点探测使用）。 */
export const AppVersionNodesReadSchema = AppVersionReadSchema.pick({
  _id: true,
  appId: true,
  nodes: true
});
export type AppVersionNodesDTO = z.infer<typeof AppVersionNodesReadSchema>;

/** 工作流快照窄读契约（供批量发布工作流读取、模型替换回读与自动保存写后回执复用）。 */
export const AppVersionWorkflowReadSchema = AppVersionReadSchema.pick({
  _id: true,
  appId: true,
  nodes: true,
  edges: true,
  chatConfig: true,
  referenceSnapshots: true,
  resources: true
});
export type AppVersionWorkflowDTO = z.infer<typeof AppVersionWorkflowReadSchema>;

/** 数据库无关的资源快照匹配条件（Phase 1A 映射 Mongo `$elemMatch`，Phase 1B 映射 `app_version_resources` 子表）。 */
export const AppVersionResourceMatcherSchema = z.object({
  type: AppResourceTypeSchema,
  ids: z.array(z.string())
});
export type AppVersionResourceMatcher = {
  type: AppResourceType;
  ids: readonly string[];
};

/** 创建应用版本记录写契约（保持可选字段省略语义，不比已发布 API 更严）。 */
export const CreateAppVersionWriteSchema = z.object({
  id: EntityIdStringSchema.optional(),
  tmbId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  time: PersistedDateSchema.optional(),
  nodes: z.array(StoredNodeItemSchema).optional(),
  edges: z.array(StoredEdgeItemSchema).optional(),
  chatConfig: StoredChatConfigSchema.optional(),
  referenceSnapshots: z.array(StoredReferenceSnapshotSchema).optional(),
  isPublish: z.boolean().optional(),
  isAutoSave: z.boolean().optional(),
  versionName: z.string().optional(),
  resources: z.array(StoredAppResourceSchema).optional()
});
export type CreateAppVersionWriteInput = z.input<typeof CreateAppVersionWriteSchema>;

/** 编辑器自动保存 / 工作流原地转换 upsert 写契约（省略 `versionName` 时不覆盖已有名称）。 */
export const UpsertAutoSaveAppVersionWriteSchema = z.object({
  tmbId: EntityIdStringSchema,
  appId: EntityIdStringSchema,
  time: PersistedDateSchema.optional(),
  nodes: z.array(StoredNodeItemSchema),
  edges: z.array(StoredEdgeItemSchema),
  chatConfig: StoredChatConfigSchema.optional(),
  referenceSnapshots: z.array(StoredReferenceSnapshotSchema).optional(),
  versionName: z.string().optional(),
  resources: z.array(StoredAppResourceSchema)
});
export type UpsertAutoSaveAppVersionWriteInput = z.input<
  typeof UpsertAutoSaveAppVersionWriteSchema
>;

/** 更新版本名称写契约。 */
export const AppVersionNameWriteSchema = z.string();

/** 原地更新资源快照写契约。 */
export const AppVersionResourcesWriteSchema = z.array(StoredAppResourceSchema);

/** 原地更新工具集节点与资源快照写契约。 */
export const UpdateAppVersionNodesAndResourcesWriteSchema = z.object({
  nodes: z.array(StoredNodeItemSchema),
  resources: z.array(StoredAppResourceSchema)
});
export type UpdateAppVersionNodesAndResourcesWriteInput = z.input<
  typeof UpdateAppVersionNodesAndResourcesWriteSchema
>;

export type AppVersionRepository = {
  create: (params: { data: CreateAppVersionWriteInput } & DbWriteOptions) => Promise<AppVersionDTO>;
  upsertAutoSave: (
    params: { data: UpsertAutoSaveAppVersionWriteInput } & DbWriteOptions
  ) => Promise<AppVersionWorkflowDTO>;
  findByIdAndAppId: (
    params: { id: string; appId: string } & DbReadOptions
  ) => Promise<AppVersionDTO | null>;
  findLatestByAppId: (params: { appId: string } & DbReadOptions) => Promise<AppVersionDTO | null>;
  findLatestPublishedByAppId: (
    params: { appId: string } & DbReadOptions
  ) => Promise<AppVersionDTO | null>;
  findIdByIdAndAppId: (
    params: { id: string; appId: string } & DbReadOptions
  ) => Promise<string | null>;
  findLatestPublishedIdByAppId: (
    params: { appId: string } & DbReadOptions
  ) => Promise<string | null>;
  existsPublishedAfterId: (
    params: { appId: string; afterId: string } & DbReadOptions
  ) => Promise<boolean>;
  findPageByAppId: (
    params: {
      appId: string;
      isPublish?: boolean;
      offset?: number;
      limit?: number;
    } & DbReadOptions
  ) => Promise<{ total: number; list: AppVersionListItemDTO[] }>;
  findNamesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<AppVersionNameDTO[]>;
  listNonAutoSaveNamesByAppId: (
    params: { appId: string } & DbReadOptions
  ) => Promise<AppVersionNameDTO[]>;
  findNodesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<AppVersionNodesDTO[]>;
  findWorkflowsByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<AppVersionWorkflowDTO[]>;
  findLatestPublishedWorkflowsByAppIds: (
    params: { appIds: readonly string[] } & DbReadOptions
  ) => Promise<AppVersionWorkflowDTO[]>;
  findWorkflowByIdAndAppId: (
    params: { id: string; appId: string } & DbReadOptions
  ) => Promise<AppVersionWorkflowDTO | null>;
  findResourcesByIdAndAppId: (
    params: { id: string; appId: string } & DbReadOptions
  ) => Promise<AppVersionResourcesDTO | null>;
  findModelResourcesByIds: (
    params: {
      ids: readonly string[];
      modelIds?: readonly string[];
    } & DbReadOptions
  ) => Promise<AppVersionResourcesDTO[]>;
  iterateModelResourcesByIds: (
    params: {
      ids: readonly string[];
      modelIds?: readonly string[];
    } & DbReadOptions
  ) => AsyncGenerator<AppVersionResourcesDTO>;
  findResourcesByIdsAndResourceMatchers: (
    params: {
      ids: readonly string[];
      matchers: readonly AppVersionResourceMatcher[];
    } & DbReadOptions
  ) => Promise<AppVersionResourcesDTO[]>;
  updateVersionNameByIdAndAppId: (
    params: { id: string; appId: string; versionName: string } & DbWriteOptions
  ) => Promise<boolean>;
  updateResourcesByIdAndAppId: (
    params: { id: string; appId: string; resources: AppResource[] } & DbWriteOptions
  ) => Promise<boolean>;
  updateNodesAndResourcesByIdAndAppId: (
    params: {
      id: string;
      appId: string;
      data: UpdateAppVersionNodesAndResourcesWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;
  deleteByAppId: (params: { appId: string } & DbWriteOptions) => Promise<number>;
};
