import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { UserConfigError } from '@fastgpt/global/common/error/utils';

/**
 * 同步原子删除在单笔事务内允许实际影响的父子行总量上限。
 * 按每批 500 行计最多覆盖两批，避免业务编排层把无界批次循环包进同一笔事务导致持锁和重试成本失控。
 */
export const MAX_SYNC_DELETE_AFFECTED_ROWS = 1000;

/**
 * 同步原子删除实际影响行数超过上限时抛出的可预期请求错误（映射为 HTTP 400）。
 * 由业务编排层在写前抛出，确保超限时零写入且不注册 `afterCommit` 副作用。
 */
export class SyncDeleteLimitExceededError extends UserConfigError {
  readonly operation: string;
  readonly actualRows: number;
  readonly maxRows: number;

  constructor({
    operation,
    actualRows,
    maxRows = MAX_SYNC_DELETE_AFFECTED_ROWS
  }: {
    operation: string;
    actualRows: number;
    maxRows?: number;
  }) {
    super(
      `${operation} affects ${actualRows} rows in a synchronous transaction, exceeding the limit of ${maxRows}`,
      i18nT('common:api_error.sync_delete_limit_exceeded')
    );
    // 保留父类 name=UserConfigError，兼容 isUserConfigError 的跨构建/序列化兜底分类。
    this.operation = operation;
    this.actualRows = actualRows;
    this.maxRows = maxRows;
  }
}
