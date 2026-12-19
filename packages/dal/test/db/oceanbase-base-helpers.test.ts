import { sql } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OwnerPermissionVal } from '@fastgpt/global/support/permission/constant';
import { DbConfigurationError, DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import {
  assertValidOceanBaseChunkSize,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  extractOceanBaseDuplicateKeyName,
  isOceanBaseUniqueConflictOnKey,
  MAX_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlBitmaskClear,
  sqlBitmaskHasAll,
  sqlBitmaskHasAny,
  sqlBitmaskHasNone,
  sqlBitmaskOr
} from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, DbRuntime } from '@fastgpt/dal/db/runtime';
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
    rows: readonly HelperRow[];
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

  runInDomainTx<T>(
    tx: DbSession | undefined,
    fn: (
      executor: ReturnType<TestHelperOceanBaseRepository['db']>,
      activeTx: DbSession
    ) => Promise<T>
  ): Promise<T> {
    const executor = this.db(tx);
    return this.runWithTx({ tx, executor, fn });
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

    // 5. runWithTx 复用外部 tx 或开启隐式事务，拒绝非激活 Runtime，parseOceanBaseJsonColumn 兼容双态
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
    } finally {
      await harness.close();
    }
  }, 90_000);
});
