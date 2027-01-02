const PLUGIN_NOT_FOUND_ERROR_CODE = 'plugin.runtime.plugin_not_found';

type PluginI18nReason = {
  en: string;
  'zh-CN'?: string;
  'zh-Hant'?: string;
};

export type PluginClientErrorMeta = {
  status: number;
  code?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const getNonEmptyString = (record: Record<string, unknown>, key: string): string | undefined => {
  if (!(key in record)) return undefined;
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
};

const getFiniteNumber = (record: Record<string, unknown>, key: string): number | undefined => {
  if (!(key in record)) return undefined;
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
};

const isPluginI18nReason = (value: unknown): value is PluginI18nReason =>
  isRecord(value) && typeof value.en === 'string';

const getLocalizedReasonCandidate = (value: unknown): PluginI18nReason | string | undefined => {
  if (isPluginI18nReason(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) return value;
  return undefined;
};

/**
 * 保留插件服务非 2xx 响应的 HTTP 状态码与结构化错误码，
 * 兼容当前 `@fastgpt-plugin/sdk-client` 丢弃响应元信息的行为，
 * 并与上游后续升级为携带 `status`/`code` 的错误对象保持同一字段契约。
 */
class PluginClientHttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(params: { message: string; status: number; code?: string; cause?: unknown }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = 'PluginClientHttpError';
    this.status = params.status;
    if (params.code !== undefined) {
      this.code = params.code;
    }
  }
}

/** 从插件服务非 2xx JSON 载荷提取结构化错误码（支持 error.code、error.cause.code 与顶层 code）。 */
export const extractPluginErrorCode = (payload: unknown): string | undefined => {
  if (!isRecord(payload)) return undefined;

  if (isRecord(payload.error)) {
    const errorCode = getNonEmptyString(payload.error, 'code');
    if (errorCode) return errorCode;

    if (isRecord(payload.error.cause)) {
      const causeCode = getNonEmptyString(payload.error.cause, 'code');
      if (causeCode) return causeCode;
    }
  }

  return getNonEmptyString(payload, 'code');
};

/** 从插件服务非 2xx JSON 载荷提取用于本地化的原因字段（兼容顶层 error.reason 与嵌套 error.cause.reason）。 */
export const extractPluginErrorReason = (
  payload: unknown
): PluginI18nReason | string | undefined => {
  if (!isRecord(payload) || !isRecord(payload.error)) return undefined;

  const topReason = getLocalizedReasonCandidate(payload.error.reason);
  if (topReason !== undefined) return topReason;

  if (isRecord(payload.error.cause)) {
    return getLocalizedReasonCandidate(payload.error.cause.reason);
  }

  return undefined;
};

/** 为插件客户端抛出的异常补充 HTTP 状态码与结构化错误码；若上游 SDK 已自带字段则不覆盖。 */
export const attachPluginErrorMeta = (error: unknown, meta?: PluginClientErrorMeta): unknown => {
  if (!meta) return error;

  const existingStatus = isRecord(error) ? getFiniteNumber(error, 'status') : undefined;
  const existingCode = isRecord(error) ? getNonEmptyString(error, 'code') : undefined;

  if (existingStatus !== undefined && (existingCode !== undefined || meta.code === undefined)) {
    return error;
  }

  const message = error instanceof Error ? error.message : String(error);
  return new PluginClientHttpError({
    message,
    status: existingStatus ?? meta.status,
    code: existingCode ?? meta.code,
    cause: error
  });
};

/**
 * 严格判定插件服务错误是否为「插件不存在」：
 * 仅依据权威结构化错误码 `plugin.runtime.plugin_not_found` 或 HTTP 404 状态码判定，
 * 绝不根据普通错误文案猜测，避免误吞 5xx、401/403 或网络超时等真实故障。
 */
export const isPluginNotFoundError = (error: unknown): boolean => {
  if (!isRecord(error)) return false;

  const code = getNonEmptyString(error, 'code');
  if (code === PLUGIN_NOT_FOUND_ERROR_CODE) return true;

  const status = getFiniteNumber(error, 'status');
  if (status !== undefined) return status === 404;

  if ('cause' in error && isRecord(error.cause)) {
    const causeCode = getNonEmptyString(error.cause, 'code');
    if (causeCode === PLUGIN_NOT_FOUND_ERROR_CODE) return true;

    const causeStatus = getFiniteNumber(error.cause, 'status');
    if (causeStatus === 404) return true;
  }

  return false;
};
