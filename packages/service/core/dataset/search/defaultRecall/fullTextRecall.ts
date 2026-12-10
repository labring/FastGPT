import { SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  DatasetCollectionSchemaType,
  DatasetDataSchemaType,
  SearchDataResponseItemType
} from '@fastgpt/global/core/dataset/type';
import { readFromSecondary } from '../../../../common/mongo/utils';
import { getLogger, LogCategories } from '../../../../common/logger';
import { MongoDatasetCollection } from '../../collection/schema';
import { searchVectorFullTextDocs, type VectorFullTextDocHit } from '../../fullText/store';
import { datasetCollectionSelectField } from './constant';
import { buildSearchResultItem, concatRecallLists } from './result';
import { trackDatasetSearchStage } from '../../../../common/opsPerf/datasetSearch';

const logger = getLogger(LogCategories.MODULE.DATASET.DATA);

type FullTextRecallSource = 'text' | 'imageCaption';

type FullTextTaskItems = { source: FullTextRecallSource; items: VectorFullTextDocHit[] }[];

/** 查询命中的 collection 元数据并构建查找 map。 */
const loadCollectionMap = async (
  collectionIds: string[]
): Promise<Map<string, DatasetCollectionSchemaType>> => {
  if (collectionIds.length === 0) return new Map();

  const collections = await MongoDatasetCollection.find(
    {
      _id: { $in: collectionIds }
    },
    datasetCollectionSelectField,
    { ...readFromSecondary }
  ).lean();

  const map = new Map<string, DatasetCollectionSchemaType>();
  collections.forEach((item) => {
    map.set(String(item._id), item);
  });
  return map;
};

/**
 * 单个向量全文命中组装为搜索结果。
 * collection 缺失时记 warn 并跳过该条命中。
 */
const buildItemFromFullTextSearch = (
  item: VectorFullTextDocHit,
  index: number,
  collectionMaps: Map<string, DatasetCollectionSchemaType>
): SearchDataResponseItemType | undefined => {
  const collection = collectionMaps.get(String(item.collectionId));
  if (!collection) {
    logger.warn('Dataset collection not found during full-text recall', {
      collectionId: item.collectionId,
      dataId: item.dataId
    });
    return;
  }

  return buildSearchResultItem({
    data: item.data,
    collection,
    includeIndexes: true,
    score: [
      {
        type: SearchScoreTypeEnum.fullText,
        value: item.score || 0,
        index
      }
    ]
  });
};

/**
 * 统一结果组装：按需补查 collection、建 item、按 source 分组、concat。
 */
const buildResultsFromRecallItems = async ({
  taskItems,
  limit
}: {
  taskItems: FullTextTaskItems;
  limit: number;
}): Promise<{
  textFullTextRecallResults: SearchDataResponseItemType[];
  imageCaptionFullTextRecallResults: SearchDataResponseItemType[];
}> => {
  const collectionIdSet = new Set<string>();

  for (const task of taskItems) {
    for (const item of task.items) {
      if (item.collectionId) collectionIdSet.add(item.collectionId);
    }
  }

  const collectionMaps = await loadCollectionMap(Array.from(collectionIdSet));

  const groupedRecallLists: Record<FullTextRecallSource, SearchDataResponseItemType[][]> = {
    text: [],
    imageCaption: []
  };

  for (const task of taskItems) {
    const list = task.items
      .map((item, index) => buildItemFromFullTextSearch(item, index, collectionMaps))
      .filter((item): item is SearchDataResponseItemType => Boolean(item))
      .map((item, index) => {
        return {
          ...item,
          score: item.score.map((score) => ({ ...score, index }))
        };
      });

    groupedRecallLists[task.source].push(list);
  }

  return {
    textFullTextRecallResults: concatRecallLists(groupedRecallLists.text, limit),
    imageCaptionFullTextRecallResults: concatRecallLists(groupedRecallLists.imageCaption, limit)
  };
};

/**
 * 执行 full-text 召回并按 query 来源分组返回。
 * 全部 6 种向量库统一经 VectorControllerType.fullTextRecall 召回，单次反查 MongoDatasetData 完成映射与去重（与 embeddingRecall 对称）。
 */
export const fullTextRecall = async ({
  teamId,
  datasetIds,
  queryGroups,
  limit,
  filterCollectionIdList,
  forbidCollectionIdList,
  stopSignal
}: {
  teamId: string;
  datasetIds: string[];
  queryGroups: {
    source: FullTextRecallSource;
    queries: string[];
  }[];
  limit: number;
  filterCollectionIdList?: string[];
  forbidCollectionIdList: string[];
  stopSignal?: AbortSignal;
}): Promise<{
  textFullTextRecallResults: SearchDataResponseItemType[];
  imageCaptionFullTextRecallResults: SearchDataResponseItemType[];
}> => {
  const queryTasks = queryGroups.flatMap((group) =>
    group.queries
      .map((query) => query.trim())
      .filter(Boolean)
      .map((query) => ({ source: group.source, query }))
  );

  if (limit === 0 || queryTasks.length === 0 || stopSignal?.aborted) {
    return {
      textFullTextRecallResults: [],
      imageCaptionFullTextRecallResults: []
    };
  }

  const taskItems = await trackDatasetSearchStage('fullTextRecall', () =>
    Promise.all(
      queryTasks.map(async ({ source, query }) => {
        const items = await searchVectorFullTextDocs({
          teamId,
          datasetIds,
          query,
          limit,
          forbidCollectionIdList,
          filterCollectionIdList
        });
        return { source, items };
      })
    )
  );

  if (stopSignal?.aborted) {
    return {
      textFullTextRecallResults: [],
      imageCaptionFullTextRecallResults: []
    };
  }

  return trackDatasetSearchStage('fullTextHydrate', () =>
    buildResultsFromRecallItems({ taskItems, limit })
  );
};
