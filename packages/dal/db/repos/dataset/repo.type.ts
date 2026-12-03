import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { ApiDatasetServerSchema } from '@fastgpt/global/core/dataset/apiDataset/type';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import z from 'zod';
import type { DbSession } from '../../types';

/** 写权限同步加锁后返回的知识库配置窄 Read Schema。 */
export const DatasetPermissionLockReadSchema = z.object({
  apiDatasetServer: optionalNullToUndefined(ApiDatasetServerSchema)
});
/** 写权限同步加锁后返回的知识库配置窄 DTO。 */
export type DatasetPermissionLockDTO = z.infer<typeof DatasetPermissionLockReadSchema>;

/** 权限同步抓取前读取的知识库上下文窄 Read Schema（与锁后复核复用同一 apiDatasetServer 归一化契约）。 */
export const DatasetPermissionSyncContextReadSchema = DatasetPermissionLockReadSchema.extend({
  tmbId: EntityIdSchema,
  collectionPermissionEnabled: optionalNullToUndefined(z.boolean())
});
/** 权限同步抓取前读取的知识库上下文窄 DTO。 */
export type DatasetPermissionSyncContextDTO = z.infer<
  typeof DatasetPermissionSyncContextReadSchema
>;

/** 清理历史 SYSTEM_ROOT 哨兵所需的知识库元信息窄 Read Schema。 */
export const DatasetLegacySystemRootMetaReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  collectionPermissionEnabled: optionalNullToUndefined(z.boolean())
});
/** 清理历史 SYSTEM_ROOT 哨兵所需的知识库元信息窄 DTO。 */
export type DatasetLegacySystemRootMetaDTO = z.infer<typeof DatasetLegacySystemRootMetaReadSchema>;

/**
 * API 知识库同步范围与权限托管涉及的 Dataset 持久化公开契约。
 * 统一使用字符串实体 ID 与不透明 `DbSession`，不暴露底层驱动类型。
 */
export type DatasetApiSyncRepository = {
  findPermissionSyncContext: (params: {
    datasetId: string;
    teamId: string;
    tx?: DbSession;
  }) => Promise<DatasetPermissionSyncContextDTO | null>;
  bumpCollectionPermissionVersion: (params: {
    datasetId: string;
    teamId: string;
    tx?: DbSession;
  }) => Promise<DatasetPermissionLockDTO | null>;
  updateSyncScope: (params: {
    teamId: string;
    datasetId: string;
    syncAll?: boolean;
    tx?: DbSession;
  }) => Promise<void>;
  findLegacySystemRootMetaById: (params: {
    datasetId: string;
    tx?: DbSession;
  }) => Promise<DatasetLegacySystemRootMetaDTO | null>;
  markSyncAllEnabled: (params: { datasetId: string; tx?: DbSession }) => Promise<void>;
};

/** 知识库检索目标窄 Read Schema（覆盖快照鉴权与模型解析所需字段）。 */
export const DatasetSearchTargetReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  name: z.string(),
  type: z.enum(DatasetTypeEnum),
  vectorModelId: optionalNullToUndefined(z.string()),
  vectorModel: optionalNullToUndefined(z.string()),
  vlmModelId: optionalNullToUndefined(z.string()),
  vlmModel: optionalNullToUndefined(z.string())
});
/** 知识库检索目标窄 DTO。 */
export type DatasetSearchTargetDTO = z.infer<typeof DatasetSearchTargetReadSchema>;

/** 知识库检索链路所需的 Dataset 只读仓储契约。 */
export type DatasetSearchRepository = {
  findActiveSearchTargetById: (params: {
    datasetId: string;
    teamId: string;
    tx?: DbSession;
  }) => Promise<DatasetSearchTargetDTO | null>;
};
