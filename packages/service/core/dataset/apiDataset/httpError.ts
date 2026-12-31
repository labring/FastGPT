import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  getRegisteredErrorResponseEntry,
  isServerConfigError,
  isUserConfigError,
  UserError
} from '@fastgpt/global/common/error/utils';
import type { ApiDatasetErrorCode } from '@fastgpt/global/core/dataset/apiDataset/type';
import { classifyApiDatasetError } from '@fastgpt/global/core/dataset/apiDataset/utils';
import { getSafeHttpErrorLog } from '../../../common/api/httpError';
import { ApiHttpError, isApiHttpError } from '../../../common/http/apiError';
import type { getLogger } from '../../../common/logger';

const API_DATASET_CLIENT_ERROR_STATUS: Partial<Record<ApiDatasetErrorCode, number>> = {
  INVALID_PARAMS: 400,
  UNAUTHORIZED: 403,
  NOT_FOUND: 404,
  RATE_LIMIT: 429
};

const isClientHttpStatus = (status: unknown): status is number =>
  typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500;

/**
 * 外部知识库适配器统一记录上游请求失败日志：
 * - 统一经 getSafeHttpErrorLog 脱敏，避免泄露请求头、密钥或原始响应体；
 * - 上游预期 4xx（鉴权失败、权限不足、资源不存在、限流等）降级为 warn；
 * - 上游 5xx、网络错误及无状态未知错误保留 error 级告警。
 */
export const logApiDatasetRequestError = ({
  logger,
  message,
  error
}: {
  logger: Pick<ReturnType<typeof getLogger>, 'warn' | 'error'>;
  message: string;
  error: unknown;
}) => {
  const safeError = getSafeHttpErrorLog(error);
  if (isClientHttpStatus(safeError.status)) {
    logger.warn(message, safeError);
    return;
  }
  logger.error(message, safeError);
};

/**
 * 将外部知识库上游的预期 4xx 异常映射为对应状态码的 ApiHttpError，
 * 避免穿透到 NextAPI 后误报 HTTP 500 并触发 System unexpected error 告警；
 * 上游 5xx、网络异常、已明确分类的系统/业务错误及未知异常保持原样抛出。
 */
const normalizeApiDatasetHttpError = (error: unknown): unknown => {
  if (
    isApiHttpError(error) ||
    isServerConfigError(error) ||
    isUserConfigError(error) ||
    error instanceof UserError ||
    getRegisteredErrorResponseEntry(error) !== undefined
  ) {
    return error;
  }

  const classified = classifyApiDatasetError(error);
  if (classified.code === 'NETWORK_ERROR' || classified.code === 'SERVER_ERROR') {
    return error;
  }

  const statusCode = isClientHttpStatus(classified.status)
    ? classified.status
    : API_DATASET_CLIENT_ERROR_STATUS[classified.code];
  if (statusCode === undefined) {
    return error;
  }

  return new ApiHttpError(
    statusCode,
    classified.message || i18nT('common:api_error.request_failed')
  );
};

/** 包裹 HTTP 路由对外部知识库 Provider 的直接调用，仅归一化上游 4xx 错误，不影响鉴权与入参校验。 */
export const runApiDatasetHttpRequest = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (error) {
    throw normalizeApiDatasetHttpError(error);
  }
};
