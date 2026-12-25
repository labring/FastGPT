import modelErrs, { ModelErrEnum } from './code/model';
import { UserError } from './utils';

const NON_RETRYABLE_MODEL_ERROR_LIST = [
  ModelErrEnum.unExist,
  ModelErrEnum.unConfigured,
  ModelErrEnum.noAvailableChannel,
  ModelErrEnum.teamModelDisabled,
  ModelErrEnum.teamModelNotSupport,
  ModelErrEnum.embeddingEmptyInput,
  ModelErrEnum.privateEndpointBlocked,
  ModelErrEnum.authFailed,
  ModelErrEnum.upstreamQuotaExceeded,
  ModelErrEnum.permissionDenied,
  ModelErrEnum.modelNotFound,
  ModelErrEnum.contentBlocked,
  ModelErrEnum.inputTooLong,
  ModelErrEnum.invalidImage,
  ModelErrEnum.invalidMedia,
  ModelErrEnum.invalidRequest
] as const;

export const NON_RETRYABLE_MODEL_ERROR_CODES: ReadonlySet<string> = new Set<ModelErrEnum>(
  NON_RETRYABLE_MODEL_ERROR_LIST
);

const NON_RETRYABLE_MODEL_ERROR_CODE_MAP: ReadonlyMap<string, number> = new Map(
  NON_RETRYABLE_MODEL_ERROR_LIST.map((statusText) => [statusText, modelErrs[statusText].code])
);

const MODEL_ERROR_CODE_MAP: ReadonlyMap<string, number> = new Map(
  Object.values(ModelErrEnum).map((statusText) => [statusText, modelErrs[statusText].code])
);

/**
 * 判断模型未配置、下架、停用或类型不匹配等配置错误。
 * 只识别业务 UserError 的稳定机器码，不匹配展示文案，也不把普通请求异常作为配置错误。
 */
export const isModelConfigError = (error: unknown): error is UserError =>
  error instanceof UserError &&
  (error.message === ModelErrEnum.unExist || error.message === ModelErrEnum.unConfigured);

/**
 * 读取模型请求错误对象上显式携带的 retryable 标记（兼容跨 bundle 序列化与跨服务 RPC 响应）。
 * 仅信任 `ModelRequestError` / `EmbeddingRequestError` 实例形态，或 `(statusText, code)` 同时匹配
 * 已登记 `ModelErrEnum` 的跨服务响应对象，避免采信任意未校验错误上的同名字段。
 */
export const getModelErrorRetryable = (error: unknown): boolean | undefined => {
  if (typeof error !== 'object' || error === null) return undefined;
  const retryable = 'retryable' in error ? error.retryable : undefined;
  if (typeof retryable !== 'boolean') return undefined;

  const name = 'name' in error ? error.name : undefined;
  if (name === 'EmbeddingRequestError' || name === 'ModelRequestError') {
    return retryable;
  }

  const statusText = 'statusText' in error ? error.statusText : undefined;
  const code = 'code' in error ? error.code : undefined;
  if (
    typeof statusText === 'string' &&
    typeof code === 'number' &&
    MODEL_ERROR_CODE_MAP.get(statusText) === code
  ) {
    return retryable;
  }

  return undefined;
};

/**
 * 判断模型或向量化调用错误是否属于确定性失败（重试无法恢复）。
 * 优先尊重分类错误对象或跨服务 RPC 响应上显式携带的 retryable 标记（兼容跨 bundle 序列化与动态可重试场景），
 * 缺少标记时再按稳定机器码或跨服务响应中的 `(statusText, code)` 识别配置错误与永久性模型错误。
 */
export const isNonRetryableModelError = (error: unknown): boolean => {
  const explicitRetryable = getModelErrorRetryable(error);
  if (explicitRetryable !== undefined) {
    return !explicitRetryable;
  }

  if (typeof error === 'object' && error !== null) {
    // 跨服务（如 Pro RPC）返回的响应体 message 已被翻译，缺少显式 retryable 标记时校验 statusText 与登记业务码。
    const statusText = 'statusText' in error ? error.statusText : undefined;
    const code = 'code' in error ? error.code : undefined;
    if (
      typeof statusText === 'string' &&
      typeof code === 'number' &&
      NON_RETRYABLE_MODEL_ERROR_CODE_MAP.get(statusText) === code
    ) {
      return true;
    }

    const message = 'message' in error ? error.message : undefined;
    return typeof message === 'string' && NON_RETRYABLE_MODEL_ERROR_CODES.has(message);
  }

  return typeof error === 'string' && NON_RETRYABLE_MODEL_ERROR_CODES.has(error);
};

/**
 * 读取模型错误上附带的上游建议重试等待毫秒数（兼容跨 bundle 序列化）。
 * 仅对可重试错误返回有限非负数值，确定性失败始终返回 undefined。
 */
export const getModelErrorRetryDelayMs = (error: unknown): number | undefined => {
  if (typeof error !== 'object' || error === null || isNonRetryableModelError(error)) {
    return undefined;
  }
  const retryAfterMs = 'retryAfterMs' in error ? error.retryAfterMs : undefined;
  return typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
    ? retryAfterMs
    : undefined;
};
