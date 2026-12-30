import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { normalizeEntityId, toUniqueNormalizedIds } from '@fastgpt/global/common/string/entityId';
import type { EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { assertSearchEmbeddingModelLimit } from '@fastgpt/global/core/dataset/search/utils';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import { getForbidCollectionIdList, filterCollectionByMetadata } from '../filter/collectionFilter';
import type { DatasetSearchEmbeddingUsage, DatasetSearchModelTarget } from '../type';
import { embeddingRecall } from './embeddingRecall';
import { fullTextRecall } from './fullTextRecall';
import { concatWeightedRecallLists } from './result';
import {
  recordDatasetSearchFilterPerf,
  trackDatasetSearchStage
} from '../../../../common/opsPerf/datasetSearch';

/** 跨模型分组并行向量召回的默认并发上限，防止一次请求同时扇出过多向量请求。 */
export const MAX_RECALL_GROUP_CONCURRENCY = 4;

export type NativeRecallGroupSpec = {
  model: EmbeddingModelDataType;
  datasetIds: string[];
};

type GroupEmbeddingRecallOutput = Awaited<ReturnType<typeof embeddingRecall>> & {
  model: EmbeddingModelDataType;
};

const emptyMultiQueryRecallResult = () => ({
  tokens: 0,
  embeddingUsages: [] as DatasetSearchEmbeddingUsage[],
  textEmbeddingRecallResults: [] as SearchDataResponseItemType[],
  imageCaptionEmbeddingRecallResults: [] as SearchDataResponseItemType[],
  imageVectorRecallResults: [] as SearchDataResponseItemType[],
  textFullTextRecallResults: [] as SearchDataResponseItemType[],
  imageCaptionFullTextRecallResults: [] as SearchDataResponseItemType[]
});

/**
 * 按检索模式与 Embedding 模型构造原生知识库召回分组：
 * - `fullTextRecall` 纯全文模式不依赖向量模型，直接合并为 1 组；
 * - `embedding` / `mixedRecall` 按 `model.modelId` 保序分组，同模型多库共享 1 次向量化与 1 次召回；
 * - 异构 Embedding 模型数超过上限时抛出 `UserConfigError`。
 */
export const buildNativeRecallGroupSpecs = ({
  searchMode,
  datasetIds,
  model,
  datasetModels
}: {
  searchMode: DatasetSearchModeEnum;
  datasetIds: string[];
  model: EmbeddingModelDataType;
  datasetModels?: DatasetSearchModelTarget[];
}): NativeRecallGroupSpec[] => {
  const uniqueDatasetIds = Array.from(
    new Set(datasetIds.map((id) => normalizeEntityId(String(id).trim())))
  ).filter(Boolean);
  if (uniqueDatasetIds.length === 0) {
    return [];
  }

  if (
    searchMode === DatasetSearchModeEnum.fullTextRecall ||
    !datasetModels ||
    datasetModels.length === 0
  ) {
    return [{ model, datasetIds: uniqueDatasetIds }];
  }

  const modelByDatasetId = new Map(
    datasetModels.map((item) => [normalizeEntityId(String(item.datasetId).trim()), item.model])
  );
  const grouped = new Map<string, NativeRecallGroupSpec>();

  for (const datasetId of uniqueDatasetIds) {
    const resolvedModel = modelByDatasetId.get(datasetId) ?? model;
    const existing = grouped.get(resolvedModel.modelId);
    if (existing) {
      existing.datasetIds.push(datasetId);
    } else {
      grouped.set(resolvedModel.modelId, {
        model: resolvedModel,
        datasetIds: [datasetId]
      });
    }
  }

  assertSearchEmbeddingModelLimit(grouped.size);
  return Array.from(grouped.values());
};

/** 统一计算本轮召回的禁用集合与有效过滤集合（权限可读集合 ∩ metadata 过滤集合），并上报集合过滤性能埋点。 */
const resolveCollectionFilterScope = async ({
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
  // 两者均未定义 → 不设 collectionId 过滤（undefined）；交集为空 → 直接返回空结果（跳过召回）。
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
 * 默认召回的单轨并行调度层（统一承接单模型与跨模型多分组）：
 * 1. 对全部 `datasetIds` 共享执行 1 次集合过滤（forbid + metadata ∩ readable）；
 * 2. 仅当多分组且存在有效集合过滤时，查询 1 次集合归属并按组切分，空组提前短路避免无效向量 API 扣费；
 * 3. 在单层取消域下并发执行有界（上限 4）各模型组 `embeddingRecall` 与 1 次全局 `fullTextRecall`，
 *    任一非取消错误立即中止其余分支并在全部 settle 后抛出首错；外部取消时返回已完成分组的已消耗用量；
 * 4. 各组向量结果经等权 RRF 合并（单组原生直通零回归）并按模型归并 `embeddingUsages`。
 */
export const multiQueryRecall = async ({
  teamId,
  datasetIds,
  groups,
  imageQueries,
  collectionFilterMatch,
  metadataFilterEnabled,
  readableCollectionIdList,
  embeddingLimit,
  fullTextLimit,
  textQueries,
  imageCaptionQueries,
  stopSignal,
  onEmbeddingUsage
}: {
  teamId: string;
  datasetIds: string[];
  groups: readonly NativeRecallGroupSpec[];
  imageQueries: string[];
  collectionFilterMatch?: string;
  metadataFilterEnabled: boolean;
  readableCollectionIdList?: string[];
  embeddingLimit: number;
  fullTextLimit: number;
  textQueries: string[];
  imageCaptionQueries: string[];
  stopSignal?: AbortSignal;
  /** 单个向量模型分组完成即刻回调其 token 用量，防止后续兄弟分支或外部召回失败导致漏计费。 */
  onEmbeddingUsage?: (usage: DatasetSearchEmbeddingUsage) => void;
}) => {
  if (groups.length === 0 || datasetIds.length === 0 || stopSignal?.aborted) {
    return emptyMultiQueryRecallResult();
  }

  // Step 1: 共享执行 1 次集合过滤。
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

  // Step 2: 多组且存在集合过滤时，按库维度切分集合，提前短路无可读集合的分组。
  const isMultiGroup = groups.length >= 2;
  let collectionsByDatasetId: Map<string, string[]> | undefined;
  if (isMultiGroup && embeddingLimit > 0 && filterCollectionIdList?.length) {
    const collectionDatasetPairs = await injectRepo(
      DatasetCollectionRepoToken
    ).listIdAndDatasetByIds({
      teamId: String(teamId),
      collectionIds: filterCollectionIdList.map(String),
      useReadReplica: true
    });
    if (stopSignal?.aborted) {
      return emptyMultiQueryRecallResult();
    }
    collectionsByDatasetId = new Map<string, string[]>();
    for (const item of collectionDatasetPairs) {
      const dsKey = normalizeEntityId(String(item.datasetId));
      const list = collectionsByDatasetId.get(dsKey);
      if (list) {
        list.push(String(item._id));
      } else {
        collectionsByDatasetId.set(dsKey, [String(item._id)]);
      }
    }
  }

  // Step 3: 只要存在多个并行任务（含单模型混合检索的向量 + 全文，或多模型分组），就共享同一层取消域；
  // 任一分支出现首个非取消错误立即中止全部兄弟分支，外部 stopSignal 中止时保留已完成分组的已消耗用量。
  const parallelTaskCount = (embeddingLimit > 0 ? groups.length : 0) + (fullTextLimit > 0 ? 1 : 0);
  const stageAbortController = parallelTaskCount > 1 ? new AbortController() : undefined;
  const effectiveSignal = stageAbortController?.signal ?? stopSignal;
  const onExternalAbort = () => stageAbortController?.abort(stopSignal?.reason);
  if (stageAbortController && stopSignal) {
    if (stopSignal.aborted) {
      stageAbortController.abort(stopSignal.reason);
      return emptyMultiQueryRecallResult();
    }
    stopSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let hasError = false;
  let firstError: unknown;
  const recordError = (error: unknown) => {
    if (stopSignal?.aborted) {
      return;
    }
    if (!hasError) {
      hasError = true;
      firstError = error;
      stageAbortController?.abort(error);
    }
  };

  const groupOutputs: Array<GroupEmbeddingRecallOutput | undefined> = new Array(groups.length);
  const recordedUsageMap = new Map<string, DatasetSearchEmbeddingUsage>();
  let recordedTokens = 0;
  const recordEmbeddingUsage = (usage: DatasetSearchEmbeddingUsage) => {
    if (usage.inputTokens <= 0) return;
    recordedTokens += usage.inputTokens;
    const existing = recordedUsageMap.get(usage.model.modelId);
    if (existing) {
      existing.inputTokens += usage.inputTokens;
    } else {
      recordedUsageMap.set(usage.model.modelId, {
        model: usage.model,
        inputTokens: usage.inputTokens
      });
    }
    onEmbeddingUsage?.(usage);
  };
  let textFullTextRecallResults: SearchDataResponseItemType[] = [];
  let imageCaptionFullTextRecallResults: SearchDataResponseItemType[] = [];

  const tasks: Promise<void>[] = [];

  if (embeddingLimit > 0) {
    const workerCount = Math.min(MAX_RECALL_GROUP_CONCURRENCY, groups.length);
    let nextIndex = 0;

    const runEmbeddingWorker = async () => {
      while (!hasError && !effectiveSignal?.aborted) {
        const currentIndex = nextIndex++;
        if (currentIndex >= groups.length) return;

        const spec = groups[currentIndex];
        const groupFilterCollectionIdList =
          isMultiGroup && filterCollectionIdList
            ? Array.from(
                new Set(
                  spec.datasetIds.flatMap(
                    (dsId) => collectionsByDatasetId?.get(normalizeEntityId(dsId)) ?? []
                  )
                )
              )
            : filterCollectionIdList;

        // 该模型分组下无任何可读/匹配集合时提前短路，避免触发无效 Embedding API 扣费。
        if (groupFilterCollectionIdList && groupFilterCollectionIdList.length === 0) {
          continue;
        }

        try {
          const result = await embeddingRecall({
            teamId,
            datasetIds: spec.datasetIds,
            model: spec.model,
            imageQueries,
            textQueries,
            imageCaptionQueries,
            limit: embeddingLimit,
            forbidCollectionIdList,
            filterCollectionIdList: groupFilterCollectionIdList,
            stopSignal: effectiveSignal,
            onEmbeddingUsage: recordEmbeddingUsage
          });
          groupOutputs[currentIndex] = { ...result, model: spec.model };
        } catch (error) {
          if (stopSignal?.aborted || stageAbortController?.signal.aborted) {
            return;
          }
          recordError(error);
          return;
        }
      }
    };

    for (let i = 0; i < workerCount; i++) {
      tasks.push(runEmbeddingWorker());
    }
  }

  if (fullTextLimit > 0) {
    tasks.push(
      (async () => {
        try {
          const fullTextRes = await fullTextRecall({
            teamId,
            datasetIds,
            queryGroups: [
              { source: 'text', queries: textQueries },
              { source: 'imageCaption', queries: imageCaptionQueries }
            ],
            limit: fullTextLimit,
            filterCollectionIdList,
            forbidCollectionIdList,
            stopSignal: effectiveSignal
          });
          textFullTextRecallResults = fullTextRes.textFullTextRecallResults;
          imageCaptionFullTextRecallResults = fullTextRes.imageCaptionFullTextRecallResults;
        } catch (error) {
          if (stopSignal?.aborted || stageAbortController?.signal.aborted) {
            return;
          }
          recordError(error);
        }
      })()
    );
  }

  try {
    await Promise.all(tasks);
  } finally {
    if (stageAbortController) {
      stopSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  if (hasError) {
    throw firstError;
  }

  // Step 4: 统一合并各组向量召回结果（length === 1 原生直通）；Embedding 用量已随模型响应实时归并。
  const completedOutputs = groupOutputs.filter(
    (item): item is GroupEmbeddingRecallOutput => item !== undefined
  );

  return {
    tokens: recordedTokens,
    embeddingUsages: Array.from(recordedUsageMap.values()),
    textEmbeddingRecallResults: concatWeightedRecallLists(
      completedOutputs.map((item) => ({ weight: 1, list: item.textEmbeddingRecallResults }))
    ),
    imageCaptionEmbeddingRecallResults: concatWeightedRecallLists(
      completedOutputs.map((item) => ({
        weight: 1,
        list: item.imageCaptionEmbeddingRecallResults
      }))
    ),
    imageVectorRecallResults: concatWeightedRecallLists(
      completedOutputs.map((item) => ({ weight: 1, list: item.imageVectorRecallResults }))
    ),
    textFullTextRecallResults,
    imageCaptionFullTextRecallResults
  };
};
