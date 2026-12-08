import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import {
  classifyModelUpstreamError,
  getModelRetryDirective,
  pickModelRetryHeaders,
  type ModelUpstreamErrorCategory,
  type ModelUpstreamErrorClassification
} from '../error';

export type EmbeddingErrorCategory = ModelUpstreamErrorCategory;
export type EmbeddingErrorClassification = ModelUpstreamErrorClassification;

type EmbeddingRequestErrorOptions = EmbeddingErrorClassification & {
  cause?: unknown;
};

/**
 * 归一化后的向量化请求错误。
 * `message` 固定为已登记的 `ModelErrEnum` 机器码，供 `getErrText`、队列错误展示与
 * `processError` 统一映射为多语言用户提示；原始上游异常保存在 `cause` 中供服务端日志排查。
 */
export class EmbeddingRequestError extends Error {
  readonly category: EmbeddingErrorCategory;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly errorCode?: ModelErrEnum;
  readonly upstreamStatus?: number;
  readonly upstreamCode?: string;
  readonly upstreamType?: string;

  constructor(message: ModelErrEnum, options: EmbeddingRequestErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'EmbeddingRequestError';
    this.category = options.category;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
    this.errorCode = options.errorCode ?? message;
    this.upstreamStatus = options.upstreamStatus;
    this.upstreamCode = options.upstreamCode;
    this.upstreamType = options.upstreamType;
  }
}

/**
 * 兼容跨 Next/Turbopack bundle 实例化的 EmbeddingRequestError 识别。
 */
export const isEmbeddingRequestError = (error: unknown): error is EmbeddingRequestError => {
  if (error instanceof EmbeddingRequestError) return true;
  if (typeof error !== 'object' || error === null) return false;
  const record = error as Record<string, unknown>;
  return (
    record.name === 'EmbeddingRequestError' &&
    typeof record.category === 'string' &&
    typeof record.retryable === 'boolean'
  );
};

export const createEmptyInputEmbeddingError = (): EmbeddingRequestError =>
  new EmbeddingRequestError(ModelErrEnum.embeddingEmptyInput, {
    category: 'emptyInput',
    retryable: false,
    errorCode: ModelErrEnum.embeddingEmptyInput
  });

export const createInvalidResponseEmbeddingError = (cause?: unknown): EmbeddingRequestError =>
  new EmbeddingRequestError(ModelErrEnum.invalidResponse, {
    category: 'invalidResponse',
    retryable: true,
    errorCode: ModelErrEnum.invalidResponse,
    cause
  });

export const pickEmbeddingRetryHeaders = pickModelRetryHeaders;

export const getEmbeddingRetryDirective = getModelRetryDirective;

/**
 * 对向量化请求异常进行统一分类，区分确定性失败与可重试瞬时故障，
 * 并映射稳定的用户可读错误码，减少上游原生错误直接暴露给终端用户。
 */
export const classifyEmbeddingError = (
  error: unknown,
  options?: { signal?: AbortSignal }
): EmbeddingErrorClassification => {
  if (isEmbeddingRequestError(error)) {
    return {
      category: error.category,
      retryable: error.retryable,
      retryAfterMs: error.retryAfterMs,
      errorCode: error.errorCode,
      upstreamStatus: error.upstreamStatus,
      upstreamCode: error.upstreamCode,
      upstreamType: error.upstreamType
    };
  }

  return classifyModelUpstreamError(error, options);
};

/** 每次失败只提取一次分类和退避信息，供重试决策、日志与最终错误共用。 */
export const inspectEmbeddingFailure = (error: unknown, signal?: AbortSignal) => {
  const classification = classifyEmbeddingError(error, { signal });
  return {
    error,
    classification,
    retryDirective: classification.retryable ? getEmbeddingRetryDirective(error) : undefined
  };
};

/**
 * 将同一次失败检查的原始异常、分类与退避信息转换为面向业务层的统一错误：
 * - 已识别的已知分类转为携带明确 `ModelErrEnum` 机器码的 `EmbeddingRequestError`；
 * - 主动取消与模型配置错误保留原异常语义；
 * - 无法归类的长尾异常原样兜底透出。
 */
export const normalizeEmbeddingFailure = ({
  error,
  classification,
  retryDirective
}: ReturnType<typeof inspectEmbeddingFailure>): unknown => {
  if (
    isEmbeddingRequestError(error) ||
    classification.category === 'aborted' ||
    classification.category === 'modelConfig' ||
    !classification.errorCode
  ) {
    return error;
  }

  return new EmbeddingRequestError(classification.errorCode, {
    ...classification,
    retryAfterMs: retryDirective?.retryAfterMs ?? classification.retryAfterMs,
    cause: error
  });
};

/** 原始异常入口，先完成一次失败检查再转换，已归一化的业务错误直接复用。 */
export const normalizeEmbeddingError = (
  error: unknown,
  options?: { signal?: AbortSignal }
): unknown =>
  isEmbeddingRequestError(error)
    ? error
    : normalizeEmbeddingFailure(inspectEmbeddingFailure(error, options?.signal));
