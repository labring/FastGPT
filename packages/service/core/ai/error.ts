import OpenAI from '@fastgpt/global/core/ai';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { isModelConfigError } from '@fastgpt/global/common/error/model';
import { getErrorMessage } from '@fastgpt/global/common/error/utils';
import { parseRetryAfterMs } from '../../common/api/httpError';
import { PRIVATE_URL_TEXT } from '../../common/system/utils';
import { normalizeRelayNoChannelError } from '../../thirdProvider/aiproxy/error';

const MODEL_UPSTREAM_ERROR_CATEGORY_LIST = [
  'aborted',
  'modelConfig',
  'emptyInput',
  'privateUrl',
  'noAvailableChannel',
  'authFailed',
  'quotaExceeded',
  'permissionDenied',
  'modelNotFound',
  'contentModeration',
  'inputTooLong',
  'invalidImage',
  'invalidMedia',
  'imageDownloadFailed',
  'invalidRequest',
  'rateLimited',
  'timeout',
  'upstreamUnavailable',
  'networkError',
  'invalidResponse',
  'unknown'
] as const;

export type ModelUpstreamErrorCategory = (typeof MODEL_UPSTREAM_ERROR_CATEGORY_LIST)[number];

const MODEL_UPSTREAM_ERROR_CATEGORIES: ReadonlySet<string> = new Set(
  MODEL_UPSTREAM_ERROR_CATEGORY_LIST
);
const MODEL_ERR_ENUM_VALUES: ReadonlySet<string> = new Set(Object.values(ModelErrEnum));

export type ModelUpstreamErrorClassification = {
  category: ModelUpstreamErrorCategory;
  /** 是否允许请求内退避重试及任务队列重试；确定性失败必须为 false。 */
  retryable: boolean;
  /** 上游响应头（Retry-After / retry-after-ms）建议的下次重试等待毫秒数，供队列层接续退避。 */
  retryAfterMs?: number;
  errorCode?: ModelErrEnum;
  upstreamStatus?: number;
  upstreamCode?: string;
  upstreamType?: string;
};

export type ModelRequestErrorOptions = ModelUpstreamErrorClassification & {
  cause?: unknown;
};

export type ModelRequestErrorShape = {
  readonly name: 'ModelRequestError' | 'EmbeddingRequestError';
  readonly message: string;
  readonly category: ModelUpstreamErrorCategory;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly errorCode?: ModelErrEnum;
  readonly upstreamStatus?: number;
  readonly upstreamCode?: string;
  readonly upstreamType?: string;
};

/**
 * 归一化后的模型请求错误基类（LLM、Embedding 等共用）。
 * `message` 固定为已登记的 `ModelErrEnum` 机器码，供 `getErrText` 与 `processError` 统一映射；
 * 原始上游异常保存在 `cause` 中。
 */
export class ModelRequestError extends Error {
  override name: 'ModelRequestError' | 'EmbeddingRequestError' = 'ModelRequestError';
  readonly category: ModelUpstreamErrorCategory;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly errorCode?: ModelErrEnum;
  readonly upstreamStatus?: number;
  readonly upstreamCode?: string;
  readonly upstreamType?: string;

  constructor(message: ModelErrEnum, options: ModelRequestErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.category = options.category;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
    this.errorCode = options.errorCode ?? message;
    this.upstreamStatus = options.upstreamStatus;
    this.upstreamCode = options.upstreamCode;
    this.upstreamType = options.upstreamType;
  }
}

const isHttpStatus = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;

/**
 * 识别 `ModelRequestError` 及其子类（含 `EmbeddingRequestError`），
 * 跨 Next/Turbopack bundle 回退分支仅在目标形状声明的所有字段都通过校验时成立。
 */
export const isModelRequestError = (error: unknown): error is ModelRequestErrorShape => {
  if (error instanceof ModelRequestError) return true;
  if (typeof error !== 'object' || error === null) return false;
  if (
    !('name' in error) ||
    !('message' in error) ||
    !('category' in error) ||
    !('retryable' in error)
  ) {
    return false;
  }
  if (
    (error.name !== 'ModelRequestError' && error.name !== 'EmbeddingRequestError') ||
    typeof error.message !== 'string' ||
    typeof error.category !== 'string' ||
    !MODEL_UPSTREAM_ERROR_CATEGORIES.has(error.category) ||
    typeof error.retryable !== 'boolean'
  ) {
    return false;
  }

  const errorCode = 'errorCode' in error ? error.errorCode : undefined;
  const upstreamStatus = 'upstreamStatus' in error ? error.upstreamStatus : undefined;
  const retryAfterMs = 'retryAfterMs' in error ? error.retryAfterMs : undefined;
  const upstreamCode = 'upstreamCode' in error ? error.upstreamCode : undefined;
  const upstreamType = 'upstreamType' in error ? error.upstreamType : undefined;

  return (
    (errorCode === undefined ||
      (typeof errorCode === 'string' && MODEL_ERR_ENUM_VALUES.has(errorCode))) &&
    (upstreamStatus === undefined || isHttpStatus(upstreamStatus)) &&
    (retryAfterMs === undefined ||
      (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0)) &&
    (upstreamCode === undefined || typeof upstreamCode === 'string') &&
    (upstreamType === undefined || typeof upstreamType === 'string')
  );
};

/**
 * 属于上游确定性用户输入拒绝（内容风控、无效图片、永久拉图失败、输入超限）的错误分类。
 * 结合 `!classification.retryable` 共同判定：可重试瞬时故障（如拉图 5xx/超时）以及
 * 参数校验/请求构造错误（`invalidRequest`，含 `invalid_argument`）均不落入此集合，仍保留 error 告警。
 */
const UPSTREAM_FIXED_MODEL_ERROR_CATEGORIES: ReadonlySet<ModelUpstreamErrorCategory> =
  new Set<ModelUpstreamErrorCategory>([
    'contentModeration',
    'invalidImage',
    'invalidMedia',
    'imageDownloadFailed',
    'inputTooLong'
  ]);

export const isFixedUpstreamModelError = (
  classification: ModelUpstreamErrorClassification
): classification is ModelUpstreamErrorClassification & {
  retryable: false;
  errorCode: ModelErrEnum;
} =>
  !classification.retryable &&
  UPSTREAM_FIXED_MODEL_ERROR_CATEGORIES.has(classification.category) &&
  classification.errorCode !== undefined;

type ExtractedErrorSignals = {
  status?: number;
  name?: string;
  upstreamCode?: string;
  upstreamType?: string;
  param?: string;
  rawMessage: string;
  /** 去除 OpenAI SDK 自动拼接的前导状态码（如 "400 "）后的错误正文，避免误判内嵌状态码。 */
  payloadText: string;
  combinedText: string;
  codes: Set<string>;
  types: Set<string>;
  names: Set<string>;
};

const TIMEOUT_CODES = new Set([
  'ETIMEDOUT',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ERR_TIMED_OUT'
]);

const TIMEOUT_ERROR_CODES = new Set([
  'timeout',
  'request_timeout',
  'gateway_timeout',
  'deadline_exceeded'
]);

const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ERR_NETWORK',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
]);

const QUOTA_CODES = new Set([
  'insufficient_quota',
  'insufficient_balance',
  'quota_exceeded',
  'billing_hard_limit_reached',
  'account_overdue',
  'arrears',
  'arrearage'
]);

const RATE_LIMIT_CODES = new Set([
  'rate_limit_exceeded',
  'rate_limit_error',
  'limit_requests',
  'too_many_requests',
  'requests_limit_exceeded',
  'tpm_limit_exceeded',
  'rpm_limit_exceeded'
]);

const AUTH_CODES = new Set([
  'invalid_api_key',
  'authentication_error',
  'unauthorized',
  'invalid_token',
  'expired_api_key'
]);

const CONTENT_BLOCK_CODES = new Set([
  'content_filter',
  'content_policy_violation',
  'data_inspection_failed',
  'moderation_blocked',
  'sensitive_content',
  'image_url_unsafe'
]);

const CONTENT_BLOCK_TYPES = new Set([...CONTENT_BLOCK_CODES, 'unsafe_request']);

const INPUT_TOO_LONG_CODES = new Set([
  'context_length_exceeded',
  'string_above_max_length',
  'max_tokens_exceeded',
  'input_too_long',
  'request_too_large'
]);

const PERMISSION_CODES = new Set(['permission_denied', 'access_denied', 'forbidden']);

const MODEL_NOT_FOUND_CODES = new Set(['model_not_found', 'not_found_error']);

const NO_AVAILABLE_CHANNEL_CODES = new Set(['no_available_channel', 'channel_not_found']);

const IMAGE_DOWNLOAD_FAILED_CODES = new Set([
  'invalid_image_url',
  'image_download_failed',
  'download_image_failed'
]);

// 覆盖上游结构化图片格式/尺寸/体积超限错误码（含带前缀的点分码末段，如 InvalidParameter.OversizeImage）。
const INVALID_IMAGE_CODES = new Set([
  'invalid_image',
  'invalidimage',
  'invalid_image_format',
  'invalidimageformat',
  'unsupported_image',
  'unsupportedimage',
  'image_too_large',
  'imagetoolarge',
  'image_parse_error',
  'imageparseerror',
  'oversize_image',
  'oversizeimage'
]);

// 覆盖常见视觉模型供应商的图片格式损坏、像素/尺寸/长宽比超限及明确缩图提示。
// 所有扩展规则均限定 image 上下文，避免误伤普通文本上下文超长（inputTooLong）或非图片参数校验错误（invalidRequest）。
const INVALID_IMAGE_PATTERN =
  /unsupported image|invalid image|invalid base64 url|image format|corrupt(ed)? image|cannot decode image|decode image|failed to process image|unidentifiedimageerror|image (?:file )?(?:size|resolution|dimensions?|length|width|height|aspect ratio|pixels?)|\bresize\s+(?:the\s+|your\s+)?(?:input\s+|provided\s+|uploaded\s+)?image\b|\b(?:size|resolution|dimensions?|length|width|height|aspect\s+ratio|pixels?)\s+of\s+(?:the\s+)?(?:input\s+|provided\s+|uploaded\s+)?image\b|\boversize[_\s-]?image\b|\boversized\s+image\b|\bimage(?:\s+file)?\s+(?:is\s+)?too\s+(?:large|big|small)\b|does not support image|multimodal.*not support|image_url.*not support|不支持图片|图片(?:格式|尺寸|分辨率|宽高|长宽|像素|大小|过大|过小)/i;

// 仅在错误明确指向图片 patch 数量超限或越界时归类为 invalidImage；
// 明确上下文/token 超限与结构化服务端故障已按更高优先级拦截，此处同时限定同一子句，避免误伤无关正文。
const IMAGE_PATCH_LIMIT_PATTERNS: readonly RegExp[] = [
  // 1. 前置超限修饰语直接指向图片 patch，如 "too many image patches"、"exceeded the maximum number of image patches"、"exceeds the image patch limit"
  /\b(?:too\s+many|exceed(?:s|ed|ing)?(?:\s+the)?(?:\s+max(?:imum)?)?(?:\s+number\s+of)?|(?:over|above|reached?)(?:\s+the)?(?:\s+max(?:imum)?)?)\s+(?:image\s+patch(?:es)?(?:\s+(?:count|limit))?|patch(?:es)?\s+of\s+(?:the\s+)?(?:input\s+|provided\s+|uploaded\s+)?image)\b/i,
  // 2. 明确声明图片 patch 上限被触发，如 "image patch limit exceeded"（不匹配仅提及 "checking the image patch limit"）
  /\bimage\s+patch(?:es)?(?:\s+count)?\s+limit\s+(?:exceeded|reached)\b/i,
  // 3. 同一子句（或紧随逗号的分词/定语从句）中 image 与 patch(es) 紧跟明确越界谓词
  /\b(?:image\b[^.,;()\n]{0,80}\bpatch(?:es)?(?:\s+count)?|patch(?:es)?\s+of\s+(?:the\s+)?(?:input\s+|provided\s+|uploaded\s+)?image)\b[^.,;()\n]{0,30}(?:(?:,\s*(?:which\s+)?)?\b(?:exceed(?:s|ed|ing)?|cannot\s+exceed)\b|\b(?:is|are)\s+too\s+(?:many|large|big|high)\b|\b(?:over|above)\s+(?:the\s+)?(?:max(?:imum)?\s+)?limit\b|\bout\s+of\s+range\b|\bmust\s+be\s+(?:<=|(?:less\s+than|at\s+most|no\s+more\s+than|within)\b)|\bdo(?:es)?\s+not\s+meet\b)/i,
  // 4. 同一子句中 image 紧随超限谓词指向 patch(es)，如 "The image exceeds the maximum number of patches"
  /\bimage\b[^.,;()\n]{0,60}\b(?:exceed(?:s|ed|ing)?|too\s+many|(?:over|above)\s+(?:the\s+)?max(?:imum)?)\b[^.,;()\n]{0,40}\bpatch(?:es)?\b/i,
  // 5. 中文图片切片数量超限/不支持
  /图片切片(?:数|数量)?\s*(?:超限|超出|超过|过多|过大|不支持|不符合|超出范围)/
];

// 明确的上下文窗口/token 总量超限正文信号，优先于图片/媒体正文推断，
// 避免“处理 image patches 后输入 token 超限”等报错被误判为 invalidImage 而跳过上下文压缩。
const EXPLICIT_INPUT_TOO_LONG_PATTERN =
  /maximum context length|context[_\s-]?length[_\s-]?exceeded|too many tokens|token count exceeds|exceed(?:s|ed|ing)? (?:the )?(?:max(?:imum)? )?(?:number of tokens|(?:context|token|prompt|sequence|batch)[_\s-]?(?:length|size|limit))|range of input length|(?:input|prompt) (?:is )?too long|token limit|上下文长度超限|(?:上下文|token)\s*(?:长度|数量|数)?\s*(?:超限|超出|超过)|超过最大\s*token/i;

// 通用长度/体积超限正文信号，保留在图片/媒体正文规则之后，
// 避免“图片尺寸超过最大限制”或“图片切片数超过最大限制”被通用超限规则抢先归类为 inputTooLong。
const GENERIC_INPUT_TOO_LONG_PATTERN =
  /exceeds? (?:the )?(?:max(?:imum)? )?(?:input|content)[_\s-]?(?:length|size|limit)|payload too large|request entity too large|长度超限|超过最大(?:长度|限制)/i;

// 覆盖常见模型供应商（OpenAI、火山方舟、百炼等）的远程图片/多模态资源拉取失败文案，
// 包括 "Error while downloading: https://..."、"Timeout while downloading https://..." 等不带 image 名词的格式。
const IMAGE_DOWNLOAD_ERROR_PATTERN =
  /(?:failed|unable|cannot|could not) (?:to )?(?:download|fetch) (?:the )?(?:image|file|media|multimodal|url|resource)|(?:failed|unable|cannot|could not) (?:to )?(?:download|fetch)\s*:?\s+https?:\/\/|(?:error|timeout|timed?\s*out) while downloading(?:\s+(?:the\s+)?(?:file|image|media|multimodal|url|resource)|\s*:?\s+https?:\/\/)|multimodal download failure|fetch object failed|download(?:ing)? (?:the )?(?:image|file|media|multimodal|url|resource).*(?:fail|error|timeout|timed?\s*out)|(?:image|url|media).*(?:download|fetch).*(?:fail|error|timeout|timed?\s*out)|(?:image|media).*timed?\s*out.*download|(?:下载|拉取|获取)(?:图片|媒体|多模态|文件|链接|url)(?:失败|超时)|(?:图片|媒体|多模态)(?:下载|拉取|获取)(?:失败|超时)/i;

// 当上游明确指出出错参数为 image 相关字段（如 param: "image_url"）时，
// 即使报错正文省略 URL 或媒体名词，也可安全识别为拉图失败。
const IMAGE_PARAM_DOWNLOAD_ERROR_PATTERN =
  /\b(?:error|timeout|timed?\s*out)\s+while\s+downloading\b|\b(?:download|fetch)(?:ing)?\b.*(?:fail|error|timeout|timed?\s*out)|(?:fail|error|unable|cannot|could not).*\b(?:download|fetch)\b/i;

const TRANSIENT_DOWNLOAD_FAILURE_PATTERN =
  /\b(408|429|500|502|503|504)\b|internal server error|bad gateway|service unavailable|gateway timeout|too many requests|timed?\s*out|timeout|超时|temporary|econnreset|connection reset|connection refused|socket/i;

const PERMANENT_DOWNLOAD_FAILURE_PATTERN =
  /\b(400|401|403|404|405|406|410|414|415|422|451)\b|not found|forbidden|unauthorized|access denied|permission denied|invalid(?:\s+image)?\s+url|malformed url|unsupported protocol|unsupported media type|无权访问|链接无效|地址无效/i;

// 明确表示请求参数 schema/枚举/类型校验失败的结构化错误码，不会由上游拉图等运行时动作触发。
const EXPLICIT_INVALID_PARAM_CODES = new Set([
  'invalid_value',
  'invalid_type',
  'missing_required_parameter',
  'unknown_parameter'
]);

const STRUCTURED_INVALID_PARAM_CODES = new Set([
  ...EXPLICIT_INVALID_PARAM_CODES,
  'invalid_parameter',
  'invalid_parameter_error',
  'invalid_request_error'
]);

const INVALID_REQUEST_CODES = new Set([
  'badrequest',
  'bad_request',
  'invalid_argument',
  ...STRUCTURED_INVALID_PARAM_CODES
]);

const UPSTREAM_UNAVAILABLE_CODES = new Set([
  'internal_error',
  'internal_server_error',
  'service_unavailable',
  'bad_gateway',
  'overloaded',
  'overloaded_error',
  'server_error',
  'temporarily_unavailable',
  'upstream_unavailable'
]);

const UPSTREAM_UNAVAILABLE_TYPES = new Set([
  'server_error',
  'service_unavailable',
  'overloaded_error'
]);

const UPSTREAM_UNAVAILABLE_PATTERN =
  /<!doctype html|<html\b|bad gateway|service unavailable|internal server error|temporarily unavailable|overloaded|no healthy upstream|无健康节点/i;

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

const readHeaderValue = (headers: unknown, name: string): string | undefined => {
  if (!headers || typeof headers !== 'object') return undefined;
  if ('get' in headers && typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get: (key: string) => string | null }).get(name);
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === target && typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
};

const RETRY_DIRECTIVE_HEADERS = ['x-should-retry', 'retry-after-ms', 'retry-after'] as const;

/** 仅按白名单提取与退避决策相关的响应头，避免把上游 Set-Cookie 等无关或敏感头带入异常链与日志。 */
export const pickModelRetryHeaders = (headers: unknown): Record<string, string> | undefined => {
  if (!headers) return undefined;
  const picked: Record<string, string> = {};
  for (const name of RETRY_DIRECTIVE_HEADERS) {
    const value = readHeaderValue(headers, name);
    if (value !== undefined) {
      picked[name] = value;
    }
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
};

/**
 * 解析上游响应头中的重试指令（`x-should-retry`、`retry-after-ms`、`Retry-After`）。
 * 上游的等待时间原样传给请求与队列，各自按自己的预算判断何时重试。
 */
export const getModelRetryDirective = (
  error: unknown
): { allowsRequestRetry: boolean; retryAfterMs?: number } => {
  const original = recordOf(error);
  const headers = original.headers ?? recordOf(original.response).headers;
  if (!headers) {
    return { allowsRequestRetry: true };
  }

  const shouldRetryHeader = readHeaderValue(headers, 'x-should-retry')?.toLowerCase();

  let retryAfterMs: number | undefined;
  const retryAfterMsHeader = readHeaderValue(headers, 'retry-after-ms');
  if (retryAfterMsHeader !== undefined) {
    const parsed = Number(retryAfterMsHeader);
    if (Number.isFinite(parsed) && parsed >= 0) {
      retryAfterMs = parsed;
    }
  }

  if (retryAfterMs === undefined) {
    retryAfterMs = parseRetryAfterMs(readHeaderValue(headers, 'retry-after'));
  }

  // x-should-retry: false 仅阻止单次请求内继续重试；若同时携带 Retry-After 仍保留退避时长供训练队列接续。
  return { allowsRequestRetry: shouldRetryHeader !== 'false', retryAfterMs };
};

const readHttpStatus = (value: unknown): number | undefined =>
  isHttpStatus(value) ? value : undefined;

const readStringField = (value: unknown): string | undefined => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
};

const stripLeadingStatusPrefix = (message: string, status?: number): string => {
  if (status === undefined) return message;
  const prefix = `${status} `;
  return message.startsWith(prefix) ? message.slice(prefix.length) : message;
};

const extractErrorSignals = (error: unknown): ExtractedErrorSignals => {
  const original = recordOf(error);
  const response = recordOf(original.response);
  const body = recordOf(response.data);
  const bodyError = recordOf(body.error);
  const nestedError = recordOf(original.error);

  const status = readHttpStatus(original.status) ?? readHttpStatus(response.status);
  const name = typeof original.name === 'string' ? original.name : undefined;

  const upstreamCode =
    readStringField(nestedError.code) ??
    readStringField(bodyError.code) ??
    readStringField(original.code) ??
    readStringField(body.code);

  const upstreamType =
    readStringField(nestedError.type) ??
    readStringField(bodyError.type) ??
    readStringField(original.type) ??
    readStringField(body.type);

  const param =
    readStringField(nestedError.param) ??
    readStringField(bodyError.param) ??
    readStringField(original.param) ??
    readStringField(body.param);

  const rawMessage =
    typeof error === 'string'
      ? error
      : typeof original.message === 'string'
        ? original.message
        : '';

  const extractedMessage = getErrorMessage(error, rawMessage);
  const strippedMessage = stripLeadingStatusPrefix(extractedMessage, status);

  const codes = new Set<string>();
  const types = new Set<string>();
  const names = new Set<string>();
  const causeMessages: string[] = [];

  const addCode = (value: unknown) => {
    const str = readStringField(value);
    if (str) codes.add(str);
  };
  const addType = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) {
      types.add(value.trim().toLowerCase());
    }
  };

  addCode(original.code);
  addCode(nestedError.code);
  addCode(bodyError.code);
  addCode(body.code);
  addType(original.type);
  addType(nestedError.type);
  addType(bodyError.type);
  addType(body.type);
  if (name) names.add(name);

  // 沿 cause 链向上采集底层网络/安全拦截信息（如 OpenAI SDK 包装的 safeLegacyFetch 异常）。
  const visited = new WeakSet<object>();
  let current: unknown = original.cause;
  let depth = 0;
  while (typeof current === 'object' && current !== null && depth < 5 && !visited.has(current)) {
    visited.add(current);
    const causeRecord = recordOf(current);
    addCode(causeRecord.code);
    addType(causeRecord.type);
    if (typeof causeRecord.name === 'string' && causeRecord.name) {
      names.add(causeRecord.name);
    }
    if (typeof causeRecord.message === 'string' && causeRecord.message.trim()) {
      causeMessages.push(causeRecord.message.trim());
    }
    current = causeRecord.cause;
    depth++;
  }

  const payloadParts = [strippedMessage, ...causeMessages].filter(Boolean);
  const combinedParts = [strippedMessage, rawMessage, ...causeMessages].filter(Boolean);

  return {
    status,
    name,
    upstreamCode,
    upstreamType,
    param,
    rawMessage,
    payloadText: payloadParts.join('\n'),
    combinedText: combinedParts.join('\n'),
    codes,
    types,
    names
  };
};

const normalizeCodeKey = (code: string): string =>
  code
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();

const intersects = (values: Set<string>, targets: Set<string>): boolean => {
  for (const value of values) {
    if (targets.has(value)) return true;
  }
  return false;
};

const matchesCodeOrSuffix = (values: Set<string>, targets: Set<string>): boolean => {
  for (const value of values) {
    if (targets.has(value)) return true;
    const dotIndex = value.lastIndexOf('.');
    if (dotIndex !== -1 && targets.has(value.slice(dotIndex + 1))) {
      return true;
    }
  }
  return false;
};

const isAbortSignals = (signals: ExtractedErrorSignals): boolean =>
  signals.names.has('AbortError') ||
  signals.codes.has('ERR_CANCELED') ||
  signals.codes.has('ABORT_ERR') ||
  signals.rawMessage === 'Request was aborted.';

const timeoutClassification = {
  category: 'timeout',
  retryable: true,
  errorCode: ModelErrEnum.requestTimeout
} as const;
const unavailableClassification = {
  category: 'upstreamUnavailable',
  retryable: true,
  errorCode: ModelErrEnum.serviceUnavailable
} as const;
const invalidRequestClassification = {
  category: 'invalidRequest',
  retryable: false,
  errorCode: ModelErrEnum.invalidRequest
} as const;

/**
 * 对模型调用（LLM / Embedding）的上游异常进行统一分类，区分确定性失败与可重试瞬时故障，
 * 并映射稳定的 `ModelErrEnum` 机器码，避免上游固定报错被当成系统未知故障。
 */
export const classifyModelUpstreamError = (
  error: unknown,
  options?: { signal?: AbortSignal }
): ModelUpstreamErrorClassification => {
  if (isModelRequestError(error)) {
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

  if (options?.signal?.aborted || error instanceof OpenAI.APIUserAbortError) {
    return {
      category: 'aborted',
      retryable: false
    };
  }

  if (isModelConfigError(error)) {
    return {
      category: 'modelConfig',
      retryable: false,
      errorCode: error.message as ModelErrEnum
    };
  }

  const signals = extractErrorSignals(error);
  if (isAbortSignals(signals)) {
    return {
      category: 'aborted',
      retryable: false
    };
  }

  const codeKeys = new Set(
    Array.from(signals.codes).flatMap((code) => [code.toLowerCase(), normalizeCodeKey(code)])
  );
  const classified = (
    result: Pick<ModelUpstreamErrorClassification, 'category' | 'retryable' | 'errorCode'>
  ) => ({
    ...result,
    upstreamStatus: signals.status,
    upstreamCode: signals.upstreamCode,
    upstreamType: signals.upstreamType
  });

  if (signals.combinedText.includes(PRIVATE_URL_TEXT)) {
    return classified({
      category: 'privateUrl',
      retryable: false,
      errorCode: ModelErrEnum.privateEndpointBlocked
    });
  }

  if (
    normalizeRelayNoChannelError(error) === ModelErrEnum.noAvailableChannel ||
    intersects(codeKeys, NO_AVAILABLE_CHANNEL_CODES) ||
    intersects(signals.types, NO_AVAILABLE_CHANNEL_CODES) ||
    (signals.status === 404 &&
      /no available channel|无可用渠道|channel not found|channel_not_found/i.test(
        signals.combinedText
      ))
  ) {
    return classified({
      category: 'noAvailableChannel',
      retryable: false,
      errorCode: ModelErrEnum.noAvailableChannel
    });
  }

  // 5xx 服务端异常优先按网关/超时归类，避免响应体内部报错文本（如数据库鉴权失败）被误判为客户端配置错误。
  if (signals.status !== undefined && signals.status >= 500 && signals.status < 600) {
    if (
      signals.status === 504 ||
      /\b(gateway\s+time-?out|request\s+timed?\s*out)\b/i.test(signals.payloadText)
    ) {
      return classified(timeoutClassification);
    }

    return classified(unavailableClassification);
  }

  // 参数校验状态（400/422）或无失败 HTTP 状态码的 2xx 错误体中声明参数错误类型，以及明确参数校验码时，
  // 提前识别参数校验上下文，避免后续超时/拉图/限流/鉴权等宽泛正文正则把回显的参数值误判为运行时故障，
  // 同时保留 HTTP 429/403 携带通用 invalid_request_error 时的欠费正文识别。
  const isParamValidationStatus =
    signals.status === undefined ||
    (signals.status >= 200 && signals.status < 300) ||
    signals.status === 400 ||
    signals.status === 422;
  const isExplicitInvalidParamError = intersects(codeKeys, EXPLICIT_INVALID_PARAM_CODES);
  const isStructuredInvalidRequest =
    isExplicitInvalidParamError ||
    (isParamValidationStatus &&
      (signals.types.has('invalid_request_error') ||
        intersects(codeKeys, STRUCTURED_INVALID_PARAM_CODES)));
  const isParamValidationMessage =
    isStructuredInvalidRequest &&
    /\b(?:unsupported|invalid)\s+(?:value|type|parameter|argument)\b|\bmissing\s+required\s+parameter\b|\bunknown\s+parameter\b|\bunrecognized\s+request\s+argument\b|\badditional\s+properties\s+are\s+not\s+allowed\b/i.test(
      signals.payloadText
    );

  if (
    error instanceof OpenAI.APIConnectionTimeoutError ||
    signals.status === 408 ||
    signals.names.has('TimeoutError') ||
    intersects(signals.codes, TIMEOUT_CODES) ||
    intersects(codeKeys, TIMEOUT_ERROR_CODES) ||
    intersects(signals.types, TIMEOUT_ERROR_CODES) ||
    (!isExplicitInvalidParamError &&
      !isParamValidationMessage &&
      (signals.rawMessage === 'Request timed out.' ||
        ((signals.status === undefined || signals.status >= 500) &&
          /\b(request\s+timed?\s*out|gateway\s+time-?out|connect\s+timeout|headers\s+timeout|body\s+timeout|deadline\s+exceeded)\b/i.test(
            signals.payloadText
          ))))
  ) {
    return classified(timeoutClassification);
  }

  // 上游拉取多模态内容/图片失败常以 HTTP 400 返回，且正文可能内嵌被拉取站点的 401/403/429/500 状态码，
  // 必须先于通用鉴权/限流规则识别，避免把图片地址不可访问误判为模型 API Key 错误。
  // 若已明确属于参数校验码或参数校验提示（如 Unsupported value: '...' for 'encoding_format'），
  // 则跳过拉图正文匹配，避免回显的参数值误触发拉图重试。
  const isImageParam = signals.param !== undefined && /image/i.test(signals.param);
  if (
    !isExplicitInvalidParamError &&
    !isParamValidationMessage &&
    (intersects(codeKeys, IMAGE_DOWNLOAD_FAILED_CODES) ||
      IMAGE_DOWNLOAD_ERROR_PATTERN.test(signals.payloadText) ||
      (isImageParam && IMAGE_PARAM_DOWNLOAD_ERROR_PATTERN.test(signals.payloadText)))
  ) {
    // 剥离图片 URL 中的路径/参数数字（如 /500/、?w=404）与上游 Request ID，
    // 避免无关数字片段干扰真实拉图失败状态码的判断。
    const downloadDetailText = signals.payloadText
      .replace(/https?:\/\/[^\s'"<>]+/gi, ' ')
      .replace(/\brequest[_\s-]?id\s*[:=]\s*[\w-]+/gi, ' ');
    const isTransientDownloadFailure = TRANSIENT_DOWNLOAD_FAILURE_PATTERN.test(downloadDetailText);
    const isPermanentDownloadFailure =
      !isTransientDownloadFailure &&
      (PERMANENT_DOWNLOAD_FAILURE_PATTERN.test(downloadDetailText) ||
        (signals.status === 400 && /fetch object failed/i.test(downloadDetailText)));
    const retryable = !isPermanentDownloadFailure;

    return classified({
      category: 'imageDownloadFailed',
      retryable,
      errorCode: ModelErrEnum.imageDownloadFailed
    });
  }

  // 上游额度/余额不足可能随 HTTP 402/403/429 返回，需先于限流与权限不足识别为不可重试。
  if (
    signals.status === 402 ||
    intersects(codeKeys, QUOTA_CODES) ||
    intersects(signals.types, QUOTA_CODES) ||
    (!isStructuredInvalidRequest &&
      /insufficient[_\s-]?quota|insufficient[_\s-]?balance|out of quota|credit balance is too low|exceeded your current quota|billing[_\s-]?(not[_\s-]?active|hard[_\s-]?limit)|account.*(overdue|arrears|suspended|frozen)|余额不足|额度不足|欠费|配额已用尽/i.test(
        signals.payloadText
      ))
  ) {
    return classified({
      category: 'quotaExceeded',
      retryable: false,
      errorCode: ModelErrEnum.upstreamQuotaExceeded
    });
  }

  if (
    signals.status === 429 ||
    intersects(codeKeys, RATE_LIMIT_CODES) ||
    intersects(signals.types, RATE_LIMIT_CODES) ||
    (!isStructuredInvalidRequest &&
      /rate[_\s-]?limit|too many requests|(?:requests?|tokens?)\s+per\s+(?:min|sec|minute|second)|\btpm\b|\brpm\b|exceeded.*request limit|速率限制|请求过于频繁|触发限流/i.test(
        signals.payloadText
      ))
  ) {
    return classified({
      category: 'rateLimited',
      retryable: true,
      errorCode: ModelErrEnum.rateLimited
    });
  }

  if (
    signals.status === 401 ||
    intersects(codeKeys, AUTH_CODES) ||
    intersects(signals.types, AUTH_CODES) ||
    (!isStructuredInvalidRequest &&
      /incorrect api key|invalid api[_\s-]?key|invalid authentication|authentication failed|unauthorized|invalid[_\s-]?token|api[_\s-]?key.*(invalid|expired|missing)|鉴权失败|密钥无效/i.test(
        signals.payloadText
      ))
  ) {
    return classified({
      category: 'authFailed',
      retryable: false,
      errorCode: ModelErrEnum.authFailed
    });
  }

  if (
    signals.status === 451 ||
    intersects(codeKeys, CONTENT_BLOCK_CODES) ||
    intersects(signals.types, CONTENT_BLOCK_TYPES) ||
    /content[_\s-]?filter|content[_\s-]?management[_\s-]?policy|data[_\s-]?inspection[_\s-]?failed|inappropriate content|image_url\.url field is unsafe|violates?.*(safety|usage|content)\s+polic|sensitive content|safety\s+(check|system|policy)|内容安全|敏感内容|违规内容|审核未通过/i.test(
      signals.payloadText
    )
  ) {
    return classified({
      category: 'contentModeration',
      retryable: false,
      errorCode: ModelErrEnum.contentBlocked
    });
  }

  // 信号优先级（从权威结构化信号到正文推断）：
  // 1) 结构化超长（413 / INPUT_TOO_LONG_CODES）
  // 2) 结构化图片错误码（INVALID_IMAGE_CODES，含点分末段）
  // 3) 结构化服务端瞬时故障（409 / UPSTREAM_UNAVAILABLE_CODES / UPSTREAM_UNAVAILABLE_TYPES）
  // 4) 明确上下文/token 总量超限正文（EXPLICIT_INPUT_TOO_LONG_PATTERN）
  // 5) 图片/音视频正文推断（INVALID_IMAGE_PATTERN / IMAGE_PATCH_LIMIT_PATTERNS / invalidMedia）
  // 6) 通用长度/体积超限正文（GENERIC_INPUT_TOO_LONG_PATTERN，如“超过最大限制”）
  if (
    signals.status === 413 ||
    intersects(codeKeys, INPUT_TOO_LONG_CODES) ||
    intersects(signals.types, INPUT_TOO_LONG_CODES)
  ) {
    return classified({
      category: 'inputTooLong',
      retryable: false,
      errorCode: ModelErrEnum.inputTooLong
    });
  }

  if (
    matchesCodeOrSuffix(codeKeys, INVALID_IMAGE_CODES) ||
    matchesCodeOrSuffix(signals.types, INVALID_IMAGE_CODES)
  ) {
    return classified({
      category: 'invalidImage',
      retryable: false,
      errorCode: ModelErrEnum.invalidImage
    });
  }

  // 明确的结构化服务端瞬时故障码/类型即使被代理包装为 HTTP 400，也优先于正文推断与通用 4xx 识别，
  // 避免可恢复的上游波动因正文提及图片/patch/缩放或长度词根被误判为确定性失败而跳过重试。
  if (
    signals.status === 409 ||
    intersects(codeKeys, UPSTREAM_UNAVAILABLE_CODES) ||
    intersects(signals.types, UPSTREAM_UNAVAILABLE_TYPES)
  ) {
    return classified(unavailableClassification);
  }

  if (EXPLICIT_INPUT_TOO_LONG_PATTERN.test(signals.payloadText)) {
    return classified({
      category: 'inputTooLong',
      retryable: false,
      errorCode: ModelErrEnum.inputTooLong
    });
  }

  // 在通用长度/超限正文匹配之前识别明确的图片尺寸、格式、像素与 patch 限制，
  // 避免“图片尺寸超过最大限制”或图片 patch 超限等报错被通用超限规则抢先归类为 inputTooLong 或落入 invalidRequest。
  if (
    INVALID_IMAGE_PATTERN.test(signals.payloadText) ||
    IMAGE_PATCH_LIMIT_PATTERNS.some((pattern) => pattern.test(signals.payloadText))
  ) {
    return classified({
      category: 'invalidImage',
      retryable: false,
      errorCode: ModelErrEnum.invalidImage
    });
  }

  // 识别音视频文件损坏、编码/格式不支持或无法解码等确定性多模态输入错误，
  // 避免透出上游原始英文报错或被当作可重试异常反复消费；
  // 对通用 `media` 词根限定需带 file/format/data/stream/codec，避免误匹配 HTTP 415 Unsupported Media Type。
  if (
    /invalid (?:audio|video)(?: file| format| data| stream| codec| input)?|invalid media (?:file|format|data|stream|codec)|unsupported (?:audio|video)(?: file| format| codec| type)?|unsupported media (?:file|format|codec|stream)|corrupt(?:ed)? (?:audio|video|media (?:file|data|stream))|(?:cannot|failed to|unable to) (?:decode|parse|process|read) (?:the )?(?:audio|video|media (?:file|data|stream))|(?:audio|video) (?:file )?(?:is )?(?:corrupt(?:ed)?|damaged|invalid|malformed|unreadable|unsupported)|media file (?:is )?(?:corrupt(?:ed)?|damaged|invalid|malformed|unreadable|unsupported)|(?:audio|video) (?:format|codec|duration|length|size|resolution) (?:is )?(?:invalid|unsupported|not supported|exceed|too long|too large)|does not support (?:audio|video)|(?:input_audio|video_url).*not support|不支持(?:音频|视频)|(?:音频|视频)(?:文件)?(?:无效|损坏|格式不支持|无法解码|无法解析)/i.test(
      signals.payloadText
    )
  ) {
    return classified({
      category: 'invalidMedia',
      retryable: false,
      errorCode: ModelErrEnum.invalidMedia
    });
  }

  if (GENERIC_INPUT_TOO_LONG_PATTERN.test(signals.payloadText)) {
    return classified({
      category: 'inputTooLong',
      retryable: false,
      errorCode: ModelErrEnum.inputTooLong
    });
  }

  if (
    signals.status === 403 ||
    intersects(codeKeys, PERMISSION_CODES) ||
    intersects(signals.types, PERMISSION_CODES)
  ) {
    return classified({
      category: 'permissionDenied',
      retryable: false,
      errorCode: ModelErrEnum.permissionDenied
    });
  }

  if (
    signals.status === 404 ||
    intersects(codeKeys, MODEL_NOT_FOUND_CODES) ||
    intersects(signals.types, MODEL_NOT_FOUND_CODES) ||
    (!isStructuredInvalidRequest &&
      /model.*(not found|does not exist|not exist)|no such model|unknown model|模型不存在/i.test(
        signals.payloadText
      ))
  ) {
    return classified({
      category: 'modelNotFound',
      retryable: false,
      errorCode: ModelErrEnum.modelNotFound
    });
  }

  // 明确的结构化参数错误先于宽泛正文匹配，避免参数值本身包含 `overloaded` 等字样时被误判为服务不可用。
  if (signals.types.has('invalid_request_error') || intersects(codeKeys, INVALID_REQUEST_CODES)) {
    return classified(invalidRequestClassification);
  }

  if (UPSTREAM_UNAVAILABLE_PATTERN.test(signals.payloadText)) {
    return classified(unavailableClassification);
  }

  if (signals.status !== undefined && signals.status >= 400 && signals.status < 500) {
    return classified(invalidRequestClassification);
  }

  if (signals.types.has('aiproxy_error') || signals.types.has('upstream_error')) {
    return classified(unavailableClassification);
  }

  if (
    error instanceof OpenAI.APIConnectionError ||
    signals.names.has('APIConnectionError') ||
    intersects(signals.codes, NETWORK_CODES) ||
    /^(connection error\.?|fetch failed)$/i.test(signals.rawMessage.trim()) ||
    /socket hang up|dial tcp|econnreset|econnrefused|enotfound|epipe|tls handshake/i.test(
      signals.combinedText
    )
  ) {
    return classified({
      category: 'networkError',
      retryable: true,
      errorCode: ModelErrEnum.networkError
    });
  }

  if (
    (error instanceof SyntaxError || signals.names.has('SyntaxError')) &&
    /json|unexpected (end|token)/i.test(signals.rawMessage)
  ) {
    return classified({
      category: 'invalidResponse',
      retryable: true,
      errorCode: ModelErrEnum.invalidResponse
    });
  }

  return classified({ category: 'unknown', retryable: true });
};
