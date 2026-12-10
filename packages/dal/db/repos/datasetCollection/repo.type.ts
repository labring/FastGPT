import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import z from 'zod';
import type { DbSession } from '../../types';

/** 集合所属 datasetId 查询窄 Read Schema。 */
export const DatasetCollectionDatasetIdReadSchema = z.object({
  datasetId: optionalNullToUndefined(EntityIdSchema)
});

/** 集合权限树遍历所需的窄 Read Schema（保留历史缺失 inheritPermission 语义，缺失 parentId 归一为 null）。 */
export const DatasetCollectionTreeNodeReadSchema = z.object({
  _id: EntityIdSchema,
  parentId: z.preprocess(
    (value) => (value === undefined || value === '' ? null : value),
    EntityIdSchema.nullable()
  ),
  inheritPermission: optionalNullToUndefined(z.boolean())
});
/** 集合权限树遍历所需的窄 DTO。 */
export type DatasetCollectionTreeNodeDTO = z.infer<typeof DatasetCollectionTreeNodeReadSchema>;

/**
 * API 知识库同步范围与权限物化涉及的 DatasetCollection 持久化公开契约。
 * 统一使用字符串实体 ID 与不透明 `DbSession`，不暴露底层驱动类型。
 */
export type DatasetCollectionApiSyncRepository = {
  markIndependent: (params: {
    teamId: string;
    datasetId: string;
    collectionIds: string[];
    tx?: DbSession;
  }) => Promise<void>;
  findDatasetIdById: (params: {
    teamId: string;
    collectionId: string;
    tx?: DbSession;
  }) => Promise<string | undefined>;
  findDirectChildren: (params: {
    teamId: string;
    datasetId?: string;
    parentIds: string[];
    tx?: DbSession;
  }) => Promise<DatasetCollectionTreeNodeDTO[]>;
  reEnableSyncFolders: (params: {
    teamId: string;
    datasetId: string;
    folderIds: string[];
    tx?: DbSession;
  }) => Promise<void>;
  reEnableAllPausedApiFolders: (params: {
    teamId: string;
    datasetId: string;
    tx?: DbSession;
  }) => Promise<void>;
  deleteByIds: (params: { collectionIds: string[]; tx?: DbSession }) => Promise<void>;
};

/** 集合 ID 列表查询窄 Read Schema。 */
export const DatasetCollectionIdReadSchema = z.object({
  _id: EntityIdSchema
});

/** 知识库检索链路所需的 DatasetCollection 只读仓储契约。 */
export type DatasetCollectionSearchRepository = {
  findNonFolderIdsByDatasetIds: (params: {
    teamId: string;
    datasetIds: string[];
    tx?: DbSession;
  }) => Promise<string[]>;
};
