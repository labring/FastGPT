import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { type EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { isTeamModel } from '@fastgpt/global/core/ai/model/utils';
import { getAIApi, getModelOpenAIOptions } from '../config';
import { countPromptTokens, countPromptTokensBatch } from '../../../common/string/tiktoken/index';
import { EmbeddingTypeEnm } from '@fastgpt/global/core/ai/constants';
import { delay } from '@fastgpt/global/common/system/utils';
import { getLogger, LogCategories } from '../../../common/logger';
import { trackDatasetEmbeddingPerf } from '../../../common/opsPerf/datasetSearch';
import z from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { truncateTextByFormattedTokenLimit } from './tokenLimit';
import {
  createEmptyInputEmbeddingError,
  createInvalidResponseEmbeddingError,
  inspectEmbeddingFailure,
  normalizeEmbeddingFailure
} from './error';
import { isFixedUpstreamModelError, isModelRequestError, pickModelRetryHeaders } from '../error';
import { assertTeamModelRuntimeLimit } from '../model/rateLimit';

const logger = getLogger(LogCategories.MODULE.AI.EMBEDDING);
const MAX_EMBEDDING_RETRY_WAIT_MS = 10_000;

export type GetVectorsRateLimitWaiter = (params: {
  retryAfterMs: number;
  attempt: number;
}) => Promise<boolean>;

type GetVectorsBaseProps = {
  model: EmbeddingModelDataType;
  type?: `${EmbeddingTypeEnm}`;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onRequestStart?: () => void;
  /** 仅后台训练链路按需传入：团队模型 QPM 限流时等待窗口恢复；返回 false 表示任务中止或达到等待上限。 */
  waitForRateLimit?: GetVectorsRateLimitWaiter;
};

const InputItemSchema = z.object({
  type: strictEnum(['text', 'image'] as const, {
    reason: '向量化执行入口输入模态强校验，拒绝未知模态静默按文本请求上游'
  }),
  input: z.string()
});
type GetVectorInputItem = z.infer<typeof InputItemSchema>;

export type GetVectorsProps = GetVectorsBaseProps & {
  inputs: GetVectorInputItem[];
};

const getRequestInput = (input: GetVectorInputItem) => {
  if (input.type === 'image') {
    return {
      type: 'image_url',
      image_url: {
        url: input.input
      }
    };
  }

  return input.input;
};

const countInputTokens = async (input: GetVectorInputItem) => {
  if (input.type === 'image') return 1;
  return countPromptTokens(input.input, { source: 'embedding_usage_fallback' });
};

const getStructuredResponseError = (res: unknown): unknown => {
  if (typeof res !== 'object' || res === null) return undefined;
  const record = res as { error?: unknown; data?: unknown };
  if (record.error) return record;
  if (typeof record.data === 'object' && record.data !== null && 'err' in record.data) {
    const err = (record.data as { err?: unknown }).err;
    if (err) return { error: err };
  }
  return undefined;
};

const unwrapEmbeddingResponse = async <T>(
  request: Promise<T> & { withResponse?: () => Promise<{ data: T; response?: Response }> }
): Promise<{ data: T; response?: Response }> => {
  if (typeof request?.withResponse === 'function') {
    return await request.withResponse();
  }
  return { data: await request };
};

async function executeGetVectors({
  model,
  inputs: rawInputs,
  type,
  headers,
  timeoutMs,
  signal,
  onRequestStart,
  waitForRateLimit
}: GetVectorsProps) {
  const validatedInputs = z
    .array(InputItemSchema)
    .parse(rawInputs)
    .map((item) => ({
      ...item,
      input: item.input.trim()
    }));
  if (validatedInputs.length === 0 || validatedInputs.some((item) => !item.input)) {
    return Promise.reject(createEmptyInputEmbeddingError());
  }
  const textInputs = validatedInputs
    .filter((item) => item.type === 'text')
    .map((item) => item.input);
  const textTokenCounts =
    textInputs.length > 0 ? await countPromptTokensBatch(textInputs, 'embedding') : [];
  let textIndex = 0;
  const inputs = await Promise.all(
    validatedInputs.map(async (item) => {
      const currentTokens = item.type === 'text' ? textTokenCounts[textIndex++] : undefined;

      // getVectors 是所有 embedding 请求的最后入口。这里仅对 text 做单条截断兜底，
      // 不做拆分；知识库入库这类需要保留完整内容的场景，应在上游先拆成多条 index。
      return {
        ...item,
        input:
          item.type === 'text'
            ? await truncateTextByFormattedTokenLimit({
                text: item.input,
                maxToken: model.config.maxToken,
                currentTokens
              })
            : item.input
      };
    })
  );
  if (inputs.some((item) => !item.input)) {
    return Promise.reject(createEmptyInputEmbeddingError());
  }

  const { ai, requestMeta } = getAIApi({
    ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
    ...(isTeamModel(model) ? { model } : {})
  });

  let chunkSize = Number(model.config.batchSize || 1);
  chunkSize = isNaN(chunkSize) ? 1 : chunkSize;

  const chunks: GetVectorInputItem[][] = [];
  for (let i = 0; i < inputs.length; i += chunkSize) {
    chunks.push(inputs.slice(i, i + chunkSize));
  }

  // 模型探活传入超时值，每次探活尝试只发一次请求，由探活模块统一控制尝试次数。
  const maxRetries = timeoutMs === undefined ? 2 : 0;
  let remainingRetryWaitMs = MAX_EMBEDDING_RETRY_WAIT_MS;
  let failure: ReturnType<typeof inspectEmbeddingFailure> | undefined;
  let totalTokens = 0;
  const allVectors: number[][] = [];

  try {
    // 串行处理批次，保持返回向量与输入顺序一致，各批次共用上游退避预算。
    processChunks: for (const chunk of chunks) {
      // 训练链路允许按剩余窗口等待并从未完成批次续跑，避免多批输入在低 QPM 下丢弃已完成向量并重复计费。
      for (let rateLimitAttempt = 0; ; rateLimitAttempt++) {
        try {
          await assertTeamModelRuntimeLimit({ model });
          break;
        } catch (error) {
          if (
            waitForRateLimit &&
            isModelRequestError(error) &&
            error.errorCode === ModelErrEnum.rateLimited
          ) {
            const shouldContinue = await waitForRateLimit({
              retryAfterMs: error.retryAfterMs ?? 1000,
              attempt: rateLimitAttempt
            });
            if (shouldContinue) continue;
          }
          throw error;
        }
      }

      const requestInput = chunk.map(getRequestInput);
      const inputTypes = Array.from(new Set(chunk.map((item) => item.type)));
      onRequestStart?.();

      const requestChunk = async () => {
        // 关闭 SDK 重试，收到上游响应后才能区分欠费和普通限流。
        const { data: res, response } = await unwrapEmbeddingResponse(
          ai.embeddings.create(
            {
              model: model.model,
              input: requestInput,
              encoding_format: 'float',
              ...model.config.defaultConfig,
              ...(type === EmbeddingTypeEnm.db && model.config.dbConfig),
              ...(type === EmbeddingTypeEnm.query && model.config.queryConfig)
            } as any,
            getModelOpenAIOptions({
              model,
              baseUrl: requestMeta?.baseUrl,
              headers,
              signal,
              maxRetries: 0,
              omitEmptyHeaders: true
            })
          )
        );

        // 校验向量数据完整性，并将 2xx 错误体交给同一套分类与重试流程。
        const data = res?.data;
        if (!Array.isArray(data) || data.length === 0 || data.some((item) => !item?.embedding)) {
          const structuredError = !data?.[0]?.embedding
            ? getStructuredResponseError(res)
            : undefined;
          if (structuredError) {
            // 仅携带退避白名单响应头，避免把无关上游头带入异常链。
            const retryHeaders = pickModelRetryHeaders(response?.headers);
            const inspected = inspectEmbeddingFailure(
              retryHeaders && typeof structuredError === 'object'
                ? { ...structuredError, headers: retryHeaders }
                : structuredError,
              signal
            );
            if (inspected.classification.category !== 'unknown') return { failure: inspected };
          }

          // @ts-expect-error provider error payload is not part of the embedding response type
          const apiMessage = data?.err?.message || '';
          logger.error(
            data ? 'Embedding API returned invalid embedding' : 'Embedding API returned empty data',
            {
              model: model.model,
              inputTypes,
              inputCount: chunk.length,
              response: res,
              ...(data ? { apiMessage } : {})
            }
          );
          throw createInvalidResponseEmbeddingError(apiMessage ? new Error(apiMessage) : undefined);
        }

        // 供应商缺少 usage 时按当前批次回退计量，同时把返回向量转换为统一格式。
        const [tokens, vectors] = await Promise.all([
          (async () => {
            if (res.usage) return res.usage.total_tokens;

            const tokens = await Promise.all(chunk.map(countInputTokens));
            return tokens.reduce((sum, item) => sum + item, 0);
          })(),
          Promise.all(
            data.map((item) =>
              formatVectors(decodeEmbedding(item.embedding), model.config.normalization)
            )
          )
        ]);
        return { tokens, vectors };
      };

      for (let attempt = 0; ; attempt++) {
        const result = await requestChunk().catch((error: unknown) => ({
          failure: inspectEmbeddingFailure(error, signal)
        }));
        if (!result.failure) {
          totalTokens += result.tokens;
          allVectors.push(...result.vectors);
          break;
        }

        const { retryDirective } = result.failure;
        const waitMs = retryDirective?.retryAfterMs ?? 500 * 2 ** attempt;
        // 预算覆盖本次 getVectors 的所有批次。停止时保留上游等待时间，供训练队列接续。
        if (
          attempt >= maxRetries ||
          !retryDirective?.allowsRequestRetry ||
          waitMs > remainingRetryWaitMs
        ) {
          failure = result.failure;
          break processChunks;
        }
        remainingRetryWaitMs -= waitMs;
        if (waitMs > 0) await delay(waitMs);
      }
    }
  } catch (error) {
    // 本地团队模型套餐禁用、QPM 限流或权威套餐读取失败已记录业务日志，直接透传避免触发误报上游 error 告警。
    if (
      isModelRequestError(error) &&
      (error.errorCode === ModelErrEnum.teamModelNotSupport ||
        error.errorCode === ModelErrEnum.rateLimited ||
        error.errorCode === ModelErrEnum.serviceUnavailable)
    ) {
      throw error;
    }
    failure = inspectEmbeddingFailure(error, signal);
  }

  if (!failure) return { tokens: totalTokens, vectors: allVectors };

  const { error, classification, retryDirective } = failure;
  const inputTypes = Array.from(new Set(inputs.map((item) => item.type)));

  // 主动取消由调用方控制，降级为告警并原样抛出，供上层继续识别取消。
  if (classification.category === 'aborted') {
    logger.warn('Embedding request aborted', {
      model: model.model,
      inputTypes,
      inputCount: inputs.length
    });
    throw error;
  }

  const diagnosticMeta = {
    model: model.model,
    inputTypes,
    inputCount: inputs.length,
    errorCategory: classification.category,
    retryable: classification.retryable,
    errorCode: classification.errorCode,
    ...(retryDirective?.retryAfterMs !== undefined
      ? { retryAfterMs: retryDirective.retryAfterMs }
      : {}),
    upstreamStatus: classification.upstreamStatus,
    upstreamCode: classification.upstreamCode,
    upstreamType: classification.upstreamType
  };

  // 内容风控、无效图片、永久拉图失败等上游确定性拒绝记为 warn，仅保留白名单诊断字段，不输出原始上游错误文本。
  if (isFixedUpstreamModelError(classification)) {
    logger.warn('Embedding request failed', diagnosticMeta);
  } else {
    logger.error('Embedding request failed', {
      ...diagnosticMeta,
      error
    });
  }

  throw normalizeEmbeddingFailure(failure);
}

export async function getVectors(props: GetVectorsProps) {
  return trackDatasetEmbeddingPerf(
    {
      model: props.model,
      inputCount: Array.isArray(props.inputs) ? props.inputs.length : 0
    },
    () => executeGetVectors(props)
  );
}

export function decodeEmbedding(embedding: number[] | string): number[] {
  if (typeof embedding === 'string') {
    // base64-encoded IEEE 754 little-endian float32 array
    const buf = Buffer.from(embedding, 'base64');
    const floats = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    return Array.from(floats);
  }
  return embedding;
}

export function formatVectors(vector: number[], normalization = false) {
  // normalization processing
  function normalizationVector(vector: number[]) {
    // Calculate the Euclidean norm (L2 norm)
    const norm = Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0));
    if (norm === 0) {
      return vector;
    }
    // Normalize the vector by dividing each component by the norm
    return vector.map((val) => val / norm);
  }

  // 超过上限，截断，并强制归一化
  if (vector.length > 1536) {
    logger.warn('Embedding vector dimension exceeded, truncating to 1536', {
      vectorLength: vector.length,
      limit: 1536
    });
    return normalizationVector(vector.slice(0, 1536));
  } else if (vector.length < 1536) {
    const vectorLen = vector.length;

    const zeroVector = new Array(1536 - vectorLen).fill(0);

    vector = vector.concat(zeroVector);
  }

  if (normalization) {
    return normalizationVector(vector);
  }

  return vector;
}
