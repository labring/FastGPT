import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionTagRepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo';
import type { DatasetCollectionTagRepository } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

export type DatasetCollectionTagServiceDeps = {
  datasetCollectionTagRepo?: DatasetCollectionTagRepository;
};

/** 知识库集合历史标签（v1）领域服务，仅承担迁移载体初始化只读聚合与知识库删除级联清理。 */
export class DatasetCollectionTagService {
  private readonly datasetCollectionTagRepo: DatasetCollectionTagRepository;

  constructor(deps: DatasetCollectionTagServiceDeps = {}) {
    this.datasetCollectionTagRepo =
      deps.datasetCollectionTagRepo ?? injectRepo(DatasetCollectionTagRepoToken);
  }

  /** 读取指定知识库下非空去重后的历史标签名称列表，用于初始化迁移承载记录。 */
  async listLegacyTagNames({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<string[]> {
    const tags = await this.datasetCollectionTagRepo.listByDataset({
      teamId,
      datasetId,
      tx,
      useReadReplica
    });

    return [...new Set(tags.map((item) => item.tag.trim()).filter((tag) => tag.length > 0))];
  }

  /** 按知识库 ID 列表批量清理团队名下的历史标签记录。 */
  async deleteByDatasets({
    teamId,
    datasetIds,
    tx
  }: {
    teamId: string;
    datasetIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    return this.datasetCollectionTagRepo.deleteByDatasets({
      teamId,
      datasetIds,
      tx
    });
  }
}

export const datasetCollectionTagService = new DatasetCollectionTagService();
