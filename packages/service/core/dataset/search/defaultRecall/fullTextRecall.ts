import { SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  DatasetCollectionSchemaType,
  DatasetDataSchemaType,
  SearchDataResponseItemType
} from '@fastgpt/global/core/dataset/type';
import { readFromSecondary } from '../../../../common/mongo/utils';
import { getLogger, LogCategories } from '../../../../common/logger';
import { getFullTextProvider } from '../../../../common/vectorDB/fullText/config';
import { MongoDatasetCollection } from '../../collection/schema';
import { MongoDatasetData } from '../../data/schema';
import { getFullTextStore } from '../../data/textStore';
import { searchVectorFullTextDocs } from '../../fullText/store';
import type { FullTextSearchItem } from '../../../../common/vectorDB/type';
import { datasetCollectionSelectField, datasetDataSelectField } from './constant';
import { buildSearchResultItem, concatRecallLists } from './result';
import { trackDatasetSearchStage } from '../../../../common/opsPerf/datasetSearch';

const logger = getLogger(LogCategories.MODULE.DATASET.DATA);

type FullTextRecallSource = 'text' | 'imageCaption';

type FullTextRecallHitItem = FullTextSearchItem & {
  data?: DatasetDataSchemaType;
};

type FullTextTaskItems = { source: FullTextRecallSource; items: FullTextRecallHitItem[] }[];

/** data/collection 反查结果的查找 map(供 buildItemFromFullTextSearch 消费)。 */
type DataCollectionMaps = {
  dataMaps: Map<string, DatasetDataSchemaType>;
  collectionMaps: Map<string, DatasetCollectionSchemaType>;
};

/**
 * 反查缺失的 data 与 collection 并构建查找 map。
 * 原生向量全文路径已在反查引用时单次带出 DatasetData，仅需补充 collection；
 * 兼容旧 Mongo 全文路径只返回 dataId/collectionId/score，此处一并补查 data 与 collection。
 */
const buildDataCollectionMaps = async ({
  preloadedDataMaps,
  missingDataIds,
  collectionIds
}: {
  preloadedDataMaps: Map<string, DatasetDataSchemaType>;
  missingDataIds: string[];
  collectionIds: string[];
}): Promise<DataCollectionMaps> => {
  const [dataMaps, collectionMaps] = await Promise.all([
    missingDataIds.length > 0
      ? MongoDatasetData.find(
          {
            _id: { $in: missingDataIds }
          },
          datasetDataSelectField,
          { ...readFromSecondary }
        )
          .lean()
          .then((res) => {
            const map = new Map<string, DatasetDataSchemaType>(preloadedDataMaps);

            res.forEach((item) => {
              map.set(String(item._id), item);
            });

            return map;
          })
      : Promise.resolve(preloadedDataMaps),
    collectionIds.length > 0
      ? MongoDatasetCollection.find(
          {
            _id: { $in: collectionIds }
          },
          datasetCollectionSelectField,
          { ...readFromSecondary }
        )
          .lean()
          .then((res) => {
            const map = new Map<string, DatasetCollectionSchemaType>();

            res.forEach((item) => {
              map.set(String(item._id), item);
            });

            return map;
          })
      : Promise.resolve(new Map<string, DatasetCollectionSchemaType>())
  ]);

  return { dataMaps, collectionMaps };
};

/**
 * 单个 FullTextSearchItem 组装为搜索结果。
 * data/collection 缺失时记 warn 并跳过该条命中。
 */
const buildItemFromFullTextSearch = (
  item: FullTextRecallHitItem,
  index: number,
  { dataMaps, collectionMaps }: DataCollectionMaps
): SearchDataResponseItemType | undefined => {
  const collection = collectionMaps.get(String(item.collectionId));
  if (!collection) {
    logger.warn('Dataset collection not found during full-text recall', {
      collectionId: item.collectionId,
      dataId: item.dataId
    });
    return;
  }

  const data = item.data ?? dataMaps.get(String(item.dataId));
  if (!data) {
    logger.warn('Dataset data not found during full-text recall', {
      dataId: item.dataId,
      collectionId: item.collectionId
    });
    return;
  }

  return buildSearchResultItem({
    data,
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
 * 统一结果组装：按需补查 collection（兼容路径另补查 data）、建 item、按 source 分组、concat。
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
  const preloadedDataMaps = new Map<string, DatasetDataSchemaType>();
  const missingDataIdSet = new Set<string>();
  const collectionIdSet = new Set<string>();

  for (const task of taskItems) {
    for (const item of task.items) {
      if (item.collectionId) collectionIdSet.add(item.collectionId);
      if (item.data) {
        preloadedDataMaps.set(String(item.dataId), item.data);
      } else if (item.dataId) {
        missingDataIdSet.add(item.dataId);
      }
    }
  }

  const maps = await buildDataCollectionMaps({
    preloadedDataMaps,
    missingDataIds: Array.from(missingDataIdSet),
    collectionIds: Array.from(collectionIdSet)
  });

  const groupedRecallLists: Record<FullTextRecallSource, SearchDataResponseItemType[][]> = {
    text: [],
    imageCaption: []
  };

  for (const task of taskItems) {
    const list = task.items
      .map((item, index) => buildItemFromFullTextSearch(item, index, maps))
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
 * 全部 6 种向量库统一经 VectorControllerType.fullTextRecall 召回，业务层单次反查 MongoDatasetData 完成映射与去重（与 embeddingRecall 对称）；
 * 兼容模式开启时回落旧 Mongo 全文集合。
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

  const useLegacyMongo = getFullTextProvider() === 'legacy-mongo';
  const legacyStore = useLegacyMongo ? getFullTextStore() : undefined;
  const taskItems = await trackDatasetSearchStage('fullTextRecall', () =>
    Promise.all(
      queryTasks.map(async ({ source, query }) => {
        const searchProps = {
          teamId,
          datasetIds,
          query,
          limit,
          forbidCollectionIdList,
          filterCollectionIdList
        };
        const items: FullTextRecallHitItem[] = legacyStore
          ? await legacyStore.search(searchProps)
          : await searchVectorFullTextDocs(searchProps);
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
