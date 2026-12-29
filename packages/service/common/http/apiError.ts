// 同一进程中的不同 Next.js 构建模块必须共享错误身份，不能依赖某一次加载产生的 class 引用。
const apiHttpErrorBrand = Symbol.for('fastgpt.ApiHttpError');
const storageUnavailableBrand = Symbol.for('fastgpt.ChatResponseStorageUnavailableError');

/** API 边界预期内错误：由入口中间件映射为对应 HTTP 状态码，不再统一降级为 500。 */
export class ApiHttpError extends Error {
  readonly [apiHttpErrorBrand] = true;
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'ApiHttpError';
    this.statusCode = statusCode;
  }
}

/** 对外 503 通用提示：绝不包含任何 S3 bucket/key 或内部路径。 */
export const CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE =
  'Chat response storage is temporarily unavailable';

/** 聊天响应/子 Agent 权威外置存储不可用（HTTP 503）：供工作流持久化不可恢复判定精确识别，绝不扩大到泛 503。 */
export class ChatResponseStorageUnavailableError extends ApiHttpError {
  readonly [storageUnavailableBrand] = true;

  constructor(message = CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE) {
    super(503, message);
    this.name = 'ChatResponseStorageUnavailableError';
  }
}

/** 跨模块识别显式 HTTP 错误；普通业务对象即使包含同名字段也不改变响应状态。 */
export const isApiHttpError = (error: unknown): error is ApiHttpError =>
  error instanceof ApiHttpError ||
  (typeof error === 'object' &&
    error !== null &&
    apiHttpErrorBrand in error &&
    error[apiHttpErrorBrand] === true);

export const isChatResponseStorageUnavailableError = (
  error: unknown
): error is ChatResponseStorageUnavailableError =>
  error instanceof ChatResponseStorageUnavailableError ||
  (typeof error === 'object' &&
    error !== null &&
    storageUnavailableBrand in error &&
    error[storageUnavailableBrand] === true);
