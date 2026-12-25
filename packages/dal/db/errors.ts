export type DbErrorCode =
  | 'DB_CONFIGURATION_ERROR'
  | 'DB_RUNTIME_NOT_CONFIGURED'
  | 'DB_UNIQUE_CONFLICT'
  | 'DB_TRANSACTION_CONFLICT'
  | 'DB_TRANSACTION_TIMEOUT'
  | 'DB_TIMEOUT'
  | 'DB_TRANSACTION_OUTCOME_UNKNOWN'
  | 'DB_RECORD_CORRUPTED'
  | 'DB_OPERATION_FAILED';

/** 数据库访问层统一错误基类，屏蔽 Mongoose 与 OceanBase（mysql2）驱动原始异常结构差异。 */
export class DbError extends Error {
  readonly code: DbErrorCode;
  override readonly cause?: unknown;

  constructor({ message, code, cause }: { message: string; code: DbErrorCode; cause?: unknown }) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.cause = cause;
  }
}

export class DbConfigurationError extends DbError {
  constructor(message: string, cause?: unknown) {
    super({ message, code: 'DB_CONFIGURATION_ERROR', cause });
  }
}

export class DbRuntimeNotConfiguredError extends DbError {
  constructor(message = 'Database runtime has not been configured') {
    super({ message, code: 'DB_RUNTIME_NOT_CONFIGURED' });
  }
}

/** 跨库统一的唯一索引冲突异常（对应 Mongo E11000 与 OceanBase 1062/ER_DUP_ENTRY）。 */
export class DbUniqueConflictError extends DbError {
  readonly table?: string;
  readonly constraint?: string;

  constructor({
    message = 'Database unique constraint violation',
    table,
    constraint,
    cause
  }: {
    message?: string;
    table?: string;
    constraint?: string;
    cause?: unknown;
  } = {}) {
    super({ message, code: 'DB_UNIQUE_CONFLICT', cause });
    this.table = table;
    this.constraint = constraint;
  }
}

/**
 * 标记可重试的并发事务冲突异常（仅限服务端已确定回滚的场景：Mongo 112 WriteConflict /
 * TransientTransactionError，OceanBase 死锁/锁超时 1213/1205、瞬态回滚错误码
 * 6002/6004/6210/6223、REPEATABLE READ 快照序列化冲突 6235，以及业务显式抛出的乐观并发冲突）。
 */
export class DbTransactionConflictError extends DbError {
  constructor(cause?: unknown, message = 'Database transaction write conflict') {
    super({ message, code: 'DB_TRANSACTION_CONFLICT', cause });
  }
}

/**
 * 标记事务在提交前已明确超过 `timeoutMs` 预算并确定回滚的不可自动重试超时异常。
 * 与提交阶段歧义异常 `DbTransactionOutcomeUnknownError` 区分：本异常仅用于已确定未提交或已回滚的超时，
 * 避免外层误将其当作瞬态写冲突（如 OceanBase 6002）叠加重试，或误判为提交结果未知。
 */
export class DbTransactionTimeoutError extends DbError {
  readonly timeoutMs?: number;

  constructor({
    message = 'Database transaction timed out before commit',
    timeoutMs,
    cause
  }: {
    message?: string;
    timeoutMs?: number;
    cause?: unknown;
  } = {}) {
    super({ message, code: 'DB_TRANSACTION_TIMEOUT', cause });
    this.timeoutMs = timeoutMs;
  }
}

/**
 * 标记事务提交结果未知（无法确认服务端已提交还是已回滚）的不可自动重放异常。
 *
 * 典型来源：OceanBase 内部错误 `6225`（Transaction result is unknown）、OceanBase MySQL 协议复用错误码
 * `4012`（涵盖提交超时及结果未知等歧义状态）以及 MongoDB `UnknownTransactionCommitResult`。
 * 事务入口捕获后严禁盲目重跑，必须保留原始 `cause` 交由上层基于幂等键或对账流程处理。
 */
export class DbTransactionOutcomeUnknownError extends DbError {
  constructor(cause?: unknown, message = 'Database transaction outcome is unknown') {
    super({ message, code: 'DB_TRANSACTION_OUTCOME_UNKNOWN', cause });
  }
}

/**
 * 标记有界删除触及 `maxRows` 预算上限、需中止当前事务并确认零部分提交的异常。
 * 保持 `code: 'DB_OPERATION_FAILED'` 兼容既有调用方，同时允许上层精确区分
 * “提交前确认回滚的删除预算超限”与 `DbTransactionOutcomeUnknownError` 或其他操作失败。
 */
export class DbBoundedDeleteBudgetError extends DbError {
  readonly table: string;
  readonly maxRows: number;
  readonly actualRows?: number;

  constructor({
    table,
    maxRows,
    actualRows,
    message = `Bounded delete on "${table}" exceeded maxRows budget (${maxRows}); aborting transaction so no partial writes commit. Run out-of-transaction batched cleanup and retry.`,
    cause
  }: {
    table: string;
    maxRows: number;
    actualRows?: number;
    message?: string;
    cause?: unknown;
  }) {
    super({ message, code: 'DB_OPERATION_FAILED', cause });
    this.table = table;
    this.maxRows = maxRows;
    this.actualRows = actualRows;
  }
}

/** 单条记录出口未通过领域 Zod Schema 校验时抛出的内部数据损坏异常。 */
export class DbRecordCorruptedError extends DbError {
  readonly table: string;
  readonly recordId: string;
  readonly issues: readonly unknown[];

  constructor({
    table,
    recordId,
    issues,
    cause
  }: {
    table: string;
    recordId: string;
    issues: readonly unknown[];
    cause?: unknown;
  }) {
    super({
      message: `Corrupted database record in table "${table}" (id=${recordId})`,
      code: 'DB_RECORD_CORRUPTED',
      cause
    });
    this.table = table;
    this.recordId = recordId;
    this.issues = issues;
  }
}

export const isDbError = (error: unknown): error is DbError => error instanceof DbError;

const MAX_ERROR_CAUSE_DEPTH = 3;
const SAFE_ERROR_TOKEN_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_SQL_STATE_RE = /^[A-Za-z0-9]{1,10}$/;

const walkErrorChain = (error: unknown): object[] => {
  const nodes: object[] = [];
  const visited = new Set<object>();
  let current: unknown = error;

  for (let depth = 0; depth <= MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if (current === null || current === undefined || typeof current !== 'object') {
      break;
    }
    if (visited.has(current)) {
      break;
    }
    visited.add(current);
    nodes.push(current);
    current = 'cause' in current ? current.cause : undefined;
  }

  return nodes;
};

export type SafeDbErrorLogFields = {
  errorName: string;
  errorCode?: string | number;
  dbErrno?: number;
  dbCode?: string;
  sqlState?: string;
  errorSummary: string;
};

/**
 * 提取可安全写入结构化日志与 OTel 的脱敏数据库错误字段。
 *
 * 绝不导出原始 `Error` 实例、`cause`、`stack`、`sql` 或驱动 `message`/`sqlMessage`
 * （`mysql2` 会将展开后的绑定参数挂在 `error.sql`，OTel sink 会递归序列化 `cause`）。
 */
export const buildSafeDbErrorLogFields = (error: unknown): SafeDbErrorLogFields => {
  if (error === null || error === undefined || typeof error !== 'object') {
    return {
      errorName: typeof error,
      errorSummary: 'Non-error value thrown'
    };
  }

  const rawName = error instanceof Error ? error.name : undefined;
  const errorName = rawName !== undefined && SAFE_ERROR_TOKEN_RE.test(rawName) ? rawName : 'Error';

  let errorCode: string | number | undefined;
  if (error instanceof DbError) {
    errorCode = error.code;
  } else {
    const rawTopCode = 'code' in error ? error.code : undefined;
    if (typeof rawTopCode === 'number' && Number.isFinite(rawTopCode)) {
      errorCode = rawTopCode;
    } else if (typeof rawTopCode === 'string' && SAFE_ERROR_TOKEN_RE.test(rawTopCode)) {
      errorCode = rawTopCode;
    }
  }

  let dbErrno: number | undefined;
  let dbCode: string | undefined;
  let sqlState: string | undefined;

  for (const node of walkErrorChain(error)) {
    if (
      dbErrno === undefined &&
      'errno' in node &&
      typeof node.errno === 'number' &&
      Number.isFinite(node.errno)
    ) {
      dbErrno = node.errno;
    }
    if (dbCode === undefined && !(node instanceof DbError) && 'code' in node) {
      const rawCode = node.code;
      if (typeof rawCode === 'string' && SAFE_ERROR_TOKEN_RE.test(rawCode)) {
        dbCode = rawCode;
      }
    }
    if (sqlState === undefined && 'sqlState' in node) {
      const rawSqlState = node.sqlState;
      if (typeof rawSqlState === 'string' && SAFE_SQL_STATE_RE.test(rawSqlState)) {
        sqlState = rawSqlState;
      }
    }
  }

  const errorSummary =
    error instanceof DbError
      ? error.message
      : [
          errorName,
          dbCode ?? (errorCode !== undefined ? String(errorCode) : undefined),
          dbErrno !== undefined ? `errno=${dbErrno}` : undefined,
          sqlState !== undefined ? `sqlState=${sqlState}` : undefined
        ]
          .filter((part): part is string => part !== undefined)
          .join(' ') || errorName;

  return {
    errorName,
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(dbErrno !== undefined ? { dbErrno } : {}),
    ...(dbCode !== undefined ? { dbCode } : {}),
    ...(sqlState !== undefined ? { sqlState } : {}),
    errorSummary
  };
};

const getRawErrorIdentifiers = (
  error: unknown
): { codes: Array<string | number>; messages: string[]; cause?: unknown } => {
  if (error === null || error === undefined || typeof error !== 'object') {
    return { codes: [], messages: [] };
  }
  const record = error as Record<string, unknown>;
  const codes: Array<string | number> = [];
  const messages: string[] = [];

  for (const field of ['code', 'errno'] as const) {
    const val = record[field];
    if (typeof val === 'string' || typeof val === 'number') {
      codes.push(val);
    }
  }
  for (const field of ['message', 'sqlMessage'] as const) {
    const val = record[field];
    if (typeof val === 'string' && val.length > 0) {
      messages.push(val);
    }
  }

  return { codes, messages, cause: record.cause };
};

const collectErrorCodes = (error: unknown, depth = 0): Array<string | number> => {
  if (depth > 3) {
    return [];
  }
  const { codes, cause } = getRawErrorIdentifiers(error);
  if (cause !== undefined && cause !== error) {
    return [...codes, ...collectErrorCodes(cause, depth + 1)];
  }
  return codes;
};

/**
 * 递归检查错误及其 `cause` 链（最多 3 层）是否包含目标数据库错误码（兼容数值与字符串形式）。
 * 供各引擎运行时与本模块共用同一错误码采集口径，避免 `cause` 包装导致超时/冲突归类分裂。
 */
export const hasDbErrorCode = (error: unknown, expected: string | number): boolean => {
  const codes = collectErrorCodes(error);
  const expectedStr = String(expected);
  return codes.some((code) => code === expected || String(code) === expectedStr);
};

const collectErrorMessages = (error: unknown, depth = 0): string[] => {
  if (depth > 3) {
    return [];
  }
  const { messages, cause } = getRawErrorIdentifiers(error);
  if (cause !== undefined && cause !== error) {
    return [...messages, ...collectErrorMessages(cause, depth + 1)];
  }
  return messages;
};

const hasMongoErrorLabel = ({
  error,
  label,
  depth = 0
}: {
  error: unknown;
  label: string;
  depth?: number;
}): boolean => {
  if (depth > 3 || error === null || error === undefined || typeof error !== 'object') {
    return false;
  }
  if (
    'hasErrorLabel' in error &&
    typeof (error as { hasErrorLabel?: unknown }).hasErrorLabel === 'function' &&
    Boolean((error as { hasErrorLabel: (name: string) => boolean }).hasErrorLabel(label))
  ) {
    return true;
  }
  if (
    'errorLabels' in error &&
    Array.isArray((error as { errorLabels?: unknown }).errorLabels) &&
    (error as { errorLabels: unknown[] }).errorLabels.includes(label)
  ) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined && cause !== error) {
    return hasMongoErrorLabel({ error: cause, label, depth: depth + 1 });
  }
  return false;
};

const DOC_TOO_LARGE_ERROR_REGEX =
  /BSONObjectTooLarge|document is larger than|BSONObj size|maximum BSON/i;

/** 识别单条写入文档超出底层存储引擎体积上限的确定性错误（如 MongoDB 10334 / BSONObjectTooLarge）。 */
export const isDbDocumentTooLargeError = (error: unknown): boolean => {
  if (hasDbErrorCode(error, 10334)) {
    return true;
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    typeof error.name === 'string' &&
    DOC_TOO_LARGE_ERROR_REGEX.test(error.name)
  ) {
    return true;
  }
  return collectErrorMessages(error).some((msg) => DOC_TOO_LARGE_ERROR_REGEX.test(msg));
};

const TRANSACTION_OUTCOME_UNKNOWN_MESSAGE_REGEX =
  /transaction\s+(?:result|outcome|commit)\s+(?:is\s+)?unknown|unknown\s+transaction\s+commit/i;

/** 识别 Mongo 11000、OceanBase 1062/ER_DUP_ENTRY 或已封装的 DbUniqueConflictError。 */
export const isDbUniqueConflictError = (error: unknown): boolean => {
  if (error instanceof DbUniqueConflictError) {
    return true;
  }
  const codes = collectErrorCodes(error);
  return codes.some((code) => code === 11000 || code === 1062 || code === 'ER_DUP_ENTRY');
};

/**
 * 统一捕获并映射 MongoDB (`11000`) 与 OceanBase (`1062` / `ER_DUP_ENTRY`) 唯一索引冲突为 `DbUniqueConflictError`。
 * 已为 `DbUniqueConflictError` 且无需补全 `table` / `constraint` / `message` 时直接透传原实例，避免重复嵌套包装。
 */
export const withUniqueConflict = async <T>({
  table,
  constraint,
  message,
  run
}: {
  table?: string;
  constraint?: string;
  message?: string;
  run: () => Promise<T>;
}): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DbUniqueConflictError) {
      const sameTable = table === undefined || error.table === table;
      const sameConstraint = constraint === undefined || error.constraint === constraint;
      const sameMessage = message === undefined || error.message === message;
      if (sameTable && sameConstraint && sameMessage) {
        throw error;
      }
      throw new DbUniqueConflictError({
        message: message ?? error.message,
        table: table ?? error.table,
        constraint: constraint ?? error.constraint,
        cause: error
      });
    }
    if (isDbUniqueConflictError(error)) {
      throw new DbUniqueConflictError({
        ...(message !== undefined ? { message } : {}),
        ...(table !== undefined ? { table } : {}),
        ...(constraint !== undefined ? { constraint } : {}),
        cause: error
      });
    }
    throw error;
  }
};

/**
 * 识别事务提交结果未知的歧义异常：
 * - OceanBase 内部错误 `6225`（Transaction result is unknown）及复用错误码 `4012`；
 * - MongoDB `UnknownTransactionCommitResult`；
 * - 已封装的 `DbTransactionOutcomeUnknownError` 或携带明确提交结果未知文案的驱动错误。
 *
 * 非事务只读查询超时（`DbError` 且 `code === 'DB_TIMEOUT'`）与提交前已确定回滚的 `DbTransactionTimeoutError`
 * 均返回 `false`，避免将确定未产生写副作用的 `ob_query_timeout`（4012）误判为提交结果未知。
 */
export const isDbTransactionOutcomeUnknownError = (error: unknown): boolean => {
  if (
    error instanceof DbTransactionTimeoutError ||
    (error instanceof DbError && error.code === 'DB_TIMEOUT')
  ) {
    return false;
  }
  if (error instanceof DbTransactionOutcomeUnknownError) {
    return true;
  }
  if (hasMongoErrorLabel({ error, label: 'UnknownTransactionCommitResult' })) {
    return true;
  }
  const codes = collectErrorCodes(error);
  if (codes.some((code) => code === 6225 || code === '6225' || code === 4012 || code === '4012')) {
    return true;
  }
  const messages = collectErrorMessages(error);
  return messages.some((msg) => TRANSACTION_OUTCOME_UNKNOWN_MESSAGE_REGEX.test(msg));
};

/**
 * 识别可由事务入口重新开启新会话安全重跑的瞬态写冲突、死锁或 OceanBase 已确定回滚错误。
 *
 * 安全不变量：凡命中 `isDbTransactionOutcomeUnknownError`（含 OceanBase 6225 / 4012 及 Mongo
 * `UnknownTransactionCommitResult`）一律返回 `false`，防止对可能已提交的事务盲目重放。
 */
export const isDbTransientConflictError = (error: unknown): boolean => {
  if (
    error instanceof DbTransactionTimeoutError ||
    (error instanceof DbError && error.code === 'DB_TIMEOUT') ||
    isDbTransactionOutcomeUnknownError(error)
  ) {
    return false;
  }
  if (error instanceof DbTransactionConflictError) {
    return true;
  }
  const codes = collectErrorCodes(error);
  if (
    codes.some(
      (code) =>
        code === 112 ||
        code === 1213 ||
        code === 'ER_LOCK_DEADLOCK' ||
        code === 1205 ||
        code === 'ER_LOCK_WAIT_TIMEOUT' ||
        code === 6002 ||
        code === '6002' ||
        code === 6004 ||
        code === '6004' ||
        code === 6210 ||
        code === '6210' ||
        code === 6223 ||
        code === '6223' ||
        code === 6235 ||
        code === '6235'
    )
  ) {
    return true;
  }
  return hasMongoErrorLabel({ error, label: 'TransientTransactionError' });
};
