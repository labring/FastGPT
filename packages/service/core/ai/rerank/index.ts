import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { batchRun, throwIfAborted } from '@fastgpt/global/common/system/utils';
import { UserError } from '@fastgpt/global/common/error/utils';
import { type RerankModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { getLogger, LogCategories } from '../../../common/logger';
import { recordRerankDocumentCounts } from '../../../common/metrics/tokenWorker';
import { countPromptTokens, countPromptTokensBatch } from '../../../common/string/tiktoken';
import { normalizeRelayNoChannelError } from '../../../thirdProvider/aiproxy/error';
import { text2Chunks } from '../../../worker/function';
import { getModelAxiosConfig, getModelRequestClient } from '../config';
import { assertTeamModelRuntimeLimit } from '../model/rateLimit';
import { getSystemModelHandle } from '../model/catalog/service';

const logger = getLogger(LogCategories.MODULE.AI.RERANK);

// 按篇数和字节数双限分批，单个超大文档独立计数。每次重排最多同时派发两批，避免排满共享队列。
const maxBatchDocuments = 10;
const maxBatchBytes = 64 * 1024;
const maxConcurrentBatches = 2;

type PostReRankResponse = {
  id: string;
  results: {
    index: number;
    relevance_score: number;
  }[];
  meta?: {
    tokens: {
      input_tokens: number;
      output_tokens: number;
    };
  };
};
type ReRankCallResult = {
  results: { id: string; score?: number }[];
  inputTokens: number;
};

/** 按查询剩余预算拆分超限候选，将模型返回的片段分数映射回原文档。 */
export async function reRankRecall({
  model: inputModel,
  query,
  documents,
  headers,
  timeoutMs,
  signal,
  onRequestStart
}: {
  model?: RerankModelDataType;
  query: string;
  documents: { id: string; text: string }[];
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onRequestStart?: () => void;
}): Promise<ReRankCallResult> {
  const model = inputModel ?? (await getSystemModelHandle()).getDefaultModelData('rerank');

  if (!model) {
    return Promise.reject(new UserError(ModelErrEnum.unExist));
  }
  if (documents.length === 0) {
    return Promise.resolve({
      results: [],
      inputTokens: 0
    });
  }

  // 每篇文档与查询共用预算，查询本身始终精算。
  throwIfAborted(signal);
  const queryTokens = await countPromptTokens(query, { source: 'rerank_query' });
  const rerankMaxToken = model.config.maxToken || 8000;
  const docBudget = rerankMaxToken - queryTokens;
  if (docBudget <= 500) {
    return Promise.reject(new Error('Rerank query too long'));
  }

  const candidates = documents
    .map(({ id, text }) => ({ id, text: text.trim() }))
    .filter(({ text }) => text.length > 0);

  // 普通文本的字节级 BPE 只合并字节。上界能证明不必切分，不能用来判超限或计费。
  const batches: number[][] = [];
  let batchBytes = 0;
  let pending = 0;
  for (const [index, { text }] of candidates.entries()) {
    const bytes = Buffer.byteLength(text);
    if (bytes <= docBudget) continue;
    let batch = batches.at(-1);
    if (!batch || batch.length >= maxBatchDocuments || batchBytes + bytes > maxBatchBytes) {
      batch = [];
      batches.push(batch);
      batchBytes = 0;
    }
    batch.push(index);
    batchBytes += bytes;
    pending++;
  }
  recordRerankDocumentCounts(candidates.length - pending, pending);

  // 按候选下标保存拆分结果，避免并发完成顺序或文档 id 冲突影响打分映射。
  const chunksByIndex = new Map<number, typeof candidates>();
  if (batches.length) {
    await batchRun({
      arr: batches,
      batchSize: maxConcurrentBatches,
      fn: async (batch) => {
        throwIfAborted(signal);
        const tokens = await countPromptTokensBatch(
          batch.map((index) => candidates[index].text),
          'rerank_document'
        );
        throwIfAborted(signal);
        await Promise.all(
          batch.map(async (index, j) => {
            if (tokens[j] <= docBudget) return;
            const { id, text } = candidates[index];
            // 沿用原先的字符与 token 比例及 0.9 安全系数。
            const chunkSize = Math.floor((text.length / tokens[j]) * docBudget * 0.9);
            const { chunks } = await text2Chunks({ text, chunkSize, overlapRatio: 0 });
            chunksByIndex.set(
              index,
              chunks.map((text) => ({ id, text }))
            );
          })
        );
      }
    });
  }

  const expandedDocuments = chunksByIndex.size
    ? candidates.flatMap((doc, index) => chunksByIndex.get(index) ?? doc)
    : candidates;
  if (expandedDocuments.length === 0) {
    return { results: [], inputTokens: 0 };
  }

  // documentsTextArray 要跟 expandedDocuments 的顺序一致
  const documentsTextArray = expandedDocuments.map((doc) => doc.text);

  const axiosConfig = getModelAxiosConfig({
    model,
    defaultPath: '/rerank',
    headers
  });
  const start = Date.now();

  const requestBody = {
    model: model.model,
    query,
    documents: documentsTextArray,
    ...model.config.defaultConfig
  };

  throwIfAborted(signal);
  await assertTeamModelRuntimeLimit({ model });
  onRequestStart?.();
  const apiResult = await getModelRequestClient(model)
    .post<PostReRankResponse>(axiosConfig.url, requestBody, {
      headers: axiosConfig.headers,
      timeout: timeoutMs ?? 30000,
      signal
    })
    .then((res) => res.data)
    .then(async (data) => {
      if (!data?.results || data?.results?.length === 0) {
        logger.error('Rerank returned empty results', { data });
        return {
          results: [],
          inputTokens: 0
        };
      }

      const time = Date.now() - start;
      if (time > 2000) {
        logger.info('Rerank completed', { durationMs: time });
      }

      const providerResults = data.results ?? [];

      const existsId = new Set<string>();
      const results: {
        id: string;
        score: number;
      }[] = [];

      providerResults.forEach((item) => {
        const docId = expandedDocuments[item.index].id;
        // 因为 data.results 是从高到低的，如果高分的同一个docId，则低分的不用处理
        if (!docId || existsId.has(docId)) return;
        existsId.add(docId);
        results.push({
          id: docId,
          score: item.relevance_score
        });
      });

      return {
        results,
        inputTokens:
          data?.meta?.tokens?.input_tokens ||
          (await countPromptTokens(documentsTextArray.join('\n') + query, {
            source: 'rerank_usage_fallback'
          }))
      };
    })
    .catch((err) => {
      logger.error('Rerank request failed', { error: err });
      return Promise.reject(normalizeRelayNoChannelError(err));
    });

  return {
    results: apiResult.results,
    inputTokens: apiResult.inputTokens
  };
}
