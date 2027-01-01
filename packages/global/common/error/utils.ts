import { replaceSensitiveText } from '../string/tools';
import { ERROR_RESPONSE } from './errorCode';
import type { localeType } from '../i18n/type';
import { parseI18nString } from '../i18n/utils';

/**
 * 提取上游错误中的非空文本，响应体的具体原因优先于 HTTP 通用文案。
 * 只读取 message/msg/errmsg 等协议字段，不信任 displayMessage 或转换整个对象；
 * 脱敏、业务码映射和多语言显示由调用方处理。
 */
export const getErrorMessage = (error: unknown, fallback = ''): string => {
  const recordOf = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const original = recordOf(error);
  const response = recordOf(original.response);
  const body = recordOf(response.data);
  const bodyError = recordOf(body.error);
  const nestedError = recordOf(original.error);

  const candidates = [
    typeof error === 'string' ? error : undefined,
    bodyError.message,
    bodyError.msg,
    body.message,
    body.msg,
    body.errmsg,
    typeof body.error === 'string' ? body.error : undefined,
    typeof response.data === 'string' ? response.data : undefined,
    nestedError.message,
    nestedError.msg,
    original.message,
    original.msg,
    original.errmsg,
    typeof original.error === 'string' ? original.error : undefined,
    typeof original.data === 'string' ? original.data : undefined,
    response.statusText
  ];
  return (
    candidates.find((value): value is string => typeof value === 'string' && !!value.trim()) ??
    fallback
  );
};

export type GetErrTextOptions = {
  def?: string;
  lang?: localeType;
};

export const getErrText = (err: any, defOrOptions: string | GetErrTextOptions = ''): any => {
  const def = typeof defOrOptions === 'string' ? defOrOptions : (defOrOptions.def ?? '');
  const lang = typeof defOrOptions === 'string' ? undefined : defOrOptions.lang;
  const parseI18nError = (value: any): string | undefined => {
    if (!lang || !value || typeof value !== 'object') return;

    if (typeof value.en === 'string') {
      return parseI18nString(value, lang);
    }
  };

  const getRawMsg = (e: any): any => {
    if (typeof e === 'string') return e;
    if (!e) return '';
    return (
      e.system_error_text ||
      e.errorText ||
      (typeof e.displayMessage === 'string' ? e.displayMessage : undefined) ||
      parseI18nError(e.response?.data?.error?.reason) ||
      parseI18nError(e.response?.error?.reason) ||
      parseI18nError(e.error?.reason) ||
      parseI18nError(e.response?.data?.reason) ||
      parseI18nError(e.response?.reason) ||
      parseI18nError(e.reason) ||
      e.response?.data?.message ||
      e.response?.message ||
      e.response?.data?.msg ||
      e.response?.msg ||
      e.message ||
      e.msg ||
      (typeof e.error === 'string' ? e.error : getRawMsg(e.error)) ||
      e.code ||
      ''
    );
  };

  const msg = getRawMsg(err) || def;

  if (ERROR_RESPONSE[msg]) {
    return ERROR_RESPONSE[msg].message;
  }

  // Axios special
  if (err?.errors && Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors[0].message;
  }

  // msg && console.log('error =>', msg);
  return replaceSensitiveText(msg);
};

export const getErrResponse = (err: any): any => {
  return err?.response?.data || err?.response || err;
};

/**
 * 可直接展示给用户的预期业务错误。
 * message/displayMessage 分别保留业务原因和展示文案，options 可携带原始 cause。
 */
export class UserError extends Error {
  constructor(
    message: string,
    readonly displayMessage?: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'UserError';
  }
}

/**
 * 预期的用户配置错误；构造参数与 UserError 保持一致，供日志和工作流统一降级。
 */
export class UserConfigError extends UserError {
  constructor(message: string, displayMessage?: string, options?: ErrorOptions) {
    super(message, displayMessage, options);
    this.name = 'UserConfigError';
  }
}

/**
 * 按类身份识别配置错误，兼容跨构建产物和序列化后仅保留 name 的错误记录。
 * 不沿 cause 分类，普通 UserError 和包含配置错误的系统异常仍保留原有语义。
 */
export const isUserConfigError = (
  error: unknown
): error is UserConfigError | { name: 'UserConfigError'; displayMessage?: string } =>
  error instanceof UserConfigError ||
  (typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'UserConfigError');

// 同一进程中的不同构建模块必须共享错误身份，同时防止普通对象伪造 name 改变响应状态。
const serverConfigErrorBrand = Symbol.for('fastgpt.ServerConfigError');

/**
 * 服务端实例级配置缺失或不可用错误（例如实例默认模型被停用或类型不匹配）；
 * 继承 UserError 以保留稳定业务码、展示文案与 isModelConfigError 兼容，
 * 并在响应层映射为 HTTP 500 以保留 5xx 链路告警。
 */
export class ServerConfigError extends UserError {
  readonly [serverConfigErrorBrand] = true;

  constructor(message: string, displayMessage?: string, options?: ErrorOptions) {
    super(message, displayMessage, options);
    this.name = 'ServerConfigError';
  }
}

/**
 * 跨模块识别服务端实例级配置错误；普通对象仅含同名字段不会被信任。
 */
export const isServerConfigError = (error: unknown): error is ServerConfigError =>
  error instanceof ServerConfigError ||
  (typeof error === 'object' &&
    error !== null &&
    serverConfigErrorBrand in error &&
    (error as Record<symbol, unknown>)[serverConfigErrorBrand] === true);

/**
 * 仅按 `(statusText, code)` 严格校验已登记错误响应项，不回退到 `message` 匹配。
 * 适用于跨服务 RPC 响应身份与 `retryable` 标记的可信度校验。
 */
export const getStrictRegisteredErrorResponseEntry = (error: unknown) => {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  if (
    'statusText' in error &&
    typeof error.statusText === 'string' &&
    'code' in error &&
    typeof error.code === 'number' &&
    Object.hasOwn(ERROR_RESPONSE, error.statusText) &&
    ERROR_RESPONSE[error.statusText]?.code === error.code
  ) {
    return ERROR_RESPONSE[error.statusText];
  }
  return undefined;
};

export const getRegisteredErrorResponseEntry = (error: unknown) => {
  if (typeof error === 'string') {
    return Object.hasOwn(ERROR_RESPONSE, error) ? ERROR_RESPONSE[error] : undefined;
  }
  const strictEntry = getStrictRegisteredErrorResponseEntry(error);
  if (strictEntry !== undefined) {
    return strictEntry;
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string' &&
    Object.hasOwn(ERROR_RESPONSE, error.message)
  ) {
    return ERROR_RESPONSE[error.message];
  }
  return undefined;
};

/**
 * 判断错误是否为可预期的业务/用户侧错误，供日志分级使用。
 *
 * 判定优先级：
 * 1. `ServerConfigError` 显式保留为服务端故障（false）；
 * 2. `UserConfigError` 显式归类为用户配置错误（true）；
 * 3. 已登记在 `ERROR_RESPONSE` 的错误（含包装了登记码的普通 `UserError`）按登记项 `httpStatus` 判定（仅 4xx 返回 true，5xx 保留 error）；
 * 4. 未登记在 `ERROR_RESPONSE` 的普通 `UserError`（含跨 bundle 同名对象）返回 true；
 * 5. 其余未知异常返回 false。
 */
export const isExpectedBusinessError = (error: unknown): boolean => {
  if (isServerConfigError(error)) {
    return false;
  }
  if (isUserConfigError(error)) {
    return true;
  }
  const registeredEntry = getRegisteredErrorResponseEntry(error);
  if (registeredEntry !== undefined) {
    return registeredEntry.httpStatus >= 400 && registeredEntry.httpStatus < 500;
  }
  if (error instanceof UserError) {
    return true;
  }
  return (
    typeof error === 'object' && error !== null && 'name' in error && error.name === 'UserError'
  );
};

// 408 / 429 虽属于 4xx 预期业务错误，但代表超时或限流等瞬态条件，不应短路重试。
const RETRYABLE_CLIENT_HTTP_STATUSES = new Set<number>([408, 429]);

const MODEL_REQUEST_ERROR_NAMES: ReadonlySet<string> = new Set([
  'EmbeddingRequestError',
  'ModelRequestError'
]);

/**
 * 读取可信错误对象上显式携带的 `retryable` 标记（兼容跨 bundle 序列化与跨服务 RPC 响应）。
 * 仅信任 `ModelRequestError` / `EmbeddingRequestError` 身份，或 `(statusText, code)` 严格匹配
 * 已登记错误响应（且命中可选 `allowedStatusTexts` 范围）的对象；仅 `message` 命中或业务码不匹配时不采信。
 */
export const getTrustedErrorRetryable = (
  error: unknown,
  allowedStatusTexts?: ReadonlySet<string>
): boolean | undefined => {
  if (typeof error !== 'object' || error === null) return undefined;
  const retryable = 'retryable' in error ? error.retryable : undefined;
  if (typeof retryable !== 'boolean') return undefined;

  const name = 'name' in error ? error.name : undefined;
  if (typeof name === 'string' && MODEL_REQUEST_ERROR_NAMES.has(name)) {
    return retryable;
  }

  const strictEntry = getStrictRegisteredErrorResponseEntry(error);
  if (
    strictEntry !== undefined &&
    (allowedStatusTexts === undefined || allowedStatusTexts.has(strictEntry.statusText))
  ) {
    return retryable;
  }

  return undefined;
};

/**
 * 判断错误是否属于确定性、重试无法恢复的预期业务/用户错误（用于短路无效重试）。
 *
 * 判定规则：
 * 1. 非预期业务错误（含 `ServerConfigError`、已登记 5xx 及未知异常）保留重试（false）；
 * 2. `UserConfigError` 明确不可重试（true）；
 * 3. 可信模型请求错误或 `(statusText, code)` 严格匹配的已登记响应显式声明 `retryable` 时，按其取反判定（仅 `message` 命中不采信）；
 * 4. 已登记为 408 / 429 的瞬态超时或限流错误保留重试（false）；
 * 5. 其余确定性 4xx 业务码与未登记 `UserError` 返回 true。
 */
export const isNonRetryableBusinessError = (error: unknown): boolean => {
  if (!isExpectedBusinessError(error)) {
    return false;
  }
  if (isUserConfigError(error)) {
    return true;
  }
  const explicitRetryable = getTrustedErrorRetryable(error);
  if (explicitRetryable !== undefined) {
    return !explicitRetryable;
  }
  const registeredEntry = getRegisteredErrorResponseEntry(error);
  if (
    registeredEntry !== undefined &&
    RETRYABLE_CLIENT_HTTP_STATUSES.has(registeredEntry.httpStatus)
  ) {
    return false;
  }
  return true;
};

/**
 * 表示错误提示已经由业务侧自行展示，通用请求层应跳过重复 toast。
 */
export class ToastHandledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToastHandledError';
  }
}
