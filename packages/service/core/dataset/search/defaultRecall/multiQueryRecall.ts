import { toUniqueNormalizedIds } from '@fastgpt/global/common/string/entityId';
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
 * 统一计算本轮召回的禁用集合与有效过滤集合（权限可读集合 ∩ metadata 过滤集合），并上报集合过滤性能埋点。
 * 单模型分组由 `multiQueryRecall` 调用；多模型分组由外层管道共享执行 1 次，避免按模型重复查库。
 */
export const resolveCollectionFilterScope = async ({
  teamId,
  datasetIds,
  collectionFilterMatch,
  metadataFilterEnabled,
  readableCollectionIdList,
  stopSignal
}: {
  teamId: string;
  datasetIds: string[];
  collectionFilterMatch?: string;
  metadataFilterEnabled: boolean;
  readableCollectionIdList?: string[];
  stopSignal?: AbortSignal;
}): Promise<{
  forbidCollectionIdList: string[];
  filterCollectionIdList?: string[];
  aborted: boolean;
}> => {
  if (stopSignal?.aborted) {
    return {
      forbidCollectionIdList: [],
      filterCollectionIdList: undefined,
      aborted: true
    };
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
    return {
      forbidCollectionIdList: [],
      filterCollectionIdList: undefined,
      aborted: true
    };
  }

  const normalizedForbidCollectionIdList = toUniqueNormalizedIds(forbidCollectionIdList);
  const normalizedReadableCollectionIdList =
    readableCollectionIdList !== undefined
      ? toUniqueNormalizedIds(readableCollectionIdList)
      : undefined;
  const normalizedMetadataFilterCollectionIdList =
    metadataFilterCollectionIdList !== undefined
      ? toUniqueNormalizedIds(metadataFilterCollectionIdList)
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

  return {
    forbidCollectionIdList: normalizedForbidCollectionIdList,
    filterCollectionIdList,
    aborted: false
  };
};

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
  const { forbidCollectionIdList, filterCollectionIdList, aborted } =
    await resolveCollectionFilterScope({
      teamId,
      datasetIds,
      collectionFilterMatch,
      metadataFilterEnabled,
      readableCollectionIdList,
      stopSignal
    });

  if (aborted || (filterCollectionIdList && filterCollectionIdList.length === 0)) {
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
      forbidCollectionIdList,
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
      forbidCollectionIdList,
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
