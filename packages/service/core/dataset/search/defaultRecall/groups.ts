import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { assertSearchEmbeddingModelLimit } from '@fastgpt/global/core/dataset/search/utils';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import type { DatasetSearchEmbeddingUsage, DatasetSearchModelTarget } from '../type';

/** 跨组并行召回的默认并发上限，防止一次请求同时扇出过多向量/外部请求。 */
export const MAX_RECALL_GROUP_CONCURRENCY = 4;

export type RecallGroupOutput = {
  /** 本组已完成组内融合的文本召回结果。 */
  textResults: SearchDataResponseItemType[];
  /** 本组图片 caption 召回结果。 */
  imageCaptionResults: SearchDataResponseItemType[];
  /** 本组原始图片向量召回结果。 */
  imageVectorResults: SearchDataResponseItemType[];
  /** 本组实际消耗的 Embedding 用量（纯全文或无本地向量消耗时可省略）。 */
  embeddingUsage?: DatasetSearchEmbeddingUsage;
};

/**
 * 统一多源召回分组抽象。
 * PR 1 用于按原生 Embedding 模型分组并行召回；后续外部知识库可直接实现为 `isNative: false` 的分组接入同一管道。
 */
export type RecallGroup = {
  id: string;
  isNative: boolean;
  datasetIds: string[];
  execute: (ctx: { stopSignal?: AbortSignal }) => Promise<RecallGroupOutput>;
};

export type NativeRecallGroupSpec = {
  id: string;
  model: EmbeddingModelDataType;
  datasetIds: string[];
};

/**
 * 按检索模式与 Embedding 模型构造原生知识库召回分组：
 * - `fullTextRecall` 纯全文模式不依赖向量模型，直接合并为 1 组执行，不拆分；
 * - `embedding` / `mixedRecall` 按 `model.modelId` 保序分组，同模型多库共享 1 次向量化与 1 次召回；
 * - 统一对 `datasetIds` 与 `datasetModels` 键执行 `normalizeEntityId` 规范化，避免大小写 hex 失配；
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
    return [
      {
        id:
          searchMode === DatasetSearchModeEnum.fullTextRecall
            ? 'native:fullText'
            : `native:${model.modelId}`,
        model,
        datasetIds: uniqueDatasetIds
      }
    ];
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
        id: `native:${resolvedModel.modelId}`,
        model: resolvedModel,
        datasetIds: [datasetId]
      });
    }
  }

  assertSearchEmbeddingModelLimit(grouped.size);
  return Array.from(grouped.values());
};

/**
 * 按有界并发执行多个召回分组，并维护共享取消与 Fail-Fast 闭环：
 * - 单组时直通执行，零额外 AbortController / 调度开销，并保持与多组一致的 `stopSignal` 取消语义；
 * - 外部 `stopSignal` 取消时联动取消所有在途分组，返回已完成分组的部分结果以便上层结算已消耗用量；
 * - 任一分组抛出非取消异常时立即调用 `onError` 并中止共享/内部 `AbortController`（不等其余工作线程结束），
 *   等待所有分组 settle 避免未捕获 rejection 后抛出首个异常。
 */
export const runRecallGroups = async ({
  groups,
  concurrency = MAX_RECALL_GROUP_CONCURRENCY,
  stopSignal,
  abortController: sharedAbortController,
  onError
}: {
  groups: RecallGroup[];
  concurrency?: number;
  /** 外部取消信号（如用户停止/请求断开）；触发时保留已完成分组结果供上层结算用量。 */
  stopSignal?: AbortSignal;
  /** 可选共享取消控制器（如与全局全文召回共享同一层取消域）；未传时内部创建独立控制器。 */
  abortController?: AbortController;
  /** 任一分组出现非外部取消异常时立即触发，供外层同步记录首错并中止兄弟分支。 */
  onError?: (error: unknown) => void;
}): Promise<RecallGroupOutput[]> => {
  if (groups.length === 0 || stopSignal?.aborted || sharedAbortController?.signal.aborted) {
    return [];
  }
  if (groups.length === 1) {
    const singleSignal = sharedAbortController?.signal ?? stopSignal;
    try {
      return [await groups[0].execute({ stopSignal: singleSignal })];
    } catch (error) {
      if (stopSignal?.aborted || sharedAbortController?.signal.aborted) {
        return [];
      }
      onError?.(error);
      if (sharedAbortController && !sharedAbortController.signal.aborted) {
        sharedAbortController.abort(error);
      }
      throw error;
    }
  }

  const groupAbortController = sharedAbortController ?? new AbortController();
  const onExternalAbort = () => {
    groupAbortController.abort(stopSignal?.reason);
  };
  if (stopSignal && !sharedAbortController) {
    if (stopSignal.aborted) {
      groupAbortController.abort(stopSignal.reason);
      return [];
    }
    stopSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const outputs: Array<RecallGroupOutput | undefined> = new Array(groups.length);
  const workerCount = Math.min(Math.max(1, concurrency), groups.length);
  let nextIndex = 0;
  let hasFailed = false;
  let firstError: unknown;

  const worker = async () => {
    while (!hasFailed && !groupAbortController.signal.aborted) {
      const currentIndex = nextIndex++;
      if (currentIndex >= groups.length) return;

      try {
        outputs[currentIndex] = await groups[currentIndex].execute({
          stopSignal: groupAbortController.signal
        });
      } catch (error) {
        // 外部主动取消或共享控制器已因兄弟分支首错中止时，不覆写首错，由上层统一收尾。
        if (stopSignal?.aborted || groupAbortController.signal.aborted) {
          return;
        }
        if (!hasFailed) {
          hasFailed = true;
          firstError = error;
          onError?.(error);
          if (!groupAbortController.signal.aborted) {
            groupAbortController.abort(error);
          }
        }
        return;
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } finally {
    if (!sharedAbortController) {
      stopSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  if (hasFailed) {
    throw firstError;
  }

  return outputs.filter((item): item is RecallGroupOutput => item !== undefined);
};

/** 按 `model.modelId` 归并各分组的 Embedding 用量并计算总 token 数。 */
export const aggregateEmbeddingUsages = (
  outputs: ReadonlyArray<RecallGroupOutput>
): {
  embeddingUsages: DatasetSearchEmbeddingUsage[];
  embeddingTokens: number;
} => {
  const usageMap = new Map<string, DatasetSearchEmbeddingUsage>();
  let embeddingTokens = 0;

  for (const output of outputs) {
    const usage = output.embeddingUsage;
    if (!usage) continue;
    const tokens = usage.inputTokens || 0;
    embeddingTokens += tokens;

    const existing = usageMap.get(usage.model.modelId);
    if (existing) {
      existing.inputTokens += tokens;
    } else {
      usageMap.set(usage.model.modelId, {
        model: usage.model,
        inputTokens: tokens
      });
    }
  }

  return {
    embeddingUsages: Array.from(usageMap.values()),
    embeddingTokens
  };
};
