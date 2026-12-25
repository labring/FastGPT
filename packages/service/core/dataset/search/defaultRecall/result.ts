import { hashStr } from '@fastgpt/global/common/string/tools';
import { DatasetSearchModeEnum, SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getCollectionSourceData } from '@fastgpt/global/core/dataset/collection/utils';
import { datasetSearchResultConcat } from '@fastgpt/global/core/dataset/search/utils';
import { formatMediaChunkContextText } from '@fastgpt/global/core/dataset/utils';
import type { DatasetDataRecallItemDTO } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import type {
  DatasetCollectionSchemaType,
  DatasetDataSchemaType,
  SearchDataResponseItemType
} from '@fastgpt/global/core/dataset/type';
import { formatDatasetDataTextValue } from '../../data/controller';
import { searchSynonymSnapshot } from '../../synonym/searchResult';
import { serviceEnv } from '../../../../env';

/**
 * 把召回命中的 data 与 collection 统一整理成搜索结果。
 * embedding/full-text 召回只负责生成各自的 score，展示字段和来源字段在这里保持一致。
 */
export const buildSearchResultItem = ({
  data,
  collection,
  score,
  includeIndexes = false
}: {
  data: DatasetDataRecallItemDTO | DatasetDataSchemaType;
  collection: Pick<
    DatasetCollectionSchemaType,
    'name' | 'fileId' | 'rawLink' | 'apiFileId' | 'externalFileId' | 'externalFileUrl'
  > & {
    type?: DatasetCollectionSchemaType['type'];
  };
  score: SearchDataResponseItemType['score'];
  includeIndexes?: boolean;
}): SearchDataResponseItemType => {
  const formattedValue = formatDatasetDataTextValue({
    q: data.q,
    a: data.a,
    imageDescMap: data.imageDescMap
  });

  return {
    id: String(data._id),
    ...(serviceEnv.DATASET_SYNONYM_ENABLED
      ? {
          [searchSynonymSnapshot]: {
            teamId: String(data.teamId),
            datasetId: String(data.datasetId),
            synonymVersion: data.synonymVersion,
            q: data.q,
            a: data.a
          }
        }
      : {}),
    updateTime: data.updateTime,
    ...formattedValue,
    imageId: data.imageId,
    chunkIndex: data.chunkIndex,
    ...(includeIndexes ? { indexes: data.indexes } : {}),
    ...(data.metadata ? { metadata: data.metadata } : {}),
    datasetId: String(data.datasetId),
    collectionId: String(data.collectionId),
    ...(collection.type ? { collectionType: collection.type } : {}),
    ...getCollectionSourceData(collection),
    score
  };
};

export const concatRecallLists = (lists: SearchDataResponseItemType[][], limit: number) => {
  return datasetSearchResultConcat(lists.map((list) => ({ weight: 1, list }))).slice(0, limit);
};

export const concatWeightedRecallLists = (
  lists: { weight: number; list: SearchDataResponseItemType[] }[]
) => {
  return datasetSearchResultConcat(lists.filter((item) => item.weight > 0 && item.list.length > 0));
};

/**
 * 按归一化文本和原始图片身份去重，保留最前面的排序结果。
 * 同一块的多路命中仍合并；不同图片即使描述相同或为空，也不能互相覆盖。
 * 图片 key/URL 必须完整比较，且此时尚未签发预览链接，避免临时 URL 干扰去重。
 */
export const removeDuplicateSearchResults = (data: SearchDataResponseItemType[]) => {
  const set = new Set<string>();

  return data.filter((item) => {
    // 文本保留原有标点/空白归一化规则；媒体分块附带时间与标题避免不同时段同正文被误去重。
    const effectiveQ = formatMediaChunkContextText({ q: item.q, metadata: item.metadata });
    const text = `${effectiveQ}${item.a ?? ''}`.replace(/[^\p{L}\p{N}]/gu, '');
    // 归一化文本不含冒号，首个冒号可唯一确定字段边界，无需 JSON 序列化。
    const str = hashStr(`${text}:${item.imageId ?? ''}`);
    if (set.has(str)) return false;
    set.add(str);
    return true;
  });
};

export const filterSearchResultsByScore = ({
  data,
  usingReRank,
  isAutoReRank = false,
  searchMode,
  similarity,
  disableEmbeddingSimilarityFilter = false
}: {
  data: SearchDataResponseItemType[];
  usingReRank: boolean;
  /** 自动触发默认重排时一律跳过原向量余弦 similarity 阈值过滤，仅用户显式开启重排时按重排分过滤。 */
  isAutoReRank?: boolean;
  searchMode: DatasetSearchModeEnum;
  similarity: number;
  /** 跨模型/跨源融合且未成功执行重排时，不同源的裸向量分数尺度不可比，禁止按 embedding 分数做阈值过滤。 */
  disableEmbeddingSimilarityFilter?: boolean;
}) => {
  const scoreType = usingReRank
    ? isAutoReRank
      ? undefined
      : SearchScoreTypeEnum.reRank
    : !disableEmbeddingSimilarityFilter && searchMode === DatasetSearchModeEnum.embedding
      ? SearchScoreTypeEnum.embedding
      : undefined;

  if (!scoreType) {
    return {
      results: data,
      usingSimilarityFilter: false
    };
  }

  return {
    results: data.filter((item) => {
      const targetScore = item.score.find((item) => item.type === scoreType);
      return !targetScore || targetScore.value >= similarity;
    }),
    usingSimilarityFilter: true
  };
};
