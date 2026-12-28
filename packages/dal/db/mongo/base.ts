import {
  Types,
  type AnyBulkWriteOperation,
  type FilterQuery,
  type Model,
  type ProjectionType,
  type UpdateQuery
} from 'mongoose';
import type z from 'zod';
import {
  createEntityId,
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { RepositoryBase } from '../base';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../errors';
import {
  clampQueryLimit,
  clampQueryOffset,
  PersistedDateSchema,
  resolveEntityIdScope
} from '../parse';
import { getDbRuntime, type DbRuntime } from '../runtime';
import type { DbSession } from '../types';
import type { MongoCollectionDefinition } from './collection';
import {
  collectMongoErrorChain,
  extractCollidingBulkIndices,
  getMongoBulkWriteErrors,
  isMongoUniqueConflictOnFields,
  isNonNullObject,
  isPureMongoDuplicateKeyBulkError,
  matchesUniqueConflictTarget,
  resolveUniqueIndexNamesForFields
} from './errors';
import {
  assertValidMongoChunkSize,
  buildEqOrInFilter,
  DEFAULT_MONGO_INSERT_CHUNK_SIZE,
  DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS,
  hasFieldPathOverlap,
  isValidMongoFieldPath,
  isValidUpsertKeyScalar,
  MAX_MONGO_DELETE_BATCH_LIMIT,
  MAX_MONGO_INSERT_CHUNK_SIZE,
  type MongoBulkUpsertOperation,
  type MongoUpsertKeyValue,
  type MongoUpsertUniqueKey
} from './query';
import {
  readMongoServerTime,
  unwrapMongoSession,
  type MongoReadOpts,
  type MongoTxOpts
} from './session';

const assertValidMaxNonTxAttempts = (maxNonTxAttempts: number): void => {
  if (!Number.isInteger(maxNonTxAttempts) || maxNonTxAttempts < 1) {
    throw new RangeError(`maxNonTxAttempts must be a positive integer, got ${maxNonTxAttempts}`);
  }
};

export type MongoOffsetPageOptions<TDoc> = {
  filter: FilterQuery<TDoc>;
  projection: ProjectionType<TDoc>;
  sort: Record<string, 1 | -1>;
  offset?: number;
  limit?: number;
  defaultLimit: number;
  maxLimit: number;
  allowDiskUse?: boolean;
  readOpts: MongoReadOpts;
};

export type MongoChunkedInOptions<TDoc, TValue> = {
  values: readonly TValue[];
  buildFilter: (chunkFilter: TValue | { $in: TValue[] }) => FilterQuery<TDoc>;
  projection?: ProjectionType<TDoc>;
  chunkSize?: number;
  transformRaw?: (doc: unknown) => unknown;
  /** 单行解析失败策略：默认 `'skip'`（Warn & Skip，保留既有批量读语义）；设为 `'strict'` 时逐行 Fail-Fast，适用于删库/权限级联等权威遍历。 */
  onRowError?: 'skip' | 'strict';
  readOpts: MongoReadOpts;
};

export type MongoIdCursorOptions<TDoc> = {
  projection: ProjectionType<TDoc>;
  batchSize?: number;
  defaultBatchSize: number;
  maxBatchSize: number;
  readOpts: MongoReadOpts;
};

export type MongoKeysetPageOptions<TDoc, TCursorSchema extends z.ZodTypeAny> = {
  filter: FilterQuery<TDoc>;
  projection: ProjectionType<TDoc>;
  sort: Record<string, 1 | -1>;
  limit?: number;
  defaultLimit: number;
  maxLimit: number;
  allowDiskUse?: boolean;
  /** 基于本页最后一条原始文档解析下一页游标（Warn & Skip 剔除页尾脏行时游标仍正常推进）。 */
  cursorSchema: TCursorSchema;
  transformRaw?: (rawDoc: object) => unknown;
  readOpts: MongoReadOpts;
};

export type MongoInsertChunkedOptions<TInsert extends Record<string, unknown>> = {
  docs: readonly TInsert[];
  chunkSize?: number;
} & ({ txOpts: MongoTxOpts; tx?: never } | { tx?: DbSession; txOpts?: never });

export type MongoBulkUpsertOptions<TDoc> = {
  operations: readonly MongoBulkUpsertOperation<TDoc>[];
  uniqueKeyFields: readonly string[];
  chunkSize?: number;
  maxNonTxAttempts?: number;
  uniqueConflictConstraint?: string;
  txOpts: MongoTxOpts;
} & (
  | {
      retryMode?: 'all';
      canRetryOperation?: never;
    }
  | {
      retryMode: 'collidingOnly';
      canRetryOperation?: (operation: MongoBulkUpsertOperation<TDoc>) => boolean;
    }
);

export type MongoUpsertRowOptions<TDoc> = {
  uniqueKey: MongoUpsertUniqueKey;
  set?: Record<string, unknown>;
  unset?: Record<string, 1 | '' | true>;
  setOnInsert?: Record<string, unknown>;
  insertId?: string;
  projection?: ProjectionType<TDoc>;
  maxNonTxAttempts?: number;
} & ({ txOpts: MongoTxOpts; tx?: never } | { tx?: DbSession; txOpts?: never });

/**
 * MongoDB 领域仓储抽象基类（L3 薄模板层）：
 * 依赖 L0 `schema`/`types`/`errors`、L2 `mongo/{errors,session}` 与 L3 `mongo/query`，
 * 统一封装会话路由、分片读取/分页/游标扫、唯一键并发冲突收敛重试与原子 upsert 原语。
 */
export abstract class MongoRepositoryBase<
  TDoc = Record<string, unknown>,
  TReadSchema extends z.ZodTypeAny = z.ZodTypeAny
> extends RepositoryBase<TReadSchema> {
  protected readonly collection: MongoCollectionDefinition<TDoc>;
  protected readonly model: Model<TDoc>;

  constructor({
    collection,
    readSchema,
    runtime
  }: {
    collection: MongoCollectionDefinition<TDoc>;
    readSchema: TReadSchema;
    runtime?: DbRuntime;
  }) {
    const activeRuntime = runtime ?? getDbRuntime('mongo');
    super({
      runtime: activeRuntime,
      tableName: collection.name,
      readSchema,
      datasource: collection.datasource
    });
    this.collection = collection;
    this.model = activeRuntime.bindMongoModel<TDoc, Model<TDoc>>(collection);
  }

  // ---------------------------------------------------------------------------
  // 1. ID、会话路由与错误归类适配
  // ---------------------------------------------------------------------------

  /** 流式读取投影，提前结束或读失败时也释放游标，清理失败不覆盖原异常。 */
  protected async *iterateRows<S extends z.ZodTypeAny>(
    cursor: AsyncIterable<unknown> & { close(): Promise<void> },
    schema: S,
    onRowError: 'skip' | 'strict' = 'skip'
  ): AsyncGenerator<z.output<S>> {
    try {
      for await (const doc of cursor) {
        if (onRowError === 'strict') yield this.parseRow(doc, schema);
        else yield* this.parseList([doc], schema);
      }
    } finally {
      await cursor.close().catch(() => undefined);
    }
  }

  protected oid(id: string): Types.ObjectId {
    return new Types.ObjectId(id);
  }

  /** 安全转换合法 24-hex 实体 ID 为 `ObjectId`，非法输入返回 `null` 而不抛出底层 `BSONError`。 */
  protected tryOid(id: string): Types.ObjectId | null {
    return isValidEntityId(id) ? new Types.ObjectId(id) : null;
  }

  /** 过滤合法 24-hex ID、按小写保序去重并转换为 `ObjectId[]`（统一 `$in` 查询防重防畸形输入）。 */
  protected validUniqueOids(ids: readonly string[]): Types.ObjectId[] {
    return toUniqueEntityIds(ids).map((id) => new Types.ObjectId(id));
  }

  /**
   * 计算单 ID 与 ID 列表的作用域过滤条件（同时传入时求交集，避免互相覆盖）：
   * - 均未传入返回 `undefined`；任一输入非法或交集为空返回 `null`。
   */
  protected buildEntityScopeFilter({
    singleId,
    multiIds
  }: {
    singleId?: string;
    multiIds?: readonly string[];
  }): Types.ObjectId | { $in: Types.ObjectId[] } | undefined | null {
    const scopeIds = resolveEntityIdScope({ singleId, multiIds });
    if (scopeIds === undefined || scopeIds === null) {
      return scopeIds;
    }
    return buildEqOrInFilter(scopeIds.map((id) => this.oid(id)));
  }

  /** 通过 `hello: 1` 读取当前连接所在 MongoDB 服务端权威时钟（`localTime`）。 */
  protected getServerTime(): Promise<Date> {
    this.assertRuntimeOpen(`read server time on Mongo collection "${this.tableName}"`);
    return readMongoServerTime(this.model.db);
  }

  protected txOpts(tx?: DbSession): MongoTxOpts {
    this.assertRuntimeOpen(`execute write on Mongo collection "${this.tableName}"`);
    const session = unwrapMongoSession(tx, this.datasource);
    return session !== undefined ? { session } : {};
  }

  /**
   * 构造只读查询选项：
   * - 活跃事务内强制透传 `session` 并忽略读写分离，保证读己之写；
   * - 非事务且开启 `useReadReplica` 时附带 `readPreference: 'secondaryPreferred'`；
   * - 非事务未开从库且要求 `forcePrimary` 时附带 `readPreference: 'primary'`。
   */
  protected readOpts({
    tx,
    useReadReplica = false,
    forcePrimary = false
  }: {
    tx?: DbSession;
    useReadReplica?: boolean;
    forcePrimary?: boolean;
  } = {}): MongoReadOpts {
    this.assertRuntimeOpen(`execute read on Mongo collection "${this.tableName}"`);
    const session = unwrapMongoSession(tx, this.datasource);
    if (session !== undefined) {
      return { session };
    }
    if (useReadReplica) {
      return { readPreference: 'secondaryPreferred' };
    }
    return forcePrimary ? { readPreference: 'primary' } : {};
  }

  protected isInActiveTransaction(txOpts: MongoTxOpts): boolean {
    return txOpts.session?.inTransaction() === true;
  }

  /** 依据当前集合声明的唯一索引精确判断单行 E11000 冲突是否命中目标字段组。 */
  protected isUniqueConflictOnFields({
    error,
    fields,
    strict = false
  }: {
    error: unknown;
    fields: readonly string[];
    strict?: boolean;
  }): boolean {
    return isMongoUniqueConflictOnFields({
      error,
      fields,
      indexNames: resolveUniqueIndexNamesForFields(this.collection, fields),
      fallbackWhenUnknown: !strict
    });
  }

  /** 按声明的唯一索引名精确判断批量 E11000 是否全部命中目标唯一键（严格 fail-closed）。 */
  protected isPureBulkUniqueConflictOnFields({
    error,
    fields
  }: {
    error: unknown;
    fields: readonly string[];
  }): boolean {
    if (fields.length === 0 || !isPureMongoDuplicateKeyBulkError(error)) {
      return false;
    }

    const indexNames = resolveUniqueIndexNamesForFields(this.collection, fields);
    const chain = collectMongoErrorChain(error);
    let sawWriteErrors = false;
    for (const node of chain) {
      const writeErrors = getMongoBulkWriteErrors(node);
      if (writeErrors !== undefined) {
        sawWriteErrors = true;
        const allMatch = writeErrors.every((entry) =>
          matchesUniqueConflictTarget({
            error: entry,
            fields,
            indexNames,
            fallbackWhenUnknown: false
          })
        );
        if (!allMatch) {
          return false;
        }
      }
    }

    if (sawWriteErrors) {
      return true;
    }

    return matchesUniqueConflictTarget({
      error,
      fields,
      indexNames,
      fallbackWhenUnknown: false
    });
  }

  /** 按安全分片大小切分数组，统一驱动所有批量读写/删除分片循环。 */
  protected chunkBatch<T>(items: readonly T[], chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE): T[][] {
    assertValidMongoChunkSize(chunkSize);
    const chunks: T[][] = [];
    for (let offset = 0; offset < items.length; offset += chunkSize) {
      chunks.push(items.slice(offset, offset + chunkSize));
    }
    return chunks;
  }

  /**
   * 依据 `readOpts.session` 唯一事实源调度成对只读查询（携带 session 强制串行，否则并发），
   * 杜绝同时传 `readOpts` 与可选 `tx` 时漏传 `tx` 导致同一 `ClientSession` 并发竞态。
   */
  protected async runMongoReadPair<TFirst, TSecond>({
    readOpts,
    runFirst,
    runSecond
  }: {
    readOpts: MongoReadOpts;
    runFirst: () => Promise<TFirst>;
    runSecond: () => Promise<TSecond>;
  }): Promise<[TFirst, TSecond]> {
    if (readOpts.session !== undefined) {
      const first = await runFirst();
      const second = await runSecond();
      return [first, second];
    }
    return Promise.all([runFirst(), runSecond()]);
  }

  /**
   * 统一单条/批量 upsert 的唯一键并发冲突处理（唯一重试状态机）：
   * - 活跃事务内禁止复用已中止会话重试，命中目标键冲突立即转抛 `DbTransactionConflictError`；
   * - 非事务路径命中目标键冲突时先经 `prepareRetry` 缩减待重试集（返回 `false` 立即映射 `DbUniqueConflictError`），
   *   否则做有限次收敛重试，超限转抛 `DbTransactionConflictError`；
   * - 命中非目标唯一索引冲突统一映射为 `DbUniqueConflictError`（不误附业务目标约束名），其余异常原样上抛。
   */
  private async runWithUniqueConflictRetry<T>({
    txOpts,
    maxNonTxAttempts,
    operationName,
    uniqueConflictConstraint,
    isTargetConflict,
    isOtherUniqueConflict,
    prepareRetry,
    run
  }: {
    txOpts: MongoTxOpts;
    maxNonTxAttempts: number;
    operationName: string;
    uniqueConflictConstraint?: string;
    isTargetConflict: (error: unknown) => boolean;
    isOtherUniqueConflict: (error: unknown) => boolean;
    prepareRetry?: (error: unknown) => boolean;
    run: (inActiveTransaction: boolean) => Promise<T>;
  }): Promise<T> {
    assertValidMaxNonTxAttempts(maxNonTxAttempts);

    const inActiveTransaction = this.isInActiveTransaction(txOpts);
    const maxAttempts = inActiveTransaction ? 1 : maxNonTxAttempts;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await run(inActiveTransaction);
      } catch (error) {
        if (isTargetConflict(error)) {
          if (inActiveTransaction) {
            throw new DbTransactionConflictError(
              error,
              `${this.tableName} concurrent ${operationName} conflict inside transaction`
            );
          }
          if (prepareRetry !== undefined && !prepareRetry(error)) {
            throw new DbUniqueConflictError({
              table: this.tableName,
              ...(uniqueConflictConstraint !== undefined
                ? { constraint: uniqueConflictConstraint }
                : {}),
              cause: error
            });
          }
          if (attempt + 1 < maxAttempts) {
            continue;
          }
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent ${operationName} exceeded retry attempts`
          );
        }
        if (isOtherUniqueConflict(error)) {
          throw new DbUniqueConflictError({
            table: this.tableName,
            cause: error
          });
        }
        throw error;
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${this.tableName} concurrent ${operationName} exceeded retry attempts`
    );
  }

  // ---------------------------------------------------------------------------
  // 2. 标准 CRUD、分页与清理原语（统一接收调用方已校验的 txOpts / readOpts）
  // ---------------------------------------------------------------------------

  /** 单条文档创建：统一 `create([doc], txOpts)` 数组约定、唯一键冲突映射与写后 Fail-Fast `parseRow`。 */
  protected async createOne<TInsert extends Record<string, unknown>>({
    doc,
    txOpts,
    transformRaw
  }: {
    doc: TInsert;
    txOpts: MongoTxOpts;
    transformRaw?: (raw: unknown) => unknown;
  }): Promise<z.output<TReadSchema>> {
    const [created] = await this.withUniqueConflict(() => this.model.create([doc], txOpts));
    const raw = created.toObject();
    return this.parseRow(transformRaw !== undefined ? transformRaw(raw) : raw);
  }

  /** 偏移量分页查询（`countDocuments` + `find`）：按 `readOpts.session` 自动串行/并发，统一钳制分页并 `parseList`。 */
  protected findOffsetPage(
    params: MongoOffsetPageOptions<TDoc> & { readSchema?: undefined }
  ): Promise<{ total: number; list: z.output<TReadSchema>[] }>;
  protected findOffsetPage<TSchema extends z.ZodTypeAny>(
    params: MongoOffsetPageOptions<TDoc> & { readSchema: TSchema }
  ): Promise<{ total: number; list: z.output<TSchema>[] }>;
  protected async findOffsetPage<TSchema extends z.ZodTypeAny = TReadSchema>({
    filter,
    projection,
    sort,
    offset,
    limit,
    defaultLimit,
    maxLimit,
    allowDiskUse = false,
    readSchema,
    readOpts
  }: MongoOffsetPageOptions<TDoc> & { readSchema?: TSchema }): Promise<{
    total: number;
    list: Array<z.output<TReadSchema> | z.output<TSchema>>;
  }> {
    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, { defaultLimit, maxLimit });

    const [total, docs] = await this.runMongoReadPair({
      readOpts,
      runFirst: () => this.model.countDocuments(filter, readOpts),
      runSecond: () => {
        const query = this.model.find(filter, projection, {
          ...readOpts,
          sort,
          skip: safeOffset,
          limit: safeLimit
        });
        if (allowDiskUse) {
          query.allowDiskUse(true);
        }
        return query.lean();
      }
    });

    return {
      total,
      list: this.parseList(docs, readSchema)
    };
  }

  /**
   * 顺序分片 `$in` 查询（单元素自动退化为等值），防止大数组突破 16MB BSON 上限并保证事务内不并发共享会话；
   * 每片独立解析并逐行追加，避免展开无上限数组导致调用栈溢出，并及时释放原始文档内存。
   */
  protected findManyByInChunks<TValue>(
    params: MongoChunkedInOptions<TDoc, TValue> & { readSchema?: undefined }
  ): Promise<z.output<TReadSchema>[]>;
  protected findManyByInChunks<TValue, TSchema extends z.ZodTypeAny>(
    params: MongoChunkedInOptions<TDoc, TValue> & { readSchema: TSchema }
  ): Promise<z.output<TSchema>[]>;
  protected async findManyByInChunks<TValue, TSchema extends z.ZodTypeAny = TReadSchema>({
    values,
    buildFilter,
    projection,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    transformRaw,
    readSchema,
    onRowError = 'skip',
    readOpts
  }: MongoChunkedInOptions<TDoc, TValue> & { readSchema?: TSchema }): Promise<
    Array<z.output<TReadSchema> | z.output<TSchema>>
  > {
    if (values.length === 0) {
      return [];
    }

    const parsedRows: Array<z.output<TReadSchema> | z.output<TSchema>> = [];
    for (const chunk of this.chunkBatch(values, chunkSize)) {
      const docs = await this.model
        .find(buildFilter(buildEqOrInFilter(chunk)), projection, readOpts)
        .lean();
      const docsToParse = transformRaw !== undefined ? docs.map((doc) => transformRaw(doc)) : docs;
      if (onRowError === 'strict') {
        for (const doc of docsToParse) {
          parsedRows.push(this.parseRow(doc, readSchema));
        }
      } else {
        for (const row of this.parseList(docsToParse, readSchema)) {
          parsedRows.push(row);
        }
      }
    }

    return parsedRows;
  }

  /**
   * 按 `_id` 升序游标分批全表扫描（`_id > lastId`），避免大集合单次无界 `find()` 内存峰值；
   * 每批读取后按 `readSchema`（缺省为仓储默认 `readSchema`）归一化并逐条追加，同时基于原始尾文档 `_id` 推进游标，
   * 确保 Warn & Skip 剔除脏行时游标不停滞。
   */
  protected findAllByIdCursor(
    params: MongoIdCursorOptions<TDoc> & { readSchema?: undefined }
  ): Promise<z.output<TReadSchema>[]>;
  protected findAllByIdCursor<TSchema extends z.ZodTypeAny>(
    params: MongoIdCursorOptions<TDoc> & { readSchema: TSchema }
  ): Promise<z.output<TSchema>[]>;
  protected async findAllByIdCursor<TSchema extends z.ZodTypeAny = TReadSchema>({
    projection,
    batchSize,
    defaultBatchSize,
    maxBatchSize,
    readSchema,
    readOpts
  }: MongoIdCursorOptions<TDoc> & { readSchema?: TSchema }): Promise<
    Array<z.output<TReadSchema> | z.output<TSchema>>
  > {
    const safeBatchSize = clampQueryLimit(batchSize, {
      defaultLimit: defaultBatchSize,
      maxLimit: maxBatchSize
    });
    const parsedRows: Array<z.output<TReadSchema> | z.output<TSchema>> = [];
    let lastId: unknown;

    while (true) {
      const queryFilter: FilterQuery<TDoc> =
        lastId === undefined ? {} : ({ _id: { $gt: lastId } } as FilterQuery<TDoc>);

      const docs = await this.model
        .find(queryFilter, projection, {
          ...readOpts,
          sort: { _id: 1 },
          limit: safeBatchSize
        })
        .lean();
      if (docs.length === 0) {
        break;
      }
      for (const row of this.parseList(docs, readSchema)) {
        parsedRows.push(row);
      }
      if (docs.length < safeBatchSize) {
        break;
      }
      const tail = docs[docs.length - 1];
      if (tail === undefined || tail._id === undefined || tail._id === null) {
        break;
      }
      lastId = tail._id;
    }

    return parsedRows;
  }

  /**
   * Keyset 游标分页查询（`limit + 1` 探测）：
   * 基于本页最后一条**原始文档**经声明式 `cursorSchema` 推导 `nextCursor`（编译期可移植、零 `unknown` 样板），
   * 防止页尾存在被 Warn & Skip 剔除的脏行时游标停滞或死循环。
   */
  protected findKeysetPage<TCursorSchema extends z.ZodTypeAny>(
    params: MongoKeysetPageOptions<TDoc, TCursorSchema> & { readSchema?: undefined }
  ): Promise<{ items: z.output<TReadSchema>[]; nextCursor?: z.output<TCursorSchema> }>;
  protected findKeysetPage<TCursorSchema extends z.ZodTypeAny, TSchema extends z.ZodTypeAny>(
    params: MongoKeysetPageOptions<TDoc, TCursorSchema> & { readSchema: TSchema }
  ): Promise<{ items: z.output<TSchema>[]; nextCursor?: z.output<TCursorSchema> }>;
  protected async findKeysetPage<
    TCursorSchema extends z.ZodTypeAny,
    TSchema extends z.ZodTypeAny = TReadSchema
  >({
    filter,
    projection,
    sort,
    limit,
    defaultLimit,
    maxLimit,
    allowDiskUse = false,
    cursorSchema,
    transformRaw,
    readSchema,
    readOpts
  }: MongoKeysetPageOptions<TDoc, TCursorSchema> & { readSchema?: TSchema }): Promise<{
    items: Array<z.output<TReadSchema> | z.output<TSchema>>;
    nextCursor?: z.output<TCursorSchema>;
  }> {
    const safeLimit = clampQueryLimit(limit, { defaultLimit, maxLimit });

    const query = this.model.find(filter, projection, {
      ...readOpts,
      sort,
      limit: safeLimit + 1
    });
    if (allowDiskUse) {
      query.allowDiskUse(true);
    }
    const rawDocs = await query.lean();

    const hasMore = rawDocs.length > safeLimit;
    const pageRawDocs = hasMore ? rawDocs.slice(0, safeLimit) : rawDocs;

    let nextCursor: z.output<TCursorSchema> | undefined;
    if (hasMore && pageRawDocs.length > 0) {
      const tailRaw = pageRawDocs[pageRawDocs.length - 1];
      if (tailRaw !== undefined) {
        const parsedCursor = cursorSchema.safeParse(tailRaw);
        if (parsedCursor.success) {
          nextCursor = parsedCursor.data;
        }
      }
    }

    const docsToParse =
      transformRaw !== undefined
        ? pageRawDocs.map((doc) => (isNonNullObject(doc) ? transformRaw(doc) : doc))
        : pageRawDocs;

    return {
      items: this.parseList(docsToParse, readSchema),
      ...(nextCursor !== undefined ? { nextCursor } : {})
    };
  }

  /**
   * 带损坏行元数据的键集分页（供离职交接等严禁静默跳过坏行的任务使用）：
   * 保留 `rawPageCount`、`corruptedRowIds` 与 `cursorCorrupted`，便于编排层在页内出现坏行或坏游标时阻断错误完成。
   */
  protected async findKeysetPageWithMeta<
    TCursorSchema extends z.ZodTypeAny,
    TSchema extends z.ZodTypeAny = TReadSchema
  >({
    filter,
    projection,
    sort,
    limit,
    defaultLimit,
    maxLimit,
    allowDiskUse = false,
    cursorSchema,
    transformRaw,
    readSchema,
    readOpts
  }: MongoKeysetPageOptions<TDoc, TCursorSchema> & { readSchema?: TSchema }): Promise<{
    items: Array<z.output<TSchema>>;
    nextCursor?: z.output<TCursorSchema>;
    rawPageCount?: number;
    corruptedRowIds?: string[];
    cursorCorrupted?: boolean;
  }> {
    const safeLimit = clampQueryLimit(limit, { defaultLimit, maxLimit });

    const query = this.model.find(filter, projection, {
      ...readOpts,
      sort,
      limit: safeLimit + 1
    });
    if (allowDiskUse) {
      query.allowDiskUse(true);
    }
    const rawDocs = await query.lean();

    const hasMore = rawDocs.length > safeLimit;
    const pageRawDocs = hasMore ? rawDocs.slice(0, safeLimit) : rawDocs;

    let nextCursor: z.output<TCursorSchema> | undefined;
    let cursorCorrupted = false;
    if (hasMore && pageRawDocs.length > 0) {
      const tailRaw = pageRawDocs[pageRawDocs.length - 1];
      if (tailRaw !== undefined) {
        const parsedCursor = cursorSchema.safeParse(tailRaw);
        if (parsedCursor.success) {
          nextCursor = parsedCursor.data;
        } else {
          cursorCorrupted = true;
        }
      } else {
        cursorCorrupted = true;
      }
    }

    const schema = readSchema ?? this.readSchema;
    const items: Array<z.output<TSchema>> = [];
    const corruptedRowIds: string[] = [];

    for (const rawDoc of pageRawDocs) {
      const docToParse =
        transformRaw !== undefined && isNonNullObject(rawDoc) ? transformRaw(rawDoc) : rawDoc;
      const parsed = schema.safeParse(docToParse);
      if (parsed.success) {
        items.push(parsed.data as z.output<TSchema>);
      } else {
        const rawId =
          isNonNullObject(rawDoc) && '_id' in rawDoc
            ? (rawDoc as { _id?: unknown })._id
            : undefined;
        corruptedRowIds.push(rawId !== undefined && rawId !== null ? String(rawId) : 'unknown');
      }
    }

    return {
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {}),
      ...(corruptedRowIds.length > 0 || cursorCorrupted
        ? {
            rawPageCount: pageRawDocs.length,
            corruptedRowIds,
            cursorCorrupted
          }
        : {})
    };
  }

  protected async deleteOneCount(filter: FilterQuery<TDoc>, txOpts: MongoTxOpts): Promise<number> {
    const res = await this.model.deleteOne(filter, txOpts);
    return res.deletedCount ?? 0;
  }

  protected async deleteManyCount(filter: FilterQuery<TDoc>, txOpts: MongoTxOpts): Promise<number> {
    const res = await this.model.deleteMany(filter, txOpts);
    return res.deletedCount ?? 0;
  }

  /**
   * 强事务分页删除并返回轻量投影列（仅允许在活跃事务内调用，fail-closed 拒绝无事务或非法 limit），
   * 保证返回的元数据（如 S3 外置对象键）与本事务实际删除的行严格一致。
   */
  protected async deleteManyPageReturning({
    filter,
    limit,
    extraProjection,
    txOpts
  }: {
    filter: FilterQuery<TDoc>;
    limit: number;
    extraProjection?: Record<string, 1>;
    txOpts: MongoTxOpts;
  }): Promise<{ deletedCount: number; rows: Array<Record<string, unknown>> }> {
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        `deleteManyPageReturning on Mongo collection "${this.tableName}" requires an active transaction`
      );
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MONGO_DELETE_BATCH_LIMIT) {
      throw new RangeError('Invalid deletion page size');
    }
    const projection: Record<string, 1> = extraProjection
      ? { _id: 1, ...extraProjection }
      : { _id: 1 };
    const rows = await this.model
      .find(filter, projection, { ...txOpts, limit, batchSize: limit })
      .read('primary')
      .lean<Array<Record<string, unknown>>>();
    if (!rows.length) return { deletedCount: 0, rows: [] };
    const result = await this.model.deleteMany(
      { ...filter, _id: { $in: rows.map((row) => row._id) } },
      { ...txOpts, hint: { _id: 1 } }
    );
    return { deletedCount: result.deletedCount ?? 0, rows };
  }

  /**
   * 每次只投影一页主键，按原范围复核后删除。已删行自然退出结果集，故始终取首页。
   * 无需排序或 skip。事务外并发清理时应循环到本页无记录，再推进其他表。
   */
  protected async deleteManyPage({
    filter,
    limit,
    txOpts
  }: {
    filter: FilterQuery<TDoc>;
    limit: number;
    txOpts: MongoTxOpts;
  }) {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MONGO_DELETE_BATCH_LIMIT) {
      throw new RangeError('Invalid deletion page size');
    }
    // 事务外可能被并发任务抢先删完整页。只有选页本身为空才表示范围已经清空。
    while (true) {
      const rows = await this.model
        .find(filter, { _id: 1 }, { ...txOpts, limit, batchSize: limit })
        .read('primary')
        .lean();
      if (!rows.length) return 0;
      const result = await this.model.deleteMany(
        { ...filter, _id: { $in: rows.map((row) => row._id) } },
        { ...txOpts, hint: { _id: 1 } }
      );
      if (result.deletedCount > 0) return result.deletedCount;
    }
  }

  /** 按分片执行 `$in` 批量删除（单元素自动退化为等值）。 */
  protected async deleteManyByInChunks<TValue>({
    values,
    buildFilter,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    txOpts
  }: {
    values: readonly TValue[];
    buildFilter: (chunkFilter: TValue | { $in: TValue[] }) => FilterQuery<TDoc>;
    chunkSize?: number;
    txOpts: MongoTxOpts;
  }): Promise<number> {
    let deleted = 0;
    for (const chunk of this.chunkBatch(values, chunkSize)) {
      deleted += await this.deleteManyCount(buildFilter(buildEqOrInFilter(chunk)), txOpts);
    }
    return deleted;
  }

  /**
   * 有界过期记录分批清理：
   * 沿时间索引有序投影 `_id` 防全表扫描与内存 `SORT`，删除时可选二次校验 `dateField <= cutoff` 防并发续期误删。
   */
  protected async deleteExpiredBatch({
    dateField,
    before,
    limit,
    defaultLimit,
    maxLimit = MAX_MONGO_DELETE_BATCH_LIMIT,
    recheckDateOnDelete = true,
    txOpts
  }: {
    dateField: keyof TDoc & string;
    before?: Date;
    limit?: number;
    defaultLimit: number;
    maxLimit?: number;
    recheckDateOnDelete?: boolean;
    txOpts: MongoTxOpts;
  }): Promise<number> {
    const validBefore = before !== undefined ? PersistedDateSchema.parse(before) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
      return 0;
    }
    const safeLimit = clampQueryLimit(limit, { defaultLimit, maxLimit });
    const cutoff = validBefore ?? (await this.getServerTime());

    const expiredDocs = await this.model
      .find(
        { [dateField]: { $lte: cutoff } } as FilterQuery<TDoc>,
        { _id: 1 },
        {
          ...txOpts,
          sort: { [dateField]: 1 },
          limit: safeLimit
        }
      )
      .lean();
    if (expiredDocs.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: expiredDocs.map((doc) => doc._id),
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      txOpts,
      buildFilter: (idFilter) =>
        (recheckDateOnDelete
          ? { _id: idFilter, [dateField]: { $lte: cutoff } }
          : { _id: idFilter }) as FilterQuery<TDoc>
    });
  }

  // ---------------------------------------------------------------------------
  // 3. 批量写入与原子 Upsert 原语
  // ---------------------------------------------------------------------------

  /** 顺序分片插入并通过 `parseRow` Fail-Fast 归一化返回（事务内顺序执行防会话并发冲突）。 */
  protected insertChunked<TInsert extends Record<string, unknown>>(
    params: MongoInsertChunkedOptions<TInsert> & { readSchema?: undefined }
  ): Promise<z.output<TReadSchema>[]>;
  protected insertChunked<TInsert extends Record<string, unknown>, TSchema extends z.ZodTypeAny>(
    params: MongoInsertChunkedOptions<TInsert> & { readSchema: TSchema }
  ): Promise<z.output<TSchema>[]>;
  protected async insertChunked<
    TInsert extends Record<string, unknown>,
    TSchema extends z.ZodTypeAny = TReadSchema
  >({
    docs,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    readSchema,
    tx,
    txOpts
  }: MongoInsertChunkedOptions<TInsert> & { readSchema?: TSchema }): Promise<
    Array<z.output<TReadSchema> | z.output<TSchema>>
  > {
    const resolvedTxOpts = txOpts ?? this.txOpts(tx);
    const parsedDocs: Array<z.output<TReadSchema> | z.output<TSchema>> = [];
    for (const chunk of this.chunkBatch(docs, chunkSize)) {
      const inserted = await this.withUniqueConflict(() =>
        this.model.insertMany(chunk, { ...resolvedTxOpts, ordered: true })
      );
      for (const doc of inserted) {
        parsedDocs.push(this.parseRow(doc.toObject(), readSchema));
      }
    }
    return parsedDocs;
  }

  /** 无水合分片批量直写（仅返回插入条数），用于大批量写入且调用方不消费 DTO 的场景。 */
  protected async insertChunkedCount<TInsert extends Record<string, unknown>>({
    docs,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    txOpts
  }: {
    docs: readonly TInsert[];
    chunkSize?: number;
    txOpts: MongoTxOpts;
  }): Promise<number> {
    let insertedCount = 0;
    for (const chunk of this.chunkBatch(docs, chunkSize)) {
      const res = await this.withUniqueConflict(() =>
        this.model.collection.insertMany(chunk as Record<string, unknown>[], {
          ...txOpts,
          ordered: true
        })
      );
      insertedCount += res.insertedCount ?? chunk.length;
    }
    return insertedCount;
  }

  /**
   * 分片批量幂等 upsert（复用单一 `runWithUniqueConflictRetry` 状态机与 `extractCollidingBulkIndices`）：
   * - `retryMode = 'all'`（默认）：适用于 `$set` 幂等覆盖，并发唯一键冲突时整片重试；
   * - `retryMode = 'collidingOnly'`：适用于包含 `$inc` 等非幂等累加操作的批量 upsert，
   *   非事务下仅提取 `writeErrors[].index` 对应的冲突子集重试，避免对已成功项重复累加。
   */
  protected async bulkUpsertChunked({
    operations,
    uniqueKeyFields,
    chunkSize = DEFAULT_MONGO_INSERT_CHUNK_SIZE,
    maxNonTxAttempts = DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS,
    retryMode = 'all',
    canRetryOperation,
    uniqueConflictConstraint,
    txOpts
  }: MongoBulkUpsertOptions<TDoc>): Promise<void> {
    if (uniqueKeyFields.length === 0) {
      throw new RangeError('bulkUpsertChunked uniqueKeyFields must not be empty');
    }
    assertValidMaxNonTxAttempts(maxNonTxAttempts);

    const toBulkOp = (
      operation: MongoBulkUpsertOperation<TDoc>
    ): AnyBulkWriteOperation<Record<string, unknown>> => ({
      updateOne: {
        filter: operation.filter as Record<string, unknown>,
        update: operation.update,
        upsert: true
      }
    });

    for (const chunk of this.chunkBatch(operations, chunkSize)) {
      let pendingOps = [...chunk];
      await this.runWithUniqueConflictRetry({
        txOpts,
        maxNonTxAttempts,
        operationName: 'bulk upsert',
        uniqueConflictConstraint,
        isTargetConflict: (error) =>
          this.isPureBulkUniqueConflictOnFields({ error, fields: uniqueKeyFields }),
        isOtherUniqueConflict: isPureMongoDuplicateKeyBulkError,
        ...(retryMode === 'collidingOnly'
          ? {
              prepareRetry: (error) => {
                const indices = extractCollidingBulkIndices(error, pendingOps.length);
                if (indices === null) {
                  return false;
                }
                const nextOps: MongoBulkUpsertOperation<TDoc>[] = [];
                for (const idx of indices) {
                  const candidate = pendingOps[idx];
                  if (
                    candidate === undefined ||
                    (canRetryOperation !== undefined && !canRetryOperation(candidate))
                  ) {
                    return false;
                  }
                  nextOps.push(candidate);
                }
                pendingOps = nextOps;
                return true;
              }
            }
          : {}),
        run: (activeTx) =>
          this.model
            .bulkWrite<Record<string, unknown>>(pendingOps.map(toBulkOp), {
              ...txOpts,
              ordered: activeTx
            })
            .then(() => undefined)
      });
    }
  }

  /**
   * 原子 `findOneAndUpdate({ upsert: true, returnDocument: 'after' })` 封装：
   * 仅接受等值唯一键 `uniqueKey`，防覆写既有 `_id` 或唯一键字段，复用统一唯一键并发冲突重试策略。
   */
  protected upsertRow(
    params: MongoUpsertRowOptions<TDoc> & { readSchema?: undefined }
  ): Promise<z.output<TReadSchema>>;
  protected upsertRow<TSchema extends z.ZodTypeAny>(
    params: MongoUpsertRowOptions<TDoc> & { readSchema: TSchema }
  ): Promise<z.output<TSchema>>;
  protected async upsertRow<TSchema extends z.ZodTypeAny = TReadSchema>({
    uniqueKey,
    set,
    unset,
    setOnInsert,
    insertId,
    projection,
    readSchema,
    maxNonTxAttempts = DEFAULT_MONGO_UPSERT_MAX_ATTEMPTS,
    tx,
    txOpts
  }: MongoUpsertRowOptions<TDoc> & { readSchema?: TSchema }): Promise<
    z.output<TReadSchema> | z.output<TSchema>
  > {
    const parsePrimaryKeyId = (value: unknown): string => {
      if (value instanceof Types.ObjectId) {
        return normalizeEntityId(value.toHexString());
      }
      if (typeof value === 'string' && isValidEntityId(value)) {
        return normalizeEntityId(value);
      }
      throw new RangeError('upsertRow uniqueKey._id must be an ObjectId or valid EntityId');
    };

    const assertNoKeyOverlap = ({
      payload,
      payloadName,
      uniqueKeyFields
    }: {
      payload?: Record<string, unknown>;
      payloadName: 'set' | 'unset' | 'setOnInsert';
      uniqueKeyFields: readonly string[];
    }) => {
      if (payload === undefined) {
        return;
      }
      for (const field of Object.keys(payload)) {
        if (hasFieldPathOverlap(field, '_id')) {
          throw new RangeError(
            payloadName === 'setOnInsert'
              ? 'upsertRow setOnInsert must not include _id; pass insertId or uniqueKey._id instead'
              : `upsertRow ${payloadName} payload must not mutate _id`
          );
        }
        if (uniqueKeyFields.some((keyField) => hasFieldPathOverlap(field, keyField))) {
          throw new RangeError(
            `upsertRow ${payloadName} payload must not overlap uniqueKey field "${field}"`
          );
        }
      }
    };

    const resolvedTxOpts = txOpts ?? this.txOpts(tx);
    const rawUniqueKey: unknown = uniqueKey;
    if (typeof rawUniqueKey !== 'object' || rawUniqueKey === null || Array.isArray(rawUniqueKey)) {
      throw new RangeError('upsertRow uniqueKey must be a plain non-empty object');
    }
    const uniqueKeyProto = Object.getPrototypeOf(rawUniqueKey);
    if (uniqueKeyProto !== Object.prototype && uniqueKeyProto !== null) {
      throw new RangeError('upsertRow uniqueKey must be a plain non-empty object');
    }

    const entries = Object.entries(uniqueKey);
    if (entries.length === 0) {
      throw new RangeError('upsertRow uniqueKey must contain at least one field');
    }

    const filter: Record<string, MongoUpsertKeyValue> = {};
    const uniqueKeyFields: string[] = [];
    let primaryKeyId: string | undefined;

    if (Object.hasOwn(uniqueKey, '_id') && '_id' in uniqueKey) {
      if (entries.length !== 1) {
        throw new RangeError(
          'upsertRow primary-key mode only accepts { _id } without extra fields'
        );
      }
      primaryKeyId = parsePrimaryKeyId(uniqueKey._id);
      filter._id = this.oid(primaryKeyId);
      uniqueKeyFields.push('_id');
    } else {
      for (const [field, value] of entries) {
        if (!isValidMongoFieldPath(field)) {
          throw new RangeError(`Invalid upsertRow uniqueKey field: ${field}`);
        }
        if (!isValidUpsertKeyScalar(value)) {
          throw new RangeError(`Invalid upsertRow uniqueKey scalar value for field "${field}"`);
        }
        filter[field] = value;
        uniqueKeyFields.push(field);
      }
    }

    if (insertId !== undefined && !isValidEntityId(insertId)) {
      throw new RangeError(`Invalid upsertRow insertId: ${insertId}`);
    }
    const normalizedInsertId = insertId !== undefined ? normalizeEntityId(insertId) : undefined;
    if (
      primaryKeyId !== undefined &&
      normalizedInsertId !== undefined &&
      normalizedInsertId !== primaryKeyId
    ) {
      throw new RangeError(
        `upsertRow insertId (${normalizedInsertId}) conflicts with uniqueKey._id (${primaryKeyId})`
      );
    }

    assertNoKeyOverlap({ payload: set, payloadName: 'set', uniqueKeyFields });
    assertNoKeyOverlap({ payload: unset, payloadName: 'unset', uniqueKeyFields });
    assertNoKeyOverlap({ payload: setOnInsert, payloadName: 'setOnInsert', uniqueKeyFields });

    const resolvedInsertId = primaryKeyId ?? normalizedInsertId ?? createEntityId();
    const updateDoc: UpdateQuery<TDoc> = {
      ...(set !== undefined && Object.keys(set).length > 0 ? { $set: set } : {}),
      ...(unset !== undefined && Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      $setOnInsert: {
        ...setOnInsert,
        _id: this.oid(resolvedInsertId)
      }
    };

    return this.runWithUniqueConflictRetry({
      txOpts: resolvedTxOpts,
      maxNonTxAttempts,
      operationName: 'upsert',
      isTargetConflict: (error) =>
        this.isUniqueConflictOnFields({ error, fields: uniqueKeyFields }),
      isOtherUniqueConflict: isDbUniqueConflictError,
      run: async () => {
        const doc = await this.model
          .findOneAndUpdate(filter, updateDoc, {
            ...resolvedTxOpts,
            upsert: true,
            returnDocument: 'after',
            ...(projection !== undefined ? { projection } : {})
          })
          .lean();
        return this.parseRow(doc, readSchema);
      }
    });
  }
}
