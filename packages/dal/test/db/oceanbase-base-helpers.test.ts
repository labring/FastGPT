import { format as formatMysqlSql } from 'mysql2';
import { sql } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { OwnerPermissionVal } from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbBoundedDeleteBudgetError,
  DbConfigurationError,
  DbError,
  DbTransactionConflictError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { MAX_UTC_TIMESTAMP_OFFSET_MS } from '@fastgpt/dal/db/parse';
import { ChatFavouriteAppRepoToken } from '@fastgpt/dal/db/repos/chatFavouriteApp/repo';
import {
  assertValidOceanBaseChunkSize,
  buildOceanBaseFixedOffsetDatetimeSql,
  buildOceanBaseTimezoneChunks,
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  decodeOceanBaseThreeStateJson,
  decodeOceanBaseThreeStateString,
  DEFAULT_OCEANBASE_NON_TX_DELETE_BATCH_SIZE,
  escapeOceanBaseLikePattern,
  extractOceanBaseDuplicateKeyName,
  getOceanBaseExecutor,
  isOceanBasePlainObject,
  isOceanBaseUniqueConflictOnKey,
  MAX_OCEANBASE_BIND_PARAMS,
  MAX_OCEANBASE_DELETE_BATCH_LIMIT,
  MAX_OCEANBASE_INSERT_CHUNK_SIZE,
  minimizeOceanBasePlainObjectForCreate,
  OCEANBASE_LIKE_ESCAPE_CHAR,
  mergeSortedPartitionWindow,
  OceanBaseRepositoryBase,
  parseOceanBaseIntegerColumn,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  parseOceanBaseUtcDate,
  parseOceanBaseUtf8Binary,
  pushBoundedTopK,
  queryOceanBaseServerTime,
  sqlBitmaskClear,
  sqlBitmaskHasAll,
  sqlBitmaskHasAny,
  sqlBitmaskHasNone,
  sqlBitmaskOr,
  sqlBinaryEq,
  sqlBinaryIn,
  sqlBinaryLikeWithEscape,
  sqlBinaryNotEquals,
  sqlCaseInsensitiveContains,
  sqlIndexedBinaryEq,
  sqlLikeWithEscape,
  sqlOceanBaseBinary,
  sqlOceanBaseExactSha256Match,
  sqlOceanBaseJson,
  sqlOceanBaseJsonLiteral,
  sqlOceanBaseNullableJson,
  sqlOceanBaseNullableUtf8Bin,
  sqlOceanBaseUtf8Bin,
  sqlOceanBaseVarbinaryIn,
  utcTimestampOffsetExpr
} from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, DbRuntime } from '@fastgpt/dal/db/runtime';
import {
  buildDbTimezoneChunks,
  parseDbTimezoneSpec,
  type DbTimezoneOffsetSchedule
} from '@fastgpt/dal/db/timezone';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { createMockOceanBaseKysely, createOceanBaseTestHarness } from '@fastgpt/dal/testing';

const HelperRowSchema = z.object({
  _id: z.string(),
  code: z.string(),
  score: z.number(),
  perm: z.number().nullable(),
  status: z.string()
});

type HelperRow = z.infer<typeof HelperRowSchema>;

type HelperChildRow = {
  parent_id: string;
  tag: string;
};

type HelperDatabase = {
  ob_helper_items: HelperRow;
  ob_helper_item_tags: HelperChildRow;
};

const OB_HELPER_ITEMS_DDL = `CREATE TABLE IF NOT EXISTS \`ob_helper_items\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`code\` VARCHAR(64) NOT NULL,
  \`score\` INT NOT NULL,
  \`perm\` BIGINT NULL,
  \`status\` VARCHAR(32) NOT NULL,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_ob0_items_code\` (\`code\`),
  KEY \`fg_ob0_items_status\` (\`status\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

const OB_HELPER_ITEM_TAGS_DDL = `CREATE TABLE IF NOT EXISTS \`ob_helper_item_tags\` (
  \`parent_id\` VARCHAR(24) NOT NULL,
  \`tag\` VARCHAR(64) NOT NULL,
  PRIMARY KEY (\`parent_id\`, \`tag\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

const expectUniqueConflict = (
  error: unknown,
  expected: { table: string; constraint?: string }
): DbUniqueConflictError => {
  expect(error).toBeInstanceOf(DbUniqueConflictError);
  if (!(error instanceof DbUniqueConflictError)) {
    throw new Error('Expected DbUniqueConflictError');
  }
  expect(error).toMatchObject(expected);
  return error;
};

class TestHelperOceanBaseRepository extends OceanBaseRepositoryBase<
  HelperDatabase,
  'ob_helper_items',
  typeof HelperRowSchema
> {
  constructor(runtime?: DbRuntime) {
    super({
      tableName: 'ob_helper_items',
      readSchema: HelperRowSchema,
      runtime
    });
  }

  insertItems(params: {
    rows: readonly HelperRow[] | (() => readonly HelperRow[]);
    chunkSize?: number;
    ignore?: boolean;
    constraint?: string;
    tx?: DbSession;
  }) {
    return this.insertChunked(params);
  }

  insertChildTags(params: {
    rows: readonly HelperChildRow[];
    chunkSize?: number;
    ignore?: boolean;
    constraint?: string;
    tx?: DbSession;
  }) {
    return this.insertChunked({
      table: 'ob_helper_item_tags',
      ...params
    });
  }

  upsertChildTag(params: {
    values: HelperChildRow;
    update: Partial<HelperChildRow>;
    constraint?: string;
    tx?: DbSession;
  }) {
    return this.upsertRow({
      table: 'ob_helper_item_tags',
      values: params.values,
      update: params.update,
      constraint: params.constraint,
      tx: params.tx
    });
  }

  upsertItem(params: {
    values: HelperRow;
    update:
      | Parameters<TestHelperOceanBaseRepository['upsertRow']>[0]['update']
      | ((eb: any) => Record<string, unknown>);
    constraint?: string;
    tx?: DbSession;
  }) {
    return this.upsertRow({
      values: params.values,
      update: params.update as Parameters<TestHelperOceanBaseRepository['upsertRow']>[0]['update'],
      constraint: params.constraint,
      tx: params.tx
    });
  }

  lockPending({ tx, limit, skipLocked }: { tx: DbSession; limit?: number; skipLocked?: boolean }) {
    return this.selectForUpdate({
      tx,
      limit,
      skipLocked,
      buildQuery: (db) =>
        db
          .selectFrom('ob_helper_items')
          .selectAll()
          .where('status', '=', 'pending')
          .orderBy('_id', 'asc')
    });
  }

  lockPendingWithoutTx() {
    const selectFn = Reflect.get(this, 'selectForUpdate') as (params: {
      tx?: DbSession;
      buildQuery: (db: any) => any;
    }) => Promise<HelperRow[]>;
    return selectFn.call(this, {
      tx: undefined,
      buildQuery: (db) =>
        db.selectFrom('ob_helper_items').selectAll().where('status', '=', 'pending')
    });
  }

  claimNextPending({
    worker,
    windowSize,
    tx
  }: {
    worker: string;
    windowSize?: number;
    tx?: DbSession;
  }) {
    return this.claimOneWithSkipLocked<string, HelperRow, string>({
      tx,
      windowSize,
      listCandidates: async ({ db, limit, cursor }) => {
        let query = db.selectFrom('ob_helper_items').select('_id').where('status', '=', 'pending');
        if (cursor !== undefined) {
          query = query.where('_id', '>', cursor);
        }
        const rows = await query.orderBy('_id', 'asc').limit(limit).execute();
        return rows.map((row) => row._id);
      },
      lockCandidate: (db, candidateId) =>
        db
          .selectFrom('ob_helper_items')
          .selectAll()
          .where('_id', '=', candidateId)
          .where('status', '=', 'pending'),
      onClaimed: async (row, activeTx) => {
        await this.db(activeTx)
          .updateTable('ob_helper_items')
          .set({ status: `claimed:${worker}` })
          .where('_id', '=', row._id)
          .execute();
        return row._id;
      }
    });
  }

  async claimWithDateCursorStall({ epochMs, tx }: { epochMs: number; tx?: DbSession }) {
    let listCalls = 0;
    const result = await this.claimOneWithSkipLocked<Date, HelperRow, string>({
      tx,
      windowSize: 1,
      maxWindows: 3,
      listCandidates: async () => {
        listCalls += 1;
        return [new Date(epochMs)];
      },
      lockCandidate: (db, candidateKey) =>
        db
          .selectFrom('ob_helper_items')
          .selectAll()
          .where('_id', '=', `missing-${candidateKey.getTime()}`),
      onClaimed: async () => 'unreachable'
    });
    return { result, listCalls };
  }

  runWithUniqueConflict<T>(
    fn: () => Promise<T>,
    options?: { constraint?: string; message?: string }
  ): Promise<T> {
    return this.withUniqueConflict(fn, options);
  }

  matchesUniqueKey(
    error: unknown,
    keyNames: readonly string[],
    table?: keyof HelperDatabase & string
  ): boolean {
    return this.isUniqueConflictOnKey({ error, table, keyNames });
  }

  findById(id: string, tx?: DbSession) {
    return this.readDb({ tx })
      .selectFrom('ob_helper_items')
      .selectAll()
      .where('_id', '=', id)
      .executeTakeFirst();
  }

  findWithBitmask(mode: 'all' | 'any' | 'none', mask: number) {
    const predicate =
      mode === 'all'
        ? sqlBitmaskHasAll('perm', mask)
        : mode === 'any'
          ? sqlBitmaskHasAny('perm', mask)
          : sqlBitmaskHasNone('perm', mask);
    return this.readDb()
      .selectFrom('ob_helper_items')
      .select(['_id', 'perm'])
      .where(predicate)
      .orderBy('_id', 'asc')
      .execute();
  }

  updateBitmask(id: string, mode: 'or' | 'clear', mask: number) {
    return this.db()
      .updateTable('ob_helper_items')
      .set({
        perm: mode === 'or' ? sqlBitmaskOr('perm', mask) : sqlBitmaskClear('perm', mask)
      })
      .where('_id', '=', id)
      .execute();
  }

  async runInDomainTx<T>(
    tx: DbSession | undefined,
    fn: (
      executor: ReturnType<TestHelperOceanBaseRepository['db']>,
      activeTx: DbSession
    ) => Promise<T>
  ): Promise<T> {
    const writeTx = this.prepareWriteTx(tx);
    return writeTx.run(fn);
  }

  readServerTime(tx?: DbSession): Promise<Date> {
    return this.getServerTime(tx);
  }

  findByCodePrefix(prefix: string, tx?: DbSession): Promise<HelperRow[]> {
    const executor = this.readDb({ tx });
    return executor
      .selectFrom('ob_helper_items')
      .selectAll()
      .where(sqlLikeWithEscape('code', `${escapeOceanBaseLikePattern(prefix)}%`))
      .orderBy('_id', 'asc')
      .execute();
  }

  checkIsInActiveTransaction(tx?: DbSession): boolean {
    return this.isInActiveTransaction(tx);
  }

  deleteBounded(params: {
    batchSize?: number;
    maxRows?: number;
    executeBatch: (limit: number) => Promise<{ numDeletedRows?: bigint }>;
  }): Promise<number> {
    return this.deleteInBoundedBatches(params);
  }

  deletePage(params: {
    limit: number;
    status: string;
    orderByColumns?: readonly (keyof HelperRow & string)[];
    idChunkSize?: number;
    tx?: DbSession;
  }): Promise<number> {
    return this.deleteManyPage({
      limit: params.limit,
      orderByColumns: params.orderByColumns,
      idChunkSize: params.idChunkSize,
      applyScope: (eb) => eb('status', '=', params.status),
      tx: params.tx
    });
  }
}

describe('@fastgpt/dal/db/oceanbase/base Kysely primitives (L0)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('validates chunk sizes and extracts duplicate key names fail-closed without parsing user values', () => {
    expect(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE).toBe(500);
    expect(MAX_OCEANBASE_INSERT_CHUNK_SIZE).toBe(5000);
    expect(() => assertValidOceanBaseChunkSize(1)).not.toThrow();
    expect(() => assertValidOceanBaseChunkSize(MAX_OCEANBASE_INSERT_CHUNK_SIZE)).not.toThrow();
    expect(() => assertValidOceanBaseChunkSize(0)).toThrow(RangeError);
    expect(() => assertValidOceanBaseChunkSize(-1)).toThrow(RangeError);
    expect(() => assertValidOceanBaseChunkSize(1.5)).toThrow(RangeError);
    expect(() => assertValidOceanBaseChunkSize(MAX_OCEANBASE_INSERT_CHUNK_SIZE + 1)).toThrow(
      RangeError
    );

    const dupPrimary = Object.assign(
      new Error("Duplicate entry '670000000000000000000001' for key 'ob_helper_items.PRIMARY'"),
      { errno: 1062, code: 'ER_DUP_ENTRY' }
    );
    expect(extractOceanBaseDuplicateKeyName(dupPrimary)).toBe('PRIMARY');
    expect(isOceanBaseUniqueConflictOnKey({ error: dupPrimary, keyNames: ['PRIMARY'] })).toBe(true);
    expect(
      isOceanBaseUniqueConflictOnKey({ error: dupPrimary, keyNames: ['fg_ob0_items_code'] })
    ).toBe(false);

    // 恶意键值内含 `for key 'PRIMARY'` 字样时，锚定末尾提取真实索引名而非用户键值
    const spoofedValueDup = {
      errno: 1062,
      sqlMessage: "Duplicate entry 'foo' for key 'PRIMARY'' for key 'fg_ob0_items_code'"
    };
    expect(extractOceanBaseDuplicateKeyName(spoofedValueDup)).toBe('fg_ob0_items_code');
    expect(
      isOceanBaseUniqueConflictOnKey({
        error: spoofedValueDup,
        keyNames: ['PRIMARY']
      })
    ).toBe(false);

    // 缺失 1062 / ER_DUP_ENTRY 或无 keyName 证据时 fail-closed 返回 undefined / false
    expect(
      extractOceanBaseDuplicateKeyName(new Error("Duplicate entry 'x' for key 'PRIMARY'"))
    ).toBeUndefined();
    expect(isOceanBaseUniqueConflictOnKey({ error: dupPrimary, keyNames: [] })).toBe(false);

    // 已封装的 DbUniqueConflictError 优先复用 constraint 或沿 cause 链解析
    const wrapped = new DbUniqueConflictError({
      table: 'ob_helper_items',
      cause: dupPrimary
    });
    expect(extractOceanBaseDuplicateKeyName(wrapped)).toBe('PRIMARY');

    // 普通 Error 外层携带 `for key` 时，只解析自身携带 1062 / ER_DUP_ENTRY 的 cause 节点，不被外层文案覆盖
    const innerTagPrimaryDup = Object.assign(
      new Error("Duplicate entry '1-tag' for key 'tags.PRIMARY'"),
      { errno: 1062, code: 'ER_DUP_ENTRY' }
    );
    const outerPlainSpoof = new Error("Duplicate entry 'tag' for key 'items.fg_items_tag'", {
      cause: innerTagPrimaryDup
    });
    expect(extractOceanBaseDuplicateKeyName(outerPlainSpoof)).toBe('PRIMARY');
    expect(
      isOceanBaseUniqueConflictOnKey({
        error: outerPlainSpoof,
        table: 'tags',
        keyNames: ['PRIMARY']
      })
    ).toBe(true);
    expect(
      isOceanBaseUniqueConflictOnKey({
        error: outerPlainSpoof,
        table: 'items',
        keyNames: ['fg_items_tag']
      })
    ).toBe(false);

    // 内层 1062 缺失 `for key` 时，外层普通 Error 的 `for key` 同样不得命中
    const outerOverOpaqueInner = new Error("Duplicate entry 'tag' for key 'items.fg_items_tag'", {
      cause: { errno: 1062, code: 'ER_DUP_ENTRY', message: 'Duplicate entry' }
    });
    expect(extractOceanBaseDuplicateKeyName(outerOverOpaqueInner)).toBeUndefined();
    expect(
      isOceanBaseUniqueConflictOnKey({
        error: outerOverOpaqueInner,
        table: 'items',
        keyNames: ['fg_items_tag']
      })
    ).toBe(false);

    // Mongo E11000 错误即使文案形似 MySQL `for key` 也不得被当作 OceanBase 键名解析
    const mongoDup = {
      code: 11000,
      message: "Duplicate entry 'x' for key 'items.PRIMARY'"
    };
    expect(extractOceanBaseDuplicateKeyName(mongoDup)).toBeUndefined();
  });

  it('binds UTF-8/binary buffers, hashes UTF-8 consistently, and enforces transaction checks in isInActiveTransaction', async () => {
    const codecMock = createMockOceanBaseKysely(() => ({ rows: [] }));
    const utf8BinCompiled = sqlOceanBaseUtf8Bin('a\\b').compile(codecMock.db);
    expect(utf8BinCompiled.sql).toBe('CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin');
    expect(utf8BinCompiled.parameters).toEqual([Buffer.from('a\\b', 'utf8')]);

    // 写路径可空字节绑定原语：null/undefined 统一写 SQL NULL，空串与反斜杠走 Buffer 字节绑定。
    expect(sqlOceanBaseNullableUtf8Bin(null)).toBeNull();
    expect(sqlOceanBaseNullableUtf8Bin(undefined)).toBeNull();
    const nullableEmptyCompiled = sqlOceanBaseNullableUtf8Bin('')!.compile(codecMock.db);
    expect(nullableEmptyCompiled.sql).toBe('CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin');
    expect(nullableEmptyCompiled.parameters).toEqual([Buffer.from('', 'utf8')]);
    const nullableSlashCompiled = sqlOceanBaseNullableUtf8Bin('a\\b')!.compile(codecMock.db);
    expect(nullableSlashCompiled.sql).toBe('CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin');
    expect(nullableSlashCompiled.parameters).toEqual([Buffer.from('a\\b', 'utf8')]);

    const binaryCompiled = sqlOceanBaseBinary('a\\b ').compile(codecMock.db);
    expect(binaryCompiled.sql).toBe('CAST(? AS BINARY)');
    expect(binaryCompiled.parameters).toEqual([Buffer.from('a\\b ', 'utf8')]);

    // sqlOceanBaseJsonLiteral 接收已序列化 JSON 文本，避免对 OB-15 等调用方双重编码
    const preEncodedCompiled = sqlOceanBaseJsonLiteral('{"k":"a\\\\b"}').compile(codecMock.db);
    expect(preEncodedCompiled.sql).toBe('CAST(CONVERT(? USING utf8mb4) AS JSON)');
    expect(preEncodedCompiled.parameters).toEqual([Buffer.from('{"k":"a\\\\b"}', 'utf8')]);

    // sqlOceanBaseJson 统一绑定 UTF-8 Buffer 并显式 CAST AS JSON，不可序列化顶层值 fail-closed 抛 TypeError
    const jsonNullCompiled = sqlOceanBaseJson(null).compile(codecMock.db);
    expect(jsonNullCompiled.sql).toBe('CAST(CONVERT(? USING utf8mb4) AS JSON)');
    expect(jsonNullCompiled.parameters).toEqual([Buffer.from('null', 'utf8')]);
    const jsonStringCompiled = sqlOceanBaseJson('a\\b"c').compile(codecMock.db);
    expect(jsonStringCompiled.sql).toBe('CAST(CONVERT(? USING utf8mb4) AS JSON)');
    expect(jsonStringCompiled.parameters).toEqual([Buffer.from(JSON.stringify('a\\b"c'), 'utf8')]);
    const jsonObjCompiled = sqlOceanBaseJson({ path: 'x\\y', q: '"' }).compile(codecMock.db);
    expect(jsonObjCompiled.parameters).toEqual([
      Buffer.from(JSON.stringify({ path: 'x\\y', q: '"' }), 'utf8')
    ]);
    expect(() => sqlOceanBaseJson(undefined)).toThrow(TypeError);
    expect(() => sqlOceanBaseJson(() => undefined)).toThrow(TypeError);
    expect(() => sqlOceanBaseJson(Symbol('skip'))).toThrow(TypeError);

    // utcTimestampOffsetExpr 校验正有限数及 MAX_UTC_TIMESTAMP_OFFSET_MS 安全上限，并拆分 DAY/SECOND/MICROSECOND 避免 SeekDB INT32 秒溢出
    const addSecCompiled = utcTimestampOffsetExpr(5_000, 'add').compile(codecMock.db);
    expect(addSecCompiled.sql).toBe('DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND)');
    expect(addSecCompiled.parameters).toEqual([5]);
    const addMicrosCompiled = utcTimestampOffsetExpr(500, 'add').compile(codecMock.db);
    expect(addMicrosCompiled.sql).toBe('DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? MICROSECOND)');
    expect(addMicrosCompiled.parameters).toEqual([500_000]);
    const addBothCompiled = utcTimestampOffsetExpr(1_250, 'add').compile(codecMock.db);
    expect(addBothCompiled.sql).toBe(
      'DATE_ADD(DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND), INTERVAL ? MICROSECOND)'
    );
    expect(addBothCompiled.parameters).toEqual([1, 250_000]);
    const subBothCompiled = utcTimestampOffsetExpr(1_250, 'sub').compile(codecMock.db);
    expect(subBothCompiled.sql).toBe(
      'DATE_SUB(DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? SECOND), INTERVAL ? MICROSECOND)'
    );
    expect(subBothCompiled.parameters).toEqual([1, 250_000]);
    const addDaySecMicroCompiled = utcTimestampOffsetExpr(86_401_250, 'add').compile(codecMock.db);
    expect(addDaySecMicroCompiled.sql).toBe(
      'DATE_ADD(DATE_ADD(DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? DAY), INTERVAL ? SECOND), INTERVAL ? MICROSECOND)'
    );
    expect(addDaySecMicroCompiled.parameters).toEqual([1, 1, 250_000]);
    const carrySecCompiled = utcTimestampOffsetExpr(1_999.9996, 'add').compile(codecMock.db);
    expect(carrySecCompiled.sql).toBe('DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? SECOND)');
    expect(carrySecCompiled.parameters).toEqual([2]);
    const carryDayCompiled = utcTimestampOffsetExpr(86_399_999.9996, 'add').compile(codecMock.db);
    expect(carryDayCompiled.sql).toBe('DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? DAY)');
    expect(carryDayCompiled.parameters).toEqual([1]);
    const subMicroOnlyCompiled = utcTimestampOffsetExpr(0.0001, 'sub').compile(codecMock.db);
    expect(subMicroOnlyCompiled.sql).toBe('UTC_TIMESTAMP(3)');
    expect(subMicroOnlyCompiled.parameters).toEqual([]);
    const maxAddCompiled = utcTimestampOffsetExpr(MAX_UTC_TIMESTAMP_OFFSET_MS, 'add').compile(
      codecMock.db
    );
    expect(maxAddCompiled.sql).toBe('DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? DAY)');
    expect(maxAddCompiled.parameters).toEqual([36_500]);
    const maxSubCompiled = utcTimestampOffsetExpr(MAX_UTC_TIMESTAMP_OFFSET_MS, 'sub').compile(
      codecMock.db
    );
    expect(maxSubCompiled.sql).toBe('DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ? DAY)');
    expect(maxSubCompiled.parameters).toEqual([36_500]);
    for (const invalidOffset of [
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      MAX_UTC_TIMESTAMP_OFFSET_MS + 1,
      1e15,
      Number.MAX_SAFE_INTEGER
    ]) {
      expect(() => utcTimestampOffsetExpr(invalidOffset, 'add')).toThrow(RangeError);
      expect(() => utcTimestampOffsetExpr(invalidOffset, 'sub')).toThrow(RangeError);
    }

    // pushBoundedTopK 容量、替换、同值与非法 limit 边界
    const cmpAsc = (a: { score: number; id: string }, b: { score: number; id: string }) =>
      a.score !== b.score ? a.score - b.score : compareOceanBaseUtf8(a.id, b.id);
    for (const invalidLimit of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        pushBoundedTopK({
          heap: [],
          item: { score: 1, id: 'a' },
          limit: invalidLimit,
          compare: cmpAsc
        })
      ).toThrow(RangeError);
    }
    const zeroHeap: Array<{ score: number; id: string }> = [];
    pushBoundedTopK({ heap: zeroHeap, item: { score: 1, id: 'a' }, limit: 0, compare: cmpAsc });
    expect(zeroHeap).toEqual([]);

    const topHeap: Array<{ score: number; id: string }> = [];
    for (const item of [
      { score: 5, id: 'e' },
      { score: 2, id: 'b' },
      { score: 4, id: 'd' },
      { score: 2, id: 'a' },
      { score: 3, id: 'c' },
      { score: 2, id: 'a' }, // 与当前边界同值，不应替换
      { score: 1, id: 'z' } // 优于堆顶，应替换最差项 (score=2, id='b')
    ]) {
      pushBoundedTopK({ heap: topHeap, item, limit: 3, compare: cmpAsc });
    }
    expect(topHeap).toHaveLength(3);
    expect([...topHeap].sort(cmpAsc)).toEqual([
      { score: 1, id: 'z' },
      { score: 2, id: 'a' },
      { score: 2, id: 'a' }
    ]);

    expect(hashStr('QA')).not.toBe(hashStr('QA '));
    expect(hashStr('QA ')).toBe('e590ad2e320564119e576d02c630c4d0722eb96b507f906c9349e97067be8bb4');

    const mock = createMockOceanBaseKysely(() => ({ rows: [], numAffectedRows: BigInt(1) }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) =>
        (nativeTx as typeof mock.db | undefined) ?? mock.db
    });

    const repo = new TestHelperOceanBaseRepository();

    expect(repo.checkIsInActiveTransaction(undefined)).toBe(false);

    const invalidTx = {} as DbSession;
    expect(() => repo.checkIsInActiveTransaction(invalidTx)).toThrow(DbConfigurationError);

    const wrongDialectTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      expect(() => repo.checkIsInActiveTransaction(wrongDialectTx.session)).toThrow(
        DbConfigurationError
      );
    } finally {
      wrongDialectTx.dispose('aborted');
    }

    const wrongDatasourceTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: mock.db
    });
    try {
      expect(() => repo.checkIsInActiveTransaction(wrongDatasourceTx.session)).toThrow(
        DbConfigurationError
      );
    } finally {
      wrongDatasourceTx.dispose('aborted');
    }

    const externalManaged = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: mock.db
    });
    try {
      expect(repo.checkIsInActiveTransaction(externalManaged.session)).toBe(true);
    } finally {
      externalManaged.dispose('committed');
    }
    expect(() => repo.checkIsInActiveTransaction(externalManaged.session)).toThrow(
      DbConfigurationError
    );
  });

  it('compiles insertChunked, upsertRow, selectForUpdate, claimOneWithSkipLocked, and enforces safety guards', async () => {
    const { db, queries } = createMockOceanBaseKysely((compiled) => {
      if (
        compiled.sql.includes('insert into `ob_helper_items`') &&
        compiled.parameters.includes('dup_code')
      ) {
        throw Object.assign(new Error("Duplicate entry 'dup_code' for key 'fg_ob0_items_code'"), {
          code: 'ER_DUP_ENTRY',
          errno: 1062
        });
      }
      if (
        compiled.sql.includes('insert into `ob_helper_item_tags`') &&
        compiled.parameters.includes('dup_child_pk')
      ) {
        throw Object.assign(
          new Error(
            "Duplicate entry '670000000000000000000001-dup_child_pk' for key 'ob_helper_item_tags.PRIMARY'"
          ),
          {
            code: 'ER_DUP_ENTRY',
            errno: 1062
          }
        );
      }
      if (
        compiled.sql.includes('insert into `ob_helper_item_tags`') &&
        compiled.parameters.includes('dup_child_opaque')
      ) {
        throw Object.assign(new Error('Duplicate entry'), {
          code: 'ER_DUP_ENTRY',
          errno: 1062
        });
      }
      if (
        compiled.sql.startsWith('select') &&
        (compiled.sql.includes('for update') || compiled.sql.includes('select `_id`')) &&
        !compiled.parameters.some(
          (param) => typeof param === 'string' && param.startsWith('missing-')
        )
      ) {
        return {
          rows: [
            {
              _id: '670000000000000000000001',
              code: 'c1',
              score: 10,
              perm: 4,
              status: 'pending'
            }
          ]
        };
      }
      return {
        rows: [],
        numAffectedRows: BigInt(Math.max(1, Math.floor(compiled.parameters.length / 5)))
      };
    });

    const txManaged = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: db
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) => (nativeTx as typeof db | undefined) ?? db,
      transactionRunner: async ({ execute }) => execute(db)
    });

    const repo = new TestHelperOceanBaseRepository();

    // 1. 空数组仍校验 tx 方言一致性与 chunkSize
    const mongoTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    await expect(repo.insertItems({ rows: [], tx: mongoTx.session })).rejects.toThrow(
      DbConfigurationError
    );
    await expect(repo.insertItems({ rows: [], chunkSize: 0 })).rejects.toThrow(RangeError);
    expect(await repo.insertItems({ rows: [] })).toBe(0);

    // 惰性 rows 工厂在 tx 方言或 chunkSize 校验失败时不会被调用；正常调用仅执行一次并支持空批次与多分片
    const rejectedFactory = vi.fn<() => readonly HelperRow[]>(() => {
      throw new Error('factory should not be invoked');
    });
    await expect(repo.insertItems({ rows: rejectedFactory, tx: mongoTx.session })).rejects.toThrow(
      DbConfigurationError
    );
    await expect(repo.insertItems({ rows: rejectedFactory, chunkSize: 0 })).rejects.toThrow(
      RangeError
    );
    expect(rejectedFactory).not.toHaveBeenCalled();

    const emptyFactory = vi.fn<() => readonly HelperRow[]>(() => []);
    const queriesBeforeEmpty = queries.length;
    expect(await repo.insertItems({ rows: emptyFactory })).toBe(0);
    expect(emptyFactory).toHaveBeenCalledTimes(1);
    expect(queries.length).toBe(queriesBeforeEmpty);

    const lazyRows: HelperRow[] = [11, 12, 13].map((i) => ({
      _id: `6700000000000000000000${i}`,
      code: `lc${i}`,
      score: i,
      perm: null,
      status: 'pending'
    }));
    const lazyFactory = vi.fn<() => readonly HelperRow[]>(() => lazyRows);
    await repo.insertItems({ rows: lazyFactory, chunkSize: 2 });
    expect(lazyFactory).toHaveBeenCalledTimes(1);
    expect(queries.length).toBe(queriesBeforeEmpty + 2);
    queries.length = 0;

    mongoTx.dispose('aborted');

    // 2. insertChunked 分片写 + 子表写 + ignore + 1062 映射
    const rows: HelperRow[] = [1, 2, 3].map((i) => ({
      _id: `67000000000000000000000${i}`,
      code: `c${i}`,
      score: i,
      perm: null,
      status: 'pending'
    }));
    await repo.insertItems({ rows, chunkSize: 2, ignore: true });
    expect(queries[0]?.sql).toContain('insert ignore into `ob_helper_items`');
    expect(queries[1]?.sql).toContain('insert ignore into `ob_helper_items`');

    await repo.insertChildTags({
      rows: [{ parent_id: rows[0]!._id, tag: 't1' }]
    });
    expect(queries[2]?.sql).toContain('insert into `ob_helper_item_tags`');

    let dupErr: unknown;
    try {
      await repo.insertItems({
        rows: [{ ...rows[0]!, code: 'dup_code' }]
      });
    } catch (error) {
      dupErr = error;
    }
    expectUniqueConflict(dupErr, {
      table: 'ob_helper_items',
      constraint: 'fg_ob0_items_code'
    });
    expect(repo.matchesUniqueKey(dupErr, ['fg_ob0_items_code'])).toBe(true);

    // 子表写入/upsert 返回 1062 时保留实际子表名，且真实驱动键名 PRIMARY 不被逻辑提示覆盖
    const childInsertDupErr = await repo
      .insertChildTags({
        rows: [{ parent_id: rows[0]!._id, tag: 'dup_child_pk' }],
        constraint: 'fg_child_code'
      })
      .catch((err) => err);
    expectUniqueConflict(childInsertDupErr, {
      table: 'ob_helper_item_tags',
      constraint: 'PRIMARY'
    });
    expect(repo.matchesUniqueKey(childInsertDupErr, ['PRIMARY'], 'ob_helper_item_tags')).toBe(true);
    expect(repo.matchesUniqueKey(childInsertDupErr, ['PRIMARY'], 'ob_helper_items')).toBe(false);
    expect(repo.matchesUniqueKey(childInsertDupErr, ['fg_child_code'])).toBe(false);

    const childUpsertDupErr = await repo
      .upsertChildTag({
        values: { parent_id: rows[0]!._id, tag: 'dup_child_pk' },
        update: { tag: 'dup_child_pk' },
        constraint: 'fg_child_code'
      })
      .catch((err) => err);
    expectUniqueConflict(childUpsertDupErr, {
      table: 'ob_helper_item_tags',
      constraint: 'PRIMARY'
    });
    expect(repo.matchesUniqueKey(childUpsertDupErr, ['PRIMARY'], 'ob_helper_item_tags')).toBe(true);
    expect(repo.matchesUniqueKey(childUpsertDupErr, ['fg_child_code'])).toBe(false);

    // 驱动未返回 `for key` 时记录逻辑提示，但精确索引匹配仍严格依赖服务端证据 fail-closed
    const opaqueChildErr = await repo
      .insertChildTags({
        rows: [{ parent_id: rows[0]!._id, tag: 'dup_child_opaque' }],
        constraint: 'fg_child_code'
      })
      .catch((err) => err);
    expectUniqueConflict(opaqueChildErr, {
      table: 'ob_helper_item_tags',
      constraint: 'fg_child_code'
    });
    expect(extractOceanBaseDuplicateKeyName(opaqueChildErr)).toBeUndefined();
    expect(repo.matchesUniqueKey(opaqueChildErr, ['fg_child_code'])).toBe(false);

    // withUniqueConflict 保留已匹配的 DbUniqueConflictError 实例引用
    const sameErr = await repo
      .runWithUniqueConflict(
        async () => {
          throw dupErr;
        },
        { constraint: 'fg_ob0_items_code' }
      )
      .catch((err) => err);
    expect(sameErr).toBe(dupErr);

    // withUniqueConflict 对普通外层 Error 包装内层 1062 时同样以底层驱动证据为准
    const innerTagPrimary = Object.assign(
      new Error("Duplicate entry '1-tag' for key 'ob_helper_item_tags.PRIMARY'"),
      { errno: 1062, code: 'ER_DUP_ENTRY' }
    );
    const outerSpoofedWrapper = new Error(
      "Duplicate entry 'tag' for key 'ob_helper_items.fg_items_tag'",
      {
        cause: innerTagPrimary
      }
    );
    const wrappedOuterErr = await repo
      .runWithUniqueConflict(() => Promise.reject(outerSpoofedWrapper), {
        constraint: 'fg_items_tag'
      })
      .catch((err) => err);
    expectUniqueConflict(wrappedOuterErr, {
      table: 'ob_helper_item_tags',
      constraint: 'PRIMARY'
    });
    expect(repo.matchesUniqueKey(wrappedOuterErr, ['PRIMARY'], 'ob_helper_item_tags')).toBe(true);
    expect(repo.matchesUniqueKey(wrappedOuterErr, ['fg_items_tag'], 'ob_helper_items')).toBe(false);

    // 3. upsertRow 校验空载荷/全 undefined/禁止修改 _id、编译 ON DUPLICATE KEY UPDATE
    await expect(repo.upsertItem({ values: rows[0]!, update: {} })).rejects.toThrow(
      'upsertRow update payload must not be empty'
    );
    await expect(
      repo.upsertItem({ values: rows[0]!, update: { code: undefined } })
    ).rejects.toThrow('upsertRow update payload must not be empty');
    await expect(
      repo.upsertItem({ values: rows[0]!, update: { _id: '670000000000000000000099' } })
    ).rejects.toThrow('upsertRow update payload must not mutate _id');
    await expect(
      repo.upsertItem({
        values: rows[0]!,
        update: () => ({ _id: '670000000000000000000099' })
      })
    ).rejects.toThrow('upsertRow update payload must not mutate _id');

    await repo.upsertItem({
      values: rows[0]!,
      update: { score: 99 }
    });
    expect(queries.at(-1)?.sql).toContain('on duplicate key update');

    // 4. selectForUpdate & claimOneWithSkipLocked（首行先校验会话/运行时，再校验数值边界）
    await expect(repo.lockPendingWithoutTx()).rejects.toBeInstanceOf(DbConfigurationError);
    const foreignMongoTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      await expect(
        repo.lockPending({ tx: foreignMongoTx.session, limit: 0 })
      ).rejects.toBeInstanceOf(DbConfigurationError);
      await expect(
        repo.claimNextPending({ worker: 'w1', windowSize: 0, tx: foreignMongoTx.session })
      ).rejects.toBeInstanceOf(DbConfigurationError);
      await expect(
        repo.upsertItem({
          values: rows[0]!,
          update: { score: 1 },
          tx: foreignMongoTx.session
        })
      ).rejects.toBeInstanceOf(DbConfigurationError);
    } finally {
      foreignMongoTx.dispose('aborted');
    }
    await expect(repo.lockPending({ tx: txManaged.session, limit: 0 })).rejects.toThrow(RangeError);
    await expect(repo.claimNextPending({ worker: 'w1', windowSize: 0 })).rejects.toThrow(
      RangeError
    );

    await repo.lockPending({ tx: txManaged.session, limit: 2, skipLocked: true });
    expect(queries.at(-1)?.sql).toContain('limit ? for update skip locked');

    await repo.lockPending({ tx: txManaged.session, limit: 1, skipLocked: false });
    expect(queries.at(-1)?.sql).toContain('limit ? for update');
    expect(queries.at(-1)?.sql).not.toContain('skip locked');

    const claimedId = await repo.claimNextPending({ worker: 'w1' });
    expect(claimedId).toBe('670000000000000000000001');
    expect(queries.at(-2)?.sql).toContain('for update skip locked');
    expect(queries.at(-1)?.sql).toContain('update `ob_helper_items`');

    // Date 游标返回同时间戳新 Date 实例时能识别停滞并在第 2 窗短路退出，不空转满 maxWindows=3
    const dateStall = await repo.claimWithDateCursorStall({
      epochMs: Date.parse('2026-12-17T08:00:00.000Z'),
      tx: txManaged.session
    });
    expect(dateStall).toEqual({ result: null, listCalls: 2 });

    // 绑定到非激活 DbRuntime 的仓储拒绝隐式开启事务
    const detachedRuntime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/other',
      oceanBaseExecutorResolver: () => db
    });
    const detachedRepo = new TestHelperOceanBaseRepository(detachedRuntime);
    await expect(
      detachedRepo.claimNextPending({ worker: 'w2', windowSize: 0 })
    ).rejects.toBeInstanceOf(DbConfigurationError);

    // 5. prepareWriteTx 复用外部 tx 或开启隐式事务，拒绝非激活 Runtime，parseOceanBaseJsonColumn 兼容双态
    const reused = await repo.runInDomainTx(txManaged.session, async (_exec, activeTx) => {
      expect(activeTx).toBe(txManaged.session);
      return 'reused-tx';
    });
    expect(reused).toBe('reused-tx');

    const implicit = await repo.runInDomainTx(undefined, async (_exec, activeTx) => {
      expect(activeTx.dialect).toBe('oceanbase');
      expect(activeTx.datasource).toBe('main');
      return 'implicit-tx';
    });
    expect(implicit).toBe('implicit-tx');

    await expect(
      detachedRepo.runInDomainTx(undefined, async () => 'unreachable')
    ).rejects.toBeInstanceOf(DbConfigurationError);

    expect(parseOceanBaseJsonColumn('{"a":1}')).toEqual({ a: 1 });
    expect(parseOceanBaseJsonColumn({ a: 1 })).toEqual({ a: 1 });
    expect(parseOceanBaseJsonColumn('not-json')).toBe('not-json');
    expect(parseOceanBaseJsonColumn(null)).toBeNull();
    expect(escapeOceanBaseLikePattern('a!b%c_d\\e')).toBe('a!!b!%c!_d\\e');

    const { db: likeDb } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const likeQuery = likeDb
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(
        sqlLikeWithEscape(
          sql`LOWER(${sql.ref('code')})`,
          `%${escapeOceanBaseLikePattern('a!b%c_d\\e😀')}%`
        )
      )
      .compile();
    expect(likeQuery.sql).toContain(
      "LOWER(`code`) LIKE CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin ESCAPE '!'"
    );
    expect(likeQuery.parameters).toHaveLength(1);
    const patternParam = likeQuery.parameters[0];
    expect(Buffer.isBuffer(patternParam)).toBe(true);
    if (!Buffer.isBuffer(patternParam)) {
      throw new Error('Expected Buffer parameter from sqlLikeWithEscape');
    }
    expect(patternParam.toString('utf8')).toBe('%a!!b!%c!_d\\e😀%');
    // mysql2 文本协议将 Buffer 格式化为 X'...' 十六进制字面量，避免 NO_BACKSLASH_ESCAPES 下反斜杠翻倍。
    const formatted = formatMysqlSql(likeQuery.sql, [patternParam]);
    expect(formatted).toContain(
      `CONVERT(X'${Buffer.from('%a!!b!%c!_d\\e😀%', 'utf8').toString('hex')}' USING utf8mb4)`
    );
    expect(formatted).not.toContain('\\\\');

    txManaged.dispose('committed');
  });

  it('validates and compiles SQL bitmask helpers safely including OwnerPermissionVal', () => {
    expect(() => sqlBitmaskHasAll('   ', 1)).toThrow(RangeError);
    expect(() => sqlBitmaskHasAll('.perm', 1)).toThrow(RangeError);
    expect(() => sqlBitmaskHasAll('a..b', 1)).toThrow(RangeError);
    expect(() => sqlBitmaskHasAll('perm', -1)).toThrow(RangeError);
    expect(() => sqlBitmaskHasAny('perm', 1.2)).toThrow(RangeError);
    expect(() => sqlBitmaskHasNone('perm', Number.NaN)).toThrow(RangeError);
    expect(() => sqlBitmaskOr('perm', Number.MAX_SAFE_INTEGER + 1)).toThrow(RangeError);
    expect(() => sqlBitmaskClear('perm', Number.POSITIVE_INFINITY)).toThrow(RangeError);

    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const allSql = db
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlBitmaskHasAll('perm', 0b110))
      .compile();
    expect(allSql.sql).toContain('(`perm` & ?) = ?');
    expect(allSql.parameters).toEqual([6, 6]);

    const anySql = db
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlBitmaskHasAny('rp.perm', OwnerPermissionVal))
      .compile();
    expect(anySql.sql).toContain('(`rp`.`perm` & ?) != 0');
    expect(anySql.parameters).toEqual([OwnerPermissionVal]);

    const noneSql = db
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlBitmaskHasNone('perm', 0b010))
      .compile();
    expect(noneSql.sql).toContain('(`perm` & ?) = 0');
    expect(noneSql.parameters).toEqual([2]);

    const orSql = db
      .updateTable('ob_helper_items')
      .set({ perm: sqlBitmaskOr('perm', 0b100) })
      .compile();
    expect(orSql.sql).toContain('(COALESCE(`perm`, 0) | ?)');

    const clearSql = db
      .updateTable('ob_helper_items')
      .set({ perm: sqlBitmaskClear('perm', 0b100) })
      .compile();
    expect(clearSql.sql).toContain('(COALESCE(`perm`, 0) & ~CAST(? AS UNSIGNED))');
  });

  it('escapes LIKE patterns without backslashes, compares UTF-8 byte order, chunks by param budget, and reads server time safely', async () => {
    expect(OCEANBASE_LIKE_ESCAPE_CHAR).toBe('!');
    expect(escapeOceanBaseLikePattern('a!b%c_d\\e')).toBe('a!!b!%c!_d\\e');
    expect(() => sqlLikeWithEscape('bad col', 'a%')).toThrow(RangeError);
    expect(() => sqlBinaryLikeWithEscape('bad col', 'a%')).toThrow(RangeError);

    const { db: mockDb } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const likeSql = mockDb
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlLikeWithEscape('code', `${escapeOceanBaseLikePattern('100%_!\\')}%`))
      .compile();
    expect(likeSql.sql).toContain(
      "`code` LIKE CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin ESCAPE '!'"
    );
    expect(likeSql.parameters).toEqual([Buffer.from('100!%!_!!\\%', 'utf8')]);

    const binaryLikeSql = mockDb
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlBinaryLikeWithEscape('code', `${escapeOceanBaseLikePattern('100%_!\\')}%`))
      .compile();
    expect(binaryLikeSql.sql).toContain("`code` LIKE ? ESCAPE '!'");
    expect(binaryLikeSql.sql).not.toContain('CONVERT(');
    expect(binaryLikeSql.parameters).toEqual([Buffer.from('100!%!_!!\\%', 'utf8')]);

    const rawLikeSql = mockDb
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlLikeWithEscape(sql`LOWER(\`code\`)`, '%foo%'))
      .compile();
    expect(rawLikeSql.sql).toContain(
      "LOWER(`code`) LIKE CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin ESCAPE '!'"
    );
    expect(rawLikeSql.parameters).toEqual([Buffer.from('%foo%', 'utf8')]);

    expect(() => sqlCaseInsensitiveContains('bad col', '')).toThrow(RangeError);
    expect(() => sqlCaseInsensitiveContains('bad col', 'a')).toThrow(RangeError);
    expect(() => sqlCaseInsensitiveContains('code', 'a\0b')).toThrow(RangeError);
    expect(() => sqlCaseInsensitiveContains('code', '\0')).toThrow(RangeError);

    const emptyContainsSql = mockDb
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlCaseInsensitiveContains('code', ''))
      .compile();
    expect(emptyContainsSql.sql).toContain('`code` IS NOT NULL');
    expect(emptyContainsSql.parameters).toEqual([]);

    const rawEmptyContainsSql = mockDb
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlCaseInsensitiveContains(sql`TRIM(\`code\`)`, ''))
      .compile();
    expect(rawEmptyContainsSql.sql).toContain('TRIM(`code`) IS NOT NULL');

    const ciContainsSql = mockDb
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlCaseInsensitiveContains('code', 'İstanbul'))
      .compile();
    expect(ciContainsSql.sql).toContain(
      "REGEXP_LIKE(`code`, CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin, 'c')"
    );
    expect(ciContainsSql.sql).not.toContain('utf8mb4_0900_as_ci');
    expect(ciContainsSql.parameters).toEqual([
      Buffer.from('İ[Ssſ][Tt][Aa][Nn][Bb][Uu][Ll]', 'utf8')
    ]);

    const compileContainsPattern = (literal: string): string => {
      const compiled = mockDb
        .selectFrom('ob_helper_items')
        .select('_id')
        .where(sqlCaseInsensitiveContains('code', literal))
        .compile();
      expect(compiled.sql).toContain(
        "REGEXP_LIKE(`code`, CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin, 'c')"
      );
      expect(compiled.sql).not.toContain('utf8mb4_0900_as_ci');
      const param = compiled.parameters[0];
      expect(Buffer.isBuffer(param)).toBe(true);
      return (param as Buffer).toString('utf8');
    };

    expect(compileContainsPattern('i\u0307stanbul')).toBe(
      '[Ii]\u0307[Ssſ][Tt][Aa][Nn][Bb][Uu][Ll]'
    );
    expect(compileContainsPattern('ΟΣ')).toBe('[Οο][Σςσ]');
    expect(compileContainsPattern('Σσς')).toBe('[Σςσ][Σςσ][Σςσ]');
    expect(compileContainsPattern('café')).toBe('[Cc][Aa][Ff][Éé]');
    expect(compileContainsPattern('研发A组')).toBe('研发[Aa]组');
    expect(compileContainsPattern('研发Ａ组')).toBe('研发[Ａａ]组');
    expect(compileContainsPattern('ßẞſKµΜμÅåÅ')).toBe(
      '[ßẞ][ßẞ][Ssſ][KkK][µΜμ][µΜμ][µΜμ][ÅåÅ][ÅåÅ][ÅåÅ]'
    );
    // Unicode 14.0.0 边界：Unicode 15+ 新增的折叠对（ɤ/Ɤ、Ᲊ/ᲊ）与 İ/ı 不得互折，保持单字符字面量。
    expect(compileContainsPattern('ɤꟋᲉᲊİı1①カかｶ')).toBe('ɤꟋᲉᲊİı1①カかｶ');
    expect(compileContainsPattern('a\\0b')).toBe('[Aa]\\\\0[Bb]');
    expect(compileContainsPattern('\\^$.*+?()[]{}|')).toBe(
      '\\\\\\^\\$\\.\\*\\+\\?\\(\\)\\[\\]\\{\\}\\|'
    );

    // 可空 UTF-8 字节写入透传 null，非空值走原始字节绑定
    expect(sqlOceanBaseNullableUtf8Bin(null)).toBeNull();
    expect(sqlOceanBaseNullableUtf8Bin('x\\y')).toBeDefined();
    expect(sqlOceanBaseNullableUtf8Bin('')).toBeDefined();

    // NO-PAD UTF-8 字节序：U+FFFF (EF BF BF) < U+1F600 😀 (F0 9F 98 80)，且区分尾空格 ('a' < 'a ')
    expect('\uFFFF' < '😀').toBe(false);
    expect(compareOceanBaseUtf8('\uFFFF', '😀')).toBeLessThan(0);
    expect(compareOceanBaseUtf8('😀', '\uFFFF')).toBeGreaterThan(0);
    expect(compareOceanBaseUtf8('a', 'a ')).toBeLessThan(0);
    expect(compareOceanBaseUtf8('same', 'same')).toBe(0);
    expect(['😀', 'b', 'a ', 'a', '\uFFFF'].sort(compareOceanBaseUtf8)).toEqual([
      'a',
      'a ',
      'b',
      '\uFFFF',
      '😀'
    ]);

    // 按绑定参数预算切批（防 OR × IN 乘积触发租户 OOM）
    expect(DEFAULT_OCEANBASE_MAX_BIND_PARAMS).toBe(1500);
    expect(MAX_OCEANBASE_BIND_PARAMS).toBe(10000);
    expect(
      chunkOceanBaseByParamBudget({
        items: [],
        estimateParams: () => 1
      })
    ).toEqual([]);
    expect(
      chunkOceanBaseByParamBudget({
        items: [
          { id: 'a', cost: 4 },
          { id: 'b', cost: 6 },
          { id: 'c', cost: 5 },
          { id: 'd', cost: 12 },
          { id: 'e', cost: 3 }
        ],
        estimateParams: (item) => item.cost,
        maxParams: 10
      }).map((batch) => batch.map((x) => x.id))
    ).toEqual([['a', 'b'], ['c'], ['d'], ['e']]);
    expect(() =>
      chunkOceanBaseByParamBudget({ items: [1], estimateParams: () => 1, maxParams: 0 })
    ).toThrow(RangeError);
    expect(() =>
      chunkOceanBaseByParamBudget({
        items: [1],
        estimateParams: () => 1,
        maxParams: MAX_OCEANBASE_BIND_PARAMS + 1
      })
    ).toThrow(RangeError);
    expect(() =>
      chunkOceanBaseByParamBudget({ items: [1], estimateParams: () => 0, maxParams: 10 })
    ).toThrow(RangeError);

    // getServerTime 兼容 Date、UTC 字符串，并对非法返回值 fail-closed；异方言会话在回调前被拒绝
    let serverTimeReply: unknown = new Date('2026-12-19T05:00:00.123Z');
    const { db: timeDb } = createMockOceanBaseKysely((compiled) => {
      if (compiled.sql.includes('UTC_TIMESTAMP(3)')) {
        return { rows: [{ now_utc: serverTimeReply }] };
      }
      return { rows: [] };
    });
    const runtime = configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) =>
        (nativeTx as typeof timeDb | undefined) ?? timeDb,
      transactionRunner: async ({ execute }) => execute(timeDb)
    });
    const repo = new TestHelperOceanBaseRepository(runtime);
    expect((await repo.readServerTime()).toISOString()).toBe('2026-12-19T05:00:00.123Z');

    serverTimeReply = '2026-12-19 05:00:00.456';
    expect((await repo.readServerTime()).toISOString()).toBe('2026-12-19T05:00:00.456Z');

    serverTimeReply = 'not-a-date';
    await expect(repo.readServerTime()).rejects.toBeInstanceOf(DbError);

    // parseOceanBaseUtcDate / queryOceanBaseServerTime 共享原语边界校验（兼容 dateStrings 与时区偏移，拒绝滚动日期）
    expect(parseOceanBaseUtcDate(new Date('2026-12-19T06:00:00.123Z'))?.toISOString()).toBe(
      '2026-12-19T06:00:00.123Z'
    );
    expect(parseOceanBaseUtcDate('2026-12-19 06:00:00.456')?.toISOString()).toBe(
      '2026-12-19T06:00:00.456Z'
    );
    expect(parseOceanBaseUtcDate('2026-12-19 06:00:00')?.toISOString()).toBe(
      '2026-12-19T06:00:00.000Z'
    );
    expect(parseOceanBaseUtcDate('2026-12-19T06:00:00.456789Z')?.toISOString()).toBe(
      '2026-12-19T06:00:00.456Z'
    );
    expect(parseOceanBaseUtcDate('2026-12-19T14:00:00.456+08:00')?.toISOString()).toBe(
      '2026-12-19T06:00:00.456Z'
    );
    expect(parseOceanBaseUtcDate('2026-12-19T14:00:00.456+0800')?.toISOString()).toBe(
      '2026-12-19T06:00:00.456Z'
    );
    expect(parseOceanBaseUtcDate('2024-02-29 00:00:00.000')?.toISOString()).toBe(
      '2024-02-29T00:00:00.000Z'
    );
    expect(parseOceanBaseUtcDate('0001-01-01 00:00:00.000')?.toISOString()).toBe(
      '0001-01-01T00:00:00.000Z'
    );
    for (const invalid of [
      'not-a-date',
      '2026-02-30 00:00:00.000',
      '2026-02-29 00:00:00.000',
      '2026-12-19 25:00:00.000',
      '2026-12-19T06:00:00+25:00',
      '0000-01-01 00:00:00',
      '2026-12-19T06:00:00.000z',
      new Date('invalid'),
      1766124000000,
      null,
      undefined
    ]) {
      expect(parseOceanBaseUtcDate(invalid), String(invalid)).toBeNull();
    }
    serverTimeReply = '2026-02-30 00:00:00.000';
    await expect(queryOceanBaseServerTime(timeDb)).rejects.toThrow(
      'OceanBase UTC_TIMESTAMP(3) returned invalid server time: 2026-02-30 00:00:00.000'
    );
    await expect(queryOceanBaseServerTime(timeDb, 'on "ob_helper_items"')).rejects.toThrow(
      'OceanBase UTC_TIMESTAMP(3) returned invalid server time on "ob_helper_items": 2026-02-30 00:00:00.000'
    );

    const foreignMongoTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    await expect(
      repo.runInDomainTx(foreignMongoTx.session, async () => 'nope')
    ).rejects.toBeInstanceOf(DbConfigurationError);
    foreignMongoTx.dispose('aborted');

    // 首行 prepareWriteTx(tx) 对照：
    // 1) 未注册执行器解析器时，非法 ID 早退方法仍立即抛 DbConfigurationError；
    // 2) 正常配置下非法 ID 早退返回 0 且不开事务、零 SQL；
    // 3) 外传有效 tx 执行完整查询时，执行器解析器全程仅调用 1 次（无重复 this.db(tx) 解析）且不开新事务。
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt'
    });
    const unconfiguredFavRepo = injectRepo(ChatFavouriteAppRepoToken);
    await expect(unconfiguredFavRepo.deleteByTeam({ teamId: 'bad' })).rejects.toBeInstanceOf(
      DbConfigurationError
    );

    await closeDbRuntime();
    let resolverCalls = 0;
    let txRunnerCalls = 0;
    const executedSqls: string[] = [];
    const { db: countingDb } = createMockOceanBaseKysely(async (compiled) => {
      executedSqls.push(compiled.sql);
      return { rows: [] };
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: ({ nativeTx }) => {
        resolverCalls += 1;
        return (nativeTx as typeof countingDb | undefined) ?? countingDb;
      },
      transactionRunner: async ({ execute }) => {
        txRunnerCalls += 1;
        return execute(countingDb);
      }
    });
    const configuredFavRepo = injectRepo(ChatFavouriteAppRepoToken);
    expect(await configuredFavRepo.deleteByTeam({ teamId: 'bad' })).toBe(0);
    expect(resolverCalls).toBe(1);
    expect(txRunnerCalls).toBe(0);
    expect(executedSqls).toEqual([]);

    resolverCalls = 0;
    const externalObTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: countingDb
    });
    try {
      expect(
        await configuredFavRepo.deleteByTeam({
          teamId: createEntityId(),
          tx: externalObTx.session
        })
      ).toBe(0);
      expect(resolverCalls).toBe(1);
      expect(txRunnerCalls).toBe(0);
      expect(executedSqls).toHaveLength(1);
    } finally {
      externalObTx.dispose('committed');
    }
  });

  it('parses DB-agnostic timezone specs strictly and builds bounded DST chunks without CONVERT_TZ', () => {
    const resolveScheduleOffsetSeconds = (schedule: DbTimezoneOffsetSchedule, at: Date): number => {
      const targetMs = at.getTime();
      let offsetSeconds = schedule.initialOffsetSeconds;
      for (const transition of schedule.transitions) {
        if (targetMs < transition.boundary.getTime()) {
          return offsetSeconds;
        }
        offsetSeconds = transition.offsetSeconds;
      }
      return offsetSeconds;
    };

    // 非法输入与越界偏移 fail-closed 抛 DbConfigurationError
    for (const badTz of [
      '',
      '   ',
      'Invalid/NonExistentZone',
      'Mock/NullBucket',
      '+25:00',
      '+08:60',
      '-24:00',
      '+08:00:00'
    ]) {
      expect(() => parseDbTimezoneSpec(badTz)).toThrow(DbConfigurationError);
    }

    // UTC 别名统一归零
    for (const alias of ['Z', 'z', 'UTC', 'utc', 'GMT', 'gmt', 'Etc/UTC', 'Etc/GMT']) {
      expect(parseDbTimezoneSpec(alias)).toEqual({
        kind: 'fixed',
        canonicalTimezone: 'UTC',
        offsetSeconds: 0
      });
    }

    // 固定偏移格式归一化
    expect(parseDbTimezoneSpec('+08:00')).toEqual({
      kind: 'fixed',
      canonicalTimezone: '+08:00',
      offsetSeconds: 28_800
    });
    expect(parseDbTimezoneSpec('+0800')).toEqual({
      kind: 'fixed',
      canonicalTimezone: '+08:00',
      offsetSeconds: 28_800
    });
    expect(parseDbTimezoneSpec('-05')).toEqual({
      kind: 'fixed',
      canonicalTimezone: '-05:00',
      offsetSeconds: -18_000
    });
    expect(parseDbTimezoneSpec('+05:30')).toEqual({
      kind: 'fixed',
      canonicalTimezone: '+05:30',
      offsetSeconds: 19_800
    });
    expect(parseDbTimezoneSpec('-00:00')).toEqual({
      kind: 'fixed',
      canonicalTimezone: '+00:00',
      offsetSeconds: 0
    });

    // IANA 大小写归一化（含 Node ICU 支持但旧版 MongoDB tzdata 可能缺失的 America/Coyhaique）
    const nySpec = parseDbTimezoneSpec('america/new_york');
    expect(nySpec.kind).toBe('iana');
    expect(nySpec.canonicalTimezone).toBe('America/New_York');
    const shanghaiSpec = parseDbTimezoneSpec('asia/shanghai');
    expect(shanghaiSpec.kind).toBe('iana');
    expect(shanghaiSpec.canonicalTimezone).toBe('Asia/Shanghai');
    const coyhaiqueSpec = parseDbTimezoneSpec('America/Coyhaique');
    expect(coyhaiqueSpec.kind).toBe('iana');
    expect(coyhaiqueSpec.canonicalTimezone).toBe('America/Coyhaique');

    // 固定偏移 SQL 编译
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const compileExpr = (expr: ReturnType<typeof buildOceanBaseFixedOffsetDatetimeSql>) =>
      db.selectFrom('ob_helper_items').select(expr.as('local_dt')).compile();

    expect(() => buildOceanBaseFixedOffsetDatetimeSql('create_time', 1.5)).toThrow(RangeError);
    expect(() => buildOceanBaseFixedOffsetDatetimeSql('bad col', 60)).toThrow(RangeError);

    const zeroSql = compileExpr(buildOceanBaseFixedOffsetDatetimeSql('create_time', 0));
    expect(zeroSql.sql).toBe('select `create_time` as `local_dt` from `ob_helper_items`');
    expect(zeroSql.parameters).toEqual([]);

    const minSql = compileExpr(buildOceanBaseFixedOffsetDatetimeSql('create_time', 28_800));
    expect(minSql.sql).toContain('TIMESTAMPADD(MINUTE, ?, `create_time`)');
    expect(minSql.parameters).toEqual([480]);

    const secSql = compileExpr(buildOceanBaseFixedOffsetDatetimeSql('create_time', 3_630));
    expect(secSql.sql).toContain('TIMESTAMPADD(SECOND, ?, `create_time`)');
    expect(secSql.parameters).toEqual([3_630]);

    // 固定偏移分块与空活跃年份短路
    const fixedChunks = Array.from(
      buildOceanBaseTimezoneChunks({
        timezoneSpec: parseDbTimezoneSpec('+08:00'),
        startTime: new Date('2026-01-01T00:00:00.000Z'),
        activeYears: []
      })
    );
    expect(fixedChunks).toHaveLength(1);
    expect(fixedChunks[0]?.upperBound).toBeNull();
    expect(compileExpr(fixedChunks[0]!.buildLocalDatetimeSql('create_time')).sql).toContain(
      'TIMESTAMPADD(MINUTE, ?, `create_time`)'
    );

    expect(
      Array.from(
        buildOceanBaseTimezoneChunks({
          timezoneSpec: nySpec,
          startTime: new Date('2026-01-01T00:00:00.000Z'),
          activeYears: [0, -1, 10_000, Number.NaN]
        })
      )
    ).toEqual([]);

    // 无 DST 切换年份的 IANA 时区（2026 Asia/Shanghai）直出 TIMESTAMPADD，无 CASE WHEN
    const shanghaiChunks = Array.from(
      buildOceanBaseTimezoneChunks({
        timezoneSpec: shanghaiSpec,
        startTime: new Date('2026-01-01T00:00:00.000Z'),
        activeYears: [2026],
        now: new Date('2026-12-19T12:00:00.000Z')
      })
    );
    expect(shanghaiChunks).toHaveLength(1);
    const shanghaiSql = compileExpr(shanghaiChunks[0]!.buildLocalDatetimeSql('create_time'));
    expect(shanghaiSql.sql).toContain('TIMESTAMPADD(MINUTE, ?, `create_time`)');
    expect(shanghaiSql.sql).not.toContain('CASE');
    expect(shanghaiSql.parameters).toEqual([480]);

    // America/New_York 2026 精确命中夏/冬令时切换秒边界
    const ny2026Chunks = Array.from(
      buildOceanBaseTimezoneChunks({
        timezoneSpec: nySpec,
        startTime: new Date('2026-01-01T00:00:00.000Z'),
        activeYears: [2026],
        now: new Date('2026-12-19T12:00:00.000Z')
      })
    );
    expect(ny2026Chunks).toHaveLength(1);
    const ny2026Sql = compileExpr(ny2026Chunks[0]!.buildLocalDatetimeSql('create_time'));
    expect(ny2026Sql.sql).toContain('TIMESTAMPADD(MINUTE, CASE WHEN');
    expect(ny2026Sql.parameters).toEqual([
      new Date('2026-03-08T07:00:00.000Z'),
      -300,
      new Date('2026-11-01T06:00:00.000Z'),
      -240,
      -300
    ]);

    // 短周期夏令时切换（America/Boa_Vista 2000-10-08 切 -180m、2000-10-15 切回 -240m，持续 6d23h）在 5 天步长下两边界仍须精确捕获
    const boaVistaSpec = parseDbTimezoneSpec('America/Boa_Vista');
    const boaVistaChunks = Array.from(
      buildDbTimezoneChunks({
        timezoneSpec: boaVistaSpec,
        startTime: new Date('2000-01-01T00:00:00.000Z'),
        activeYears: [2000],
        now: new Date('2000-06-01T00:00:00.000Z')
      })
    );
    expect(boaVistaChunks).toHaveLength(1);
    const boaVistaSchedule = boaVistaChunks[0]!.schedule;
    expect(
      boaVistaSchedule.transitions.map((item) => [
        item.boundary.toISOString(),
        item.offsetSeconds / 60
      ])
    ).toEqual([
      ['2000-02-27T03:00:00.000Z', -240],
      ['2000-10-08T04:00:00.000Z', -180],
      ['2000-10-15T03:00:00.000Z', -240]
    ]);
    expect(
      resolveScheduleOffsetSeconds(boaVistaSchedule, new Date('2000-10-10T03:30:00.000Z')) / 60
    ).toBe(-180);

    // 历史非整分钟偏移切换（Africa/Monrovia 1972-01-07）自动切换为 SECOND 单位
    const monroviaChunks = Array.from(
      buildOceanBaseTimezoneChunks({
        timezoneSpec: parseDbTimezoneSpec('Africa/Monrovia'),
        startTime: new Date('1972-01-01T00:00:00.000Z'),
        activeYears: [1972],
        now: new Date('1972-06-01T00:00:00.000Z')
      })
    );
    expect(monroviaChunks).toHaveLength(1);
    const monroviaSql = compileExpr(monroviaChunks[0]!.buildLocalDatetimeSql('create_time'));
    expect(monroviaSql.sql).toContain('TIMESTAMPADD(SECOND, CASE WHEN');
    expect(monroviaSql.parameters).toContain(-2_670);

    // 极值稀疏跨度 [1970, 2026, 2500] 保持有界 CASE WHEN 且覆盖 now ± 1d
    const startedAt = Date.now();
    const sparseChunks = Array.from(
      buildOceanBaseTimezoneChunks({
        timezoneSpec: nySpec,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        activeYears: [2500, 1970, 2026, 2026],
        now: new Date('2026-12-19T12:00:00.000Z')
      })
    );
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(sparseChunks).toHaveLength(1);
    const sparseSql = compileExpr(sparseChunks[0]!.buildLocalDatetimeSql('create_time'));
    const whenCount = (sparseSql.sql.match(/WHEN /g) ?? []).length;
    expect(whenCount).toBeGreaterThanOrEqual(4);
    expect(whenCount).toBeLessThanOrEqual(10);

    // 活跃年份停留在 2025 而 now 位于 2026-07（EDT）时，最终分块仍覆盖 now ± 1d
    const staleYearChunks = Array.from(
      buildOceanBaseTimezoneChunks({
        timezoneSpec: nySpec,
        startTime: new Date('2025-01-01T00:00:00.000Z'),
        activeYears: [2025],
        now: new Date('2026-07-01T00:00:00.000Z')
      })
    );
    const staleYearSql = compileExpr(staleYearChunks[0]!.buildLocalDatetimeSql('create_time'));
    expect(staleYearSql.parameters.at(-1)).toBe(-240);

    // 跨分块并发窗口：activeYears=[2002..2025, 2030, 2500] 且 now=2026-06-30T16:30:00Z 时，
    // now + 12h 落在非最终的第一块（上界 2031-01-01 当地元旦），该块须按交集纳入 now ± 1d 并命中 EDT (-240m)
    const crossChunkYears = [...Array.from({ length: 24 }, (_, idx) => 2002 + idx), 2030, 2500];
    const crossChunkNow = new Date('2026-06-30T16:30:00.000Z');
    const crossChunkNowPlus12h = new Date('2026-07-01T04:30:00.000Z');
    const crossChunks = Array.from(
      buildDbTimezoneChunks({
        timezoneSpec: nySpec,
        startTime: new Date('2002-01-01T00:00:00.000Z'),
        activeYears: crossChunkYears,
        now: crossChunkNow
      })
    );
    expect(crossChunks).toHaveLength(2);
    expect(crossChunks[0]?.upperBound?.toISOString()).toBe('2031-01-01T05:00:00.000Z');
    expect(resolveScheduleOffsetSeconds(crossChunks[0]!.schedule, crossChunkNowPlus12h) / 60).toBe(
      -240
    );

    // 超过 25 个活跃年份时在当地 1 月 1 日 00:00:00 UTC 精确切块，保证跨块零重叠
    const manyYears = Array.from({ length: 26 }, (_, idx) => 2001 + idx);
    const splitChunks = Array.from(
      buildOceanBaseTimezoneChunks({
        timezoneSpec: nySpec,
        startTime: new Date('2001-01-01T00:00:00.000Z'),
        activeYears: manyYears,
        now: new Date('2026-12-19T12:00:00.000Z')
      })
    );
    expect(splitChunks).toHaveLength(2);
    expect(splitChunks[0]?.upperBound?.toISOString()).toBe('2026-01-01T05:00:00.000Z');
    expect(splitChunks[1]?.lowerBound.toISOString()).toBe('2026-01-01T05:00:00.000Z');
    expect(splitChunks[1]?.upperBound).toBeNull();
  });

  it('generates timezone chunks lazily so pulling chunk 1 never probes later 25-year windows', () => {
    const nySpec = parseDbTimezoneSpec('America/New_York');
    if (nySpec.kind !== 'iana') {
      throw new Error('Expected IANA timezone spec for America/New_York');
    }

    const activeYears = Array.from({ length: 531 }, (_, i) => 1970 + i);
    const startTime = new Date('1970-01-01T00:00:00Z');
    const now = new Date('2026-06-30T16:30:00Z');

    const probedYears: number[] = [];
    const formatSpy = vi.spyOn(nySpec.formatter, 'formatToParts').mockImplementation(function (
      this: Intl.DateTimeFormat,
      date
    ) {
      if (date instanceof Date) {
        probedYears.push(date.getUTCFullYear());
      } else if (typeof date === 'number') {
        probedYears.push(new Date(date).getUTCFullYear());
      }
      return Intl.DateTimeFormat.prototype.formatToParts.call(this, date);
    });

    const assertLazyPair = (
      createIter: () => Generator<{ lowerBound: Date; upperBound: Date | null }, void, undefined>
    ) => {
      probedYears.length = 0;
      const iter = createIter();
      expect(probedYears).toHaveLength(0);

      const first = iter.next();
      expect(first.done).toBe(false);
      expect(first.value?.lowerBound.toISOString()).toBe('1970-01-01T00:00:00.000Z');
      expect(first.value?.upperBound?.toISOString()).toBe('1995-01-01T05:00:00.000Z');
      expect(probedYears.length).toBeGreaterThan(0);
      expect(Math.max(...probedYears)).toBeLessThanOrEqual(1995);

      probedYears.length = 0;
      const second = iter.next();
      expect(second.done).toBe(false);
      expect(second.value?.lowerBound.toISOString()).toBe('1995-01-01T05:00:00.000Z');
      expect(second.value?.upperBound?.toISOString()).toBe('2020-01-01T05:00:00.000Z');
      expect(probedYears.length).toBeGreaterThan(0);
      expect(Math.min(...probedYears)).toBeGreaterThanOrEqual(1994);
      expect(Math.max(...probedYears)).toBeLessThanOrEqual(2020);
    };

    assertLazyPair(() =>
      buildDbTimezoneChunks({
        timezoneSpec: nySpec,
        startTime,
        activeYears,
        now
      })
    );
    assertLazyPair(() =>
      buildOceanBaseTimezoneChunks({
        timezoneSpec: nySpec,
        startTime,
        activeYears,
        now
      })
    );

    expect(formatSpy).toHaveBeenCalled();
  });

  it('merges mutually-exclusive partition streams across overlapping ranges, tie-breaks, multi-batch refills, and deep offsets', async () => {
    type WindowItem = { ts: number; id: string; partition: string };
    const partitions: Record<string, WindowItem[]> = {
      A: [
        { ts: 100, id: '670000000000000000000003', partition: 'A' },
        { ts: 100, id: '670000000000000000000001', partition: 'A' },
        { ts: 85, id: '670000000000000000000009', partition: 'A' },
        { ts: 50, id: '670000000000000000000005', partition: 'A' },
        { ts: 20, id: '670000000000000000000002', partition: 'A' }
      ],
      B: [
        { ts: 100, id: '670000000000000000000002', partition: 'B' },
        { ts: 90, id: '670000000000000000000006', partition: 'B' },
        { ts: 60, id: '670000000000000000000008', partition: 'B' }
      ],
      C: [
        { ts: 100, id: '670000000000000000000004', partition: 'C' },
        { ts: 80, id: '670000000000000000000007', partition: 'C' },
        { ts: 40, id: '670000000000000000000001', partition: 'C' }
      ]
    };

    const compare = (a: WindowItem, b: WindowItem) =>
      b.ts - a.ts || compareOceanBaseUtf8(b.id, a.id);

    const expectedAll = [...partitions.A, ...partitions.B, ...partitions.C].sort(compare);
    const fetchCalls: Array<{
      partition: string;
      lastId: string | undefined;
      fetchedCount: number;
      limit: number;
    }> = [];

    const runWindow = (offset: number, limit: number, batchSize = 2) =>
      mergeSortedPartitionWindow<string, WindowItem>({
        partitions: ['A', 'B', 'C'],
        offset,
        limit,
        batchSize,
        compare,
        fetchBatch: async ({ partition, lastItem, fetchedCount, limit: batchLimit }) => {
          fetchCalls.push({
            partition,
            lastId: lastItem?.id,
            fetchedCount,
            limit: batchLimit
          });
          const source = partitions[partition]!;
          return source.slice(fetchedCount, fetchedCount + batchLimit);
        }
      });

    // 跨分片交错区间与同时间戳决胜分页（batchSize=2 触发多次 refill）
    const p1 = await runWindow(0, 4);
    const p2 = await runWindow(4, 4);
    const p3 = await runWindow(8, 4);
    expect([...p1, ...p2, ...p3]).toEqual(expectedAll);
    expect(fetchCalls.some((call) => call.partition === 'A' && call.fetchedCount === 2)).toBe(true);
    expect(fetchCalls.some((call) => call.partition === 'A' && call.lastId !== undefined)).toBe(
      true
    );

    // 越界与空边界短路
    expect(await runWindow(100, 5)).toEqual([]);
    expect(await runWindow(0, 0)).toEqual([]);
    expect(
      await mergeSortedPartitionWindow<string, WindowItem>({
        partitions: [],
        offset: 0,
        limit: 5,
        batchSize: 2,
        compare,
        fetchBatch: async () => []
      })
    ).toEqual([]);

    // 深分页（offset=1000）：不维护全程 Set 且只按 batchSize 增量拉取所需前缀
    type DeepItem = { score: number; id: string };
    const deepPartitionEven: DeepItem[] = Array.from({ length: 600 }, (_, i) => ({
      score: 1200 - i * 2,
      id: `even-${String(i).padStart(4, '0')}`
    }));
    const deepPartitionOdd: DeepItem[] = Array.from({ length: 600 }, (_, i) => ({
      score: 1199 - i * 2,
      id: `odd-${String(i).padStart(4, '0')}`
    }));
    const deepSources = { even: deepPartitionEven, odd: deepPartitionOdd };
    const deepFetchedCounts: Record<'even' | 'odd', number> = { even: 0, odd: 0 };

    const deepPage = await mergeSortedPartitionWindow<'even' | 'odd', DeepItem>({
      partitions: ['even', 'odd'],
      offset: 1000,
      limit: 20,
      batchSize: 50,
      compare: (a, b) => b.score - a.score || compareOceanBaseUtf8(b.id, a.id),
      fetchBatch: async ({ partition, fetchedCount, limit: batchLimit }) => {
        const rows = deepSources[partition].slice(fetchedCount, fetchedCount + batchLimit);
        deepFetchedCounts[partition] = fetchedCount + rows.length;
        return rows;
      }
    });

    expect(deepPage).toHaveLength(20);
    expect(deepPage[0]?.score).toBe(200);
    expect(deepPage[19]?.score).toBe(181);
    expect(deepFetchedCounts.even).toBe(550);
    expect(deepFetchedCounts.odd).toBe(550);

    // 非正或非有限/非安全整数 batchSize 必须 fail-closed 抛 RangeError（含空分片与 zero limit）
    for (const badBatchSize of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -5,
      1.5,
      Number.MAX_SAFE_INTEGER + 1
    ]) {
      await expect(
        mergeSortedPartitionWindow<string, WindowItem>({
          partitions: [],
          offset: 0,
          limit: 0,
          batchSize: badBatchSize,
          compare,
          fetchBatch: async () => []
        })
      ).rejects.toThrow(RangeError);
    }
  });

  it('compiles NO-PAD binary predicates with UTF-8 Buffer parameters and fails closed on invalid inputs', () => {
    const { db: mockDb } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const eqQuery = mockDb
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlBinaryEq('code', 'u1 \\'))
      .compile();
    expect(eqQuery.sql).toContain('CAST(`code` AS BINARY) = ?');
    expect(eqQuery.parameters).toEqual([Buffer.from('u1 \\', 'utf8')]);

    const inQuery = mockDb
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlBinaryIn('code', ['u1', 'u1 ']))
      .compile();
    expect(inQuery.sql).toContain('CAST(`code` AS BINARY) IN (?, ?)');
    expect(inQuery.parameters).toEqual([Buffer.from('u1', 'utf8'), Buffer.from('u1 ', 'utf8')]);

    expect(() => sqlBinaryIn('code', [])).toThrow(RangeError);
    expect(() => sqlBinaryEq('bad col; DROP TABLE x', 'u1')).toThrow(RangeError);
    expect(() => sqlBinaryIn('bad col; DROP TABLE x', ['u1'])).toThrow(RangeError);
  });

  it('binds UTF-8 and binary literals as Buffers to stay immune to NO_BACKSLASH_ESCAPES and trailing spaces', () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));

    const utf8BinSingle = sqlOceanBaseUtf8Bin('a\\b').compile(db);
    expect(utf8BinSingle.sql).toBe('CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin');
    expect(utf8BinSingle.parameters).toEqual([Buffer.from('a\\b', 'utf8')]);

    const utf8BinDouble = sqlOceanBaseUtf8Bin('a\\\\b').compile(db);
    expect(utf8BinDouble.sql).toBe('CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin');
    expect(utf8BinDouble.parameters).toEqual([Buffer.from('a\\\\b', 'utf8')]);

    const binarySingleSpaced = sqlOceanBaseBinary('a\\b ').compile(db);
    expect(binarySingleSpaced.sql).toBe('CAST(? AS BINARY)');
    expect(binarySingleSpaced.parameters).toEqual([Buffer.from('a\\b ', 'utf8')]);

    const binaryDouble = sqlOceanBaseBinary('a\\\\b').compile(db);
    expect(binaryDouble.sql).toBe('CAST(? AS BINARY)');
    expect(binaryDouble.parameters).toEqual([Buffer.from('a\\\\b', 'utf8')]);
  });

  it('minimizes plain objects for create while preserving arrays and built-in non-plain objects', () => {
    const nullProtoObj = Object.create(null) as Record<string, unknown>;
    nullProtoObj.kept = 'ok';
    nullProtoObj.empty = Object.create(null);

    const sampleDate = new Date('2026-12-19T00:00:00.000Z');
    const sampleRegex = /abc/i;
    const sampleBuffer = Buffer.from('hi');

    expect(isOceanBasePlainObject({})).toBe(true);
    expect(isOceanBasePlainObject(nullProtoObj)).toBe(true);
    expect(isOceanBasePlainObject([])).toBe(false);
    expect(isOceanBasePlainObject(sampleDate)).toBe(false);
    expect(isOceanBasePlainObject(sampleRegex)).toBe(false);
    expect(isOceanBasePlainObject(sampleBuffer)).toBe(false);
    expect(isOceanBasePlainObject(null)).toBe(false);

    expect(minimizeOceanBasePlainObjectForCreate({})).toBeUndefined();
    expect(minimizeOceanBasePlainObjectForCreate({ a: {}, b: { c: undefined } })).toBeUndefined();
    expect(minimizeOceanBasePlainObjectForCreate(sampleDate)).toBeUndefined();
    expect(
      minimizeOceanBasePlainObjectForCreate({
        nodes: [],
        edges: [],
        chatConfig: { welcomeText: 'hello', welcomeConfig: {}, fileSelectConfig: {} },
        dropped: undefined,
        empty: {},
        createdAt: sampleDate,
        pattern: sampleRegex,
        raw: sampleBuffer,
        nullProto: nullProtoObj
      })
    ).toEqual({
      nodes: [],
      edges: [],
      chatConfig: { welcomeText: 'hello' },
      createdAt: sampleDate,
      pattern: sampleRegex,
      raw: sampleBuffer,
      nullProto: { kept: 'ok' }
    });

    // 递归遍历数组：保留顺序、长度、空数组与直接空对象元素，裁剪元素内部空对象属性。
    expect(
      minimizeOceanBasePlainObjectForCreate({
        nodes: [
          {
            inputs: [
              { key: 'a', value: {} },
              { key: 'b', value: [{ key: 1, nested: {} }] },
              { key: 'c', value: [{}] }
            ]
          }
        ],
        matrix: [[{ a: 1, empty: {} }, {}]],
        emptyNested: [{ nested: {} }],
        leaves: [sampleDate, sampleRegex, sampleBuffer, null, 'str', 0, false]
      })
    ).toEqual({
      nodes: [
        {
          inputs: [{ key: 'a' }, { key: 'b', value: [{ key: 1 }] }, { key: 'c', value: [{}] }]
        }
      ],
      matrix: [[{ a: 1 }, {}]],
      emptyNested: [{}],
      leaves: [sampleDate, sampleRegex, sampleBuffer, null, 'str', 0, false]
    });

    // 自有可枚举 '__proto__' 属性须通过 defineProperty 保留为自有键，不得篡改结果原型链。
    const withOwnProto: unknown = JSON.parse(
      '{"__proto__":{"keep":1,"drop":{}},"list":[{"__proto__":{"nested":2,"empty":{}}}],"ok":true}'
    );
    const minimizedProto = minimizeOceanBasePlainObjectForCreate(withOwnProto);
    expect(minimizedProto).toBeDefined();
    expect(Object.getPrototypeOf(minimizedProto)).toBe(Object.prototype);
    expect(Object.hasOwn(minimizedProto!, '__proto__')).toBe(true);
    expect(Object.keys(minimizedProto!)).toEqual(['__proto__', 'list', 'ok']);
    expect(Object.getOwnPropertyDescriptor(minimizedProto!, '__proto__')?.value).toEqual({
      keep: 1
    });
    const minimizedListFirst = (minimizedProto!.list as Array<Record<string, unknown>>)[0]!;
    expect(Object.getPrototypeOf(minimizedListFirst)).toBe(Object.prototype);
    expect(Object.hasOwn(minimizedListFirst, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(minimizedListFirst, '__proto__')?.value).toEqual({
      nested: 2
    });
    expect(
      minimizeOceanBasePlainObjectForCreate(JSON.parse('{"__proto__":{"onlyEmpty":{}}}'))
    ).toBeUndefined();
  });
});

const LIVE_OB_URI = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
const REQUIRE_LIVE_OB = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';

describe('@fastgpt/dal/db/oceanbase/base live OceanBase primitives', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('executes insertChunked, upsertRow, concurrent FOR UPDATE SKIP LOCKED, and SQL bitmask operations on live OceanBase', async () => {
    if (REQUIRE_LIVE_OB && LIVE_OB_URI.length === 0) {
      throw new Error('FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI');
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri: LIVE_OB_URI,
      tables: ['ob_helper_item_tags', 'ob_helper_items'],
      ddls: [OB_HELPER_ITEMS_DDL, OB_HELPER_ITEM_TAGS_DDL]
    });

    try {
      const repo = new TestHelperOceanBaseRepository();

      // 1. insertChunked（chunkSize + 1 跨片）、ignore 幂等跳过、PRIMARY 与二级唯一键 1062 提取
      const ids = Array.from({ length: 5 }, () => createEntityId());
      const rows: HelperRow[] = ids.map((id, idx) => ({
        _id: id,
        code: `code-${idx}`,
        score: idx * 10,
        perm: null,
        status: 'pending'
      }));
      await repo.insertItems({ rows, chunkSize: 2 });
      const ignored = await repo.insertItems({
        rows: rows.slice(0, 2),
        chunkSize: 2,
        ignore: true
      });
      expect(ignored).toBe(0);

      await repo.insertChildTags({
        rows: [
          { parent_id: ids[0]!, tag: 't1' },
          { parent_id: ids[0]!, tag: 't2' }
        ],
        chunkSize: 1
      });

      const primaryConflict = await repo
        .insertItems({
          rows: [{ _id: ids[0]!, code: 'unique-code', score: 1, perm: 0, status: 'pending' }]
        })
        .catch((err) => err);
      expectUniqueConflict(primaryConflict, {
        table: 'ob_helper_items',
        constraint: 'PRIMARY'
      });

      const secondaryConflict = await repo
        .insertItems({
          rows: [{ _id: createEntityId(), code: 'code-1', score: 1, perm: 0, status: 'pending' }]
        })
        .catch((err) => err);
      expectUniqueConflict(secondaryConflict, {
        table: 'ob_helper_items',
        constraint: 'fg_ob0_items_code'
      });

      const childConflict = await repo
        .insertChildTags({
          rows: [{ parent_id: ids[0]!, tag: 't1' }],
          constraint: 'fg_child_code'
        })
        .catch((err) => err);
      expectUniqueConflict(childConflict, {
        table: 'ob_helper_item_tags',
        constraint: 'PRIMARY'
      });
      expect(repo.matchesUniqueKey(childConflict, ['PRIMARY'], 'ob_helper_item_tags')).toBe(true);
      expect(repo.matchesUniqueKey(childConflict, ['PRIMARY'], 'ob_helper_items')).toBe(false);
      expect(repo.matchesUniqueKey(childConflict, ['fg_child_code'])).toBe(false);

      // 2. upsertRow 插入、SQL GREATEST 更新及二级唯一键冲突映射
      const upsertId = createEntityId();
      const upsertOtherId = createEntityId();
      await repo.upsertItem({
        values: { _id: upsertId, code: 'upsert-1', score: 50, perm: 0, status: 'done' },
        update: { score: 60 }
      });
      expect((await repo.findById(upsertId))?.score).toBe(50);

      await repo.upsertItem({
        values: { _id: upsertOtherId, code: 'upsert-2', score: 30, perm: 0, status: 'done' },
        update: { score: 35 }
      });

      await repo.upsertItem({
        values: { _id: upsertId, code: 'upsert-1', score: 10, perm: 0, status: 'done' },
        update: { score: sql`GREATEST(\`score\`, ${80})` }
      });
      expect((await repo.findById(upsertId))?.score).toBe(80);

      // 主键命中 upsertId 后在 ON DUPLICATE KEY UPDATE 改写 code 为已存在的 'upsert-2'，触发二级唯一键 1062
      const upsertDup = await repo
        .upsertItem({
          values: { _id: upsertId, code: 'upsert-1', score: 1, perm: 0, status: 'done' },
          update: { code: 'upsert-2', score: 90 }
        })
        .catch((err) => err);
      expectUniqueConflict(upsertDup, {
        table: 'ob_helper_items',
        constraint: 'fg_ob0_items_code'
      });

      // 3. 真实双连接并发 FOR UPDATE SKIP LOCKED：txA 锁住第 1 行后，txB（及跨窗口分页）不阻塞跳过第 1 行抢占第 2/3 行
      await harness.clearAll();
      const jobIds = [createEntityId(), createEntityId(), createEntityId()].sort();
      await repo.insertItems({
        rows: jobIds.map((id, idx) => ({
          _id: id,
          code: `job-${idx}`,
          score: 0,
          perm: 0,
          status: 'pending'
        }))
      });

      let markFirstRowLocked!: () => void;
      const firstRowLocked = new Promise<void>((resolve) => {
        markFirstRowLocked = resolve;
      });
      let allowTxACommit!: () => void;
      const txACommitGate = new Promise<void>((resolve) => {
        allowTxACommit = resolve;
      });

      const txAPromise = runInTransaction(
        async (tx) => {
          const locked = await repo.lockPending({ tx, limit: 1, skipLocked: true });
          const row = locked[0];
          expect(row?._id).toBe(jobIds[0]);
          markFirstRowLocked();
          await txACommitGate;
          return repo.claimNextPending({ worker: 'A', tx });
        },
        { dialect: 'oceanbase' }
      );

      let workerAClaimed: string | null = null;
      try {
        await Promise.race([
          firstRowLocked,
          txAPromise.then(() => {
            throw new Error('txA finished before signaling firstRowLocked');
          })
        ]);
        // windowSize=1 强制验证跳过第 1 行后经 cursor 翻窗抢占第 2 行
        const workerBClaimed = await repo.claimNextPending({ worker: 'B', windowSize: 1 });
        expect(workerBClaimed).toBe(jobIds[1]);

        const workerCClaimed = await repo.claimNextPending({ worker: 'C', windowSize: 2 });
        expect(workerCClaimed).toBe(jobIds[2]);

        allowTxACommit();
        workerAClaimed = await txAPromise;
      } finally {
        allowTxACommit();
        await txAPromise.catch(() => undefined);
      }
      expect(workerAClaimed).toBe(jobIds[0]);
      expect((await repo.findById(jobIds[0]!))?.status).toBe('claimed:A');
      expect((await repo.findById(jobIds[1]!))?.status).toBe('claimed:B');
      expect((await repo.findById(jobIds[2]!))?.status).toBe('claimed:C');

      // 4. 真实 SQL 位运算（含 NULL、0、0b100、0b110 与 OwnerPermissionVal=4294967295）
      await harness.clearAll();
      const idNull = createEntityId();
      const idZero = createEntityId();
      const idRead = createEntityId();
      const idReadWrite = createEntityId();
      const idOwner = createEntityId();
      const sortedBitIds = [idNull, idZero, idRead, idReadWrite, idOwner];

      await repo.insertItems({
        rows: [
          { _id: idNull, code: 'p-null', score: 0, perm: null, status: 'done' },
          { _id: idZero, code: 'p-zero', score: 0, perm: 0, status: 'done' },
          { _id: idRead, code: 'p-read', score: 0, perm: 0b100, status: 'done' },
          { _id: idReadWrite, code: 'p-rw', score: 0, perm: 0b110, status: 'done' },
          { _id: idOwner, code: 'p-owner', score: 0, perm: OwnerPermissionVal, status: 'done' }
        ]
      });

      const hasAllRows = await repo.findWithBitmask('all', 0b110);
      expect(hasAllRows.map((r) => r._id).sort()).toEqual([idReadWrite, idOwner].sort());

      const hasAnyRows = await repo.findWithBitmask('any', 0b010);
      expect(hasAnyRows.map((r) => r._id).sort()).toEqual([idReadWrite, idOwner].sort());

      const hasNoneRows = await repo.findWithBitmask('none', 0b010);
      expect(hasNoneRows.map((r) => r._id).sort()).toEqual([idZero, idRead].sort());

      // NULL 行经 COALESCE 按 bitmaskOr 置位（mysql2 bigNumberStrings: true 对 BIGINT 返回字符串，按数值等价核对）
      await repo.updateBitmask(idNull, 'or', 0b100);
      expect(Number((await repo.findById(idNull))?.perm)).toBe(0b100);

      // 32 位全量权限值清除 0b100
      await repo.updateBitmask(idOwner, 'clear', 0b100);
      expect(Number((await repo.findById(idOwner))?.perm)).toBe(OwnerPermissionVal - 0b100);
      expect(sortedBitIds).toHaveLength(5);

      // 5. 实库验证 prepareWriteTx 父子同事务原子回滚（exec 与 activeTx 唯一绑定同一事务连接，回滚后父子均剩 0 行）
      await harness.clearAll();
      const rollbackParentId = createEntityId();
      await expect(
        runInTransaction(
          async (tx) => {
            await repo.runInDomainTx(tx, async (exec, activeTx) => {
              await exec
                .insertInto('ob_helper_items')
                .values({
                  _id: rollbackParentId,
                  code: 'tx-rollback-parent',
                  score: 1,
                  perm: 0,
                  status: 'pending'
                })
                .execute();
              await repo.insertChildTags({
                rows: [{ parent_id: rollbackParentId, tag: 'tx-rollback-child' }],
                tx: activeTx
              });
              throw new Error('force-tx-rollback');
            });
          },
          { dialect: 'oceanbase' }
        )
      ).rejects.toThrow('force-tx-rollback');
      expect(await repo.findById(rollbackParentId)).toBeUndefined();
      const leftoverChildTags = await harness.db
        .selectFrom('ob_helper_item_tags')
        .selectAll()
        .where('parent_id', '=', rollbackParentId)
        .execute();
      expect(leftoverChildTags).toEqual([]);

      // 6. 实库验证 sqlLikeWithEscape 在默认与 NO_BACKSLASH_ESCAPES 下对同一组单/双反斜杠记录均精确命中单反斜杠记录
      await harness.clearAll();
      const singleBackslashHitId = createEntityId();
      const doubleBackslashOtherId = createEntityId();
      const wildcardMissId = createEntityId();
      const bmpMaxId = createEntityId();
      const emojiId = createEntityId();
      const noiseRows: HelperRow[] = Array.from({ length: 120 }, (_, idx) => ({
        _id: createEntityId(),
        code: `noise-row-${String(idx).padStart(4, '0')}`,
        score: idx,
        perm: 0,
        status: 'done'
      }));
      await repo.insertItems({
        rows: [
          ...noiseRows,
          { _id: singleBackslashHitId, code: 'a!100%_\\b1', score: 1, perm: 0, status: 'done' },
          {
            _id: doubleBackslashOtherId,
            code: 'a!100%_\\\\b2',
            score: 2,
            perm: 0,
            status: 'done'
          },
          { _id: wildcardMissId, code: 'a!100XY\\b3', score: 3, perm: 0, status: 'done' },
          { _id: bmpMaxId, code: 'z-\uFFFF', score: 4, perm: 0, status: 'done' },
          { _id: emojiId, code: 'z-😀', score: 5, perm: 0, status: 'done' }
        ]
      });
      await sql`ANALYZE TABLE \`ob_helper_items\``.execute(harness.db);

      const serverNow = await repo.readServerTime();
      expect(serverNow).toBeInstanceOf(Date);
      expect(Number.isNaN(serverNow.getTime())).toBe(false);

      // 默认 sql_mode 下命中单反斜杠记录（排除双反斜杠与通配符误匹配）
      const likeMatchedDefault = await repo.findByCodePrefix('a!100%_\\b');
      expect(likeMatchedDefault.map((row) => row._id)).toEqual([singleBackslashHitId]);

      // hashStr 与 SeekDB SHA2(col, 256) 在 ASCII / 中文 / 非 BMP 字符上逐字节一致
      for (const sample of ['a!100%_\\b1', '模型-中文', 'z-😀', 'z-\uFFFF']) {
        const dbHashRow = (
          await sql<{
            digest: string;
          }>`SELECT SHA2(${sqlOceanBaseUtf8Bin(sample)}, 256) AS digest`.execute(harness.db)
        ).rows[0];
        expect(dbHashRow?.digest).toBe(hashStr(sample));
      }

      // 在同一事务连接切换为 NO_BACKSLASH_ESCAPES 后，sqlLikeWithEscape 与 sqlOceanBaseUtf8Bin 仍无损匹配单反斜杠记录
      const likeMatchedInStrictMode = await runInTransaction(
        async (tx) => {
          let originalMode = '';
          await repo.runInDomainTx(tx, async (exec) => {
            const modeRes = await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(
              exec
            );
            originalMode = modeRes.rows[0]?.mode ?? '';
            await sql`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`.execute(
              exec
            );
          });
          try {
            await repo.runInDomainTx(tx, async (exec) => {
              const exactRows = await exec
                .selectFrom('ob_helper_items')
                .select('_id')
                .where(sql<boolean>`${sql.ref('code')} = ${sqlOceanBaseUtf8Bin('a!100%_\\b1')}`)
                .execute();
              expect(exactRows.map((row) => row._id)).toEqual([singleBackslashHitId]);
            });
            return await repo.findByCodePrefix('a!100%_\\b', tx);
          } finally {
            await repo.runInDomainTx(tx, async (exec) => {
              await sql`SET SESSION sql_mode = ${originalMode}`.execute(exec);
            });
          }
        },
        { dialect: 'oceanbase' }
      );
      expect(likeMatchedInStrictMode.map((row) => row._id)).toEqual([singleBackslashHitId]);

      // 验证 CONVERT(X'...' USING utf8mb4) COLLATE utf8mb4_bin 仍被 SeekDB 折叠命中索引前缀扫描
      const likeExplain = await sql<{
        'Query Plan'?: string;
      }>`EXPLAIN SELECT \`_id\` FROM \`ob_helper_items\` WHERE ${sqlLikeWithEscape('code', `${escapeOceanBaseLikePattern('a!100%_\\b')}%`)}`.execute(
        harness.db
      );
      const explainPlanText = likeExplain.rows
        .map((row) => String(Object.values(row).join(' ')))
        .join('\n');
      expect(explainPlanText).toContain('fg_ob0_items_code');
      expect(explainPlanText).not.toContain('TABLE FULL SCAN');

      // 7. UTF-8 序与尾空格 PAD SPACE 边界实库对照
      const dbOrderedCodes = (
        await sql<{
          code: string;
        }>`SELECT \`code\` FROM \`ob_helper_items\` WHERE \`_id\` IN (${bmpMaxId}, ${emojiId}) ORDER BY \`code\` ASC`.execute(
          harness.db
        )
      ).rows.map((row) => row.code);
      expect(dbOrderedCodes).toEqual(['z-\uFFFF', 'z-😀']);
      expect([...dbOrderedCodes].reverse().sort(compareOceanBaseUtf8)).toEqual(dbOrderedCodes);

      // 含尾空格键对照：utf8mb4_bin PAD SPACE 将 'a' / 'a ' / 'a  ' 视为相等并按副键 _id 排，而 CAST(... AS BINARY) 与 compareOceanBaseUtf8 按无补齐字节序排
      const id10 = '670000000000000000000010';
      const id20 = '670000000000000000000020';
      const id30 = '670000000000000000000030';
      const spaceInputs = [
        { _id: id10, code: 'a  ' },
        { _id: id20, code: 'a ' },
        { _id: id30, code: 'a' }
      ] as const;
      await harness.clearAll();
      await sql`CREATE TABLE IF NOT EXISTS \`ob_space_sort_probe\` (\`_id\` VARCHAR(24) NOT NULL, \`code\` VARCHAR(32) NOT NULL, PRIMARY KEY (\`_id\`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`.execute(
        harness.db
      );
      await sql`DELETE FROM \`ob_space_sort_probe\``.execute(harness.db);
      for (const item of spaceInputs) {
        await sql`INSERT INTO \`ob_space_sort_probe\` (\`_id\`, \`code\`) VALUES (${item._id}, ${item.code})`.execute(
          harness.db
        );
      }
      const binaryOrderedIds = (
        await sql<{
          _id: string;
        }>`SELECT \`_id\` FROM \`ob_space_sort_probe\` ORDER BY CAST(\`code\` AS BINARY) ASC, \`_id\` ASC`.execute(
          harness.db
        )
      ).rows.map((row) => row._id);
      const jsUtf8OrderedIds = [...spaceInputs]
        .sort(
          (left, right) =>
            compareOceanBaseUtf8(left.code, right.code) || compareOceanBaseUtf8(left._id, right._id)
        )
        .map((row) => row._id);
      expect(jsUtf8OrderedIds).toEqual([id30, id20, id10]);
      expect(binaryOrderedIds).toEqual(jsUtf8OrderedIds);
      const padSpaceOrderedIds = (
        await sql<{
          _id: string;
        }>`SELECT \`_id\` FROM \`ob_space_sort_probe\` ORDER BY \`code\` ASC, \`_id\` ASC`.execute(
          harness.db
        )
      ).rows.map((row) => row._id);
      expect(padSpaceOrderedIds).toEqual([id10, id20, id30]);

      // 验证 sqlBinaryEq / sqlBinaryIn 在默认与 NO_BACKSLASH_ESCAPES 下精确区分尾空格与反斜杠
      const spaceIdEmpty = createEntityId();
      const spaceIdBlank = createEntityId();
      const spaceIdTab = createEntityId();
      const slashId = createEntityId();
      await sql`DELETE FROM \`ob_space_sort_probe\``.execute(harness.db);
      for (const item of [
        { _id: id10, code: 'u1' },
        { _id: id20, code: 'u1 ' },
        { _id: spaceIdEmpty, code: '' },
        { _id: spaceIdBlank, code: ' ' },
        { _id: spaceIdTab, code: '\t' },
        { _id: slashId, code: 'a\\b' }
      ]) {
        await sql`INSERT INTO \`ob_space_sort_probe\` (\`_id\`, \`code\`) VALUES (${item._id}, ${item.code})`.execute(
          harness.db
        );
      }
      expect(
        (
          await sql<{
            _id: string;
          }>`SELECT \`_id\` FROM \`ob_space_sort_probe\` WHERE ${sqlBinaryEq('code', 'u1 ')}`.execute(
            harness.db
          )
        ).rows.map((row) => row._id)
      ).toEqual([id20]);
      expect(
        (
          await sql<{
            _id: string;
          }>`SELECT \`_id\` FROM \`ob_space_sort_probe\` WHERE ${sqlIndexedBinaryEq('code', 'u1 ')}`.execute(
            harness.db
          )
        ).rows.map((row) => row._id)
      ).toEqual([id20]);
      expect(
        (
          await sql<{
            _id: string;
          }>`SELECT \`_id\` FROM \`ob_space_sort_probe\` WHERE ${sqlIndexedBinaryEq('code', 'a\\b')}`.execute(
            harness.db
          )
        ).rows.map((row) => row._id)
      ).toEqual([slashId]);
      await runInTransaction(
        async (tx) => {
          const txDb = getOceanBaseExecutor({ datasource: 'main', tx });
          const prevModeRes = await sql<{ mode: string }>`
            SELECT @@SESSION.sql_mode AS \`mode\`
          `.execute(txDb);
          const prevMode = prevModeRes.rows[0]?.mode ?? '';
          await sql`
            SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
          `.execute(txDb);
          try {
            expect(
              (
                await sql<{
                  _id: string;
                }>`SELECT \`_id\` FROM \`ob_space_sort_probe\` WHERE ${sqlIndexedBinaryEq('code', 'a\\b')}`.execute(
                  txDb
                )
              ).rows.map((row) => row._id)
            ).toEqual([slashId]);
          } finally {
            await sql`SET SESSION sql_mode = ${prevMode}`.execute(txDb);
          }
        },
        { dialect: 'oceanbase', datasource: 'main' }
      );
      expect(
        (
          await sql<{
            _id: string;
          }>`SELECT \`_id\` FROM \`ob_space_sort_probe\` WHERE ${sqlBinaryIn('code', ['u1', ' ', '\t', 'a\\b'])} ORDER BY \`_id\` ASC`.execute(
            harness.db
          )
        ).rows.map((row) => row._id)
      ).toEqual([id10, spaceIdBlank, spaceIdTab, slashId].sort());
      expect(
        (
          await sql<{
            _id: string;
          }>`SELECT \`_id\` FROM \`ob_space_sort_probe\` WHERE OCTET_LENGTH(\`code\`) > 0 ORDER BY CAST(\`code\` AS BINARY) ASC`.execute(
            harness.db
          )
        ).rows.map((row) => row._id)
      ).toEqual([spaceIdTab, spaceIdBlank, slashId, id10, id20]);

      await sql`DROP TABLE IF EXISTS \`ob_space_sort_probe\``.execute(harness.db);

      // 校验 @fastgpt/global hashStr 与 OceanBase SQL SHA2(col, 256) 生成列摘要语义一致（含中文与尾空格）
      await harness.clearAll();
      const digestSamples = ['QA', 'QA ', '研发组', '研发组 '];
      const digestRows = digestSamples.map((sample, idx) => ({
        _id: createEntityId(),
        code: `sha-${idx}`,
        score: idx,
        perm: 0,
        status: sample
      }));
      await repo.insertItems({ rows: digestRows });
      const digestResults = await sql<{ status: string; digest: string }>`
        SELECT \`status\`, SHA2(\`status\`, 256) AS \`digest\`
        FROM \`ob_helper_items\`
        ORDER BY \`score\` ASC
      `.execute(harness.db);
      expect(digestResults.rows).toEqual(
        digestSamples.map((sample) => ({
          status: sample,
          digest: hashStr(sample)
        }))
      );

      // 9. 实库验证 sqlOceanBaseUtf8Bin 与 sqlOceanBaseBinary 在 NO_BACKSLASH_ESCAPES 下区分单反斜杠、双反斜杠与尾随空格
      await sql`DROP TABLE IF EXISTS \`ob_backslash_probe\``.execute(harness.db);
      await sql`
        CREATE TABLE \`ob_backslash_probe\` (
          \`_id\` VARCHAR(24) NOT NULL,
          \`code\` VARCHAR(64) NOT NULL,
          \`payload\` JSON NULL,
          \`label\` VARCHAR(32) NOT NULL,
          PRIMARY KEY (\`_id\`),
          KEY \`fg_ob0_bs_code\` (\`code\`)
        ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
      `.execute(harness.db);
      try {
        await sql`
          INSERT INTO \`ob_backslash_probe\` (\`_id\`, \`code\`, \`label\`)
          VALUES
            (${createEntityId()}, ${'a\\b'}, 'bs1'),
            (${createEntityId()}, ${'a\\\\b'}, 'bs2'),
            (${createEntityId()}, ${'a\\b '}, 'bs1sp')
        `.execute(harness.db);
        await harness.db.connection().execute(async (conn) => {
          const origMode =
            (await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(conn)).rows[0]
              ?.mode ?? '';
          await sql`SET SESSION sql_mode = ${origMode ? `${origMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES'}`.execute(
            conn
          );
          try {
            const matchUtf8Bin = async (target: string) => {
              const rows = (
                await sql<{ label: string }>`
                  SELECT \`label\` FROM \`ob_backslash_probe\`
                  WHERE \`code\` = ${sqlOceanBaseUtf8Bin(target)}
                  ORDER BY \`label\` ASC
                `.execute(conn)
              ).rows;
              return rows.map((row) => row.label);
            };
            const matchBinary = async (target: string) => {
              const rows = (
                await sql<{ label: string }>`
                  SELECT \`label\` FROM \`ob_backslash_probe\`
                  WHERE ${sqlBinaryEq('code', target)}
                  ORDER BY \`label\` ASC
                `.execute(conn)
              ).rows;
              return rows.map((row) => row.label);
            };
            const matchBinaryNot = async (target: string) => {
              const rows = (
                await sql<{ label: string }>`
                  SELECT \`label\` FROM \`ob_backslash_probe\`
                  WHERE ${sqlBinaryNotEquals('code', target)}
                  ORDER BY \`label\` ASC
                `.execute(conn)
              ).rows;
              return rows.map((row) => row.label);
            };

            // utf8mb4_bin 为 PAD SPACE，但 Buffer 绑定确保单/双反斜杠严格区分
            expect(await matchUtf8Bin('a\\b')).toEqual(['bs1', 'bs1sp']);
            expect(await matchUtf8Bin('a\\\\b')).toEqual(['bs2']);
            // CAST(... AS BINARY) 同时区分单/双反斜杠与尾随空格
            expect(await matchBinary('a\\b')).toEqual(['bs1']);
            expect(await matchBinary('a\\\\b')).toEqual(['bs2']);
            expect(await matchBinary('a\\b ')).toEqual(['bs1sp']);
            expect(await matchBinaryNot('a\\b')).toEqual(['bs1sp', 'bs2']);

            // NO_BACKSLASH_ESCAPES 下经共享原语写入空串、单/双反斜杠文本与 JSON（含纯 ASCII 对象与数组），无 3140 且字节无损
            const jsonWriteId = createEntityId();
            const emptyWriteId = createEntityId();
            await sql`
              INSERT INTO \`ob_backslash_probe\` (\`_id\`, \`code\`, \`payload\`, \`label\`)
              VALUES
                (${jsonWriteId}, ${sqlOceanBaseUtf8Bin('w\\1')}, ${sqlOceanBaseJson({
                  plain: 'hello',
                  nodes: [],
                  slash: 'x\\y',
                  quote: 'a"b',
                  empty: ''
                })}, 'json-write'),
                (${emptyWriteId}, ${sqlOceanBaseUtf8Bin('')}, ${sqlOceanBaseNullableJson(null)}, 'empty-write')
            `.execute(conn);

            const jsonRead = (
              await sql<{ code: string; code_bytes: string | number; payload: unknown }>`
                SELECT \`code\`, OCTET_LENGTH(\`code\`) AS code_bytes, \`payload\`
                FROM \`ob_backslash_probe\`
                WHERE \`_id\` = ${jsonWriteId}
              `.execute(conn)
            ).rows[0];
            expect(jsonRead?.code).toBe('w\\1');
            expect(Number(jsonRead?.code_bytes)).toBe(Buffer.byteLength('w\\1', 'utf8'));
            expect(parseOceanBaseJsonColumn(jsonRead?.payload)).toEqual({
              plain: 'hello',
              nodes: [],
              slash: 'x\\y',
              quote: 'a"b',
              empty: ''
            });

            const emptyRead = (
              await sql<{ code: string; code_bytes: string | number; payload: unknown }>`
                SELECT \`code\`, OCTET_LENGTH(\`code\`) AS code_bytes, \`payload\`
                FROM \`ob_backslash_probe\`
                WHERE \`_id\` = ${emptyWriteId}
              `.execute(conn)
            ).rows[0];
            expect(emptyRead?.code).toBe('');
            expect(Number(emptyRead?.code_bytes)).toBe(0);
            expect(emptyRead?.payload).toBeNull();

            // 验证 sqlOceanBaseJson('') 序列化为合法 JSON 字符串 ""
            const emptyJsonStr = (
              await sql<{ val: unknown }>`SELECT ${sqlOceanBaseJson('')} AS val`.execute(conn)
            ).rows[0]?.val;
            expect(parseOceanBaseJsonColumn(emptyJsonStr)).toBe('');
          } finally {
            await sql`SET SESSION sql_mode = ${origMode}`.execute(conn);
          }
        });
      } finally {
        await sql`DROP TABLE IF EXISTS \`ob_backslash_probe\``.execute(harness.db);
      }
    } finally {
      await harness.close();
    }
  }, 90_000);

  it('rolls back upsertRow inside explicit OceanBase tx and commits outside tx', async () => {
    if (REQUIRE_LIVE_OB && LIVE_OB_URI.length === 0) {
      throw new Error('FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI');
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri: LIVE_OB_URI,
      tables: ['ob_helper_item_tags', 'ob_helper_items'],
      ddls: [OB_HELPER_ITEMS_DDL, OB_HELPER_ITEM_TAGS_DDL]
    });

    try {
      const repo = new TestHelperOceanBaseRepository();

      // 显式 OceanBase 事务内通过 upsertRow 写入后回滚：新增行不落库
      const rollbackUpsertId = createEntityId();
      await expect(
        runInTransaction(
          async (tx) => {
            await repo.upsertItem({
              values: {
                _id: rollbackUpsertId,
                code: 'upsert-rollback',
                score: 1,
                perm: 0,
                status: 'pending'
              },
              update: { score: 2 },
              tx
            });
            throw new Error('force-upsert-rollback');
          },
          { dialect: 'oceanbase' }
        )
      ).rejects.toThrow('force-upsert-rollback');
      expect(await repo.findById(rollbackUpsertId)).toBeUndefined();

      // 无外层 tx：upsertRow 正常提交
      await repo.upsertItem({
        values: {
          _id: rollbackUpsertId,
          code: 'upsert-rollback',
          score: 1,
          perm: 0,
          status: 'pending'
        },
        update: { score: 2 }
      });
      expect((await repo.findById(rollbackUpsertId))?.score).toBe(1);
    } finally {
      await harness.close();
    }
  }, 90_000);

  it('decodes integer and TINYINT(1) boolean columns consistently without losing unexpected values', () => {
    expect(parseOceanBaseIntegerColumn(null)).toBeNull();
    expect(parseOceanBaseIntegerColumn(undefined)).toBeUndefined();
    expect(parseOceanBaseIntegerColumn('42')).toBe(42);
    expect(parseOceanBaseIntegerColumn('-7')).toBe(-7);
    expect(parseOceanBaseIntegerColumn(12)).toBe(12);
    expect(Object.is(parseOceanBaseIntegerColumn(-0), 0)).toBe(true);
    expect(Object.is(parseOceanBaseIntegerColumn('-0'), 0)).toBe(true);
    expect(parseOceanBaseIntegerColumn(' -7 ')).toBe(' -7 ');
    expect(parseOceanBaseIntegerColumn('42 ')).toBe('42 ');
    expect(parseOceanBaseIntegerColumn(' 42')).toBe(' 42');
    expect(parseOceanBaseIntegerColumn(String(Number.MAX_SAFE_INTEGER))).toBe(
      Number.MAX_SAFE_INTEGER
    );
    expect(parseOceanBaseIntegerColumn(String(Number.MIN_SAFE_INTEGER))).toBe(
      Number.MIN_SAFE_INTEGER
    );
    expect(parseOceanBaseIntegerColumn('9007199254740992')).toBe('9007199254740992');
    expect(parseOceanBaseIntegerColumn('-9007199254740992')).toBe('-9007199254740992');
    expect(parseOceanBaseIntegerColumn('9223372036854775807')).toBe('9223372036854775807');
    expect(parseOceanBaseIntegerColumn('12.5')).toBe('12.5');
    expect(parseOceanBaseIntegerColumn('abc')).toBe('abc');

    expect(parseOceanBaseTinyIntBoolean(null)).toBeNull();
    expect(parseOceanBaseTinyIntBoolean(undefined)).toBeUndefined();
    expect(parseOceanBaseTinyIntBoolean(0)).toBe(false);
    expect(parseOceanBaseTinyIntBoolean(1)).toBe(true);
    expect(parseOceanBaseTinyIntBoolean(2)).toBe(2);
    expect(parseOceanBaseTinyIntBoolean('1')).toBe('1');
  });

  it('compiles sqlOceanBaseJson with UTF-8 Buffer binding and explicit JSON cast, rejecting non-serializable values', () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const payload = { text: 'a\\b"c\'%!😀', nested: [1, null, true] };
    const compiled = sqlOceanBaseJson(payload).compile(db);
    expect(compiled.sql).toBe('CAST(CONVERT(? USING utf8mb4) AS JSON)');
    expect(compiled.parameters).toEqual([Buffer.from(JSON.stringify(payload), 'utf8')]);

    const compiledNull = sqlOceanBaseJson(null).compile(db);
    expect(compiledNull.sql).toBe('CAST(CONVERT(? USING utf8mb4) AS JSON)');
    expect(compiledNull.parameters).toEqual([Buffer.from('null', 'utf8')]);

    expect(() => sqlOceanBaseJson(undefined)).toThrow(TypeError);
    expect(() => sqlOceanBaseJson(() => 'nope')).toThrow(TypeError);
    expect(() => sqlOceanBaseJson(Symbol('nope'))).toThrow(TypeError);
  });

  it('compiles sqlOceanBaseExactSha256Match with validated identifiers, hash digest, and binary value binding', () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const value = 'key\\with space ';
    const compiled = sqlOceanBaseExactSha256Match({
      hashColumn: 'pays.order_id_sha256',
      valueColumn: 'pays.order_id',
      value
    }).compile(db);
    expect(compiled.sql).toBe(
      '(`pays`.`order_id_sha256` = CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin AND CAST(`pays`.`order_id` AS BINARY) = CAST(? AS BINARY))'
    );
    expect(compiled.parameters).toEqual([
      Buffer.from(hashStr(value), 'utf8'),
      Buffer.from(value, 'utf8')
    ]);
    expect(() =>
      sqlOceanBaseExactSha256Match({
        hashColumn: 'bad col; DROP TABLE pays',
        valueColumn: 'order_id',
        value
      })
    ).toThrow(RangeError);
    expect(() =>
      sqlOceanBaseExactSha256Match({
        hashColumn: 'order_id_sha256',
        valueColumn: 'bad-col',
        value
      })
    ).toThrow(RangeError);
  });

  it('compiles nullable utf8mb4_bin, JSON, and BINARY equality helpers safely and rejects invalid inputs', () => {
    expect(sqlOceanBaseNullableUtf8Bin(null)).toBeNull();
    expect(sqlOceanBaseNullableUtf8Bin(undefined)).toBeNull();
    expect(sqlOceanBaseNullableJson(null)).toBeNull();
    expect(sqlOceanBaseNullableJson(undefined)).toBeNull();
    expect(() => sqlOceanBaseJson(undefined)).toThrow(TypeError);
    expect(() => sqlOceanBaseJson(() => 'fn')).toThrow(TypeError);
    expect(() => sqlBinaryEq('bad col', 'v')).toThrow(RangeError);
    expect(() => sqlBinaryNotEquals('a..b', 'v')).toThrow(RangeError);

    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const emptyTextSql = db
      .selectFrom('ob_helper_items')
      .select('_id')
      .where('code', '=', sqlOceanBaseUtf8Bin(''))
      .compile();
    expect(emptyTextSql.sql).toContain('CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin');
    expect(emptyTextSql.parameters).toEqual([Buffer.from('', 'utf8')]);

    const jsonCompiled = db
      .selectFrom('ob_helper_items')
      .select('_id')
      .where('code', '=', sqlOceanBaseJson({ slash: 'a\\b', quote: 'x"y' }))
      .compile();
    expect(jsonCompiled.sql).toContain('CAST(CONVERT(? USING utf8mb4) AS JSON)');
    expect(jsonCompiled.parameters).toEqual([
      Buffer.from(JSON.stringify({ slash: 'a\\b', quote: 'x"y' }), 'utf8')
    ]);

    const emptyJsonCompiled = db
      .selectFrom('ob_helper_items')
      .select('_id')
      .where('code', '=', sqlOceanBaseJson(''))
      .compile();
    expect(emptyJsonCompiled.parameters).toEqual([Buffer.from('""', 'utf8')]);

    const eqCompiled = db
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlBinaryEq('ob_helper_items.code', 'a\\b '))
      .compile();
    expect(eqCompiled.sql).toContain('CAST(`ob_helper_items`.`code` AS BINARY) = ?');
    expect(eqCompiled.parameters).toEqual([Buffer.from('a\\b ', 'utf8')]);

    const neqCompiled = db
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlBinaryNotEquals('code', ''))
      .compile();
    expect(neqCompiled.sql).toContain('CAST(`code` AS BINARY) != ?');
    expect(neqCompiled.parameters).toEqual([Buffer.from('', 'utf8')]);
  });

  it('bounds deletes in deleteInBoundedBatches for both non-tx and external tx callers with fail-closed batchSize', async () => {
    const mock = createMockOceanBaseKysely(() => ({ rows: [] }));
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mock.db
    });
    const repo = new TestHelperOceanBaseRepository();

    expect(DEFAULT_OCEANBASE_NON_TX_DELETE_BATCH_SIZE).toBe(500);
    for (const invalidSize of [0, -5, 1.5, MAX_OCEANBASE_DELETE_BATCH_LIMIT + 1]) {
      await expect(
        repo.deleteBounded({
          batchSize: invalidSize,
          executeBatch: async () => ({ numDeletedRows: 0n })
        })
      ).rejects.toBeInstanceOf(RangeError);
    }

    const nonTxLimits: number[] = [];
    const sequence = [500n, 500n, 50n];
    expect(
      await repo.deleteBounded({
        executeBatch: async (limit) => {
          nonTxLimits.push(limit);
          return { numDeletedRows: sequence.shift() ?? 0n };
        }
      })
    ).toBe(1050);
    expect(nonTxLimits).toEqual([500, 500, 500]);

    const txLimits: number[] = [];
    const txSequence = [500n, 500n, 200n];
    expect(
      await repo.deleteBounded({
        executeBatch: async (limit) => {
          txLimits.push(limit);
          return { numDeletedRows: txSequence.shift() ?? 0n };
        }
      })
    ).toBe(1200);
    expect(txLimits).toEqual([500, 500, 500]);

    let calls = 0;
    await expect(
      repo.deleteBounded({
        batchSize: 500,
        executeBatch: async () => {
          calls += 1;
          if (calls === 2) {
            throw new Error('mid-batch failure');
          }
          return { numDeletedRows: 500n };
        }
      })
    ).rejects.toThrow('mid-batch failure');
    expect(calls).toBe(2);

    for (const invalidMaxRows of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        repo.deleteBounded({
          maxRows: invalidMaxRows,
          executeBatch: async () => ({ numDeletedRows: 0n })
        })
      ).rejects.toBeInstanceOf(RangeError);
    }

    const exactLimits: number[] = [];
    const exactSeq = [500n, 500n, 0n];
    expect(
      await repo.deleteBounded({
        maxRows: 1_000,
        executeBatch: async (limit) => {
          exactLimits.push(limit);
          return { numDeletedRows: exactSeq.shift() ?? 0n };
        }
      })
    ).toBe(1_000);
    expect(exactLimits).toEqual([500, 500, 1]);

    const partialLimits: number[] = [];
    const partialSeq = [500n, 250n];
    expect(
      await repo.deleteBounded({
        maxRows: 750,
        executeBatch: async (limit) => {
          partialLimits.push(limit);
          return { numDeletedRows: partialSeq.shift() ?? 0n };
        }
      })
    ).toBe(750);
    expect(partialLimits).toEqual([500, 251]);

    const exceededLimits: number[] = [];
    const exceededSeq = [500n, 500n, 1n];
    await expect(
      repo.deleteBounded({
        maxRows: 1_000,
        executeBatch: async (limit) => {
          exceededLimits.push(limit);
          return { numDeletedRows: exceededSeq.shift() ?? 0n };
        }
      })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DbBoundedDeleteBudgetError &&
        error.code === 'DB_OPERATION_FAILED' &&
        error.maxRows === 1_000
    );
    expect(exceededLimits).toEqual([500, 500, 1]);

    expect(
      await repo.deleteBounded({
        maxRows: Number.MAX_SAFE_INTEGER,
        executeBatch: async (limit) => {
          expect(limit).toBe(500);
          return { numDeletedRows: 12n };
        }
      })
    ).toBe(12);
  });

  it('compiles sqlIndexedBinaryEq with Buffer parameters, rejects invalid identifiers, and avoids backslashes', () => {
    expect(() => sqlIndexedBinaryEq('bad col', 'v1')).toThrow(RangeError);
    expect(() => sqlIndexedBinaryEq('', 'v1')).toThrow(RangeError);

    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const compiled = db
      .selectFrom('ob_helper_items')
      .select('_id')
      .where(sqlIndexedBinaryEq('code', 'chat\\a '))
      .compile();

    expect(compiled.sql).toContain(
      '(`code` = CONVERT(? USING utf8mb4) COLLATE utf8mb4_bin AND CAST(`code` AS BINARY) = ?)'
    );
    expect(compiled.parameters).toHaveLength(2);
    const expectedBytes = Buffer.from('chat\\a ', 'utf8');
    expect(compiled.parameters).toEqual([expectedBytes, expectedBytes]);
    const [leftParam, rightParam] = compiled.parameters;
    if (!Buffer.isBuffer(leftParam) || !Buffer.isBuffer(rightParam)) {
      throw new Error('Expected Buffer parameters from sqlIndexedBinaryEq');
    }

    const formatted = formatMysqlSql(compiled.sql, [leftParam, rightParam]);
    const hex = expectedBytes.toString('hex');
    expect(formatted).toContain(`CONVERT(X'${hex}' USING utf8mb4) COLLATE utf8mb4_bin`);
    expect(formatted).toContain(`CAST(\`code\` AS BINARY) = X'${hex}'`);
    expect(formatted).not.toContain('\\\\');
  });

  it('compiles sqlOceanBaseJsonLiteral with UTF-8 Buffer parameter to avoid backslash escaping', () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const payload = JSON.stringify({ quote: 'a"b', slash: 'c\\d', emoji: '😀' });
    const compiled = db
      .updateTable('ob_helper_items')
      .set({ name: sqlOceanBaseJsonLiteral(payload) })
      .where('_id', '=', 'id1')
      .compile();

    expect(compiled.sql).toContain('CAST(CONVERT(? USING utf8mb4) AS JSON)');
    const expectedBytes = Buffer.from(payload, 'utf8');
    const jsonParam = compiled.parameters[0];
    expect(Buffer.isBuffer(jsonParam)).toBe(true);
    if (!Buffer.isBuffer(jsonParam)) {
      throw new Error('Expected Buffer parameter from sqlOceanBaseJsonLiteral');
    }
    expect(jsonParam).toEqual(expectedBytes);
    const formatted = formatMysqlSql(compiled.sql, [jsonParam]);
    expect(formatted).toContain(
      `CAST(CONVERT(X'${expectedBytes.toString('hex')}' USING utf8mb4) AS JSON)`
    );
    expect(formatted).not.toContain('\\\\');
  });

  it('binds JSON payloads via UTF-8 buffers, decodes VARBINARY buffers, and preserves three-state nullable strings', () => {
    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));
    const jsonCompiled = sqlOceanBaseJson({ a: 'b\\c"d' }).compile(db);
    expect(jsonCompiled.sql).toBe('CAST(CONVERT(? USING utf8mb4) AS JSON)');
    expect(jsonCompiled.parameters).toEqual([Buffer.from(JSON.stringify({ a: 'b\\c"d' }), 'utf8')]);
    expect(() => sqlOceanBaseJson(undefined)).toThrow(TypeError);

    expect(parseOceanBaseUtf8Binary(undefined)).toBeUndefined();
    expect(parseOceanBaseUtf8Binary(null)).toBeNull();
    expect(parseOceanBaseUtf8Binary(Buffer.from('a\\b ', 'utf8'))).toBe('a\\b ');
    expect(parseOceanBaseUtf8Binary('plain')).toBe('plain');
    const nonBinaryUnknown: unknown = 123;
    expect(parseOceanBaseUtf8Binary(nonBinaryUnknown)).toBe(123);

    expect(decodeOceanBaseThreeStateString(null, 0)).toBeUndefined();
    expect(decodeOceanBaseThreeStateString(null, 1)).toBeNull();
    expect(decodeOceanBaseThreeStateString(Buffer.from('', 'utf8'), 0)).toBe('');
    expect(decodeOceanBaseThreeStateString(Buffer.from('x ', 'utf8'), 0)).toBe('x ');

    expect(decodeOceanBaseThreeStateJson(null, null)).toBeUndefined();
    expect(decodeOceanBaseThreeStateJson(null, undefined)).toBeUndefined();
    expect(decodeOceanBaseThreeStateJson(undefined, undefined)).toBeUndefined();
    expect(decodeOceanBaseThreeStateJson(null, 'NULL')).toBeNull();
    expect(decodeOceanBaseThreeStateJson(null, 'null')).toBeNull();
    expect(
      decodeOceanBaseThreeStateJson(Buffer.from('NULL', 'utf8'), Buffer.from('NULL', 'utf8'))
    ).toBe(null);
    expect(decodeOceanBaseThreeStateJson(null, 'OBJECT')).toBeUndefined();
    expect(decodeOceanBaseThreeStateJson('{}', 'OBJECT')).toEqual({});
    expect(decodeOceanBaseThreeStateJson({ a: 1 }, 'OBJECT')).toEqual({ a: 1 });
    expect(decodeOceanBaseThreeStateJson(0, 'INTEGER')).toBe(0);
    expect(decodeOceanBaseThreeStateJson(false, 'BOOLEAN')).toBe(false);
    expect(decodeOceanBaseThreeStateJson('', 'STRING')).toBe('');
    expect(decodeOceanBaseThreeStateJson('null', 'STRING')).toBe('null');
    expect(decodeOceanBaseThreeStateJson('false', 'STRING')).toBe('false');
    expect(decodeOceanBaseThreeStateJson('123', 'STRING')).toBe('123');
    expect(decodeOceanBaseThreeStateJson('{}', 'STRING')).toBe('{}');
    expect(decodeOceanBaseThreeStateJson('[]', 'STRING')).toBe('[]');
    expect(decodeOceanBaseThreeStateJson('{"a":1}', 'STRING')).toBe('{"a":1}');
    expect(decodeOceanBaseThreeStateJson('"abc"', 'STRING')).toBe('"abc"');
    expect(decodeOceanBaseThreeStateJson('plain', 'STRING')).toBe('plain');

    expect(sqlOceanBaseVarbinaryIn('code', []).compile(db)).toMatchObject({
      sql: '1 = 0',
      parameters: []
    });
    expect(sqlOceanBaseVarbinaryIn('code', ['']).compile(db)).toMatchObject({
      sql: '`code` = ?',
      parameters: [Buffer.alloc(0)]
    });
    expect(sqlOceanBaseVarbinaryIn('code', ['a\\b ']).compile(db)).toMatchObject({
      sql: '`code` = ?',
      parameters: [Buffer.from('a\\b ', 'utf8')]
    });
    expect(sqlOceanBaseVarbinaryIn('code', ['', 'a', 'b\\c ']).compile(db)).toMatchObject({
      sql: '(`code` = ? OR `code` IN (?, ?))',
      parameters: [Buffer.alloc(0), Buffer.from('a', 'utf8'), Buffer.from('b\\c ', 'utf8')]
    });
    expect(
      sqlOceanBaseVarbinaryIn(sql`CAST(LOWER(${sql.ref('code')}) AS BINARY)`, [
        '',
        'a',
        'b\\c '
      ]).compile(db)
    ).toMatchObject({
      sql: '(CAST(LOWER(`code`) AS BINARY) = ? OR CAST(LOWER(`code`) AS BINARY) IN (?, ?))',
      parameters: [Buffer.alloc(0), Buffer.from('a', 'utf8'), Buffer.from('b\\c ', 'utf8')]
    });
    expect(() => sqlOceanBaseVarbinaryIn('bad col', ['a'])).toThrow(RangeError);
  });

  it('validates deleteManyPage limits, chunks deletes with shared scope, and re-selects after zero-row concurrent rebind', async () => {
    const makeRepo = (handler: Parameters<typeof createMockOceanBaseKysely>[0]) => {
      const mock = createMockOceanBaseKysely(handler);
      const runtime = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/mock',
        oceanBaseExecutorResolver: () => mock.db
      });
      return { repo: new TestHelperOceanBaseRepository(runtime), queries: mock.queries };
    };

    const { repo: guardRepo } = makeRepo(() => ({ rows: [] }));
    for (const badLimit of [0, -1, 1.5, MAX_OCEANBASE_DELETE_BATCH_LIMIT + 1]) {
      await expect(guardRepo.deletePage({ limit: badLimit, status: 'pending' })).rejects.toThrow(
        RangeError
      );
    }

    // Chunked delete keeps applyScope in both SELECT and every DELETE chunk.
    const ids = ['id-1', 'id-2', 'id-3', 'id-4', 'id-5'];
    const { repo: chunkRepo, queries: chunkQueries } = makeRepo((compiled) => {
      if (/^\s*select\b/i.test(compiled.sql)) {
        return { rows: ids.map((_id) => ({ _id })) };
      }
      return { rows: [], numAffectedRows: BigInt(compiled.parameters.length - 1) };
    });
    expect(await chunkRepo.deletePage({ limit: 5, status: 'pending', idChunkSize: 2 })).toBe(5);
    expect(chunkQueries).toHaveLength(4);
    expect(chunkQueries[0]!.sql).toMatch(/select\s+`_id`\s+AS\s+_id/i);
    expect(chunkQueries[0]!.sql).toContain('`status` = ?');
    expect(chunkQueries[0]!.parameters).toEqual(['pending', 5]);
    for (const [idx, expectedIds] of [
      [1, ['id-1', 'id-2']],
      [2, ['id-3', 'id-4']],
      [3, ['id-5']]
    ] as const) {
      expect(chunkQueries[idx]!.sql).toMatch(/delete\s+from\s+`ob_helper_items`/i);
      expect(chunkQueries[idx]!.sql).toContain('`status` = ?');
      expect(chunkQueries[idx]!.parameters).toEqual(['pending', ...expectedIds]);
    }

    // Re-select loop retries when concurrent rebind causes DELETE to affect 0 rows.
    let selectRound = 0;
    const { repo: retryRepo, queries: retryQueries } = makeRepo((compiled) => {
      if (/^\s*select\b/i.test(compiled.sql)) {
        selectRound += 1;
        return {
          rows:
            selectRound === 1 ? [{ _id: 'rebound-1' }, { _id: 'rebound-2' }] : [{ _id: 'next-1' }]
        };
      }
      return { rows: [], numAffectedRows: selectRound === 1 ? 0n : 1n };
    });
    expect(await retryRepo.deletePage({ limit: 2, status: 'pending' })).toBe(1);
    expect(retryQueries.filter((q) => /^\s*select\b/i.test(q.sql))).toHaveLength(2);
    expect(retryQueries.filter((q) => /^\s*delete\b/i.test(q.sql))).toHaveLength(2);

    // Returns 0 when follow-up re-select finds no remaining rows in scope.
    let emptyRound = 0;
    const { repo: emptyRepo, queries: emptyQueries } = makeRepo((compiled) => {
      if (/^\s*select\b/i.test(compiled.sql)) {
        emptyRound += 1;
        return { rows: emptyRound === 1 ? [{ _id: 'rebound-only' }] : [] };
      }
      return { rows: [], numAffectedRows: 0n };
    });
    expect(await emptyRepo.deletePage({ limit: 2, status: 'pending' })).toBe(0);
    expect(emptyQueries.filter((q) => /^\s*select\b/i.test(q.sql))).toHaveLength(2);
    expect(emptyQueries.filter((q) => /^\s*delete\b/i.test(q.sql))).toHaveLength(1);

    // Bounded retry cap prevents infinite loop under REPEATABLE READ when DELETE keeps returning 0.
    const { repo: stuckRepo, queries: stuckQueries } = makeRepo((compiled) => {
      if (/^\s*select\b/i.test(compiled.sql)) {
        return { rows: [{ _id: 'stuck-1' }] };
      }
      return { rows: [], numAffectedRows: 0n };
    });
    await expect(stuckRepo.deletePage({ limit: 2, status: 'pending' })).rejects.toThrow(
      DbTransactionConflictError
    );
    expect(stuckQueries.filter((q) => /^\s*select\b/i.test(q.sql))).toHaveLength(10);
    expect(stuckQueries.filter((q) => /^\s*delete\b/i.test(q.sql))).toHaveLength(10);

    // Custom orderByColumns validates fail-closed after session check and compiles ASC order ending in _id.
    const foreignMongoTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    try {
      await expect(
        guardRepo.deletePage({
          limit: 2,
          status: 'pending',
          orderByColumns: ['status'],
          tx: foreignMongoTx.session
        })
      ).rejects.toThrow(DbConfigurationError);
    } finally {
      foreignMongoTx.dispose('aborted');
    }
    const callRawDeletePage = (orderByColumns: readonly string[]) => {
      const deleteFn = Reflect.get(guardRepo, 'deleteManyPage') as (params: {
        limit: number;
        applyScope: (eb: any) => any;
        orderByColumns?: readonly string[];
      }) => Promise<number>;
      return deleteFn.call(guardRepo, {
        limit: 2,
        applyScope: (eb: any) => eb('status', '=', 'pending'),
        orderByColumns
      });
    };
    for (const badOrder of [[], ['status'], ['ob_helper_items._id'], ['bad col', '_id']] as const) {
      await expect(callRawDeletePage(badOrder)).rejects.toThrow(RangeError);
    }
    const { repo: orderedRepo, queries: orderedQueries } = makeRepo((compiled) => {
      if (/^\s*select\b/i.test(compiled.sql)) {
        return { rows: [{ _id: 'ord-1' }] };
      }
      return { rows: [], numAffectedRows: 1n };
    });
    expect(
      await orderedRepo.deletePage({
        limit: 2,
        status: 'pending',
        orderByColumns: ['status', '_id']
      })
    ).toBe(1);
    expect(orderedQueries[0]!.sql).toMatch(/ORDER BY\s+`status`\s+ASC,\s*`_id`\s+ASC/i);
  });

  it('parseOptionalEntityId and runPagedCountAndSelect normalize optional IDs and short-circuit empty/overflow pages', async () => {
    const mock = createMockOceanBaseKysely(() => ({ rows: [] }));
    const runtime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/mock',
      oceanBaseExecutorResolver: () => mock.db
    });
    const repo = new TestHelperOceanBaseRepository(runtime);
    const parseOptionalEntityId = (value?: string) =>
      (
        Reflect.get(repo, 'parseOptionalEntityId') as (
          id?: string
        ) => { valid: true; id?: string } | { valid: false }
      ).call(repo, value);
    const runPagedCountAndSelect = <TRow>(params: {
      countQuery: () => Promise<{ count: string | number | bigint } | undefined>;
      buildPageQuery: (page: { offset: number; limit: number }) => Promise<TRow[]>;
      offset: number;
      limit: number;
      defaultLimit?: number;
      maxLimit?: number;
    }) =>
      (
        Reflect.get(repo, 'runPagedCountAndSelect') as (input: typeof params) => Promise<{
          rows: TRow[];
          total: number;
        }>
      ).call(repo, params);

    expect(parseOptionalEntityId(undefined)).toEqual({ valid: true });
    expect(parseOptionalEntityId('507F1F77BCF86CD799439011')).toEqual({
      valid: true,
      id: '507f1f77bcf86cd799439011'
    });
    expect(parseOptionalEntityId('')).toEqual({ valid: false });
    expect(parseOptionalEntityId('not-an-id')).toEqual({ valid: false });

    const pageSpy = vi.fn(async (page: { offset: number; limit: number }) => [page]);
    expect(
      await runPagedCountAndSelect({
        countQuery: async () => ({ count: '0' }),
        buildPageQuery: pageSpy,
        offset: 0,
        limit: 10
      })
    ).toEqual({ rows: [], total: 0 });
    expect(
      await runPagedCountAndSelect({
        countQuery: async () => ({ count: 2n }),
        buildPageQuery: pageSpy,
        offset: 2,
        limit: 10
      })
    ).toEqual({ rows: [], total: 2 });
    expect(
      await runPagedCountAndSelect({
        countQuery: async () => ({ count: String(Number.MAX_SAFE_INTEGER) }),
        buildPageQuery: pageSpy,
        offset: Number.MAX_SAFE_INTEGER - 5,
        limit: 20
      })
    ).toEqual({ rows: [], total: Number.MAX_SAFE_INTEGER });
    expect(pageSpy).not.toHaveBeenCalled();

    expect(
      await runPagedCountAndSelect({
        countQuery: async () => ({ count: '25' }),
        buildPageQuery: pageSpy,
        offset: -5,
        limit: Number.NaN
      })
    ).toEqual({ rows: [{ offset: 0, limit: 20 }], total: 25 });
    expect(pageSpy).toHaveBeenCalledTimes(1);

    await expect(
      runPagedCountAndSelect({
        countQuery: async () => ({ count: '1' }),
        buildPageQuery: pageSpy,
        offset: 0,
        limit: 10,
        defaultLimit: 20,
        maxLimit: 10
      })
    ).rejects.toThrow(RangeError);
    await expect(
      runPagedCountAndSelect({
        countQuery: async () => ({ count: 'bad-count' }),
        buildPageQuery: pageSpy,
        offset: 0,
        limit: 10
      })
    ).rejects.toThrow(RangeError);
  });
});
