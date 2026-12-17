import type z from 'zod';
import { withUniqueConflict } from './errors';
import { parseRepoRow, parseRepoRows } from './parse';
import type { DbRuntime } from './runtime';
import type { DbDatasource, DbSession } from './types';

/**
 * 在事务感知边界内执行成对只读查询：
 * - 携带活跃 `tx` 时强制串行执行，避免 MongoDB Driver v6+ 同一 `ClientSession` 并发命令竞态与
 *   OceanBase 单连接事务协议冲突；
 * - 无事务时并发执行以最小化查询延迟。
 */
export const runTransactionalReadPair = async <TFirst, TSecond>({
  tx,
  runFirst,
  runSecond
}: {
  tx?: DbSession;
  runFirst: () => Promise<TFirst>;
  runSecond: () => Promise<TSecond>;
}): Promise<[TFirst, TSecond]> => {
  if (tx !== undefined) {
    const first = await runFirst();
    const second = await runSecond();
    return [first, second];
  }
  // 用 async 包装，确保后序 thunk 同步抛错时也被收口到 Promise.all，避免先发请求的拒绝无人接收产生 unhandledRejection
  return Promise.all([(async () => runFirst())(), (async () => runSecond())()]);
};

/**
 * 方言无关的领域仓储抽象基类（由 `MongoRepositoryBase` 与 `OceanBaseRepositoryBase` 共同继承）。
 *
 * 统一承载运行时绑定、表名/逻辑数据源元数据、运行态守卫、唯一键冲突异常映射、
 * 事务感知双查并发控制与出口 Zod 归一化解析（单行 Fail-Fast、列表 Warn & Skip）。
 */
export abstract class RepositoryBase<
  TReadSchema extends z.ZodTypeAny = z.ZodTypeAny,
  TTableName extends string = string
> {
  protected readonly runtime: DbRuntime;
  protected readonly tableName: TTableName;
  protected readonly readSchema: TReadSchema;
  protected readonly datasource: DbDatasource;

  constructor({
    runtime,
    tableName,
    readSchema,
    datasource
  }: {
    runtime: DbRuntime;
    tableName: TTableName;
    readSchema: TReadSchema;
    datasource: DbDatasource;
  }) {
    this.runtime = runtime;
    this.tableName = tableName;
    this.readSchema = readSchema;
    this.datasource = datasource;
  }

  /** 校验当前绑定的 `DbRuntime` 仍处于 `open` 状态，避免已关闭 Runtime 上的缓存仓储继续静默查询。 */
  protected assertRuntimeOpen(action = `access repository "${this.tableName}"`): void {
    this.runtime.assertOpen(action);
  }

  /**
   * 在当前表/集合作用域内捕获并映射唯一键冲突（Mongo `11000` / OceanBase `1062` / `ER_DUP_ENTRY`）为 `DbUniqueConflictError`。
   * 已为匹配的 `DbUniqueConflictError` 时直接透传原实例，避免重复嵌套包装。
   */
  protected withUniqueConflict<T>(
    run: () => Promise<T>,
    options?: { table?: string; constraint?: string; message?: string }
  ): Promise<T> {
    return withUniqueConflict({
      table: options?.table ?? this.tableName,
      constraint: options?.constraint,
      message: options?.message,
      run
    });
  }

  /** 在仓储内安全执行成对只读查询（如分页 `count + list`）：有 `tx` 时串行、无 `tx` 时并发。 */
  protected runReadPair<TFirst, TSecond>(params: {
    tx?: DbSession;
    runFirst: () => Promise<TFirst>;
    runSecond: () => Promise<TSecond>;
  }): Promise<[TFirst, TSecond]> {
    return runTransactionalReadPair(params);
  }

  protected parseRow(row: unknown, customSchema?: undefined): z.output<TReadSchema>;
  protected parseRow<TSchema extends z.ZodTypeAny>(
    row: unknown,
    customSchema: TSchema
  ): z.output<TSchema>;
  protected parseRow<TSchema extends z.ZodTypeAny>(
    row: unknown,
    customSchema: TSchema | undefined
  ): z.output<TReadSchema> | z.output<TSchema>;
  protected parseRow<TSchema extends z.ZodTypeAny>(
    row: unknown,
    customSchema?: TSchema
  ): z.output<TReadSchema> | z.output<TSchema> {
    if (customSchema !== undefined) {
      return parseRepoRow({
        table: this.tableName,
        schema: customSchema,
        row,
        logger: this.runtime.getLogger()
      });
    }
    return parseRepoRow({
      table: this.tableName,
      schema: this.readSchema,
      row,
      logger: this.runtime.getLogger()
    });
  }

  protected parseNullable(row: unknown, customSchema?: undefined): z.output<TReadSchema> | null;
  protected parseNullable<TSchema extends z.ZodTypeAny>(
    row: unknown,
    customSchema: TSchema
  ): z.output<TSchema> | null;
  protected parseNullable<TSchema extends z.ZodTypeAny>(
    row: unknown,
    customSchema: TSchema | undefined
  ): z.output<TReadSchema> | z.output<TSchema> | null;
  protected parseNullable<TSchema extends z.ZodTypeAny>(
    row: unknown,
    customSchema?: TSchema
  ): z.output<TReadSchema> | z.output<TSchema> | null {
    if (row === null || row === undefined) {
      return null;
    }
    return this.parseRow(row, customSchema);
  }

  protected parseList(rows: readonly unknown[], customSchema?: undefined): z.output<TReadSchema>[];
  protected parseList<TSchema extends z.ZodTypeAny>(
    rows: readonly unknown[],
    customSchema: TSchema
  ): z.output<TSchema>[];
  protected parseList<TSchema extends z.ZodTypeAny>(
    rows: readonly unknown[],
    customSchema: TSchema | undefined
  ): Array<z.output<TReadSchema> | z.output<TSchema>>;
  protected parseList<TSchema extends z.ZodTypeAny>(
    rows: readonly unknown[],
    customSchema?: TSchema
  ): Array<z.output<TReadSchema> | z.output<TSchema>> {
    if (customSchema !== undefined) {
      return parseRepoRows({
        table: this.tableName,
        schema: customSchema,
        rows,
        logger: this.runtime.getLogger()
      });
    }
    return parseRepoRows({
      table: this.tableName,
      schema: this.readSchema,
      rows,
      logger: this.runtime.getLogger()
    });
  }
}
