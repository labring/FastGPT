import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import {
  classifyModelUpstreamError,
  getModelRetryDirective,
  isModelRequestError,
  ModelRequestError,
  type ModelRequestErrorOptions,
  type ModelRequestErrorShape
} from '../error';

/**
 * 归一化后的向量化请求错误。
 * 继承 `ModelRequestError` 共享字段与分类契约，并保留 `EmbeddingRequestError` 名称供向量化训练队列识别。
 */
export class EmbeddingRequestError extends ModelRequestError {
  override name = 'EmbeddingRequestError' as const;

  constructor(message: ModelErrEnum, options: ModelRequestErrorOptions) {
    super(message, options);
  }
}

/**
 * 兼容跨 Next/Turbopack bundle 实例化的 EmbeddingRequestError 识别。
 */
export const isEmbeddingRequestError = (
  error: unknown
): error is ModelRequestErrorShape & { readonly name: 'EmbeddingRequestError' } => {
  if (error instanceof EmbeddingRequestError) return true;
  return isModelRequestError(error) && error.name === 'EmbeddingRequestError';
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

/** 每次失败只提取一次分类和退避信息，供重试决策、日志与最终错误共用。 */
export const inspectEmbeddingFailure = (error: unknown, signal?: AbortSignal) => {
  const classification = classifyModelUpstreamError(error, { signal });
  return {
    error,
    classification,
    retryDirective: classification.retryable ? getModelRetryDirective(error) : undefined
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
