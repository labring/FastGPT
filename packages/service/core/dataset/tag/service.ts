import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionTagRepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo';
import type { DatasetCollectionTagRepository } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { hasLegacyMongoSource } from '../../../common/db/dialect';

export type DatasetCollectionTagServiceDeps = {
  datasetCollectionTagRepo?: DatasetCollectionTagRepository;
  hasLegacyMongoSource?: () => boolean;
};

/** 知识库集合历史标签（v1）领域服务，仅承担迁移载体初始化只读聚合与知识库删除级联清理。 */
export class DatasetCollectionTagService {
  private readonly datasetCollectionTagRepo: DatasetCollectionTagRepository;
  private readonly hasLegacyMongoSource: () => boolean;

  constructor(deps: DatasetCollectionTagServiceDeps = {}) {
    this.datasetCollectionTagRepo =
      deps.datasetCollectionTagRepo ?? injectRepo(DatasetCollectionTagRepoToken);
    this.hasLegacyMongoSource = deps.hasLegacyMongoSource ?? hasLegacyMongoSource;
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
    // 纯 OceanBase 模式未挂载历史 Mongo 数据源；v1 集合无对应表，直接返回空集保持 fail-closed 边界之外的无害降级。
    if (!this.hasLegacyMongoSource()) {
      return [];
    }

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
    if (!this.hasLegacyMongoSource()) {
      return 0;
    }

    return this.datasetCollectionTagRepo.deleteByDatasets({
      teamId,
      datasetIds,
      tx
    });
  }
}

export const datasetCollectionTagService = new DatasetCollectionTagService();
