import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  HNSW_EF_SEARCH_MIN,
  HNSW_EF_SEARCH_MAX
} from '@fastgpt/global/core/dataset/vectorData/constants';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import { recallFromVectorStore } from '../../../../common/vectorDB/controller';
import { getVectors } from '../../../ai/embedding';
import { isImageEmbeddingModel } from '@fastgpt/global/core/ai/model/utils';
import type { EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionRecallSourceDTO } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type { DatasetDataRecallItemDTO } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { getLogger, LogCategories } from '../../../../common/logger';
import { normalizeImageToBase64 } from '../utils';
import { getMultipleDataToBase64 } from '../../../../common/system/constants';
import { buildSearchResultItem, concatRecallLists } from './result';
import { getDatasetVectorSearchData } from '../../vectorData/service';
import { getSystemInstanceConfig } from '../../../../common/system/systemInstanceConfig/runtime';
import {
  recordDatasetVectorRoutePerf,
  trackDatasetSearchStage
} from '../../../../common/opsPerf/datasetSearch';

const logger = getLogger(LogCategories.MODULE.DATASET.DATA);

type EmbeddingRecallSource = 'text' | 'imageCaption' | 'image';

type VectorRecallTask = {
  source: EmbeddingRecallSource;
  vector: number[];
};

const emptyEmbeddingRecallResult = () => ({
  textEmbeddingRecallResults: [] as SearchDataResponseItemType[],
  imageCaptionEmbeddingRecallResults: [] as SearchDataResponseItemType[],
  imageVectorRecallResults: [] as SearchDataResponseItemType[]
});

/**
 * 构造向量召回任务。
 * 文本 query 和图片描述 query 都按 text embedding 处理；原始图片 query 只有在当前
 * embedding 模型支持图片时才会转 base64 并参与 image embedding。单张图片解析失败
 * 会被跳过，避免影响其他文本或图片任务。
 */
const buildVectorRecallTasks = async ({
  model,
  textQueries,
  imageCaptionQueries,
  imageQueries,
  stopSignal
}: {
  model: EmbeddingModelDataType;
  textQueries: string[];
  imageCaptionQueries: string[];
  imageQueries: string[];
  stopSignal?: AbortSignal;
}): Promise<{
  tasks: VectorRecallTask[];
  tokens?: number;
}> => {
  if (stopSignal?.aborted) {
    return {
      tasks: [],
      tokens: undefined
    };
  }

  const embeddingModel = model;
  const textTasks = [
    ...textQueries.map((query) => ({ source: 'text' as const, query })),
    ...imageCaptionQueries.map((query) => ({ source: 'imageCaption' as const, query }))
  ]
    .map((item) => ({
      ...item,
      query: item.query.trim()
    }))
    .filter((item) => item.query);

  const vectorInputs: {
    source: EmbeddingRecallSource;
    input: Parameters<typeof getVectors>[0]['inputs'][number];
  }[] = textTasks.map((item) => ({
    source: item.source,
    input: {
      type: 'text',
      input: item.query
    }
  }));

  const validImageQueries = imageQueries.map((url) => url.trim()).filter(Boolean);

  if (validImageQueries.length > 0 && isImageEmbeddingModel(embeddingModel)) {
    // 批量入口一次求值下传：管理员中途保存配置不会让同批图片出现混合形态
    const toBase64 = getMultipleDataToBase64();
    const imageInputs = (
      await Promise.all(
        validImageQueries.map(async (url, index) => {
          try {
            return await normalizeImageToBase64(url, toBase64);
          } catch (error) {
            // Image search is additive. A stale or unreadable image should not break text recall
            // or other valid images in the same request.
            logger.warn('Image embedding normalization failed during dataset search', {
              imageIndex: index,
              error
            });
          }
        })
      )
    )
      .filter((imageUrl): imageUrl is string => typeof imageUrl === 'string' && !!imageUrl.trim())
      .map((imageUrl) => ({
        source: 'image' as const,
        input: {
          type: 'image' as const,
          input: imageUrl.trim()
        }
      }));

    vectorInputs.push(...imageInputs);
  }

  if (vectorInputs.length === 0 || stopSignal?.aborted) {
    return {
      tasks: [],
      tokens: undefined
    };
  }

  try {
    const { tokens, vectors } = await getVectors({
      model: embeddingModel,
      inputs: vectorInputs.map((item) => item.input),
      type: 'query',
      signal: stopSignal
    });
    const tasks = vectors.map((vector, index) => ({
      source: vectorInputs[index].source,
      vector
    }));

    return {
      tasks,
      tokens
    };
  } catch (error) {
    if (stopSignal?.aborted) {
      return {
        tasks: [],
        tokens: undefined
      };
    }
    throw error;
  }
};

/**
 * 执行 embedding 召回并按 query 来源分组返回。
 * 向量库返回的是 index dataId，这里需要再回查 data/collection，补齐 q/a、
 * 图片字段和来源信息。每个 query 内先按数据块去重，多个 query 之间再交给 RRF 合并。
 * 同一轮召回统一读取搜索配置后传给各 provider，避免多个 query 分别读取到不同配置。
 */
export const embeddingRecall = async ({
  teamId,
  datasetIds,
  model,
  imageQueries,
  textQueries,
  imageCaptionQueries,
  limit,
  forbidCollectionIdList,
  filterCollectionIdList,
  stopSignal,
  onEmbeddingUsage
}: {
  teamId: string;
  datasetIds: string[];
  model: EmbeddingModelDataType;
  imageQueries: string[];
  textQueries: string[];
  imageCaptionQueries: string[];
  limit: number;
  forbidCollectionIdList: string[];
  filterCollectionIdList?: string[];
  stopSignal?: AbortSignal;
  /** 向量模型响应返回有效 tokens 后立即触发，保证后续路由/向量读/回表失败或中止时不丢账。 */
  onEmbeddingUsage?: (usage: { model: EmbeddingModelDataType; inputTokens: number }) => void;
}): Promise<
  ReturnType<typeof emptyEmbeddingRecallResult> & {
    tokens?: number;
  }
> => {
  if (limit === 0 || stopSignal?.aborted) {
    return {
      ...emptyEmbeddingRecallResult(),
      tokens: undefined
    };
  }

  const { tasks, tokens } = await trackDatasetSearchStage('embeddingApi', () =>
    buildVectorRecallTasks({
      model,
      textQueries,
      imageCaptionQueries,
      imageQueries,
      stopSignal
    })
  );
  if (tokens !== undefined) {
    onEmbeddingUsage?.({ model, inputTokens: tokens });
  }

  if (tasks.length === 0 || stopSignal?.aborted) {
    return {
      ...emptyEmbeddingRecallResult(),
      tokens
    };
  }

  // 同一轮多 query 召回共用配置值，统一限制在 100～1000，provider 直接使用，不再按 limit 调整。
  const { hnswEfSearch: configuredHnswEfSearch } = getSystemInstanceConfig().vector;
  const hnswEfSearch = Math.min(
    HNSW_EF_SEARCH_MAX,
    Math.max(HNSW_EF_SEARCH_MIN, configuredHnswEfSearch)
  );

  // 多个文本/图片 query 共用路由快照，避免每个向量都重复查询计数及索引状态。
  const datasetVectorData = await trackDatasetSearchStage('vectorRoute', () =>
    getDatasetVectorSearchData({ teamId, datasetIds })
  );
  recordDatasetVectorRoutePerf({ datasetVectorData, hnswEfSearch });
  if (stopSignal?.aborted) {
    return {
      ...emptyEmbeddingRecallResult(),
      tokens
    };
  }
  const recallResults = await Promise.all(
    tasks.map(async ({ vector }) => {
      return await recallFromVectorStore({
        teamId,
        datasetIds,
        datasetVectorData,
        vector,
        limit,
        hnswEfSearch,
        forbidCollectionIdList,
        filterCollectionIdList
      });
    })
  );
  if (stopSignal?.aborted) {
    return {
      ...emptyEmbeddingRecallResult(),
      tokens
    };
  }

  const collectionIdList = Array.from(
    new Set(
      recallResults
        .map((item) => item.results.map((hit) => normalizeEntityId(String(hit.collectionId))))
        .flat()
    )
  );
  const indexDataIds = Array.from(
    new Set(recallResults.map((item) => item.results.map((item) => item.id?.trim())).flat())
  );

  // 结果回查防御（NFR-8）：数据回查再附加权限过滤集合，防止向量库过滤失效时越权取出 data。
  // 全快照模型下 filterCollectionIdList 已含权限 ∩ metadata 的有效集合；无过滤时保持原集合。
  const normalizedFilterCollectionIdSet = filterCollectionIdList
    ? new Set(filterCollectionIdList.map((id) => normalizeEntityId(String(id))))
    : undefined;
  const recallFilterCollectionIdList = normalizedFilterCollectionIdSet
    ? collectionIdList.filter((id) => normalizedFilterCollectionIdSet.has(id))
    : collectionIdList;

  const [dataMaps, collectionMaps] = await trackDatasetSearchStage('vectorHydrate', () =>
    Promise.all([
      injectRepo(DatasetDataRepoToken)
        .findRecallItemsByVectorIds({
          teamId: String(teamId),
          datasetIds: datasetIds.map(String),
          collectionIds: recallFilterCollectionIdList.map(String),
          vectorIds: indexDataIds.filter((id): id is string => typeof id === 'string'),
          useReadReplica: true
        })
        .then((res) => {
          const map = new Map<string, DatasetDataRecallItemDTO>();

          res.forEach((item) => {
            item.indexes.forEach((index) => {
              map.set(String(index.dataId), item);
            });
          });

          return map;
        }),
      injectRepo(DatasetCollectionRepoToken)
        .findRecallSourcesByIds({
          ids: recallFilterCollectionIdList.map(String),
          useReadReplica: true
        })
        .then((res) => {
          const map = new Map<string, DatasetCollectionRecallSourceDTO>();

          res.forEach((item) => {
            map.set(normalizeEntityId(String(item._id)), item);
          });

          return map;
        })
    ])
  );

  const groupedRecallLists: Record<EmbeddingRecallSource, SearchDataResponseItemType[][]> = {
    text: [],
    imageCaption: [],
    image: []
  };

  for (const [taskIndex, recallResult] of recallResults.entries()) {
    const task = tasks[taskIndex];
    const set = new Set<string>();

    const list = (
      await Promise.all(
        recallResult.results.map((item, index) => {
          const collection = collectionMaps.get(normalizeEntityId(String(item.collectionId)));
          if (!collection) {
            logger.warn('Dataset collection not found during recall', {
              collectionId: item.collectionId,
              dataId: item.id
            });
            return;
          }

          const data = dataMaps.get(String(item.id?.trim()));
          if (!data) {
            logger.warn('Dataset data not found during recall', {
              dataId: item.id,
              collectionId: item.collectionId
            });
            return;
          }

          return buildSearchResultItem({
            data,
            collection,
            score: [{ type: SearchScoreTypeEnum.embedding, value: item?.score || 0, index }]
          });
        })
      )
    )
      .filter((item) => {
        if (!item) return false;
        if (set.has(item.id)) return false;
        set.add(item.id);
        return true;
      })
      .map((item, index) => {
        return {
          ...item!,
          score: item!.score.map((item) => ({ ...item, index }))
        };
      }) as SearchDataResponseItemType[];

    groupedRecallLists[task.source].push(list);
  }

  return {
    textEmbeddingRecallResults: concatRecallLists(groupedRecallLists.text, limit),
    imageCaptionEmbeddingRecallResults: concatRecallLists(groupedRecallLists.imageCaption, limit),
    imageVectorRecallResults: concatRecallLists(groupedRecallLists.image, limit),
    tokens
  };
};
