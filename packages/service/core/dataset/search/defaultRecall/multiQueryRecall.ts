import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { getForbidCollectionIdList, filterCollectionByMetadata } from '../filter/collectionFilter';
import { embeddingRecall } from './embeddingRecall';
import { fullTextRecall } from './fullTextRecall';
import type { EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import {
  recordDatasetSearchFilterPerf,
  trackDatasetSearchStage
} from '../../../../common/opsPerf/datasetSearch';

const emptyMultiQueryRecallResult = () => ({
  tokens: 0,
  textEmbeddingRecallResults: [],
  imageCaptionEmbeddingRecallResults: [],
  imageVectorRecallResults: [],
  textFullTextRecallResults: [],
  imageCaptionFullTextRecallResults: []
});

/**
 * 默认召回的并行调度层。
 * 这里先统一计算 forbid collection 与 metadata filter，再把同一份 collection 约束
 * 下发给 embedding/full-text 两条召回链路，保证两种召回方式看到的集合范围一致。
 */
export const multiQueryRecall = async ({
  teamId,
  datasetIds,
  model,
  imageQueries,
  collectionFilterMatch,
  metadataFilterEnabled,
  readableCollectionIdList,
  embeddingLimit,
  fullTextLimit,
  textQueries,
  imageCaptionQueries,
  stopSignal
}: {
  teamId: string;
  datasetIds: string[];
  model: EmbeddingModelDataType;
  imageQueries: string[];
  collectionFilterMatch?: string;
  metadataFilterEnabled: boolean;
  readableCollectionIdList?: string[];
  embeddingLimit: number;
  fullTextLimit: number;
  textQueries: string[];
  imageCaptionQueries: string[];
  stopSignal?: AbortSignal;
}) => {
  if (stopSignal?.aborted) {
    return emptyMultiQueryRecallResult();
  }

  const [forbidCollectionIdList, metadataFilterCollectionIdList] = await trackDatasetSearchStage(
    'filter',
    () =>
      Promise.all([
        getForbidCollectionIdList({
          teamId,
          datasetIds
        }),
        filterCollectionByMetadata({
          teamId,
          datasetIds,
          collectionFilterMatch,
          metadataFilterEnabled
        })
      ])
  );

  if (stopSignal?.aborted) {
    return emptyMultiQueryRecallResult();
  }

  const normalizedForbidCollectionIdList = Array.from(
    new Set(forbidCollectionIdList.map((id) => normalizeEntityId(String(id))))
  );
  const normalizedReadableCollectionIdList =
    readableCollectionIdList !== undefined
      ? Array.from(new Set(readableCollectionIdList.map((id) => normalizeEntityId(String(id)))))
      : undefined;
  const normalizedMetadataFilterCollectionIdList =
    metadataFilterCollectionIdList !== undefined
      ? Array.from(
          new Set(metadataFilterCollectionIdList.map((id) => normalizeEntityId(String(id))))
        )
      : undefined;

  // 权限可读集合 ∩ 用户 metadata 过滤集合 → 有效过滤集合（AND 语义）。
  // 两者均未定义 → 不设 collectionId 过滤（undefined）；交集为空 → 直接返回空结果（跳过向量召回）。
  let filterCollectionIdList: string[] | undefined;
  if (normalizedReadableCollectionIdList && normalizedMetadataFilterCollectionIdList) {
    const readableSet = new Set(normalizedReadableCollectionIdList);
    filterCollectionIdList = normalizedMetadataFilterCollectionIdList.filter((id) =>
      readableSet.has(id)
    );
  } else {
    filterCollectionIdList =
      normalizedReadableCollectionIdList ?? normalizedMetadataFilterCollectionIdList;
  }

  recordDatasetSearchFilterPerf({
    hasMetadataFilter: Boolean(collectionFilterMatch && metadataFilterEnabled),
    hasPermissionFilter: normalizedReadableCollectionIdList !== undefined,
    filterCollectionCount: filterCollectionIdList?.length,
    forbidCollectionCount: normalizedForbidCollectionIdList.length
  });

  if (filterCollectionIdList && filterCollectionIdList.length === 0) {
    return emptyMultiQueryRecallResult();
  }

  const [
    {
      tokens,
      textEmbeddingRecallResults,
      imageCaptionEmbeddingRecallResults,
      imageVectorRecallResults
    },
    { textFullTextRecallResults, imageCaptionFullTextRecallResults }
  ] = await Promise.all([
    embeddingRecall({
      teamId,
      datasetIds,
      model,
      imageQueries,
      textQueries,
      imageCaptionQueries,
      limit: embeddingLimit,
      forbidCollectionIdList: normalizedForbidCollectionIdList,
      filterCollectionIdList,
      stopSignal
    }),
    fullTextRecall({
      teamId,
      datasetIds,
      queryGroups: [
        { source: 'text', queries: textQueries },
        { source: 'imageCaption', queries: imageCaptionQueries }
      ],
      limit: fullTextLimit,
      filterCollectionIdList,
      forbidCollectionIdList: normalizedForbidCollectionIdList,
      stopSignal
    })
  ]);

  return {
    tokens,
    textEmbeddingRecallResults,
    imageCaptionEmbeddingRecallResults,
    imageVectorRecallResults,
    textFullTextRecallResults,
    imageCaptionFullTextRecallResults
  };
};
