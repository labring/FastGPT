import z from 'zod';
import { isAxiosError } from 'axios';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { batchRun, throwIfAborted } from '@fastgpt/global/common/system/utils';
import { UserError } from '@fastgpt/global/common/error/utils';
import { type RerankModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { getSafeHttpErrorLog } from '../../../common/api/httpError';
import { getLogger, LogCategories } from '../../../common/logger';
import { recordRerankDocumentCounts } from '../../../common/metrics/tokenWorker';
import { countPromptTokens, countPromptTokensBatch } from '../../../common/string/tiktoken';
import { text2Chunks } from '../../../worker/function';
import { getModelAxiosConfig, getModelRequestClient } from '../config';
import { normalizeModelUpstreamError, pickModelErrorDiagnosticFields } from '../error';
import { assertTeamModelRuntimeLimit } from '../model/rateLimit';
import { getSystemModelHandle } from '../model/catalog/service';

const logger = getLogger(LogCategories.MODULE.AI.RERANK);

// 按篇数和字节数双限分批，单个超大文档独立计数。每次重排最多同时派发两批，避免排满共享队列。
const maxBatchDocuments = 10;
const maxBatchBytes = 64 * 1024;
const maxConcurrentBatches = 2;

// 分开校验排名和用量。无效用量不影响有效排名，排名异常时仍能结算上游已报告的用量。
const RerankResponseSchema = z.object({
  results: z
    .array(
      z.object({
        index: z.int().nonnegative(),
        relevance_score: z.number()
      })
    )
    .nullable()
    .catch(null),
  meta: z
    .object({
      tokens: z.object({ input_tokens: z.int().nonnegative() })
    })
    .nullable()
    .catch(null)
});

type ReRankCallResult = {
  results: { id: string; score?: number }[];
  inputTokens: number;
};

type Candidate = { id: string; text: string; tokens: number };

/** 计数 worker 的批次与上游请求批次独立。只限单篇时，字节上界足够小的片段无需计数。 */
async function countCandidates(
  candidates: Candidate[],
  { docBudget, countAll, signal }: { docBudget: number; countAll: boolean; signal?: AbortSignal }
) {
  // 普通文本的字节级 BPE 只合并字节。上界能证明不必切分，不能用来判超限或计费。
  const batches: number[][] = [];
  let batchBytes = 0;
  let pending = 0;
  for (const [index, { text }] of candidates.entries()) {
    const bytes = Buffer.byteLength(text);
    if (!countAll && bytes <= docBudget) continue;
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
      batch.forEach((index, j) => {
        candidates[index].tokens = tokens[j];
      });
    }
  });
}

/** 先切单篇，再按实际发送的片段装批。每个请求的查询只占用一次批量预算。 */
async function prepareBatches({
  documents,
  query,
  config: { maxToken, batchSize, maxBatchToken },
  signal
}: {
  documents: { id: string; text: string }[];
  query: string;
  config: RerankModelDataType['config'];
  signal?: AbortSignal;
}) {
  const candidates = documents
    .map(({ id, text }) => ({ id, text: text.trim(), tokens: 0 }))
    .filter(({ text }) => text.length > 0);
  if (!candidates.length) return [];
  const hasTokenLimit = maxToken !== undefined || maxBatchToken !== undefined;
  const queryTokens = hasTokenLimit
    ? await countPromptTokens(query, { source: 'rerank_query' })
    : 0;
  // 历史配置传 0 时仍按原有默认值处理。
  const singleBudget = (maxToken === 0 ? 8000 : (maxToken ?? Infinity)) - queryTokens;
  const batchBudget = (maxBatchToken ?? Infinity) - queryTokens;
  // 老字段保留原来的查询保护。仅配置总量时允许小批次。
  if (singleBudget <= 500 || batchBudget <= 0) throw new Error('Rerank query too long');
  const docBudget = Math.min(singleBudget, batchBudget);
  const counter = { docBudget, countAll: maxBatchToken !== undefined, signal };
  if (hasTokenLimit) await countCandidates(candidates, counter);

  const chunksByDoc = new Map<Candidate, Candidate[]>();
  const oversized = candidates.filter((doc) => doc.tokens > docBudget);
  if (oversized.length) {
    await batchRun({
      arr: oversized,
      batchSize: maxConcurrentBatches,
      fn: async (doc) => {
        throwIfAborted(signal);
        const { chunks } = await text2Chunks({
          text: doc.text,
          lengthUnit: 'token',
          overlapRatio: 0,
          chunkSize: Math.max(1, Math.floor(docBudget * 0.9)),
          maxSize: docBudget
        });
        const pieces = chunks.filter(Boolean).map((text) => ({ id: doc.id, text, tokens: 0 }));
        if (!pieces.length) throw new Error('Rerank document split failed');
        chunksByDoc.set(doc, pieces);
      }
    });
    await countCandidates([...chunksByDoc.values()].flat(), counter);
  }

  const batches: Candidate[][] = [];
  let used = 0;
  for (const candidate of candidates) {
    for (const doc of chunksByDoc.get(candidate) ?? [candidate]) {
      if (doc.tokens > docBudget) throw new Error('Rerank document exceeds token limit');
      let batch = batches.at(-1);
      if (!batch || batch.length >= (batchSize ?? Infinity) || used + doc.tokens > batchBudget) {
        batch = [];
        batches.push(batch);
        used = 0;
      }
      batch.push(doc);
      used += doc.tokens;
    }
  }
  return batches;
}

/** 按查询剩余预算拆分超限候选，将模型返回的片段分数映射回原文档。 */
export async function reRankRecall({
  model: inputModel,
  query,
  documents,
  headers,
  timeoutMs,
  signal,
  onRequestStart,
  onPartialUsage
}: {
  model?: RerankModelDataType;
  query: string;
  documents: { id: string; text: string }[];
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onRequestStart?: () => void;
  /** 仅异常退出时补报已完成的用量。正常返回时由 inputTokens 提供总量。 */
  onPartialUsage?: (tokens: number) => void;
}): Promise<ReRankCallResult> {
  const model = inputModel ?? (await getSystemModelHandle()).getDefaultModelData('rerank');

  if (!model) {
    return Promise.reject(new UserError(ModelErrEnum.unExist));
  }

  throwIfAborted(signal);
  const batches = await prepareBatches({ documents, query, config: model.config, signal });
  if (!batches.length) return { results: [], inputTokens: 0 };

  const axiosConfig = getModelAxiosConfig({
    model,
    defaultPath: '/rerank',
    headers
  });
  const start = Date.now();
  const deadline = start + (timeoutMs ?? 30000);
  const scores = new Map<string, number>();
  let inputTokens = 0;
  // 分批时取回各批完整分数，按原文聚合后再执行全局 Top N。单批保留原有参数透传。
  const defaults = { ...model.config.defaultConfig };
  const limitKeys: string[] = [];
  let topN: number | undefined;
  if (batches.length > 1) {
    for (const key of ['top_n', 'topn', 'top_k']) {
      const value = defaults[key];
      if (Number.isSafeInteger(value) && value > 0) {
        topN = Math.min(topN ?? Infinity, value);
        limitKeys.push(key);
      }
    }
  }

  try {
    for (const batch of batches) {
      throwIfAborted(signal);
      await assertTeamModelRuntimeLimit({ model });
      throwIfAborted(signal);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Rerank request timed out');
      const texts = batch.map((doc) => doc.text);
      for (const key of limitKeys) defaults[key] = texts.length;
      onRequestStart?.();
      const { data } = await getModelRequestClient(model)
        .post<unknown>(
          axiosConfig.url,
          {
            model: model.model,
            ...defaults,
            query,
            documents: texts
          },
          {
            headers: axiosConfig.headers,
            timeout: remaining,
            signal
          }
        )
        .catch((error) => {
          const { error: normalizedError, classification } = normalizeModelUpstreamError(error, {
            signal
          });
          if (classification?.category === 'aborted') {
            logger.warn('Rerank request aborted', { model: model.model });
          } else if (classification?.errorCode) {
            logger.warn('Rerank request failed', {
              model: model.model,
              ...pickModelErrorDiagnosticFields(classification)
            });
          } else if (classification) {
            logger.error('Rerank request failed', {
              model: model.model,
              error: isAxiosError(error) ? getSafeHttpErrorLog(error) : error
            });
          }
          throw normalizedError;
        });

      const { results, meta } = RerankResponseSchema.parse(data);
      const usage =
        meta?.tokens.input_tokens ??
        (results?.length
          ? await countPromptTokens(texts.join('\n') + query, { source: 'rerank_usage_fallback' })
          : 0);
      inputTokens += usage;
      // 多批必须取回每个片段的分数。单批允许供应商按 Top N 返回子集。
      if (!results || (batches.length > 1 && results.length !== batch.length)) {
        throw new Error('Invalid rerank result');
      }
      if (!results.length) {
        logger.error('Rerank returned empty results');
        return { results: [], inputTokens };
      }
      throwIfAborted(signal);
      const seen = new Set<number>();
      for (const { index, relevance_score: score } of results) {
        const doc = batch[index];
        if (!doc || seen.has(index)) throw new Error('Invalid rerank result');
        seen.add(index);
        scores.set(doc.id, Math.max(scores.get(doc.id) ?? -Infinity, score));
      }
    }
  } catch (error) {
    if (inputTokens > 0) onPartialUsage?.(inputTokens);
    throw error;
  }

  const durationMs = Date.now() - start;
  if (durationMs > 2000) logger.info('Rerank completed', { durationMs, batches: batches.length });
  // 单批遵循上游顺序。跨批按原始候选顺序打破同分并列。
  const ids = batches.length === 1 ? scores.keys() : new Set(documents.map(({ id }) => id));
  const results: { id: string; score: number }[] = [];
  for (const id of ids) {
    const score = scores.get(id);
    if (score !== undefined) results.push({ id, score });
  }
  if (batches.length > 1) results.sort((a, b) => b.score - a.score);
  return { results: topN === undefined ? results : results.slice(0, topN), inputTokens };
}
