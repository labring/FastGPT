import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetDataTextRepoToken } from '@fastgpt/dal/db/repos/datasetDataText/repo';
import type { DatasetDataTextRepository } from '@fastgpt/dal/db/repos/datasetDataText/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { jiebaSplit } from '../../../common/string/jieba/index';
import { shouldWriteMongoFullText } from '../../../common/vectorDB/fullText/config';
import type {
  FullTextSearchItem,
  FullTextSearchProps,
  FullTextStore,
  FullTextWriteProps
} from '../../../common/vectorDB/type';

export type MongoFullTextStoreDeps = {
  repo?: DatasetDataTextRepository;
};

/**
 * 旧 Mongo 全文集合（dataset_data_texts）兼容存储。
 * 仅在非 Milvus 且开启 TMP_MIGRATE_FULL_TEXT 兼容窗口时执行写删，并供 fullTextRecall 兼容读取；
 * 原生全文检索统一走 searchVectorFullTextDocs -> recallFullTextFromVectorStore，不经过本类。
 */
export class MongoFullTextStore implements FullTextStore {
  private readonly repo: DatasetDataTextRepository;

  constructor(deps: MongoFullTextStoreDeps = {}) {
    this.repo = deps.repo ?? injectRepo(DatasetDataTextRepoToken);
  }

  async search({
    teamId,
    datasetIds,
    query,
    limit,
    forbidCollectionIdList,
    filterCollectionIdList
  }: FullTextSearchProps): Promise<FullTextSearchItem[]> {
    if (!query || limit <= 0 || datasetIds.length === 0) return [];

    const searchText = await jiebaSplit({ text: query });
    if (!searchText.trim()) return [];

    return this.repo.search({
      teamId,
      datasetIds,
      searchText,
      limit,
      forbidCollectionIds: forbidCollectionIdList,
      filterCollectionIds: filterCollectionIdList,
      useReadReplica: true
    });
  }

  /**
   * 批量写入全文 token，按 dataId 幂等 upsert（重复写安全）。
   * 仅兼容模式开启时写入，支持事务内传 tx 与主数据一并提交。
   */
  async write(props: FullTextWriteProps[], tx?: DbSession): Promise<void> {
    if (!shouldWriteMongoFullText()) return;
    const items = await Promise.all(
      props.map(async (item) => ({
        teamId: item.teamId,
        datasetId: item.datasetId,
        collectionId: item.collectionId,
        dataId: item.dataId,
        fullTextToken: await jiebaSplit({ text: item.fullText })
      }))
    );

    await this.repo.upsertMany({ items, tx });
  }

  async deleteByDataId(dataId: string, tx?: DbSession): Promise<void> {
    if (!shouldWriteMongoFullText()) return;
    await this.repo.deleteByDataId({ dataId, tx });
  }

  async deleteByDatasetIds(
    { teamId, datasetIds }: { teamId: string; datasetIds: string[] },
    tx?: DbSession
  ): Promise<void> {
    if (!shouldWriteMongoFullText()) return;
    await this.repo.deleteByDatasetIds({ teamId, datasetIds, tx });
  }

  async deleteByCollectionIds(
    {
      teamId,
      datasetIds,
      collectionIds
    }: { teamId: string; datasetIds: string[]; collectionIds: string[] },
    tx?: DbSession
  ): Promise<void> {
    if (!shouldWriteMongoFullText()) return;
    await this.repo.deleteByCollectionIds({ teamId, datasetIds, collectionIds, tx });
  }
}

let fullTextStore: FullTextStore | undefined;

/** 旧 Mongo 全文兼容 Store 单例：关闭兼容开关或使用 Milvus 时写删自动空操作。 */
export const getFullTextStore = (): FullTextStore => {
  if (!fullTextStore) fullTextStore = new MongoFullTextStore();
  return fullTextStore;
};
