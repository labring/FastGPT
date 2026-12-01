import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import type { DbSession } from '../../types';

/** 知识库集合历史标签（v1 `dataset_collection_tags`）名称窄读契约（仅投影迁移初始化所需的 `_id` 与 `tag`）。 */
export const DatasetCollectionTagNameReadSchema = z.object({
  _id: EntityIdSchema,
  tag: z.string()
});
export type DatasetCollectionTagNameDTO = z.infer<typeof DatasetCollectionTagNameReadSchema>;

/**
 * 知识库集合历史标签（v1 `dataset_collection_tags`）持久化契约（100% 数据库无关）。
 *
 * 历史 v1 表仅服务于旧标签迁移承载记录的只读初始化与知识库删除级联清理，
 * 新写路径一律写入 `dataset_collection_tags_v2`。
 */
export type DatasetCollectionTagRepository = {
  listByDataset: (params: {
    teamId: string;
    datasetId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<DatasetCollectionTagNameDTO[]>;
  deleteByDatasets: (params: {
    teamId: string;
    datasetIds: readonly string[];
    tx?: DbSession;
  }) => Promise<number>;
};
