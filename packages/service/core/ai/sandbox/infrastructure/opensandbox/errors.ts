import {
  SandboxApiException,
  SandboxReadyTimeoutException,
  SandboxUnhealthyException
} from '@alibaba-group/opensandbox';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { safeGetAgentSandboxSecrets } from '../../config';
import { sanitizeSandboxError } from '../../utils';
import type { ContentReplaceResult } from './type';

/** OpenSandbox 控制面与数据面内部异常基类，保留错误码与底层 cause 供上层分类处理。 */
class SandboxException extends Error {
  readonly code: string;

  constructor(
    message: string,
    options?: {
      code?: string;
      cause?: unknown;
    }
  ) {
    super(message, { cause: options?.cause });
    this.code = options?.code ?? 'INTERNAL_UNKNOWN_ERROR';
    this.name = 'SandboxException';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** OpenSandbox 控制面或数据面连接异常。 */
export class ConnectionError extends SandboxException {
  readonly endpoint?: string;

  constructor(
    message: string,
    options?: {
      endpoint?: string;
      cause?: unknown;
    }
  ) {
    super(message, { code: 'CONNECTION_ERROR', cause: options?.cause });
    this.endpoint = options?.endpoint;
    this.name = 'ConnectionError';
  }
}

/** 远端沙盒实例不存在异常（404 / 已销毁），供运行态自愈与幂等清理识别。 */
export class SandboxNotFoundError extends SandboxException {
  constructor(
    message: string,
    options?: {
      cause?: unknown;
    }
  ) {
    super(message, { code: 'SANDBOX_NOT_FOUND', cause: options?.cause });
    this.name = 'SandboxNotFoundError';
  }
}

/** 远端沙盒状态不符合操作前提（如非 Running 或工作区挂载不健康），供运行态触发重建收敛。 */
export class SandboxStateError extends SandboxException {
  readonly currentState: string;
  readonly requiredState?: string;

  constructor(
    message: string,
    state: {
      currentState: string;
      requiredState?: string;
      cause?: unknown;
    }
  ) {
    super(
      `Invalid sandbox state: ${message} (current: ${state.currentState}${state.requiredState ? `, required: ${state.requiredState}` : ''})`,
      { code: 'INVALID_STATE', cause: state.cause }
    );
    this.currentState = state.currentState;
    this.requiredState = state.requiredState;
    this.name = 'SandboxStateError';
  }
}

/** 沙盒内命令流执行异常，附带原始命令与底层错误原因。 */
export class CommandExecutionError extends SandboxException {
  readonly command: string;
  /** 是否已收到 SSE 首包（已启动命令被所有可恢复判定排除，绝不重放）。 */
  readonly started: boolean;

  constructor(
    message: string,
    options: {
      command: string;
      started?: boolean;
      cause?: Error;
    }
  ) {
    super(message, { code: 'COMMAND_FAILED', cause: options.cause });
    this.command = options.command;
    this.started = options.started ?? false;
    this.name = 'CommandExecutionError';
  }
}

const MAX_ERROR_CAUSE_DEPTH = 8;

const isJsonPayloadText = (value: string): boolean => {
  const first = value[0];
  if (first !== '{' && first !== '[') return false;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
};

const extractSafeEnvelopeMessage = (rawBody: unknown): string | undefined => {
  let payload: unknown = rawBody;
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!isPlainRecord(payload)) return undefined;
  const directMessage = typeof payload.message === 'string' ? payload.message.trim() : '';
  if (directMessage && !isJsonPayloadText(directMessage)) return directMessage;
  if (isPlainRecord(payload.error)) {
    const nestedMessage =
      typeof payload.error.message === 'string' ? payload.error.message.trim() : '';
    if (nestedMessage && !isJsonPayloadText(nestedMessage)) return nestedMessage;
  }
  return undefined;
};

const sanitizeReason = (
  error: unknown,
  fallback: string,
  secrets: ReadonlyArray<string | undefined> = safeGetAgentSandboxSecrets()
): string => sanitizeSandboxError({ error, secrets, fallback });

/**
 * 将 `SandboxApiException` 格式化为脱敏摘要：
 * 存在 `rawBody` 时仅采信明确错误信封字段（`message` / `error.message`），
 * 并统一经 `sanitizeSandboxError` 掩码凭据与内网信息，防止原始响应体或凭据渗入日志、事件表与工具输出。
 */
export const formatSafeSandboxApiException = (
  ex: SandboxApiException,
  secrets?: ReadonlyArray<string | undefined>
): string => {
  const tagParts: string[] = [];
  if (
    typeof ex.statusCode === 'number' &&
    Number.isInteger(ex.statusCode) &&
    ex.statusCode >= 100 &&
    ex.statusCode <= 599
  ) {
    tagParts.push(String(ex.statusCode));
  }
  const code = typeof ex.error?.code === 'string' ? ex.error.code.trim() : '';
  if (code) {
    tagParts.push(code);
  }
  let safeDetail = '';
  if (ex.rawBody !== undefined) {
    safeDetail = extractSafeEnvelopeMessage(ex.rawBody) ?? '';
  } else {
    const candidate =
      typeof ex.error?.message === 'string' && ex.error.message.trim()
        ? ex.error.message.trim()
        : typeof ex.message === 'string'
          ? ex.message.trim()
          : '';
    if (candidate && !isJsonPayloadText(candidate)) {
      safeDetail = candidate;
    }
  }
  const tag = tagParts.length > 0 ? `[${tagParts.join(' ')}]` : '';
  return sanitizeReason(
    tag && safeDetail ? `${tag} ${safeDetail}` : tag || safeDetail,
    'Sandbox API request failed',
    secrets
  );
};

/** 剥离 `CommandExecutionError` 包装并提取脱敏后的安全原因文本，避免原始命令、脚本、上游响应体或凭据渗入日志与工具输出。 */
export const getSafeReason = (error: unknown, fallback: string): string => {
  let source = error;
  for (let d = 0; d < MAX_ERROR_CAUSE_DEPTH && source instanceof CommandExecutionError; d += 1) {
    source = source.cause;
  }
  if (source instanceof SandboxOutcomeUnknownError) return source.reason;
  if (source instanceof SandboxApiException) return formatSafeSandboxApiException(source);
  const raw =
    source === undefined || source instanceof CommandExecutionError
      ? fallback
      : getErrText(source).trim() || fallback;
  return sanitizeReason(raw, fallback);
};

/** 非幂等沙盒操作遇未决瞬时超时/断连或部分批次已提交后的结果未知错误（禁止重放，并被可恢复判定排除）。 */
export class SandboxOutcomeUnknownError extends SandboxException {
  /** 剥离内部命令包装后的瞬时原因摘要，避免对外泄露内部脚本与凭据。 */
  readonly reason: string;
  /** 多批次按原文替换部分提交时的逐条结果快照，供上层向模型精确回报已生效与未知条目。 */
  readonly partialResults?: ContentReplaceResult[];

  constructor(
    message: string,
    options?: { reason?: string; cause?: unknown; partialResults?: ContentReplaceResult[] }
  ) {
    super(message, { code: 'OUTCOME_UNKNOWN', cause: options?.cause });
    const explicitReason = options?.reason?.trim();
    this.reason = explicitReason
      ? sanitizeReason(explicitReason, message)
      : getSafeReason(options?.cause, message);
    this.partialResults = options?.partialResults;
    this.name = 'SandboxOutcomeUnknownError';
  }
}

/** 将沙盒错误转为脱敏后的结构化诊断字段，剥离 `CommandExecutionError` 中的原始命令与脚本。 */
export function toSafeSandboxErrorLog(error: unknown): {
  code: string;
  stage?: 'pre_init' | 'post_init';
  reason: string;
} {
  const reason = getSafeReason(error, 'Command execution failed');
  if (error instanceof SandboxOutcomeUnknownError) {
    return {
      code: error.code,
      stage:
        error.cause instanceof CommandExecutionError && error.cause.started
          ? 'post_init'
          : 'pre_init',
      reason
    };
  }
  if (error instanceof CommandExecutionError) {
    return { code: error.code, stage: error.started ? 'post_init' : 'pre_init', reason };
  }
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code.trim()
      : '';
  return {
    code: code || (error instanceof Error && error.name ? error.name : 'UNKNOWN_ERROR'),
    reason
  };
}

// 覆盖底层网络断连及 OpenSandbox 1.3.0 SDK 定时中止（createTimedFetch / createRedirectSafeFetch）抛出的普通 Error。
const TRANSIENT_TRANSPORT_PATTERN =
  /ENOTCONN|Transport endpoint is not connected|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ETIMEDOUT|EPIPE|UND_ERR_|fetch failed|\[\w+\] Request timed out \(timeoutSeconds=|Redirect chain timed out \(overallTimeoutMs=/i;

const DISK_FULL_PATTERN = /\b(?:ENOSPC|EDQUOT)\b|no space left on device|disk quota exceeded/i;
const FSIZE_LIMIT_PATTERN = /\bSIGXFSZ\b|file size limit exceeded/i;

/** 沿 `cause` 链（含循环引用防护与最大深度限制）迭代错误对象节点。 */
export function* iterCauseChain(
  error: unknown,
  maxDepth = MAX_ERROR_CAUSE_DEPTH
): Generator<object> {
  let current: unknown = error;
  const visited = new Set<object>();
  for (let depth = 0; depth < maxDepth && current && typeof current === 'object'; depth += 1) {
    if (visited.has(current)) return;
    visited.add(current);
    yield current;
    current = 'cause' in current && current.cause !== current ? current.cause : undefined;
  }
}

/** 沿 `cause` 链（含循环引用防护）判断是否命中指定异常条件。 */
export function hasMatchingErrorInCauseChain({
  error,
  predicate,
  maxDepth = MAX_ERROR_CAUSE_DEPTH
}: {
  error: unknown;
  predicate: (err: unknown) => boolean;
  maxDepth?: number;
}): boolean {
  for (const current of iterCauseChain(error, maxDepth)) {
    if (predicate(current)) return true;
  }
  return false;
}

const SANDBOX_NOT_FOUND_ERROR_CODES = new Set([
  'SANDBOX_NOT_FOUND',
  'DOCKER::SANDBOX_NOT_FOUND',
  'KUBERNETES::SANDBOX_NOT_FOUND',
  'FSB::SANDBOX_NOT_FOUND'
]);

const isFileNotFoundException = (current: unknown): boolean => {
  if (current instanceof SandboxApiException) {
    return current.error?.code === 'FILE_NOT_FOUND';
  }
  return (
    typeof current === 'object' &&
    current !== null &&
    'code' in current &&
    (current.code === 'FILE_NOT_FOUND' || current.code === 'ENOENT')
  );
};

/**
 * 判断异常或其 `cause` 链是否表示沙盒持久卷空间已满（`ENOSPC` / `EDQUOT` / `No space left on device`）。
 */
export function isSandboxDiskFullError(error: unknown): boolean {
  for (const current of iterCauseChain(error)) {
    if (current instanceof SandboxApiException) {
      if (
        [current.error?.code, current.error?.message, current.rawBody, current.message].some(
          (part) => typeof part === 'string' && DISK_FULL_PATTERN.test(part)
        )
      ) {
        return true;
      }
      continue;
    }
    const code = 'code' in current && typeof current.code === 'string' ? current.code : '';
    const message =
      'message' in current && typeof current.message === 'string' ? current.message : '';
    if (DISK_FULL_PATTERN.test(code) || DISK_FULL_PATTERN.test(message)) {
      return true;
    }
  }
  return false;
}

/**
 * 判断沙盒命令非零退出是否由磁盘写满或 `RLIMIT_FSIZE`（`SIGXFSZ` / `153`）导致。
 *
 * 仅在 `exitCode` 非零时生效，避免 `grep`/`cat` 正常输出包含相关字样时误判。
 */
export function getSandboxCommandDiskFullReason(params: {
  exitCode: number | null;
  output: string;
}): 'diskFull' | 'fileSizeLimit' | undefined {
  if (params.exitCode === 0 || params.exitCode === null) {
    return undefined;
  }
  if (params.exitCode === 153 || FSIZE_LIMIT_PATTERN.test(params.output)) {
    return 'fileSizeLimit';
  }
  if (DISK_FULL_PATTERN.test(params.output)) {
    return 'diskFull';
  }
  return undefined;
}

/**
 * 判断异常是否表示沙盒内目标文件不存在（如 OpenSandbox `FILE_NOT_FOUND` 或 POSIX `ENOENT`），
 * 与整个沙盒容器不存在（404）区分开，避免把容器丢失误判为文件缺失。
 */
export function isSandboxFileNotFoundError(error: unknown): boolean {
  return hasMatchingErrorInCauseChain({
    error,
    predicate: isFileNotFoundException
  });
}

/**
 * 判断单个 `SandboxApiException` 是否明确表示远端容器已不存在（404）：
 * - 命中 OpenSandbox 容器缺失错误码（`DOCKER::SANDBOX_NOT_FOUND` / `KUBERNETES::SANDBOX_NOT_FOUND` / `FSB::SANDBOX_NOT_FOUND`）直接返回 `true`；
 * - 排除数据面文件缺失（`FILE_NOT_FOUND`）、Pod 启动分配 IP 期间的瞬时 404（`KUBERNETES::POD_IP_NOT_AVAILABLE`）、
 *   Starlette 路由级 404（`GENERAL::UNKNOWN_ERROR`）及其他非容器资源结构化错误码；
 * - 无结构化错误码的纯文本 404（如 OpenSandbox Ingress 网关返回的 `"OpenSandbox Ingress: sandbox not found"`）按容器不存在处理。
 */
export function isSandboxContainerNotFoundApiError(error: unknown): boolean {
  if (!(error instanceof SandboxApiException) || error.statusCode !== 404) {
    return false;
  }
  const code = error.error?.code;
  // 存在结构化错误码时只认容器缺失白名单，排除 FILE_NOT_FOUND、KUBERNETES::POD_IP_NOT_AVAILABLE、
  // OpenSandbox 1.3.0 Starlette 路由级 404（GENERAL::UNKNOWN_ERROR）及其他子资源 404。
  return code && code !== 'UNEXPECTED_RESPONSE' ? SANDBOX_NOT_FOUND_ERROR_CODES.has(code) : true;
}

export const isTransientTransportError = (current: object): boolean => {
  const name = 'name' in current && typeof current.name === 'string' ? current.name : '';
  const code = 'code' in current && typeof current.code === 'string' ? current.code : '';
  const message = 'message' in current ? String(current.message) : '';
  return (
    name === 'TimeoutError' ||
    TRANSIENT_TRANSPORT_PATTERN.test(code) ||
    TRANSIENT_TRANSPORT_PATTERN.test(message)
  );
};

const isConfirmedSandboxUnavailableNode = (current: unknown): boolean =>
  current instanceof SandboxNotFoundError ||
  current instanceof SandboxStateError ||
  isSandboxContainerNotFoundApiError(current);

const isTransientSandboxConnectNode = (current: unknown): boolean => {
  if (current instanceof SandboxReadyTimeoutException) {
    return true;
  }
  if (current instanceof SandboxApiException) {
    return (
      current.statusCode === 502 ||
      current.statusCode === 503 ||
      current.statusCode === 504 ||
      (current.statusCode === 404 && current.error?.code === 'KUBERNETES::POD_IP_NOT_AVAILABLE')
    );
  }
  return Boolean(current && typeof current === 'object' && isTransientTransportError(current));
};

const isNonRecoverableBoundaryNode = (current: unknown): boolean =>
  isFileNotFoundException(current) ||
  current instanceof SandboxOutcomeUnknownError ||
  (current instanceof CommandExecutionError && current.started);

/**
 * 判断异常或其 `cause` 链是否**明确证实**远端容器已销毁、非 Running 终态或工作区不健康（允许重建与非幂等重放的唯一真值边界）。
 */
export function isConfirmedSandboxUnavailableError(error: unknown): boolean {
  let matched = false;
  for (const current of iterCauseChain(error)) {
    if (isNonRecoverableBoundaryNode(current)) return false;
    if (isConfirmedSandboxUnavailableNode(current)) matched = true;
  }
  return matched;
}

/** 判断连接/探测异常是否属于结果未决的瞬时网关、传输或就绪超时错误（不含确认失效与非可恢复边界）。 */
export function isTransientSandboxConnectError(error: unknown): boolean {
  let hasTransient = false;
  for (const current of iterCauseChain(error)) {
    if (isNonRecoverableBoundaryNode(current) || isConfirmedSandboxUnavailableNode(current)) {
      return false;
    }
    if (isTransientSandboxConnectNode(current)) hasTransient = true;
  }
  return hasTransient;
}

/** 判断底层异常是否代表远端容器丢失或连接中断，适合触发慢路径自愈探测（等价于确认失效或瞬时传输异常）。 */
export function isRecoverableSandboxError(error: unknown): boolean {
  let matched = false;
  for (const current of iterCauseChain(error)) {
    if (isNonRecoverableBoundaryNode(current)) return false;
    if (isConfirmedSandboxUnavailableNode(current) || isTransientSandboxConnectNode(current)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * 判断异常是否属于「控制面请求已发出但未收到服务端明确终态」的未决传输异常：
 * - 仅针对 OpenSandbox 控制面 `ConnectionError`（如 `POST /sandboxes` 或 `DELETE` 遭遇底层连接重置、请求超时或网关 `502/503/504`）；
 * - 若服务端已返回确定性业务响应（如 `4xx/500`、K8s `KUBERNETES::POD_READY_TIMEOUT` 已回滚删除 CR）或已进入 `waitUntilReady` 轮询阶段（SDK 内部已拿到 `id` 并自动清理），则控制面状态确定，返回 `false`；
 * - 数据面（如 `/restore`、`/archive`、S3 流）异常不包装为控制面 `ConnectionError`，直接返回 `false` 允许立即回滚释放配额。
 */
export function isUncertainControlPlaneError(error: unknown): boolean {
  if (!(error instanceof ConnectionError)) {
    return false;
  }

  for (const current of iterCauseChain(error.cause)) {
    if (
      current instanceof SandboxReadyTimeoutException ||
      current instanceof SandboxUnhealthyException ||
      current instanceof SandboxStateError ||
      current instanceof SandboxNotFoundError
    ) {
      return false;
    }
    if (current instanceof SandboxApiException) {
      // K8s wait_for_sandbox_ready 超时返回 504 + KUBERNETES::POD_READY_TIMEOUT，服务端已回滚删除 workload CR，属于确定性失败。
      if (current.error?.code === 'KUBERNETES::POD_READY_TIMEOUT') {
        return false;
      }
      const status = current.statusCode;
      return status === undefined || status === 502 || status === 503 || status === 504;
    }

    if (isTransientTransportError(current)) {
      return true;
    }
  }

  return false;
}
