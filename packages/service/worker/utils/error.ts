import {
  isServerConfigError,
  isUserConfigError,
  ServerConfigError,
  UserConfigError,
  UserError
} from '@fastgpt/global/common/error/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  isReadFileFormatError,
  isReadFileLimitError,
  ReadFileFormatError,
  ReadFileLimitError
} from '../readFile/error';

const WORKER_NETWORK_ERROR_CODES = [
  'ENOTFOUND',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
  'ERR_NETWORK',
  'ERR_NAME_NOT_RESOLVED'
];

const WORKER_PLACEHOLDER_DOMAIN_PATTERN = /(?:^|[^a-zA-Z0-9-])example\.com(?=$|[^a-zA-Z0-9-])/i;
const WORKER_NETWORK_ERROR_PATTERN = new RegExp(
  `\\b(?:${WORKER_NETWORK_ERROR_CODES.join('|')})\\b`
);

type WorkerSerializedErrorKind =
  | 'Error'
  | 'UserError'
  | 'UserConfigError'
  | 'ServerConfigError'
  | 'ReadFileFormatError'
  | 'ReadFileLimitError';

/**
 * 跨 `worker_threads` 结构化克隆透传的可序列化错误元数据。
 * 仅保留纯原始字符串字段，避免不可克隆对象导致 `postMessage` 抛错。
 * 仅对明确分类的业务/格式/预算错误与携带 `code`/`cause.code` 的 `Error` 生成元数据，
 * 解析实现抛出的普通意外异常不附带分类元数据，在主线程保持未分类服务端异常语义。
 */
export type WorkerErrorMeta = {
  kind: WorkerSerializedErrorKind;
  message: string;
  displayMessage?: string;
  stack?: string;
  code?: string;
  causeCode?: string;
};

type WorkerErrorIdentity =
  | { kind: 'error'; message: string; stack?: string }
  | { kind: 'string'; value: string };

/**
 * 主线程回调（`loadFile`）失败时的原始错误快照。
 * 仅在旧协议（终态未显式返回 `expectedTaskError`）且能关联到同一次回调错误时用于兼容兜底。
 */
export type WorkerCallbackErrorSnapshot = {
  expectedTaskError: boolean;
  errorMeta?: WorkerErrorMeta;
  identity?: WorkerErrorIdentity;
};

const isWorkerSerializedErrorKind = (value: unknown): value is WorkerSerializedErrorKind =>
  value === 'Error' ||
  value === 'UserError' ||
  value === 'UserConfigError' ||
  value === 'ServerConfigError' ||
  value === 'ReadFileFormatError' ||
  value === 'ReadFileLimitError';

const readErrorCode = (value: unknown): string | undefined => {
  if (typeof value !== 'object' || value === null || !('code' in value)) {
    return undefined;
  }
  return typeof value.code === 'string' && value.code.length > 0 ? value.code : undefined;
};

const parseWorkerErrorMeta = (value: unknown): WorkerErrorMeta | undefined => {
  if (!isPlainRecord(value)) return undefined;
  const kind = 'kind' in value ? value.kind : undefined;
  const message = 'message' in value ? value.message : undefined;
  const displayMessage = 'displayMessage' in value ? value.displayMessage : undefined;
  const stack = 'stack' in value ? value.stack : undefined;
  const code = 'code' in value ? value.code : undefined;
  const causeCode = 'causeCode' in value ? value.causeCode : undefined;

  if (!isWorkerSerializedErrorKind(kind) || typeof message !== 'string') {
    return undefined;
  }
  if (displayMessage !== undefined && typeof displayMessage !== 'string') {
    return undefined;
  }
  if (stack !== undefined && typeof stack !== 'string') {
    return undefined;
  }
  if (code !== undefined && typeof code !== 'string') {
    return undefined;
  }
  if (causeCode !== undefined && typeof causeCode !== 'string') {
    return undefined;
  }
  if (kind === 'Error' && code === undefined && causeCode === undefined) {
    return undefined;
  }

  return {
    kind,
    message,
    ...(displayMessage !== undefined ? { displayMessage } : {}),
    ...(stack !== undefined ? { stack } : {}),
    ...(code !== undefined ? { code } : {}),
    ...(causeCode !== undefined ? { causeCode } : {})
  };
};

const isSameWorkerCallbackError = (
  candidate: unknown,
  snapshot: WorkerCallbackErrorSnapshot
): boolean => {
  const { identity } = snapshot;
  if (!identity) return false;
  if (identity.kind === 'string') {
    return candidate === identity.value;
  }
  if (!(candidate instanceof Error) || candidate.message !== identity.message) {
    return false;
  }
  return identity.stack !== undefined
    ? candidate.stack === identity.stack
    : candidate.stack === undefined;
};

const cloneStandardErrorWithCode = (
  source: Error,
  options: { message?: string; cause?: unknown; code?: string; stack?: string }
): Error => {
  const message = options.message ?? source.message;
  const errorOptions = options.cause !== undefined ? { cause: options.cause } : undefined;
  const cloned =
    source instanceof TypeError
      ? new TypeError(message, errorOptions)
      : source instanceof RangeError
        ? new RangeError(message, errorOptions)
        : new Error(message, errorOptions);
  if (source.name && cloned.name !== source.name) {
    cloned.name = source.name;
  }
  if (options.code !== undefined) {
    Object.assign(cloned, { code: options.code });
  }
  if (options.stack !== undefined) {
    cloned.stack = options.stack;
  }
  return cloned;
};

/**
 * 校验 Worker 任务执行错误是否属于预期的网络/DNS 故障、文件格式/预算拒绝或用户业务异常。
 *
 * 必须在**跨线程 `postMessage` 之前**（原始错误对象的 `instanceof`、`name`、`code` 与 `cause` 均有效时）调用，
 * 不要对结构化克隆后的对象调用：Node.js 结构化克隆会把自定义 Error 子类压平成普通 `Error`，
 * 也会丢失附加在 `Error` 上的自定义 `code` 字段。
 *
 * 判定优先级：
 * 1. 先检查原始消息与 `cause` 中的配置占位符（`example.com`），命中则保留 `error`；
 * 2. `ServerConfigError` 继承自 `UserError`，必须显式保留为服务端故障（`false`）；
 * 3. `ReadFileFormatError` / `ReadFileLimitError` / `UserError` / `UserConfigError` 归类为预期任务错误（`true`）；
 * 4. 其余按结构化错误码优先、有限文案兜底识别网络/DNS 故障及旧版文件超限错误。
 */
export const isExpectedWorkerTaskError = (error: unknown): boolean => {
  try {
    /** 只读取分类所需的原始字段，避免展示文案或 URL 脱敏改变错误含义。 */
    const getErrorDetails = (value: unknown) => {
      const isObject = typeof value === 'object' && value !== null;
      return {
        code: isObject && 'code' in value && typeof value.code === 'string' ? value.code : '',
        name: isObject && 'name' in value && typeof value.name === 'string' ? value.name : '',
        message:
          typeof value === 'string'
            ? value
            : isObject && 'message' in value && typeof value.message === 'string'
              ? value.message
              : '',
        cause: isObject && 'cause' in value ? value.cause : undefined
      };
    };
    const current = getErrorDetails(error);
    const cause = getErrorDetails(current.cause);
    const messages = [current.message, cause.message];

    // 占位符检查必须覆盖参与分类的 cause，否则 cause 里的占位域名会被误降级
    if (messages.some((message) => WORKER_PLACEHOLDER_DOMAIN_PATTERN.test(message))) {
      return false;
    }

    // ServerConfigError 继承自 UserError，必须先于 UserError 拦截，保留 error 级告警。
    if (isServerConfigError(error) || current.name === 'ServerConfigError') {
      return false;
    }

    if (
      isReadFileFormatError(error) ||
      isReadFileLimitError(error) ||
      error instanceof UserError ||
      isUserConfigError(error) ||
      current.name === 'UserError' ||
      current.name === 'UserConfigError'
    ) {
      return true;
    }

    // 错误码优先于文案：getaddrinfo 的 EAI_MEMORY 等基础设施故障不能因文本相似而降级。
    const codes = [current.code, cause.code].filter(Boolean);
    if (codes.length > 0) {
      return codes.some((code) => WORKER_NETWORK_ERROR_CODES.includes(code));
    }

    // 兼容只保留消息的旧错误；按完整错误码匹配，避免误认其他标识符中的片段。
    return messages.some(
      (message) =>
        WORKER_NETWORK_ERROR_PATTERN.test(message) || message.includes('maximum allowed size')
    );
  } catch {
    // 分类失败时保守地按未知异常处理（保持 error 级别）
    return false;
  }
};

/**
 * 在跨线程发送前提取已分类错误或携带 `code`/`cause.code` 的 `Error` 的可克隆元数据。
 *
 * 判定顺序：`ServerConfigError` > `ReadFileFormatError` > `ReadFileLimitError` > `UserConfigError` > `UserError` > 带 `code` 的 `Error`。
 * 仅信任带 brand 的真实 `ServerConfigError` / `ReadFileFormatError` / `ReadFileLimitError`，
 * 防止普通错误或伪造 `name` 冒充已确认分类。
 */
const extractWorkerErrorMeta = (error: unknown): WorkerErrorMeta | undefined => {
  try {
    if (typeof error !== 'object' || error === null) return undefined;

    const code = error instanceof Error ? readErrorCode(error) : undefined;
    const cause = 'cause' in error ? error.cause : undefined;
    const causeCode = cause instanceof Error ? readErrorCode(cause) : undefined;

    const kind: WorkerSerializedErrorKind | undefined = (() => {
      if (isServerConfigError(error)) return 'ServerConfigError';
      if (isReadFileFormatError(error)) return 'ReadFileFormatError';
      if (isReadFileLimitError(error)) return 'ReadFileLimitError';
      if (isUserConfigError(error)) return 'UserConfigError';
      if (
        error instanceof UserError ||
        ('name' in error && typeof error.name === 'string' && error.name === 'UserError')
      ) {
        return 'UserError';
      }
      if (error instanceof Error && (code !== undefined || causeCode !== undefined)) {
        return 'Error';
      }
      return undefined;
    })();
    if (!kind) return undefined;

    const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
    const displayMessage =
      'displayMessage' in error && typeof error.displayMessage === 'string'
        ? error.displayMessage
        : undefined;
    const stack = 'stack' in error && typeof error.stack === 'string' ? error.stack : undefined;

    return {
      kind,
      message,
      ...(displayMessage !== undefined ? { displayMessage } : {}),
      ...(stack !== undefined ? { stack } : {}),
      ...(code !== undefined ? { code } : {}),
      ...(causeCode !== undefined ? { causeCode } : {})
    };
  } catch {
    return undefined;
  }
};

/**
 * 在主线程回调失败处捕获原始错误的分类、元数据与指纹快照。
 */
export const createWorkerCallbackErrorSnapshot = (error: unknown): WorkerCallbackErrorSnapshot => {
  const expectedTaskError = isExpectedWorkerTaskError(error);
  const errorMeta = extractWorkerErrorMeta(error);
  const identity: WorkerErrorIdentity | undefined = (() => {
    try {
      if (error instanceof Error) {
        return {
          kind: 'error',
          message: error.message,
          ...(typeof error.stack === 'string' ? { stack: error.stack } : {})
        };
      }
      if (typeof error === 'string') {
        return { kind: 'string', value: error };
      }
      return undefined;
    } catch {
      return undefined;
    }
  })();

  return {
    expectedTaskError,
    ...(errorMeta ? { errorMeta } : {}),
    ...(identity ? { identity } : {})
  };
};

/**
 * 在 worker 入口回传 `type: 'error'` 前统一构造可跨线程透传的错误载荷。
 */
export const createWorkerTaskErrorPayload = (
  error: unknown,
  options?: { data?: unknown }
): {
  data: unknown;
  expectedTaskError: boolean;
  errorMeta?: WorkerErrorMeta;
} => {
  const expectedTaskError = isExpectedWorkerTaskError(error);
  const errorMeta = extractWorkerErrorMeta(error);

  return {
    data: options && 'data' in options ? options.data : error,
    expectedTaskError,
    ...(errorMeta ? { errorMeta } : {})
  };
};

/**
 * 在跨线程接收端根据 `errorMeta` 还原明确分类的错误实例，
 * 或为跨线程丢失 `code` / `cause.code` 的 `Error` 补回结构化错误码；无有效元数据时原样返回 `error`。
 */
export const restoreWorkerTaskError = ({
  error,
  errorMeta
}: {
  error: unknown;
  errorMeta?: unknown;
}): unknown => {
  const resolvedMeta = parseWorkerErrorMeta(errorMeta);
  if (!resolvedMeta) return error;

  const rawCause =
    typeof error === 'object' && error !== null && 'cause' in error && error.cause !== undefined
      ? error.cause
      : undefined;
  const restoredCause =
    resolvedMeta.causeCode !== undefined && rawCause instanceof Error
      ? cloneStandardErrorWithCode(rawCause, {
          cause: 'cause' in rawCause ? rawCause.cause : undefined,
          code: resolvedMeta.causeCode,
          stack: rawCause.stack
        })
      : rawCause;
  const errorOptions = restoredCause !== undefined ? { cause: restoredCause } : undefined;

  const restored = (() => {
    switch (resolvedMeta.kind) {
      case 'ServerConfigError':
        return new ServerConfigError(
          resolvedMeta.message,
          resolvedMeta.displayMessage,
          errorOptions
        );
      case 'ReadFileFormatError':
        return new ReadFileFormatError(resolvedMeta.message, errorOptions);
      case 'ReadFileLimitError':
        return new ReadFileLimitError(resolvedMeta.message, errorOptions);
      case 'UserConfigError':
        return new UserConfigError(resolvedMeta.message, resolvedMeta.displayMessage, errorOptions);
      case 'UserError':
        return new UserError(resolvedMeta.message, resolvedMeta.displayMessage, errorOptions);
      case 'Error': {
        if (error instanceof Error) {
          return cloneStandardErrorWithCode(error, {
            message: resolvedMeta.message,
            cause: restoredCause,
            code: resolvedMeta.code,
            stack: resolvedMeta.stack ?? error.stack
          });
        }
        const plainError = new Error(resolvedMeta.message, errorOptions);
        if (resolvedMeta.code !== undefined) {
          Object.assign(plainError, { code: resolvedMeta.code });
        }
        return plainError;
      }
    }
  })();

  if (resolvedMeta.kind !== 'Error' && resolvedMeta.code !== undefined) {
    Object.assign(restored, { code: resolvedMeta.code });
  }

  const stack = resolvedMeta.stack ?? (error instanceof Error ? error.stack : undefined);
  if (stack !== undefined) {
    restored.stack = stack;
  }

  return restored;
};

/**
 * 在主线程 `completeTask` 统一收口终态错误还原与日志分级判定。
 *
 * 判定表（优先级由高到低）：
 * 1. 终态消息显式携带布尔 `expectedTaskError`（含 `false`）→ 以终态分类为准，不继承旧回调标记，也不回退旧回调元数据；
 * 2. 终态缺失 `expectedTaskError`（旧协议/简易 worker），且终态错误能关联到同一次回调错误 → 复用回调快照的 `expectedTaskError` 与 `errorMeta`；
 * 3. 终态缺失 `expectedTaskError` 且无法关联到回调错误 → 保守归类为非预期错误（`false`）。
 */
export const resolveWorkerTaskFailure = ({
  error,
  expectedTaskError,
  errorMeta,
  callbackError
}: {
  error: unknown;
  expectedTaskError?: unknown;
  errorMeta?: unknown;
  callbackError?: WorkerCallbackErrorSnapshot;
}): {
  error: unknown;
  isExpected: boolean;
} => {
  const hasExplicitClassification = typeof expectedTaskError === 'boolean';
  const matchesCallbackError =
    !hasExplicitClassification &&
    callbackError !== undefined &&
    isSameWorkerCallbackError(error, callbackError);

  const effectiveErrorMeta =
    parseWorkerErrorMeta(errorMeta) ?? (matchesCallbackError ? callbackError.errorMeta : undefined);

  return {
    error: restoreWorkerTaskError({
      error,
      errorMeta: effectiveErrorMeta
    }),
    isExpected: hasExplicitClassification
      ? expectedTaskError
      : matchesCallbackError
        ? callbackError.expectedTaskError
        : false
  };
};
