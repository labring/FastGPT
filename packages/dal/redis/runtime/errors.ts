export type RedisOperationRole = 'command';

export type RedisErrorCode =
  | 'REDIS_CONFIGURATION_ERROR'
  | 'REDIS_INVALID_ARGUMENT'
  | 'REDIS_INVALID_RESPONSE'
  | 'REDIS_OPERATION_FAILED'
  | 'REDIS_OPERATION_TIMEOUT'
  | 'REDIS_LEASE_UNAVAILABLE'
  | 'REDIS_LEASE_LOST'
  | 'REDIS_LEASE_ACQUIRE_FAILED'
  | 'REDIS_LEASE_WAIT_TIMEOUT'
  | 'MEMBER_WRITE_BARRIER_FENCED'
  | 'MEMBER_WRITE_BARRIER_FENCE_UNAVAILABLE'
  | 'MEMBER_WRITE_BARRIER_DRAIN_TIMEOUT';

export type RedisOperationErrorCode =
  | 'REDIS_INVALID_ARGUMENT'
  | 'REDIS_INVALID_RESPONSE'
  | 'REDIS_OPERATION_FAILED'
  | 'REDIS_OPERATION_TIMEOUT';

export type RedisOperationOutcome = 'not-started' | 'failed' | 'unknown';

/** Redis DAL 统一错误根基类（与 `DbError` 对齐：统一 `code` 与标准 Error `{ cause }`）。 */
export class RedisError extends Error {
  readonly code: RedisErrorCode;
  override readonly cause?: unknown;

  constructor({
    message,
    code,
    cause
  }: {
    message: string;
    code: RedisErrorCode;
    cause?: unknown;
  }) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.cause = cause;
  }
}

export const isRedisError = (error: unknown): error is RedisError => error instanceof RedisError;

/** Redis adapter 对外暴露的稳定 operation 错误基类，不包含完整 key 或业务数据。 */
export class RedisOperationError extends RedisError {
  override readonly code: RedisOperationErrorCode;
  readonly operation: string;
  readonly role: RedisOperationRole;
  readonly outcome: RedisOperationOutcome;

  constructor({
    message,
    code,
    operation,
    role,
    outcome,
    cause
  }: {
    message: string;
    code: RedisOperationErrorCode;
    operation: string;
    role: RedisOperationRole;
    outcome: RedisOperationOutcome;
    cause?: unknown;
  }) {
    super({ message, code, cause });
    this.code = code;
    this.operation = operation;
    this.role = role;
    this.outcome = outcome;
  }
}

export class RedisInvalidArgumentError extends RedisOperationError {
  constructor({ operation, message }: { operation: string; message: string }) {
    super({
      message,
      code: 'REDIS_INVALID_ARGUMENT',
      operation,
      role: 'command',
      outcome: 'not-started'
    });
  }
}

export class RedisInvalidResponseError extends RedisOperationError {
  constructor({ operation, message }: { operation: string; message: string }) {
    super({
      message,
      code: 'REDIS_INVALID_RESPONSE',
      operation,
      role: 'command',
      outcome: 'failed'
    });
  }
}

export class RedisOperationExecutionError extends RedisOperationError {
  readonly attempt: number;

  constructor({
    operation,
    attempt,
    outcome,
    cause
  }: {
    operation: string;
    attempt: number;
    outcome: Exclude<RedisOperationOutcome, 'not-started'>;
    cause: unknown;
  }) {
    super({
      message: `Redis operation ${operation} failed`,
      code: 'REDIS_OPERATION_FAILED',
      operation,
      role: 'command',
      outcome,
      cause
    });
    this.attempt = attempt;
  }
}

export class RedisOperationTimeoutError extends RedisOperationError {
  readonly timeoutMs: number;
  readonly attempt: number;

  constructor({
    operation,
    timeoutMs,
    attempt,
    outcome
  }: {
    operation: string;
    timeoutMs: number;
    attempt: number;
    outcome: Exclude<RedisOperationOutcome, 'not-started'>;
  }) {
    super({
      message: `Redis operation ${operation} timed out`,
      code: 'REDIS_OPERATION_TIMEOUT',
      operation,
      role: 'command',
      outcome
    });
    this.timeoutMs = timeoutMs;
    this.attempt = attempt;
  }
}

export const isRedisOperationError = (error: unknown): error is RedisOperationError => {
  return error instanceof RedisOperationError;
};
