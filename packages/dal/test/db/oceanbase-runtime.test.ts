import { sql } from 'kysely';
import * as mysql2 from 'mysql2';
import { createPool } from 'mysql2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbTransactionTimeoutError } from '@fastgpt/dal/db/errors';
import {
  buildOceanBaseMysqlPoolOptions,
  buildOceanBaseReadConsistencySql,
  buildOceanBaseSessionInitSql,
  buildOceanBaseSessionTimeoutsSql,
  buildOceanBaseTransactionConsistencySql,
  createOceanBaseKyselyLogger,
  createOceanBaseRuntimeDeps,
  DEFAULT_OCEANBASE_CONNECT_TIMEOUT_MS,
  DEFAULT_OCEANBASE_IDLE_TIMEOUT_MS,
  DEFAULT_OCEANBASE_KEEP_ALIVE_INITIAL_DELAY_MS,
  DEFAULT_OCEANBASE_POOL_LIMIT,
  DEFAULT_OCEANBASE_QUEUE_LIMIT,
  extractOceanBaseQueryMeta,
  normalizeOceanBaseTopologyUrls,
  OCEANBASE_CONSISTENT_SNAPSHOT_ISOLATION_SQL,
  OCEANBASE_READ_CONSISTENCY_QUERY_SQL,
  OCEANBASE_STRONG_READ_CONSISTENCY_SQL
} from '@fastgpt/dal/db/oceanbase/runtime';
import { AppRegistrationRepoToken } from '@fastgpt/dal/db/repos/appRegistration/repo';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction, unwrapNativeDbSession } from '@fastgpt/dal/db/transaction';
import { buildWorkerIsolatedDatabaseName, createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import {
  extractOceanBaseCreateTableNames,
  verifyOceanBaseDdlsIdempotent
} from '@fastgpt/dal/testing/schemaGuard';

describe('@fastgpt/dal/db/oceanbase runtime, read replica & Kysely observability', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('extracts table and operation from Kysely AST and raw SQL queries', () => {
    expect(
      normalizeOceanBaseTopologyUrls({
        mainWriteUrl: '  mysql://root@127.0.0.1:2881/fastgpt  ',
        mainReadUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        logWriteUrl: '   mysql://root@127.0.0.1:2881/fastgpt '
      })
    ).toEqual({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      mainReadUrl: undefined,
      logWriteUrl: undefined
    });
    expect(
      normalizeOceanBaseTopologyUrls({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        mainReadUrl: 'mysql://root@127.0.0.1:2882/fastgpt',
        logWriteUrl: 'mysql://root@127.0.0.1:2883/fastgpt_log'
      })
    ).toEqual({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      mainReadUrl: 'mysql://root@127.0.0.1:2882/fastgpt',
      logWriteUrl: 'mysql://root@127.0.0.1:2883/fastgpt_log'
    });
    expect(() => normalizeOceanBaseTopologyUrls({ mainWriteUrl: '   ' })).toThrow(
      DbConfigurationError
    );

    const { db } = createMockOceanBaseKysely(() => ({ rows: [] }));

    const selectCompiled = db.selectFrom('apps as a').selectAll().where('id', '=', '1').compile();
    expect(extractOceanBaseQueryMeta(selectCompiled)).toEqual({
      operation: 'select',
      table: 'apps'
    });

    const insertCompiled = db.insertInto('app_registrations').values({ _id: '1' }).compile();
    expect(extractOceanBaseQueryMeta(insertCompiled)).toEqual({
      operation: 'insert',
      table: 'app_registrations'
    });

    const updateCompiled = db
      .updateTable('datasets')
      .set({ name: 'test' })
      .where('_id', '=', '1')
      .compile();
    expect(extractOceanBaseQueryMeta(updateCompiled)).toEqual({
      operation: 'update',
      table: 'datasets'
    });

    const deleteCompiled = db.deleteFrom('buffer_tts').where('_id', '=', '1').compile();
    expect(extractOceanBaseQueryMeta(deleteCompiled)).toEqual({
      operation: 'delete',
      table: 'buffer_tts'
    });

    const rawCompiled = sql
      .raw(
        '/* hint */ CREATE TABLE IF NOT EXISTS `fastgpt`.`app_registrations` (`_id` VARCHAR(24))'
      )
      .compile(db);
    expect(extractOceanBaseQueryMeta(rawCompiled)).toEqual({
      operation: 'create',
      table: 'app_registrations'
    });
  });

  it('forwards Kysely query and error events to DbRuntime.recordOperation without leaking query parameters', async () => {
    const operationCompleted = vi.fn();
    const warn = vi.fn();
    const error = vi.fn();
    const runtime = configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      logger: { info: vi.fn(), warn, error },
      metrics: { operationCompleted }
    });
    const recordSpy = vi.spyOn(runtime, 'recordOperation');

    // 1. 正常查询与慢查询告警阈值
    let elapsedMs = 15;
    vi.spyOn(performance, 'now')
      .mockImplementationOnce(() => 0)
      .mockImplementationOnce(() => elapsedMs)
      .mockImplementationOnce(() => 0)
      .mockImplementationOnce(() => 650)
      .mockImplementationOnce(() => 0)
      .mockImplementationOnce(() => 2_300);

    const { db } = createMockOceanBaseKysely(() => ({ rows: [{ _id: '1' }] }), {
      log: createOceanBaseKyselyLogger({ datasource: 'main' })
    });

    await db.selectFrom('apps').selectAll().where('secret', '=', 'top-secret-value').execute();
    elapsedMs = 650;
    await db.updateTable('apps').set({ name: 'x' }).execute();
    elapsedMs = 2_300;
    await db.deleteFrom('apps').where('_id', '=', '1').execute();

    expect(recordSpy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        datasource: 'main',
        table: 'apps',
        operation: 'select',
        success: true
      })
    );
    expect(warn).toHaveBeenCalledWith(
      'Slow database operation > 500ms',
      expect.objectContaining({
        dialect: 'oceanbase',
        datasource: 'main',
        table: 'apps',
        operation: 'update'
      })
    );
    expect(error).toHaveBeenCalledWith(
      'Slow database operation > 2000ms',
      expect.objectContaining({
        dialect: 'oceanbase',
        datasource: 'main',
        table: 'apps',
        operation: 'delete'
      })
    );
    expect(operationCompleted).toHaveBeenCalledTimes(3);

    // 确认任何日志和指标回调均未泄露查询绑定参数
    const allMetaText = JSON.stringify([
      warn.mock.calls,
      error.mock.calls,
      operationCompleted.mock.calls
    ]);
    expect(allMetaText).not.toContain('top-secret-value');

    // 2. 查询失败时上报 success: false 且保留原始错误向外抛出
    const { db: failingDb } = createMockOceanBaseKysely(
      () => {
        throw new Error('ER_LOCK_DEADLOCK');
      },
      { log: createOceanBaseKyselyLogger({ datasource: 'log' }) }
    );
    await expect(
      failingDb.insertInto('app_chat_logs').values({ _id: '1' }).execute()
    ).rejects.toThrow('ER_LOCK_DEADLOCK');
    expect(recordSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        datasource: 'log',
        table: 'app_chat_logs',
        operation: 'insert',
        success: false
      })
    );

    // 3. 未配置 DbRuntime 时安全跳过（不抛错）
    await closeDbRuntime();
    const { db: unconfiguredDb } = createMockOceanBaseKysely(() => ({ rows: [] }), {
      log: createOceanBaseKyselyLogger({ datasource: 'main' })
    });
    await expect(unconfiguredDb.selectFrom('apps').selectAll().execute()).resolves.toEqual([]);
  });

  it('routes main write, optional read replica, and shared/separate log pools lazily', async () => {
    expect(() => createOceanBaseRuntimeDeps({ mainWriteUrl: '   ' })).toThrow(DbConfigurationError);

    // 1. 未配置独立读库与日志库时，所有请求透明复用同一个 mainDb 实例
    const sharedDeps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      mainReadUrl: '  mysql://root@127.0.0.1:2881/main ',
      logWriteUrl: 'mysql://root@127.0.0.1:2881/main'
    });
    const mainWrite = sharedDeps.oceanBaseExecutorResolver({
      datasource: 'main',
      useReadReplica: false
    });
    const mainReadFallback = sharedDeps.oceanBaseExecutorResolver({
      datasource: 'main',
      useReadReplica: true
    });
    const logShared = sharedDeps.oceanBaseExecutorResolver({
      datasource: 'log',
      useReadReplica: true
    });
    expect(mainReadFallback).toBe(mainWrite);
    expect(logShared).toBe(mainWrite);
    await sharedDeps.closeHandler();

    // 2. 配置独立读库与日志库：
    // - main + useReadReplica: true -> mainReadDb
    // - main + nativeTx -> nativeTx
    // - log (separate) -> 始终走 logDb（不切到 mainReadDb）
    const separateDeps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      mainReadUrl: 'mysql://root@127.0.0.1:2882/main_ro',
      logWriteUrl: 'mysql://root@127.0.0.1:2883/log'
    });
    const writePool = separateDeps.oceanBaseExecutorResolver({
      datasource: 'main',
      useReadReplica: false
    });
    const readPool = separateDeps.oceanBaseExecutorResolver({
      datasource: 'main',
      useReadReplica: true
    });
    const logPool = separateDeps.oceanBaseExecutorResolver({
      datasource: 'log',
      useReadReplica: true
    });
    const fakeNativeTx = { isTx: true };
    const txPool = separateDeps.oceanBaseExecutorResolver({
      datasource: 'main',
      nativeTx: fakeNativeTx,
      useReadReplica: true
    });

    expect(readPool).not.toBe(writePool);
    expect(logPool).not.toBe(writePool);
    expect(logPool).not.toBe(readPool);
    expect(txPool).toBe(fakeNativeTx);
    await separateDeps.closeHandler();

    // 3. 懒创建：未触发任何查询/解析时直接 closeHandler 也不报错
    const untouchedDeps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      mainReadUrl: 'mysql://root@127.0.0.1:2882/main_ro',
      logWriteUrl: 'mysql://root@127.0.0.1:2883/log'
    });
    await expect(untouchedDeps.closeHandler()).resolves.toBeUndefined();
  });

  it('defers mysql2 pool creation until query execution and blocks post-close pool resurrection or maxIdle timer leaks', async () => {
    const countTimeoutHandles = () =>
      process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length;

    const baselineTimeouts = countTimeoutHandles();

    const deps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main?maxIdle=1&idleTimeout=60000',
      mainReadUrl: 'mysql://root@127.0.0.1:2882/main_ro?maxIdle=1&idleTimeout=60000',
      logWriteUrl: 'mysql://root@127.0.0.1:2883/log?maxIdle=1&idleTimeout=60000'
    });

    // 1. 仅解析执行器未执行 SQL 前不得创建 mysql2 Pool 或开启 maxIdle 定时器
    const writePool = deps.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: false });
    const readPool = deps.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: true });
    const logPool = deps.oceanBaseExecutorResolver({ datasource: 'log', useReadReplica: false });
    expect(readPool).not.toBe(writePool);
    expect(logPool).not.toBe(writePool);
    expect(countTimeoutHandles()).toBe(baselineTimeouts);

    // 2. 未执行任何 SQL 即关闭，不应残留任何 mysql2 定时器，且重复 closeHandler 幂等
    await expect(deps.closeHandler()).resolves.toBeUndefined();
    await expect(deps.closeHandler()).resolves.toBeUndefined();
    expect(countTimeoutHandles()).toBe(baselineTimeouts);

    // 3. 关闭后继续使用已缓存的 Kysely 实例执行查询或再次向旧 resolver/transactionRunner 申请执行器，均须拒绝且不得建池
    await expect(readPool.selectFrom('apps').selectAll().execute()).rejects.toThrow(
      DbConfigurationError
    );
    expect(countTimeoutHandles()).toBe(baselineTimeouts);

    expect(() =>
      deps.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: false })
    ).toThrow(DbConfigurationError);
    expect(() =>
      deps.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: true })
    ).toThrow(DbConfigurationError);
    await expect(
      deps.transactionRunner({
        datasource: 'main',
        timeoutMs: 60_000,
        execute: async () => undefined
      })
    ).rejects.toThrow(DbConfigurationError);
    expect(countTimeoutHandles()).toBe(baselineTimeouts);

    // 4. 在 DbRuntime 进入 closing/closed 态后即刻拒绝继续分配执行器与事务入口
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const guardedDeps = createOceanBaseRuntimeDeps({
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main'
    });
    const runtime = configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/main',
      oceanBaseExecutorResolver: guardedDeps.oceanBaseExecutorResolver,
      transactionRunner: guardedDeps.transactionRunner,
      closeHandler: async () => {
        await guardedDeps.closeHandler();
        await closeGate;
      }
    });

    const closingPromise = runtime.close();
    expect(runtime.getState()).toBe('closing');
    expect(() => runtime.getOceanBaseExecutorResolver()).toThrow(DbConfigurationError);
    expect(() => runtime.getTransactionRunner()).toThrow(DbConfigurationError);

    releaseClose();
    await closingPromise;
    expect(runtime.getState()).toBe('closed');
    expect(() => runtime.getOceanBaseExecutorResolver()).toThrow(DbConfigurationError);
    expect(() => runtime.getTransactionRunner()).toThrow(DbConfigurationError);
  });

  it('verifyOceanBaseDdlsIdempotent runs a second DDL pass in the same harness and always closes on failure', async () => {
    const ddls = [
      'CREATE TABLE IF NOT EXISTS `t_a` (`_id` VARCHAR(24))',
      'CREATE TABLE IF NOT EXISTS `t_b` (`_id` VARCHAR(24))'
    ];

    // 1. required=true 且无 URI 时立即抛错
    await expect(
      verifyOceanBaseDdlsIdempotent({ ddls, uri: '  ', required: true })
    ).rejects.toThrow('FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI');

    // 2. 正常双轮执行：首轮经 createHarness 建表，次轮在同库按原顺序再次执行全部 DDL 并释放 harness
    const secondPassSql: string[] = [];
    const closeOk = vi.fn(async () => undefined);
    const { db: okDb } = createMockOceanBaseKysely((compiled) => {
      secondPassSql.push(compiled.sql);
      return { rows: [] };
    });
    const createHarnessOk = vi.fn(async () => ({
      uri: 'mysql://root@127.0.0.1:2881/ob_test',
      dbName: 'ob_test',
      db: okDb,
      cleanup: async () => undefined,
      close: closeOk
    }));

    await verifyOceanBaseDdlsIdempotent({
      ddls,
      uri: 'mysql://root@127.0.0.1:2881/ob_test',
      createHarness: createHarnessOk
    });
    expect(createHarnessOk).toHaveBeenCalledWith({
      uri: 'mysql://root@127.0.0.1:2881/ob_test',
      tables: [],
      ddls
    });
    expect(secondPassSql).toEqual(ddls);
    expect(closeOk).toHaveBeenCalledTimes(1);

    // 3. 次轮重复执行报错（模拟遗漏 IF NOT EXISTS）时须向上抛错且仍保证 close()
    const closeFail = vi.fn(async () => undefined);
    const { db: failDb } = createMockOceanBaseKysely(() => {
      throw new Error("ER_TABLE_EXISTS_ERROR: Table 't_a' already exists");
    });
    const createHarnessFail = vi.fn(async () => ({
      uri: 'mysql://root@127.0.0.1:2881/ob_test',
      dbName: 'ob_test',
      db: failDb,
      cleanup: async () => undefined,
      close: closeFail
    }));

    await expect(
      verifyOceanBaseDdlsIdempotent({
        ddls,
        uri: 'mysql://root@127.0.0.1:2881/ob_test',
        createHarness: createHarnessFail
      })
    ).rejects.toThrow('ER_TABLE_EXISTS_ERROR');
    expect(closeFail).toHaveBeenCalledTimes(1);
  });

  it('builds hardened mysql2 pool options, respects URI overrides, generates microsecond timeout SQL, and propagates readReplica metric', async () => {
    // 1. 默认生产池参数：开启 KeepAlive、建连超时 20s、空闲回收 60s 且 maxIdle < connectionLimit 激活回收定时器
    expect(buildOceanBaseMysqlPoolOptions({ url: 'mysql://root@127.0.0.1:2881/fastgpt' })).toEqual({
      uri: 'mysql://root@127.0.0.1:2881/fastgpt',
      connectionLimit: DEFAULT_OCEANBASE_POOL_LIMIT,
      waitForConnections: true,
      enableKeepAlive: true,
      keepAliveInitialDelay: DEFAULT_OCEANBASE_KEEP_ALIVE_INITIAL_DELAY_MS,
      connectTimeout: DEFAULT_OCEANBASE_CONNECT_TIMEOUT_MS,
      idleTimeout: DEFAULT_OCEANBASE_IDLE_TIMEOUT_MS,
      maxIdle: 5,
      queueLimit: DEFAULT_OCEANBASE_QUEUE_LIMIT,
      timezone: 'Z',
      charset: 'utf8mb4',
      supportBigNumbers: true,
      bigNumberStrings: true
    });

    // 单连接池不将 maxIdle 降为 0（避免 mysql2 1s 内销毁唯一热连接）
    expect(
      buildOceanBaseMysqlPoolOptions({
        url: 'mysql://root@127.0.0.1:2881/fastgpt',
        maxConnections: 1
      }).maxIdle
    ).toBe(1);

    // 2. 未显式传代码覆盖项时允许 URI 查询串参数接管；显式参数（含 0）与 ?enableKeepAlive=0 穿透真实 mysql2 PoolConfig
    const uriOverrideOpts = buildOceanBaseMysqlPoolOptions({
      url: 'mysql://root@127.0.0.1:2881/fastgpt?connectTimeout=5000&idleTimeout=15000&maxIdle=2&keepAliveInitialDelay=3000&queueLimit=25&enableKeepAlive=false'
    });
    expect(uriOverrideOpts.enableKeepAlive).toBe(false);
    expect(uriOverrideOpts.connectTimeout).toBeUndefined();
    expect(uriOverrideOpts.idleTimeout).toBeUndefined();
    expect(uriOverrideOpts.maxIdle).toBeUndefined();
    expect(uriOverrideOpts.keepAliveInitialDelay).toBeUndefined();
    expect(uriOverrideOpts.queueLimit).toBeUndefined();

    const inspectMysql2PoolConfig = async (
      opts: ReturnType<typeof buildOceanBaseMysqlPoolOptions>
    ) => {
      const pool = createPool(opts);
      const rawConfig: unknown = Reflect.get(pool, 'config');
      const connConfig: unknown =
        typeof rawConfig === 'object' && rawConfig !== null
          ? Reflect.get(rawConfig, 'connectionConfig')
          : undefined;
      const snapshot = {
        connectionLimit:
          typeof rawConfig === 'object' && rawConfig !== null
            ? Reflect.get(rawConfig, 'connectionLimit')
            : undefined,
        maxIdle:
          typeof rawConfig === 'object' && rawConfig !== null
            ? Reflect.get(rawConfig, 'maxIdle')
            : undefined,
        idleTimeout:
          typeof rawConfig === 'object' && rawConfig !== null
            ? Reflect.get(rawConfig, 'idleTimeout')
            : undefined,
        queueLimit:
          typeof rawConfig === 'object' && rawConfig !== null
            ? Reflect.get(rawConfig, 'queueLimit')
            : undefined,
        enableKeepAlive:
          typeof connConfig === 'object' && connConfig !== null
            ? Reflect.get(connConfig, 'enableKeepAlive')
            : undefined,
        keepAliveInitialDelay:
          typeof connConfig === 'object' && connConfig !== null
            ? Reflect.get(connConfig, 'keepAliveInitialDelay')
            : undefined,
        connectTimeout:
          typeof connConfig === 'object' && connConfig !== null
            ? Reflect.get(connConfig, 'connectTimeout')
            : undefined
      };
      await pool.promise().end();
      return snapshot;
    };

    expect(await inspectMysql2PoolConfig(uriOverrideOpts)).toMatchObject({
      maxIdle: 2,
      idleTimeout: 15_000,
      queueLimit: 25,
      enableKeepAlive: false,
      keepAliveInitialDelay: 3_000,
      connectTimeout: 5_000
    });

    // ?enableKeepAlive=0 与显式 0 调优参数不得被 mysql2 truthy 合并规则静默覆写
    const zeroAndDisableKeepAliveOpts = buildOceanBaseMysqlPoolOptions({
      url: 'mysql://root@127.0.0.1:2881/fastgpt?enableKeepAlive=0&maxIdle=4&queueLimit=25&keepAliveInitialDelay=3000',
      maxIdle: 0,
      queueLimit: 0,
      keepAliveInitialDelayMs: 0
    });
    expect(zeroAndDisableKeepAliveOpts.enableKeepAlive).toBe(false);
    expect(await inspectMysql2PoolConfig(zeroAndDisableKeepAliveOpts)).toMatchObject({
      enableKeepAlive: false,
      maxIdle: 0,
      queueLimit: 0,
      keepAliveInitialDelay: 0
    });

    const explicitOverrideOpts = buildOceanBaseMysqlPoolOptions({
      url: 'mysql://root@127.0.0.1:2881/fastgpt?connectTimeout=5000&idleTimeout=15000&maxIdle=2',
      maxConnections: 8,
      maxIdle: 3,
      connectTimeoutMs: 12_000,
      idleTimeoutMs: 45_000,
      keepAliveInitialDelayMs: 5_000,
      queueLimit: 100
    });
    expect(explicitOverrideOpts).toMatchObject({
      connectionLimit: 8,
      maxIdle: 3,
      connectTimeout: 12_000,
      idleTimeout: 45_000,
      keepAliveInitialDelay: 5_000,
      queueLimit: 100
    });
    expect(await inspectMysql2PoolConfig(explicitOverrideOpts)).toMatchObject({
      connectionLimit: 8,
      maxIdle: 3,
      connectTimeout: 12_000,
      idleTimeout: 45_000,
      keepAliveInitialDelay: 5_000,
      queueLimit: 100,
      enableKeepAlive: true
    });

    // 3. 非法数值参数构造期即 fail-closed
    expect(() =>
      buildOceanBaseMysqlPoolOptions({ url: 'mysql://root@127.0.0.1:2881/db', maxConnections: 0 })
    ).toThrow(DbConfigurationError);
    expect(() =>
      buildOceanBaseMysqlPoolOptions({
        url: 'mysql://root@127.0.0.1:2881/db',
        connectTimeoutMs: -1
      })
    ).toThrow(DbConfigurationError);
    expect(() =>
      buildOceanBaseMysqlPoolOptions({ url: 'mysql://root@127.0.0.1:2881/db', maxIdle: -1 })
    ).toThrow(DbConfigurationError);
    expect(() =>
      createOceanBaseRuntimeDeps({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/db',
        queryTimeoutMs: 0
      })
    ).toThrow(DbConfigurationError);
    expect(() =>
      createOceanBaseRuntimeDeps({
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/db',
        trxTimeoutMs: Number.NaN
      })
    ).toThrow(DbConfigurationError);

    // 4. OceanBase 会话超时与初始化 SQL 单位为微秒，并移除 NO_BACKSLASH_ESCAPES
    expect(buildOceanBaseSessionTimeoutsSql({ queryTimeoutMs: 30_000, trxTimeoutMs: 60_000 })).toBe(
      'SET SESSION ob_query_timeout = 30000000, SESSION ob_trx_timeout = 60000000'
    );
    expect(buildOceanBaseSessionInitSql({ queryTimeoutMs: 30_000, trxTimeoutMs: 60_000 })).toBe(
      "SET SESSION ob_query_timeout = 30000000, SESSION ob_trx_timeout = 60000000, SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(CONCAT(',', COALESCE(@@SESSION.sql_mode, ''), ','), ',NO_BACKSLASH_ESCAPES,', ','))"
    );
    expect(() =>
      buildOceanBaseSessionTimeoutsSql({ queryTimeoutMs: -5, trxTimeoutMs: 60_000 })
    ).toThrow(DbConfigurationError);
    expect(() =>
      buildOceanBaseSessionInitSql({ queryTimeoutMs: -5, trxTimeoutMs: 60_000 })
    ).toThrow(DbConfigurationError);

    // 4b. 事务一致性 SQL 构建：默认事务不带额外语句，snapshot/majority 映射到强一致主会话与 REPEATABLE READ
    expect(buildOceanBaseReadConsistencySql('STRONG')).toBe(OCEANBASE_STRONG_READ_CONSISTENCY_SQL);
    expect(buildOceanBaseReadConsistencySql('WEAK')).toBe(
      "SET SESSION ob_read_consistency = 'WEAK'"
    );
    expect(OCEANBASE_READ_CONSISTENCY_QUERY_SQL).toBe(
      'SELECT @@session.ob_read_consistency AS readConsistency'
    );
    expect(buildOceanBaseTransactionConsistencySql({})).toEqual([]);
    expect(
      buildOceanBaseTransactionConsistencySql({
        readConsistency: 'default',
        writeDurability: 'default'
      })
    ).toEqual([]);
    expect(buildOceanBaseTransactionConsistencySql({ writeDurability: 'majority' })).toEqual([
      OCEANBASE_STRONG_READ_CONSISTENCY_SQL
    ]);
    expect(buildOceanBaseTransactionConsistencySql({ readConsistency: 'snapshot' })).toEqual([
      OCEANBASE_STRONG_READ_CONSISTENCY_SQL,
      OCEANBASE_CONSISTENT_SNAPSHOT_ISOLATION_SQL
    ]);
    expect(
      buildOceanBaseTransactionConsistencySql({
        readConsistency: 'snapshot',
        writeDurability: 'majority'
      })
    ).toEqual([OCEANBASE_STRONG_READ_CONSISTENCY_SQL, OCEANBASE_CONSISTENT_SNAPSHOT_ISOLATION_SQL]);

    // 5. readReplica 日志回调在上报中显式透传 readReplica: true
    const operationCompleted = vi.fn();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      mainReadUrl: 'mysql://root@127.0.0.1:2882/fastgpt_ro',
      metrics: { operationCompleted }
    });
    const { db: replicaMockDb } = createMockOceanBaseKysely(() => ({ rows: [] }), {
      log: createOceanBaseKyselyLogger({ datasource: 'main', readReplica: true })
    });
    await replicaMockDb.selectFrom('app_registrations').selectAll().execute();
    expect(operationCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        dialect: 'oceanbase',
        datasource: 'main',
        table: 'app_registrations',
        operation: 'select',
        success: true,
        readReplica: true
      })
    );
  });

  it('preserves FIFO wait-queue order and reclaims resources on real mysql2 pool across disconnect + reset timeout, server FIN/RST, late reset callbacks, and normal reset timeout', async () => {
    let resetHandler: ((event: LoopbackMysqlResetEvent) => void) | undefined;
    const server = await startLoopbackMysqlServer({
      onResetCommand: (event) => {
        if (resetHandler !== undefined) {
          resetHandler(event);
          return;
        }
        event.writeOk();
      }
    });

    type OceanBaseKysely = ReturnType<
      ReturnType<typeof createOceanBaseRuntimeDeps>['oceanBaseExecutorResolver']
    >;

    const runQueuedProbe = async ({
      label,
      startOrder,
      onStarted
    }: {
      label: 'A' | 'B' | 'C';
      startOrder: string[];
      onStarted?: (cid: string) => Promise<void>;
    }): Promise<string> =>
      runInTransaction(
        async (tx) => {
          startOrder.push(label);
          const nativeTx = unwrapNativeDbSession<OceanBaseKysely>(tx, {
            dialect: 'oceanbase',
            datasource: 'main'
          })!;
          const res = await sql<{ cid: string | number }>`SELECT CONNECTION_ID() AS cid`.execute(
            nativeTx
          );
          const cid = String(res.rows[0]?.cid ?? '');
          if (onStarted !== undefined) {
            await onStarted(cid);
          }
          return cid;
        },
        { timeoutMs: 2_000 }
      );

    try {
      // 1. 断线（驱动先移出旧连接并唤醒 A）+ A 执行期间 reset 超时：不得二次推进队列，启动顺序必须保持 A、B、C 且旧 socket 彻底回收
      let withholdOnce = false;
      let capturedResetHandle: LiveResetHandle | undefined;
      await withInterceptedLiveMysql2Reset({
        decideMode: () => {
          if (withholdOnce) {
            withholdOnce = false;
            return {
              withhold: (handle) => {
                capturedResetHandle = handle;
              }
            };
          }
          return 'pass';
        },
        run: async () => {
          const deps = createOceanBaseRuntimeDeps({
            mainWriteUrl: server.uri,
            maxConnections: 1,
            queryTimeoutMs: 120,
            trxTimeoutMs: 120
          });
          configureDbRuntime({
            dialect: 'oceanbase',
            mainWriteUrl: server.uri,
            ...deps
          });

          // 对照组：正常无断线/超时场景，连续排队 A、B、C 启动顺序严格为 A、B、C
          const controlOrder: string[] = [];
          const [ctrlA, ctrlB, ctrlC] = await Promise.all([
            runQueuedProbe({
              label: 'A',
              startOrder: controlOrder,
              onStarted: async () => {
                await new Promise((resolve) => setTimeout(resolve, 25));
              }
            }),
            runQueuedProbe({ label: 'B', startOrder: controlOrder }),
            runQueuedProbe({ label: 'C', startOrder: controlOrder })
          ]);
          expect(controlOrder).toEqual(['A', 'B', 'C']);
          expect(ctrlA).toBe('1');
          expect(ctrlB).toBe('1');
          expect(ctrlC).toBe('1');

          // 触发首条连接进入暂扣 reset（在首次借出前已安装拦截，按阶段开启）
          withholdOnce = true;
          const seedCid = await runInTransaction(
            async (tx) => {
              const nativeTx = unwrapNativeDbSession<
                ReturnType<typeof deps.oceanBaseExecutorResolver>
              >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
              const res = await sql<{
                cid: string | number;
              }>`SELECT CONNECTION_ID() AS cid`.execute(nativeTx);
              return String(res.rows[0]?.cid ?? '');
            },
            { timeoutMs: 2_000 }
          );
          expect(seedCid).toBe('1');
          expect(capturedResetHandle).toBeDefined();

          let resolveAStarted!: () => void;
          const aStarted = new Promise<void>((resolve) => {
            resolveAStarted = resolve;
          });
          let releaseA!: () => void;
          const aGate = new Promise<void>((resolve) => {
            releaseA = resolve;
          });

          const startOrder: string[] = [];
          const txA = runQueuedProbe({
            label: 'A',
            startOrder,
            onStarted: async () => {
              resolveAStarted();
              await aGate;
            }
          });
          const txB = runQueuedProbe({ label: 'B', startOrder });
          const txC = runQueuedProbe({ label: 'C', startOrder });

          await waitForCondition(() => capturedResetHandle!.getPoolQueueLength() === 3);

          // 关闭旧连接：mysql2 立即清空 _pool、移出 _allConnections 并唤醒首位排队者 A
          capturedResetHandle!.destroyConnection();
          expect(capturedResetHandle!.getPool()).toBeNull();
          expect(capturedResetHandle!.isInPoolAllConnections()).toBe(false);
          await aStarted;

          // 在 A 持池执行期间等待超过 resetTimeoutMs (120ms)，确保 reset 超时定时器真实触发且不二次推进 [B, C] 队列
          await new Promise((resolve) => setTimeout(resolve, 180));
          expect(capturedResetHandle!.isStreamDestroyed()).toBe(true);
          releaseA();

          const [cidA, cidB, cidC] = await Promise.all([txA, txB, txC]);
          expect(startOrder).toEqual(['A', 'B', 'C']);
          expect(cidA).not.toBe(seedCid);
          expect(cidB).toBe(cidA);
          expect(cidC).toBe(cidA);
          expect(capturedResetHandle!.isInPoolAllConnections()).toBe(false);
          expect(capturedResetHandle!.isInPoolFreeConnections()).toBe(false);
          expect(capturedResetHandle!.isStreamDestroyed()).toBe(true);

          // 迟到回调到达后既不破坏空闲池也不报错
          capturedResetHandle!.invokeDriverCallback(null);
          expect(capturedResetHandle!.isInPoolFreeConnections()).toBe(false);
        }
      });

      // 2. 服务端侧断开连接（TCP FIN）+ 迟到 reset 回调（同时覆盖 null 成功回调与 Error 失败回调）：
      //    驱动已因 FIN 移槽并唤醒 A；A 执行期间到达的迟到回调只结束本地状态，启动顺序保持 A、B、C
      for (const lateResult of [
        null,
        Object.assign(new Error('late reset err'), { code: 'PROTOCOL_CONNECTION_LOST' })
      ]) {
        await closeDbRuntime();
        let withholdNext = false;
        let capturedHandle: LiveResetHandle | undefined;
        await withInterceptedLiveMysql2Reset({
          decideMode: () => {
            if (withholdNext) {
              withholdNext = false;
              return {
                withhold: (handle) => {
                  capturedHandle = handle;
                }
              };
            }
            return 'pass';
          },
          run: async () => {
            const deps = createOceanBaseRuntimeDeps({
              mainWriteUrl: server.uri,
              maxConnections: 1,
              queryTimeoutMs: 1_500,
              trxTimeoutMs: 1_500
            });
            configureDbRuntime({
              dialect: 'oceanbase',
              mainWriteUrl: server.uri,
              ...deps
            });

            withholdNext = true;
            const oldCid = await runInTransaction(
              async (tx) => {
                const nativeTx = unwrapNativeDbSession<
                  ReturnType<typeof deps.oceanBaseExecutorResolver>
                >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
                const res = await sql<{
                  cid: string | number;
                }>`SELECT CONNECTION_ID() AS cid`.execute(nativeTx);
                return String(res.rows[0]?.cid ?? '');
              },
              { timeoutMs: 2_000 }
            );
            expect(capturedHandle).toBeDefined();

            let resolveAStarted!: () => void;
            const aStarted = new Promise<void>((resolve) => {
              resolveAStarted = resolve;
            });
            let releaseA!: () => void;
            const aGate = new Promise<void>((resolve) => {
              releaseA = resolve;
            });

            const startOrder: string[] = [];
            const txA = runQueuedProbe({
              label: 'A',
              startOrder,
              onStarted: async () => {
                resolveAStarted();
                await aGate;
              }
            });
            const txB = runQueuedProbe({ label: 'B', startOrder });
            const txC = runQueuedProbe({ label: 'C', startOrder });

            await waitForCondition(() => capturedHandle!.getPoolQueueLength() === 3);

            // 服务端主动发 TCP FIN 关闭旧连接，触发真实 mysql2 'end' -> _removeFromPool() 移槽并唤醒 A
            server.closeConnectionWithFin(Number(oldCid));
            await waitForCondition(
              () => capturedHandle!.getPool() === null && !capturedHandle!.isInPoolAllConnections()
            );
            await aStarted;

            // 在 A 持池执行期间（且早于 1500ms reset 超时）放行迟到 reset 回调
            capturedHandle!.invokeDriverCallback(lateResult);
            await new Promise((resolve) => setTimeout(resolve, 30));
            releaseA();

            const [cidA, cidB, cidC] = await Promise.all([txA, txB, txC]);
            expect(startOrder).toEqual(['A', 'B', 'C']);
            expect(cidA).not.toBe(oldCid);
            expect(cidB).toBe(cidA);
            expect(cidC).toBe(cidA);
            expect(capturedHandle!.isInPoolAllConnections()).toBe(false);
            expect(capturedHandle!.isInPoolFreeConnections()).toBe(false);
            expect(capturedHandle!.isStreamDestroyed()).toBe(true);
          }
        });
      }

      // 3. 零原型拦截的纯真实 MySQL 协议路径：
      //    3a) 服务端在 COM_RESET_CONNECTION 在途期间主动发送 TCP FIN（先触发 end 移槽唤醒 A，再触发 close 回调 reset 错误）
      //    3b) 服务端在 COM_RESET_CONNECTION 在途期间发送 TCP RST
      //    3c) 服务端对 COM_RESET_CONNECTION 静默不回包且不断线（正常 reset 超时退池并按 A、B、C 唤醒）
      for (const wireMode of ['fin', 'rst', 'timeout'] as const) {
        await closeDbRuntime();
        let targetResetConnId: number | undefined;
        let firstResetEvent: LoopbackMysqlResetEvent | undefined;
        let resolveResetSeen!: () => void;
        const resetSeen = new Promise<void>((resolve) => {
          resolveResetSeen = resolve;
        });
        resetHandler = (event) => {
          if (
            targetResetConnId !== undefined &&
            event.connId === targetResetConnId &&
            firstResetEvent === undefined
          ) {
            firstResetEvent = event;
            resolveResetSeen();
            return;
          }
          event.writeOk();
        };

        const deps = createOceanBaseRuntimeDeps({
          mainWriteUrl: server.uri,
          maxConnections: 1,
          queryTimeoutMs: wireMode === 'timeout' ? 100 : 1_500,
          trxTimeoutMs: wireMode === 'timeout' ? 100 : 1_500
        });
        configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: server.uri,
          ...deps
        });

        const oldCid = await runInTransaction(
          async (tx) => {
            const nativeTx = unwrapNativeDbSession<
              ReturnType<typeof deps.oceanBaseExecutorResolver>
            >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
            const res = await sql<{ cid: string | number }>`SELECT CONNECTION_ID() AS cid`.execute(
              nativeTx
            );
            const cid = String(res.rows[0]?.cid ?? '');
            targetResetConnId = Number(cid);
            return cid;
          },
          { timeoutMs: 2_000 }
        );
        await resetSeen;

        const startOrder: string[] = [];
        const txA = runQueuedProbe({
          label: 'A',
          startOrder,
          onStarted: async () => {
            await new Promise((resolve) => setTimeout(resolve, 60));
          }
        });
        const txB = runQueuedProbe({ label: 'B', startOrder });
        const txC = runQueuedProbe({ label: 'C', startOrder });

        await new Promise((resolve) => setTimeout(resolve, 20));
        if (wireMode === 'fin') {
          firstResetEvent!.closeWithFin();
        } else if (wireMode === 'rst') {
          firstResetEvent!.closeWithRst();
        }

        const [cidA, cidB, cidC] = await Promise.all([txA, txB, txC]);
        expect(startOrder, `wireMode=${wireMode}`).toEqual(['A', 'B', 'C']);
        expect(cidA, `wireMode=${wireMode}`).not.toBe(oldCid);
        expect(cidB, `wireMode=${wireMode}`).toBe(cidA);
        expect(cidC, `wireMode=${wireMode}`).toBe(cidA);
        resetHandler = undefined;
      }
    } finally {
      resetHandler = undefined;
      await closeDbRuntime();
      await server.close();
    }
  }, 20_000);

  it('strips NO_BACKSLASH_ESCAPES on new and post-reset loopback connections and fails closed when it remains active', async () => {
    const stripMode = (raw: string): string =>
      raw
        .split(',')
        .map((token) => token.trim())
        .filter((token) => token.length > 0 && token.toUpperCase() !== 'NO_BACKSLASH_ESCAPES')
        .join(',');

    // 1. 新建连接与 COM_RESET_CONNECTION 后的复用连接均须剥离 NO_BACKSLASH_ESCAPES 并保留其余 mode
    const initialMode = 'NO_BACKSLASH_ESCAPES,STRICT_TRANS_TABLES,NO_ZERO_DATE';
    const sqlModeByConn = new Map<number, string>();
    const initSqlHits: number[] = [];
    const expectedInitSql = buildOceanBaseSessionInitSql({
      queryTimeoutMs: 5_000,
      trxTimeoutMs: 10_000
    });
    const stripServer = await startLoopbackMysqlServer({
      onResetCommand: (event) => {
        sqlModeByConn.set(event.connId, initialMode);
        event.writeOk();
      },
      onQuery: (event) => {
        if (!sqlModeByConn.has(event.connId)) {
          sqlModeByConn.set(event.connId, initialMode);
        }
        if (event.sqlText === expectedInitSql) {
          initSqlHits.push(event.connId);
          sqlModeByConn.set(event.connId, stripMode(sqlModeByConn.get(event.connId) ?? ''));
          event.writeOk();
          return true;
        }
        if (event.sqlText === 'SELECT @@SESSION.sql_mode AS sqlMode') {
          event.writeSingleRow('sqlMode', sqlModeByConn.get(event.connId) ?? '');
          return true;
        }
        return false;
      }
    });

    const stripDeps = createOceanBaseRuntimeDeps({
      mainWriteUrl: stripServer.uri,
      maxConnections: 1,
      queryTimeoutMs: 5_000,
      trxTimeoutMs: 10_000
    });
    try {
      const db = stripDeps.oceanBaseExecutorResolver({ datasource: 'main' });
      await sql`SELECT 1`.execute(db);
      expect(initSqlHits).toHaveLength(1);
      expect(sqlModeByConn.get(initSqlHits[0]!)).toBe('STRICT_TRANS_TABLES,NO_ZERO_DATE');

      // resetOnRelease=true 触发 COM_RESET_CONNECTION 恢复 initialMode，下一次借用必须重新执行初始化并剥离
      await sql`SELECT 1`.execute(db);
      expect(initSqlHits).toHaveLength(2);
      expect(initSqlHits[1]).toBe(initSqlHits[0]);
      expect(sqlModeByConn.get(initSqlHits[1]!)).toBe('STRICT_TRANS_TABLES,NO_ZERO_DATE');
    } finally {
      await stripDeps.closeHandler();
      await stripServer.close();
    }

    // 2. 服务端强制保留 NO_BACKSLASH_ESCAPES 时，必须在业务查询发出前销毁连接并抛 DbConfigurationError
    const observedQueries: string[] = [];
    const lockedServer = await startLoopbackMysqlServer({
      onResetCommand: (event) => {
        event.writeOk();
      },
      onQuery: (event) => {
        observedQueries.push(event.sqlText);
        if (event.sqlText === expectedInitSql) {
          event.writeOk();
          return true;
        }
        if (event.sqlText === 'SELECT @@SESSION.sql_mode AS sqlMode') {
          event.writeSingleRow('sqlMode', 'STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES');
          return true;
        }
        return false;
      }
    });
    const lockedDeps = createOceanBaseRuntimeDeps({
      mainWriteUrl: lockedServer.uri,
      maxConnections: 1,
      queryTimeoutMs: 5_000,
      trxTimeoutMs: 10_000
    });
    try {
      const db = lockedDeps.oceanBaseExecutorResolver({ datasource: 'main' });
      await expect(sql`SELECT 1`.execute(db)).rejects.toMatchObject({
        name: DbConfigurationError.name,
        message: expect.stringContaining('NO_BACKSLASH_ESCAPES')
      });
      expect(observedQueries).toEqual([expectedInitSql, 'SELECT @@SESSION.sql_mode AS sqlMode']);
      // 确认客户端在抛错前已主动销毁物理连接（而不是归还连接池继续持有）。
      await expect.poll(() => lockedServer.getActiveConnectionCount(), { timeout: 2_000 }).toBe(0);
    } finally {
      await lockedDeps.closeHandler();
      await lockedServer.close();
    }
  });
});

const withDatabaseNameInUrl = (
  rawUri: string,
  dbName: string,
  searchParams?: Record<string, string>
): string => {
  const parsed = new URL(rawUri);
  parsed.pathname = `/${dbName}`;
  if (searchParams !== undefined) {
    for (const [key, value] of Object.entries(searchParams)) {
      parsed.searchParams.set(key, value);
    }
  }
  return parsed.toString();
};

/**
 * 在真实 SeekDB 连接的 `mysql2` 底层 `Connection.prototype.query` 响应回调处注入一次性延迟，
 * 并在 `finally` 中完整恢复原型方法与清理残留定时器，用于实库验证控制阶段超时边界。
 */
const withDelayedLiveMysql2Callback = async <T>({
  matchSql,
  delayMs,
  run
}: {
  matchSql: (sqlText: string) => boolean;
  delayMs: number;
  run: () => Promise<T>;
}): Promise<T> => {
  const connectionCtor: unknown = Reflect.get(mysql2, 'Connection');
  if (typeof connectionCtor !== 'function') {
    throw new Error('mysql2 Connection constructor is unavailable');
  }
  const proto: unknown = Reflect.get(connectionCtor, 'prototype');
  if (typeof proto !== 'object' || proto === null) {
    throw new Error('mysql2 Connection.prototype is unavailable');
  }
  const originalQuery: unknown = Reflect.get(proto, 'query');
  if (typeof originalQuery !== 'function') {
    throw new Error('mysql2 Connection.prototype.query is unavailable');
  }

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const patchedQuery = function (this: unknown, ...args: unknown[]): unknown {
    const firstArg = args[0];
    const sqlText =
      typeof firstArg === 'string'
        ? firstArg
        : typeof firstArg === 'object' && firstArg !== null && 'sql' in firstArg
          ? String(Reflect.get(firstArg, 'sql'))
          : '';
    const lastIdx = args.length - 1;
    const maybeCb = lastIdx >= 0 ? args[lastIdx] : undefined;
    if (typeof maybeCb === 'function' && matchSql(sqlText)) {
      const nextArgs = [...args];
      nextArgs[lastIdx] = function (this: unknown, ...cbArgs: unknown[]) {
        const timer = setTimeout(() => {
          Reflect.apply(maybeCb, this, cbArgs);
        }, delayMs);
        timer.unref?.();
        timers.push(timer);
      };
      return Reflect.apply(originalQuery, this, nextArgs);
    }
    return Reflect.apply(originalQuery, this, args);
  };

  Reflect.set(proto, 'query', patchedQuery);
  try {
    return await run();
  } finally {
    Reflect.set(proto, 'query', originalQuery);
    for (const timer of timers) {
      clearTimeout(timer);
    }
  }
};

type LiveResetHandle = {
  getPool: () => unknown;
  isInPoolAllConnections: () => boolean;
  isInPoolFreeConnections: () => boolean;
  getPoolQueueLength: () => number;
  isStreamDestroyed: () => boolean;
  destroyConnection: () => void;
  invokeDriverCallback: (err?: unknown) => void;
};

type LiveResetInterceptMode =
  | 'pass'
  | 'hang'
  | { delayMs: number; onLateCallback?: () => void }
  | { withhold: (handle: LiveResetHandle) => void };

const isRingQueueContains = (queue: unknown, target: unknown): boolean => {
  if (Array.isArray(queue)) {
    return queue.includes(target);
  }
  if (
    typeof queue === 'object' &&
    queue !== null &&
    'length' in queue &&
    typeof queue.length === 'number' &&
    'get' in queue &&
    typeof queue.get === 'function'
  ) {
    for (let i = 0; i < queue.length; i += 1) {
      if (Reflect.apply(queue.get, queue, [i]) === target) {
        return true;
      }
    }
  }
  return false;
};

const getQueueLength = (queue: unknown): number => {
  if (Array.isArray(queue)) {
    return queue.length;
  }
  if (
    typeof queue === 'object' &&
    queue !== null &&
    'length' in queue &&
    typeof queue.length === 'number'
  ) {
    return queue.length;
  }
  return 0;
};

const waitForCondition = async (
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 5
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
};

/**
 * 在真实 SeekDB 或 loopback MySQL 连接的 `mysql2` 底层 `Connection.prototype.reset` 处注入延迟或暂扣驱动回调，
 * 必须在目标连接池首次借出连接前安装，并在 `finally` 中完整恢复原型方法与清理定时器。
 */
const withInterceptedLiveMysql2Reset = async <T>({
  decideMode,
  run
}: {
  decideMode: () => LiveResetInterceptMode;
  run: () => Promise<T>;
}): Promise<T> => {
  const connectionCtor: unknown = Reflect.get(mysql2, 'Connection');
  if (typeof connectionCtor !== 'function') {
    throw new Error('mysql2 Connection constructor is unavailable');
  }
  const proto: unknown = Reflect.get(connectionCtor, 'prototype');
  if (typeof proto !== 'object' || proto === null) {
    throw new Error('mysql2 Connection.prototype is unavailable');
  }
  const originalReset: unknown = Reflect.get(proto, 'reset');
  if (typeof originalReset !== 'function') {
    throw new Error('mysql2 Connection.prototype.reset is unavailable');
  }

  const createResetHandle = (conn: unknown, driverCb: unknown): LiveResetHandle => {
    const initialPool: unknown =
      typeof conn === 'object' && conn !== null && '_pool' in conn
        ? Reflect.get(conn, '_pool')
        : undefined;
    let forwarded = false;
    return {
      getPool: () =>
        typeof conn === 'object' && conn !== null && '_pool' in conn
          ? Reflect.get(conn, '_pool')
          : undefined,
      isInPoolAllConnections: () =>
        typeof initialPool === 'object' &&
        initialPool !== null &&
        '_allConnections' in initialPool &&
        isRingQueueContains(Reflect.get(initialPool, '_allConnections'), conn),
      isInPoolFreeConnections: () =>
        typeof initialPool === 'object' &&
        initialPool !== null &&
        '_freeConnections' in initialPool &&
        isRingQueueContains(Reflect.get(initialPool, '_freeConnections'), conn),
      getPoolQueueLength: () =>
        typeof initialPool === 'object' && initialPool !== null && '_connectionQueue' in initialPool
          ? getQueueLength(Reflect.get(initialPool, '_connectionQueue'))
          : 0,
      isStreamDestroyed: () => {
        if (typeof conn !== 'object' || conn === null || !('stream' in conn)) {
          return false;
        }
        const stream: unknown = Reflect.get(conn, 'stream');
        return (
          typeof stream === 'object' &&
          stream !== null &&
          'destroyed' in stream &&
          Reflect.get(stream, 'destroyed') === true
        );
      },
      destroyConnection: () => {
        if (typeof conn === 'object' && conn !== null && 'destroy' in conn) {
          const destroyFn: unknown = Reflect.get(conn, 'destroy');
          if (typeof destroyFn === 'function') {
            Reflect.apply(destroyFn, conn, []);
          }
        }
      },
      invokeDriverCallback: (err?: unknown) => {
        if (forwarded || typeof driverCb !== 'function') {
          return;
        }
        forwarded = true;
        Reflect.apply(driverCb, undefined, [err ?? null]);
      }
    };
  };

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const patchedReset = function (this: unknown, cb?: unknown): unknown {
    const mode = decideMode();
    if (mode === 'pass' || typeof cb !== 'function') {
      return Reflect.apply(originalReset, this, [cb]);
    }
    if (mode === 'hang') {
      return Reflect.apply(originalReset, this, [() => undefined]);
    }
    if ('withhold' in mode) {
      mode.withhold(createResetHandle(this, cb));
      return Reflect.apply(originalReset, this, [() => undefined]);
    }
    return Reflect.apply(originalReset, this, [
      (...cbArgs: unknown[]) => {
        const timer = setTimeout(() => {
          mode.onLateCallback?.();
          Reflect.apply(cb, undefined, cbArgs);
        }, mode.delayMs);
        timer.unref?.();
        timers.push(timer);
      }
    ]);
  };

  Reflect.set(proto, 'reset', patchedReset);
  try {
    return await run();
  } finally {
    Reflect.set(proto, 'reset', originalReset);
    for (const timer of timers) {
      clearTimeout(timer);
    }
  }
};

type LoopbackMysqlResetEvent = {
  connId: number;
  writeOk: () => void;
  closeWithFin: () => void;
  closeWithRst: () => void;
};

type LoopbackMysqlQueryEvent = {
  connId: number;
  sqlText: string;
  writeSingleRow: (columnName: string, value: string) => void;
  writeOk: () => void;
};

/**
 * 启动基于真实 `mysql2.createServer` 的本地 loopback MySQL 协议服务端，
 * 用于在不依赖外部 SeekDB 时端到端验证真实 `mysql2` Pool / PoolConnection / TCP socket / `COM_RESET_CONNECTION` 行为。
 */
const startLoopbackMysqlServer = async ({
  onResetCommand,
  onQuery
}: {
  onResetCommand?: (event: LoopbackMysqlResetEvent) => void;
  onQuery?: (event: LoopbackMysqlQueryEvent) => boolean;
} = {}): Promise<{
  uri: string;
  closeConnectionWithFin: (connId: number) => void;
  getActiveConnectionCount: () => number;
  close: () => Promise<void>;
}> => {
  let nextConnId = 1;
  const serverConnections = new Map<number, mysql2.Connection>();
  const COM_RESET_CONNECTION = 0x1f;
  // LONG_PASSWORD | CONNECT_WITH_DB | PROTOCOL_41 | TRANSACTIONS | SECURE_CONNECTION | PLUGIN_AUTH
  const SERVER_CAPABILITY_FLAGS = 0x0008a209;

  const getRawSocket = (conn: mysql2.Connection): unknown =>
    'stream' in conn ? Reflect.get(conn, 'stream') : undefined;

  const closeSocketFin = (conn: mysql2.Connection): void => {
    const stream = getRawSocket(conn);
    if (typeof stream === 'object' && stream !== null && 'end' in stream) {
      const endFn: unknown = Reflect.get(stream, 'end');
      if (typeof endFn === 'function') {
        Reflect.apply(endFn, stream, []);
      }
    }
  };

  const closeSocketRst = (conn: mysql2.Connection): void => {
    const stream = getRawSocket(conn);
    if (typeof stream === 'object' && stream !== null) {
      if ('resetAndDestroy' in stream) {
        const resetAndDestroyFn: unknown = Reflect.get(stream, 'resetAndDestroy');
        if (typeof resetAndDestroyFn === 'function') {
          Reflect.apply(resetAndDestroyFn, stream, []);
          return;
        }
      }
      if ('destroy' in stream) {
        const destroyFn: unknown = Reflect.get(stream, 'destroy');
        if (typeof destroyFn === 'function') {
          Reflect.apply(destroyFn, stream, []);
        }
      }
    }
  };

  const writeSingleTextColumnRow = (
    conn: mysql2.Connection,
    columnName: string,
    value: string
  ): void => {
    const writeColumns: unknown = Reflect.get(conn, 'writeColumns');
    const writeTextRow: unknown = Reflect.get(conn, 'writeTextRow');
    const writeEof: unknown = Reflect.get(conn, 'writeEof');
    if (
      typeof writeColumns === 'function' &&
      typeof writeTextRow === 'function' &&
      typeof writeEof === 'function'
    ) {
      Reflect.apply(writeColumns, conn, [
        [
          {
            catalog: 'def',
            schema: '',
            table: '',
            orgTable: '',
            name: columnName,
            orgName: columnName,
            characterSet: 33,
            columnLength: Math.max(20, value.length),
            columnType: 0xfd,
            flags: 0,
            decimals: 0
          }
        ]
      ]);
      Reflect.apply(writeTextRow, conn, [[value]]);
      Reflect.apply(writeEof, conn, []);
    }
  };

  const server = mysql2.createServer((conn) => {
    const connId = nextConnId++;
    serverConnections.set(connId, conn);

    conn.on('error', () => {
      // 忽略测试主动断开连接产生的服务端 socket 错误
    });
    const stream = getRawSocket(conn);
    if (typeof stream === 'object' && stream !== null && 'on' in stream) {
      const onFn: unknown = Reflect.get(stream, 'on');
      if (typeof onFn === 'function') {
        Reflect.apply(onFn, stream, [
          'close',
          () => {
            serverConnections.delete(connId);
          }
        ]);
      }
    }

    conn.serverHandshake({
      protocolVersion: 10,
      serverVersion: '5.7.25-OceanBase_CE-loopback',
      connectionId: connId,
      statusFlags: 2,
      characterSet: 45,
      capabilityFlags: SERVER_CAPABILITY_FLAGS,
      authCallback: (_authParams: unknown, cb: (err: unknown, mysqlErr?: unknown) => void) => {
        cb(null);
        Reflect.set(conn, 'sequenceId', 0);
      }
    });

    const writeOkAndResetSeq = (): void => {
      conn.writeOk();
      Reflect.set(conn, 'sequenceId', 0);
    };

    const dispatchQuery = (sqlText: string): boolean =>
      onQuery?.({
        connId,
        sqlText,
        writeSingleRow: (columnName, value) => {
          writeSingleTextColumnRow(conn, columnName, value);
          Reflect.set(conn, 'sequenceId', 0);
        },
        writeOk: writeOkAndResetSeq
      }) === true;

    // mysql2.createServer 会把 SET 语句路由到 stmt_prepare 事件而非 query 事件，需统一分发至 onQuery。
    conn.on('stmt_prepare', (sqlText: string) => {
      if (dispatchQuery(sqlText)) {
        return;
      }
      writeOkAndResetSeq();
    });

    conn.on('query', (sqlText: string) => {
      if (dispatchQuery(sqlText)) {
        return;
      }
      if (/connection_id\(\)/i.test(sqlText)) {
        writeSingleTextColumnRow(conn, 'cid', String(connId));
        Reflect.set(conn, 'sequenceId', 0);
        return;
      }
      if (/^\s*select\s+@@(?:session\.)?character_set_client\b/i.test(sqlText)) {
        writeSingleTextColumnRow(conn, '@@character_set_client', 'utf8mb4');
        Reflect.set(conn, 'sequenceId', 0);
        return;
      }
      if (/^\s*select\s+1\b/i.test(sqlText)) {
        writeSingleTextColumnRow(conn, 'ok', '1');
        Reflect.set(conn, 'sequenceId', 0);
        return;
      }
      writeOkAndResetSeq();
    });

    conn.on('packet', (_packet: unknown, _knownCommand: boolean, commandCode: number) => {
      if (commandCode === COM_RESET_CONNECTION) {
        if (onResetCommand !== undefined) {
          onResetCommand({
            connId,
            writeOk: writeOkAndResetSeq,
            closeWithFin: () => closeSocketFin(conn),
            closeWithRst: () => closeSocketRst(conn)
          });
        } else {
          writeOkAndResetSeq();
        }
      }
    });
  });

  const netServer: unknown = Reflect.get(server, '_server');
  await new Promise<void>((resolve, reject) => {
    if (typeof netServer === 'object' && netServer !== null && 'listen' in netServer) {
      const listenFn: unknown = Reflect.get(netServer, 'listen');
      const onceFn: unknown = Reflect.get(netServer, 'once');
      if (typeof onceFn === 'function') {
        Reflect.apply(onceFn, netServer, ['error', reject]);
      }
      if (typeof listenFn === 'function') {
        Reflect.apply(listenFn, netServer, [0, '127.0.0.1', () => resolve()]);
        return;
      }
    }
    reject(new Error('mysql2 server internal net.Server is unavailable'));
  });

  const addressFn: unknown =
    typeof netServer === 'object' && netServer !== null && 'address' in netServer
      ? Reflect.get(netServer, 'address')
      : undefined;
  const address: unknown =
    typeof addressFn === 'function' ? Reflect.apply(addressFn, netServer, []) : undefined;
  const rawPort: unknown =
    typeof address === 'object' && address !== null && 'port' in address
      ? Reflect.get(address, 'port')
      : undefined;
  const port = typeof rawPort === 'number' ? rawPort : 0;
  if (port <= 0) {
    throw new Error('Failed to resolve loopback MySQL server port');
  }

  return {
    uri: `mysql://root@127.0.0.1:${port}/fastgpt?resetOnRelease=true`,
    closeConnectionWithFin: (connId: number) => {
      const target = serverConnections.get(connId);
      if (target !== undefined) {
        closeSocketFin(target);
      }
    },
    getActiveConnectionCount: () => serverConnections.size,
    close: async () => {
      for (const conn of serverConnections.values()) {
        closeSocketRst(conn);
      }
      serverConnections.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  };
};

/**
 * 从已注册的 `coreOceanBaseDdls` 中解析本套件运行时实库用例实际依赖的 `app_registrations` 建表 DDL，
 * 避免随仓储增长在多个运行时用例中重复执行全量建表（全量 DDL 幂等性由 `schema-drift-guard.test.ts` 专项覆盖）。
 */
const resolveAppRegistrationOceanBaseDdl = (): string => {
  const matched = coreOceanBaseDdls.find((ddl) =>
    extractOceanBaseCreateTableNames(ddl).includes('app_registrations')
  );
  if (matched === undefined) {
    throw new DbConfigurationError('coreOceanBaseDdls must include app_registrations DDL');
  }
  return matched;
};

const liveOceanBaseUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
const requireLiveOceanBase = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';
const describeLiveOceanBase = describe.skipIf(
  !requireLiveOceanBase && liveOceanBaseUri.length === 0
);

describeLiveOceanBase(
  '@fastgpt/dal/db/oceanbase live SeekDB / OceanBase pool, timeout & RO routing',
  () => {
    afterEach(async () => {
      await closeDbRuntime();
    });

    if (requireLiveOceanBase && liveOceanBaseUri.length === 0) {
      it('fails closed when FASTGPT_TEST_REQUIRED_OCEANBASE=1 without FASTGPT_TEST_OCEANBASE_URI', () => {
        throw new DbConfigurationError(
          'FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires a non-empty FASTGPT_TEST_OCEANBASE_URI'
        );
      });
      return;
    }

    it('injects session ob_query_timeout/ob_trx_timeout on new pool connections and enforces standalone query timeout on real SeekDB', async () => {
      const dbName = buildWorkerIsolatedDatabaseName('fg_wp22_qt');
      const adminPool = createPool({ uri: liveOceanBaseUri, connectionLimit: 2 }).promise();
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );

      const metricsCalls: Array<{
        datasource: string;
        operation: string;
        success: boolean;
        readReplica?: boolean;
      }> = [];
      const mainWriteUrl = withDatabaseNameInUrl(liveOceanBaseUri, dbName);
      const deps = createOceanBaseRuntimeDeps({
        mainWriteUrl,
        maxConnections: 2,
        queryTimeoutMs: 600,
        trxTimeoutMs: 1_500
      });

      try {
        configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl,
          metrics: {
            operationCompleted: (metric) => {
              metricsCalls.push({
                datasource: metric.datasource,
                operation: metric.operation,
                success: metric.success,
                readReplica: metric.readReplica
              });
            }
          },
          ...deps
        });

        const db = deps.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: false });
        const varsRes = await sql<{
          qt: string | number;
          tt: string | number;
          sqlMode: string;
        }>`
        SELECT @@session.ob_query_timeout AS qt, @@session.ob_trx_timeout AS tt, @@session.sql_mode AS sqlMode
      `.execute(db);
        expect(Number(varsRes.rows[0]?.qt)).toBe(600_000);
        expect(Number(varsRes.rows[0]?.tt)).toBe(1_500_000);
        expect(
          (varsRes.rows[0]?.sqlMode ?? '').split(',').map((token) => token.trim().toUpperCase())
        ).not.toContain('NO_BACKSLASH_ESCAPES');
        // 建连初始化 SET SESSION 绕过 Kysely.log，不产生伪查询打点
        expect(metricsCalls).toHaveLength(1);
        expect(metricsCalls[0]).toMatchObject({
          datasource: 'main',
          operation: 'select',
          success: true
        });

        const startedAt = Date.now();
        await expect(sql`SELECT SLEEP(2)`.execute(db)).rejects.toThrow(/timeout/i);
        expect(Date.now() - startedAt).toBeLessThan(1_800);
        expect(metricsCalls[metricsCalls.length - 1]).toMatchObject({
          datasource: 'main',
          operation: 'select',
          success: false
        });
      } finally {
        await closeDbRuntime();
        await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
        await adminPool.end().catch(() => undefined);
      }
    }, 60_000);

    it('routes real SQL across main write, read replica (OCEANBASE_DB_READ_URI), separate log pool, and read-your-writes in transaction', async () => {
      const mainDbName = buildWorkerIsolatedDatabaseName('fg_wp22_main');
      const readDbName = buildWorkerIsolatedDatabaseName('fg_wp22_ro');
      const logDbName = buildWorkerIsolatedDatabaseName('fg_wp22_log');
      const adminPool = createPool({ uri: liveOceanBaseUri, connectionLimit: 2 }).promise();

      for (const name of [mainDbName, readDbName, logDbName]) {
        await adminPool.query(
          `CREATE DATABASE IF NOT EXISTS \`${name}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
        );
      }

      const mainWriteUrl = withDatabaseNameInUrl(liveOceanBaseUri, mainDbName);
      const mainReadUrl = withDatabaseNameInUrl(liveOceanBaseUri, readDbName);
      const logWriteUrl = withDatabaseNameInUrl(liveOceanBaseUri, logDbName);
      const recordedMetrics: Array<{
        datasource: string;
        table?: string;
        readReplica?: boolean;
      }> = [];

      const deps = createOceanBaseRuntimeDeps({
        mainWriteUrl,
        mainReadUrl,
        logWriteUrl,
        maxConnections: 4
      });

      try {
        const runtime = configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl,
          mainReadUrl,
          logWriteUrl,
          metrics: {
            operationCompleted: (metric) => {
              recordedMetrics.push({
                datasource: metric.datasource,
                table: metric.table,
                readReplica: metric.readReplica
              });
            }
          },
          ...deps
        });
        expect(runtime.hasReadReplica()).toBe(true);
        expect(runtime.hasSeparateLogDatabase()).toBe(true);

        const mainDb = deps.oceanBaseExecutorResolver({
          datasource: 'main',
          useReadReplica: false
        });
        const readDb = deps.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: true });
        const logDb = deps.oceanBaseExecutorResolver({ datasource: 'log', useReadReplica: true });

        const [mainDbRow, readDbRow, logDbRow] = await Promise.all([
          sql<{ db: string }>`SELECT DATABASE() AS db`.execute(mainDb),
          sql<{ db: string }>`SELECT DATABASE() AS db`.execute(readDb),
          sql<{ db: string }>`SELECT DATABASE() AS db`.execute(logDb)
        ]);
        expect(mainDbRow.rows[0]?.db).toBe(mainDbName);
        expect(readDbRow.rows[0]?.db).toBe(readDbName);
        expect(logDbRow.rows[0]?.db).toBe(logDbName);

        // 在 main 与 mainRead 各自建 app_registrations 表，并在 mainRead 写入一条仅副本可见的标记记录以验证真实池路由
        const appRegistrationDdl = resolveAppRegistrationOceanBaseDdl();
        await sql.raw(appRegistrationDdl).execute(mainDb);
        await sql.raw(appRegistrationDdl).execute(readDb);

        const teamId = createEntityId();
        const tmbId = createEntityId();
        const replicaOnlyId = createEntityId();
        const replicaAppId = createEntityId();
        await readDb
          .insertInto('app_registrations')
          .values({
            _id: replicaOnlyId,
            team_id: teamId,
            tmb_id: tmbId,
            app_id: replicaAppId,
            created_at: new Date('2026-06-01T00:00:00.000Z')
          })
          .execute();

        recordedMetrics.length = 0;
        const repo = injectRepo(AppRegistrationRepoToken);

        // 1. 非事务 useReadReplica: true 命中 mainRead 池并上报 readReplica: true
        const fromReplica = await repo.findById({
          id: replicaOnlyId,
          teamId,
          useReadReplica: true
        });
        expect(fromReplica?._id).toBe(replicaOnlyId);
        expect(recordedMetrics).toContainEqual(
          expect.objectContaining({
            datasource: 'main',
            table: 'app_registrations',
            readReplica: true
          })
        );

        // 2. 非事务默认读（useReadReplica: false）命中 main 写池，读不到 replicaOnlyId
        expect(
          await repo.findById({ id: replicaOnlyId, teamId, useReadReplica: false })
        ).toBeNull();

        // 3. 活跃事务内即便传 useReadReplica: true 也强制走 main 写事务连接（保证读己之写）
        const txAppId = createEntityId();
        const txReadResult = await runInTransaction(async (tx) => {
          const created = await repo.create({
            data: { teamId, tmbId, appId: txAppId },
            tx
          });
          const ownRead = await repo.findById({
            id: created._id,
            teamId,
            tx,
            useReadReplica: true
          });
          const replicaInTx = await repo.findById({
            id: replicaOnlyId,
            teamId,
            tx,
            useReadReplica: true
          });
          return { created, ownRead, replicaInTx };
        });
        expect(txReadResult.ownRead?._id).toBe(txReadResult.created._id);
        expect(txReadResult.replicaInTx).toBeNull();
      } finally {
        await closeDbRuntime();
        for (const name of [mainDbName, readDbName, logDbName]) {
          await adminPool.query(`DROP DATABASE IF EXISTS \`${name}\``).catch(() => undefined);
        }
        await adminPool.end().catch(() => undefined);
      }
    }, 60_000);

    it('enforces per-transaction timeoutMs on real SeekDB, restores session defaults on pooled connection, and aborts slow transactions without retry', async () => {
      const dbName = buildWorkerIsolatedDatabaseName('fg_wp22_tx');
      const adminPool = createPool({ uri: liveOceanBaseUri, connectionLimit: 2 }).promise();
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );

      const txMetrics: Array<{ operation: string; success: boolean }> = [];
      const mainWriteUrl = withDatabaseNameInUrl(liveOceanBaseUri, dbName);
      // maxConnections=1 强制复用同一物理连接，精确验证覆盖后归还时会话超时恢复与断链替换
      const deps = createOceanBaseRuntimeDeps({
        mainWriteUrl,
        maxConnections: 1,
        queryTimeoutMs: 5_000,
        trxTimeoutMs: 10_000
      });

      try {
        configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl,
          metrics: {
            operationCompleted: (metric) => {
              txMetrics.push({ operation: metric.operation, success: metric.success });
            }
          },
          ...deps
        });
        const db = deps.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: false });
        await sql.raw(resolveAppRegistrationOceanBaseDdl()).execute(db);
        const repo = injectRepo(AppRegistrationRepoToken);

        // 1. 短 timeoutMs (2s < queryTimeoutMs 5s)：事务内 ob_trx_timeout 与 ob_query_timeout 均收紧为 2s，提交后恢复 10s / 5s
        let leakedTrx: ReturnType<typeof deps.oceanBaseExecutorResolver> | undefined;
        const shortVars = await runInTransaction(
          async (tx) => {
            const nativeTx = unwrapNativeDbSession<
              ReturnType<typeof deps.oceanBaseExecutorResolver>
            >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
            leakedTrx = nativeTx;
            const res = await sql<{ qt: string | number; tt: string | number }>`
            SELECT @@session.ob_query_timeout AS qt, @@session.ob_trx_timeout AS tt
          `.execute(nativeTx);
            return res.rows[0];
          },
          { timeoutMs: 2_000 }
        );
        expect(Number(shortVars?.tt)).toBe(2_000_000);
        expect(Number(shortVars?.qt)).toBe(2_000_000);

        // 提交后的旧事务执行器必须立即拒绝后续查询，避免污染已归还连接
        await expect(sql`SELECT 1`.execute(leakedTrx!)).rejects.toThrow(DbConfigurationError);

        const restoredAfterShort = await sql<{ qt: string | number; tt: string | number }>`
        SELECT @@session.ob_query_timeout AS qt, @@session.ob_trx_timeout AS tt
      `.execute(db);
        expect(Number(restoredAfterShort.rows[0]?.qt)).toBe(5_000_000);
        expect(Number(restoredAfterShort.rows[0]?.tt)).toBe(10_000_000);

        // 2. 长 timeoutMs (120s > trxTimeoutMs 10s)：ob_trx_timeout 扩至 120s，单条 ob_query_timeout 仍保持池上限 5s
        const longVars = await runInTransaction(
          async (tx) => {
            const nativeTx = unwrapNativeDbSession<
              ReturnType<typeof deps.oceanBaseExecutorResolver>
            >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
            const res = await sql<{ qt: string | number; tt: string | number }>`
            SELECT @@session.ob_query_timeout AS qt, @@session.ob_trx_timeout AS tt
          `.execute(nativeTx);
            return res.rows[0];
          },
          { timeoutMs: 120_000 }
        );
        expect(Number(longVars?.tt)).toBe(120_000_000);
        expect(Number(longVars?.qt)).toBe(5_000_000);

        const restoredAfterLong = await sql<{ qt: string | number; tt: string | number }>`
        SELECT @@session.ob_query_timeout AS qt, @@session.ob_trx_timeout AS tt
      `.execute(db);
        expect(Number(restoredAfterLong.rows[0]?.qt)).toBe(5_000_000);
        expect(Number(restoredAfterLong.rows[0]?.tt)).toBe(10_000_000);

        // 3. 事务内慢 SQL 触发 timeoutMs：立即中断回滚（零落库）、业务 finally 与错误指标正常闭环且不叠加重试
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const slowSqlAppId = createEntityId();
        let slowSqlAttempts = 0;
        let slowSqlFinallyRan = false;
        txMetrics.length = 0;
        const t0 = Date.now();
        await expect(
          runInTransaction(
            async (tx) => {
              slowSqlAttempts += 1;
              try {
                await repo.create({ data: { teamId, tmbId, appId: slowSqlAppId }, tx });
                const nativeTx = unwrapNativeDbSession<
                  ReturnType<typeof deps.oceanBaseExecutorResolver>
                >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
                await sql`SELECT SLEEP(2)`.execute(nativeTx);
              } finally {
                slowSqlFinallyRan = true;
              }
            },
            { timeoutMs: 600 }
          )
        ).rejects.toBeInstanceOf(DbTransactionTimeoutError);
        expect(Date.now() - t0).toBeLessThan(1_800);
        expect(slowSqlAttempts).toBe(1);
        // 等待微任务刷新，验证在途查询已立即 reject 触发 Kysely error log 与业务 finally
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(slowSqlFinallyRan).toBe(true);
        expect(txMetrics).toContainEqual({ operation: 'select', success: false });
        expect(await repo.findByTeamAndApp({ teamId, appId: slowSqlAppId })).toBeNull();

        // 4. 事务内 JS 等待超过 timeoutMs（覆盖提交前超时）：确定回滚零落库，不误按 6002 重试
        const slowWaitAppId = createEntityId();
        let slowWaitAttempts = 0;
        const t1 = Date.now();
        await expect(
          runInTransaction(
            async (tx) => {
              slowWaitAttempts += 1;
              await repo.create({ data: { teamId, tmbId, appId: slowWaitAppId }, tx });
              await new Promise((resolve) => setTimeout(resolve, 1_000));
            },
            { timeoutMs: 500 }
          )
        ).rejects.toBeInstanceOf(DbTransactionTimeoutError);
        expect(Date.now() - t1).toBeLessThan(1_500);
        expect(slowWaitAttempts).toBe(1);
        expect(await repo.findByTeamAndApp({ teamId, appId: slowWaitAppId })).toBeNull();

        // 5. 超时销毁旧连接后，单连接池仍可健康重建连接完成正常事务提交
        const healthyAppId = createEntityId();
        const committed = await runInTransaction(async (tx) =>
          repo.create({ data: { teamId, tmbId, appId: healthyAppId }, tx })
        );
        expect(await repo.findById({ id: committed._id, teamId })).toEqual(committed);
      } finally {
        await closeDbRuntime();
        await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
        await adminPool.end().catch(() => undefined);
      }
    }, 60_000);

    it('re-applies session timeouts across reused connections when mysql2 resetOnRelease=true on real SeekDB', async () => {
      const dbName = buildWorkerIsolatedDatabaseName('fg_wp22_reset');
      const adminPool = createPool({ uri: liveOceanBaseUri, connectionLimit: 2 }).promise();
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );

      try {
        for (const resetFlag of ['true', 'false'] as const) {
          await closeDbRuntime();
          const mainWriteUrl = withDatabaseNameInUrl(liveOceanBaseUri, dbName, {
            resetOnRelease: resetFlag
          });
          const deps = createOceanBaseRuntimeDeps({
            mainWriteUrl,
            maxConnections: 1,
            queryTimeoutMs: 600,
            trxTimeoutMs: 1_400
          });
          configureDbRuntime({
            dialect: 'oceanbase',
            mainWriteUrl,
            ...deps
          });

          const db = deps.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: false });
          const readSessionVars = async () => {
            const res = await sql<{
              cid: string | number;
              qt: string | number;
              tt: string | number;
            }>`
              SELECT CONNECTION_ID() AS cid, @@session.ob_query_timeout AS qt, @@session.ob_trx_timeout AS tt
            `.execute(db);
            return res.rows[0];
          };

          const first = await readSessionVars();
          const second = await readSessionVars();

          expect(String(second?.cid), `resetOnRelease=${resetFlag}`).toBe(String(first?.cid));
          expect(Number(first?.qt), `resetOnRelease=${resetFlag} checkout #1 qt`).toBe(600_000);
          expect(Number(first?.tt), `resetOnRelease=${resetFlag} checkout #1 tt`).toBe(1_400_000);
          expect(Number(second?.qt), `resetOnRelease=${resetFlag} checkout #2 qt`).toBe(600_000);
          expect(Number(second?.tt), `resetOnRelease=${resetFlag} checkout #2 tt`).toBe(1_400_000);
        }
      } finally {
        await closeDbRuntime();
        await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
        await adminPool.end().catch(() => undefined);
      }
    }, 60_000);

    it('reclaims single-connection pool slot on unresponsive or delayed resetOnRelease and blocks late callbacks on real SeekDB', async () => {
      const dbName = buildWorkerIsolatedDatabaseName('fg_wp22_rst_hang');
      const adminPool = createPool({ uri: liveOceanBaseUri, connectionLimit: 2 }).promise();
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );
      const setupUrl = withDatabaseNameInUrl(liveOceanBaseUri, dbName);
      const setupPool = createPool({ uri: setupUrl, connectionLimit: 1 }).promise();

      try {
        await setupPool.query(resolveAppRegistrationOceanBaseDdl());
        const teamId = createEntityId();
        const tmbId = createEntityId();
        // 使用默认超时的 setupPool 预热 SeekDB 新表执行计划，避免冷编译抖动干扰 reset 超时测试
        const warmupAppId = createEntityId();
        await setupPool.query(
          'INSERT INTO app_registrations (_id, team_id, tmb_id, app_id, created_at) VALUES (?, ?, ?, ?, ?)',
          [createEntityId(), teamId, tmbId, warmupAppId, new Date('2026-06-01T00:00:00.000Z')]
        );
        await setupPool.query(
          'SELECT _id FROM app_registrations WHERE team_id = ? AND app_id = ? LIMIT 1',
          [teamId, warmupAppId]
        );
        await setupPool.end();

        const mainWriteUrl = withDatabaseNameInUrl(liveOceanBaseUri, dbName, {
          resetOnRelease: 'true'
        });

        // 1. 延迟 reset 驱动回调 2000ms（queryTimeoutMs=600ms 决定 resetTimeoutMs=600ms，trxTimeoutMs=3000ms 避免远端 COMMIT 抖动误触事务超时）：
        //    第一笔事务提交后，第二笔应在 ~600ms 丢弃旧连接并取到全新 CONNECTION_ID()；
        //    等 2000ms 迟到回调真正到达后，第三笔仍复用健康新连接（绝不复用到被丢弃旧连接）。
        const deps1 = createOceanBaseRuntimeDeps({
          mainWriteUrl,
          maxConnections: 1,
          queryTimeoutMs: 600,
          trxTimeoutMs: 3_000
        });
        configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl,
          ...deps1
        });
        const repo1 = injectRepo(AppRegistrationRepoToken);

        const readConnectionSnapshot = async (
          nativeTx: ReturnType<typeof deps1.oceanBaseExecutorResolver>
        ) => {
          const res = await sql<{
            cid: string | number;
            qt: string | number;
            tt: string | number;
          }>`
            SELECT CONNECTION_ID() AS cid, @@session.ob_query_timeout AS qt, @@session.ob_trx_timeout AS tt
          `.execute(nativeTx);
          return res.rows[0]!;
        };

        let resolveLateCallback!: () => void;
        const lateCallbackFired = new Promise<void>((resolve) => {
          resolveLateCallback = resolve;
        });
        let interceptEnabled = false;
        let delayedOnce = false;
        const delayedAppId = createEntityId();

        // 在首次借出连接前安装拦截，预热阶段透传，业务阶段按开关启用延迟注入（生产路径不依赖动态原型查表）
        await withInterceptedLiveMysql2Reset({
          decideMode: () => {
            if (interceptEnabled && !delayedOnce) {
              delayedOnce = true;
              return {
                delayMs: 2_000,
                onLateCallback: () => resolveLateCallback()
              };
            }
            return 'pass';
          },
          run: async () => {
            await sql`SELECT 1`.execute(
              deps1.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: false })
            );
            interceptEnabled = true;

            const firstTx = await runInTransaction(
              async (tx) => {
                const nativeTx = unwrapNativeDbSession<
                  ReturnType<typeof deps1.oceanBaseExecutorResolver>
                >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
                const snap = await readConnectionSnapshot(nativeTx);
                const created = await repo1.create({
                  data: { teamId, tmbId, appId: delayedAppId },
                  tx
                });
                return { cid: String(snap.cid), created };
              },
              { timeoutMs: 3_000 }
            );

            const tSecond = Date.now();
            const secondTx = await runInTransaction(
              async (tx) => {
                const nativeTx = unwrapNativeDbSession<
                  ReturnType<typeof deps1.oceanBaseExecutorResolver>
                >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
                const snap = await readConnectionSnapshot(nativeTx);
                const persisted = await repo1.findByTeamAndApp({
                  teamId,
                  appId: delayedAppId,
                  tx
                });
                return {
                  cid: String(snap.cid),
                  qt: Number(snap.qt),
                  tt: Number(snap.tt),
                  persistedId: persisted?._id
                };
              },
              { timeoutMs: 3_000 }
            );
            expect(delayedOnce).toBe(true);
            expect(Date.now() - tSecond).toBeLessThan(1_700);
            expect(secondTx.cid).not.toBe(firstTx.cid);
            expect(secondTx.qt).toBe(600_000);
            expect(secondTx.tt).toBe(3_000_000);
            expect(secondTx.persistedId).toBe(firstTx.created._id);

            await lateCallbackFired;

            const thirdTx = await runInTransaction(
              async (tx) => {
                const nativeTx = unwrapNativeDbSession<
                  ReturnType<typeof deps1.oceanBaseExecutorResolver>
                >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
                const snap = await readConnectionSnapshot(nativeTx);
                return {
                  cid: String(snap.cid),
                  qt: Number(snap.qt),
                  tt: Number(snap.tt)
                };
              },
              { timeoutMs: 3_000 }
            );
            expect(thirdTx.cid).toBe(secondTx.cid);
            expect(thirdTx.cid).not.toBe(firstTx.cid);
            expect(thirdTx.qt).toBe(600_000);
            expect(thirdTx.tt).toBe(3_000_000);
          }
        });

        // 2. reset 彻底无应答（回调永久暂扣）：
        //    第一笔提交成功后第二笔应在有限等待内取到新连接，且在途 reset 期间 closeDbRuntime 立即完成不挂起。
        await closeDbRuntime();
        const deps2 = createOceanBaseRuntimeDeps({
          mainWriteUrl,
          maxConnections: 1,
          queryTimeoutMs: 600,
          trxTimeoutMs: 3_000
        });
        configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl,
          ...deps2
        });
        const repo2 = injectRepo(AppRegistrationRepoToken);

        let hangMode: LiveResetInterceptMode = 'hang';
        const hungAppId = createEntityId();

        await withInterceptedLiveMysql2Reset({
          decideMode: () => {
            const current = hangMode;
            hangMode = 'pass';
            return current;
          },
          run: async () => {
            const firstTx = await runInTransaction(
              async (tx) => {
                const nativeTx = unwrapNativeDbSession<
                  ReturnType<typeof deps2.oceanBaseExecutorResolver>
                >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
                const snap = await readConnectionSnapshot(nativeTx);
                const created = await repo2.create({
                  data: { teamId, tmbId, appId: hungAppId },
                  tx
                });
                return { cid: String(snap.cid), created };
              },
              { timeoutMs: 3_000 }
            );

            const tSecond = Date.now();
            const secondTx = await runInTransaction(
              async (tx) => {
                const nativeTx = unwrapNativeDbSession<
                  ReturnType<typeof deps2.oceanBaseExecutorResolver>
                >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
                const snap = await readConnectionSnapshot(nativeTx);
                const persisted = await repo2.findByTeamAndApp({
                  teamId,
                  appId: hungAppId,
                  tx
                });
                return {
                  cid: String(snap.cid),
                  qt: Number(snap.qt),
                  tt: Number(snap.tt),
                  persistedId: persisted?._id
                };
              },
              { timeoutMs: 3_000 }
            );
            expect(Date.now() - tSecond).toBeLessThan(1_700);
            expect(secondTx.cid).not.toBe(firstTx.cid);
            expect(secondTx.qt).toBe(600_000);
            expect(secondTx.tt).toBe(3_000_000);
            expect(secondTx.persistedId).toBe(firstTx.created._id);

            // 让下一次 release 的 reset 无应答，并验证 closeDbRuntime 主动中止在途 reset 而非挂死
            hangMode = 'hang';
            await runInTransaction(
              async (tx) => {
                const nativeTx = unwrapNativeDbSession<
                  ReturnType<typeof deps2.oceanBaseExecutorResolver>
                >(tx, { dialect: 'oceanbase', datasource: 'main' })!;
                await sql`SELECT 1`.execute(nativeTx);
              },
              { timeoutMs: 3_000 }
            );
            const tClose = Date.now();
            await closeDbRuntime();
            expect(Date.now() - tClose).toBeLessThan(450);
          }
        });
      } finally {
        await closeDbRuntime();
        await setupPool.end().catch(() => undefined);
        await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
        await adminPool.end().catch(() => undefined);
      }
    }, 60_000);

    it('preserves FIFO wait-queue order and reclaims resources when a disconnected connection hits reset timeout or late callback on real SeekDB', async () => {
      const dbName = buildWorkerIsolatedDatabaseName('fg_wp22_rst_fifo');
      const adminPool = createPool({ uri: liveOceanBaseUri, connectionLimit: 2 }).promise();
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );

      const mainWriteUrl = withDatabaseNameInUrl(liveOceanBaseUri, dbName, {
        resetOnRelease: 'true'
      });

      type OceanBaseKysely = ReturnType<
        ReturnType<typeof createOceanBaseRuntimeDeps>['oceanBaseExecutorResolver']
      >;

      const runOrderedTx = async ({
        label,
        startOrder,
        timeoutMs,
        onStarted
      }: {
        label: 'A' | 'B' | 'C';
        startOrder: string[];
        timeoutMs: number;
        onStarted?: (cid: string) => Promise<void>;
      }) =>
        runInTransaction(
          async (tx) => {
            startOrder.push(label);
            const nativeTx = unwrapNativeDbSession<OceanBaseKysely>(tx, {
              dialect: 'oceanbase',
              datasource: 'main'
            })!;
            const res = await sql<{
              cid: string | number;
              qt: string | number;
              tt: string | number;
            }>`
              SELECT CONNECTION_ID() AS cid, @@session.ob_query_timeout AS qt, @@session.ob_trx_timeout AS tt
            `.execute(nativeTx);
            const snap = res.rows[0]!;
            const cid = String(snap.cid);
            if (onStarted !== undefined) {
              await onStarted(cid);
            }
            return {
              cid,
              qt: Number(snap.qt),
              tt: Number(snap.tt)
            };
          },
          { timeoutMs }
        );

      try {
        // 1. 断线（关闭旧连接）+ A 执行期间触发 reset 超时（500ms）：对照组与故障组均严格保持 A、B、C 启动顺序且资源完整回收
        let withholdOnce = false;
        let capturedHandle: LiveResetHandle | undefined;
        await withInterceptedLiveMysql2Reset({
          decideMode: () => {
            if (withholdOnce) {
              withholdOnce = false;
              return {
                withhold: (handle) => {
                  capturedHandle = handle;
                }
              };
            }
            return 'pass';
          },
          run: async () => {
            const deps = createOceanBaseRuntimeDeps({
              mainWriteUrl,
              maxConnections: 1,
              queryTimeoutMs: 500,
              trxTimeoutMs: 3_000
            });
            configureDbRuntime({
              dialect: 'oceanbase',
              mainWriteUrl,
              ...deps
            });

            // 对照组：正常无断线/超时，排队 A、B、C 启动顺序为 A、B、C
            const controlOrder: string[] = [];
            const [ctrlA, ctrlB, ctrlC] = await Promise.all([
              runOrderedTx({
                label: 'A',
                startOrder: controlOrder,
                timeoutMs: 3_000,
                onStarted: async () => {
                  await new Promise((resolve) => setTimeout(resolve, 30));
                }
              }),
              runOrderedTx({ label: 'B', startOrder: controlOrder, timeoutMs: 3_000 }),
              runOrderedTx({ label: 'C', startOrder: controlOrder, timeoutMs: 3_000 })
            ]);
            expect(controlOrder).toEqual(['A', 'B', 'C']);
            expect(ctrlB.cid).toBe(ctrlA.cid);
            expect(ctrlC.cid).toBe(ctrlA.cid);

            withholdOnce = true;
            const seed = await runOrderedTx({
              label: 'A',
              startOrder: [],
              timeoutMs: 3_000
            });
            expect(capturedHandle).toBeDefined();

            let resolveAStarted!: () => void;
            const aStarted = new Promise<void>((resolve) => {
              resolveAStarted = resolve;
            });
            let releaseA!: () => void;
            const aGate = new Promise<void>((resolve) => {
              releaseA = resolve;
            });

            const startOrder: string[] = [];
            const txA = runOrderedTx({
              label: 'A',
              startOrder,
              timeoutMs: 3_000,
              onStarted: async () => {
                resolveAStarted();
                await aGate;
              }
            });
            const txB = runOrderedTx({ label: 'B', startOrder, timeoutMs: 3_000 });
            const txC = runOrderedTx({ label: 'C', startOrder, timeoutMs: 3_000 });

            await waitForCondition(() => capturedHandle!.getPoolQueueLength() === 3);

            capturedHandle!.destroyConnection();
            expect(capturedHandle!.getPool()).toBeNull();
            expect(capturedHandle!.isInPoolAllConnections()).toBe(false);
            await aStarted;

            // 在 A 执行期间越过 500ms reset 超时，确保定时器收尾不再推进等待队列且回收底层 socket
            await new Promise((resolve) => setTimeout(resolve, 650));
            expect(capturedHandle!.isStreamDestroyed()).toBe(true);
            releaseA();

            const [resA, resB, resC] = await Promise.all([txA, txB, txC]);
            expect(startOrder).toEqual(['A', 'B', 'C']);
            expect(resA.cid).not.toBe(seed.cid);
            expect(resB.cid).toBe(resA.cid);
            expect(resC.cid).toBe(resA.cid);
            expect(resA.qt).toBe(500_000);
            expect(resA.tt).toBe(3_000_000);
            expect(resB.qt).toBe(500_000);
            expect(resC.qt).toBe(500_000);
            expect(capturedHandle!.isInPoolAllConnections()).toBe(false);
            expect(capturedHandle!.isInPoolFreeConnections()).toBe(false);
            expect(capturedHandle!.isStreamDestroyed()).toBe(true);

            capturedHandle!.invokeDriverCallback(null);
            expect(capturedHandle!.isInPoolFreeConnections()).toBe(false);
            await closeDbRuntime();
          }
        });

        // 2. 数据库侧 KILL 断开旧连接 + A 执行期间到达迟到 reset 回调（同时覆盖 null 与 Error）：
        //    驱动移槽唤醒 A 后，迟到回调不得再次推进队列或将旧连接放回空闲池
        for (const lateErr of [
          null,
          Object.assign(new Error('late reset failure'), { code: 'PROTOCOL_CONNECTION_LOST' })
        ]) {
          await closeDbRuntime();
          let withholdKill = false;
          let killHandle: LiveResetHandle | undefined;
          await withInterceptedLiveMysql2Reset({
            decideMode: () => {
              if (withholdKill) {
                withholdKill = false;
                return {
                  withhold: (handle) => {
                    killHandle = handle;
                  }
                };
              }
              return 'pass';
            },
            run: async () => {
              const deps = createOceanBaseRuntimeDeps({
                mainWriteUrl,
                maxConnections: 1,
                queryTimeoutMs: 1_500,
                trxTimeoutMs: 1_500
              });
              configureDbRuntime({
                dialect: 'oceanbase',
                mainWriteUrl,
                ...deps
              });

              withholdKill = true;
              const seed = await runOrderedTx({
                label: 'A',
                startOrder: [],
                timeoutMs: 1_500
              });
              expect(killHandle).toBeDefined();

              let resolveAStarted!: () => void;
              const aStarted = new Promise<void>((resolve) => {
                resolveAStarted = resolve;
              });
              let releaseA!: () => void;
              const aGate = new Promise<void>((resolve) => {
                releaseA = resolve;
              });

              const startOrder: string[] = [];
              const txA = runOrderedTx({
                label: 'A',
                startOrder,
                timeoutMs: 1_500,
                onStarted: async () => {
                  resolveAStarted();
                  await aGate;
                }
              });
              const txB = runOrderedTx({ label: 'B', startOrder, timeoutMs: 1_500 });
              const txC = runOrderedTx({ label: 'C', startOrder, timeoutMs: 1_500 });

              await waitForCondition(() => killHandle!.getPoolQueueLength() === 3);

              const numericSeedCid = Number(seed.cid);
              expect(Number.isSafeInteger(numericSeedCid) && numericSeedCid > 0).toBe(true);
              await adminPool.query(`KILL ${numericSeedCid}`);
              await waitForCondition(
                () => killHandle!.getPool() === null && !killHandle!.isInPoolAllConnections()
              );
              await aStarted;

              killHandle!.invokeDriverCallback(lateErr);
              await new Promise((resolve) => setTimeout(resolve, 40));
              releaseA();

              const [resA, resB, resC] = await Promise.all([txA, txB, txC]);
              expect(startOrder).toEqual(['A', 'B', 'C']);
              expect(resA.cid).not.toBe(seed.cid);
              expect(resB.cid).toBe(resA.cid);
              expect(resC.cid).toBe(resA.cid);
              expect(killHandle!.isInPoolAllConnections()).toBe(false);
              expect(killHandle!.isInPoolFreeConnections()).toBe(false);
              expect(killHandle!.isStreamDestroyed()).toBe(true);
              await closeDbRuntime();
            }
          });
        }
      } finally {
        await closeDbRuntime();
        await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
        await adminPool.end().catch(() => undefined);
      }
    }, 60_000);

    it('aborts and rolls back transaction on real SeekDB when callback returns early with an in-flight INSERT', async () => {
      const dbName = buildWorkerIsolatedDatabaseName('fg_wp22_inflight');
      const adminPool = createPool({ uri: liveOceanBaseUri, connectionLimit: 2 }).promise();
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );

      const mainWriteUrl = withDatabaseNameInUrl(liveOceanBaseUri, dbName);
      const deps = createOceanBaseRuntimeDeps({
        mainWriteUrl,
        maxConnections: 2,
        queryTimeoutMs: 5_000,
        trxTimeoutMs: 10_000
      });

      try {
        configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl,
          ...deps
        });
        const db = deps.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: false });
        await sql.raw(resolveAppRegistrationOceanBaseDdl()).execute(db);
        const repo = injectRepo(AppRegistrationRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();

        // 1. 让真实 INSERT 先发往 SeekDB（延迟驱动响应回调 120ms 保持在途），业务回调在 30ms 后提前返回：
        //    外层事务与写入 Promise 必须同报失败，且最终落库行数为 0（杜绝「报错但已提交」）
        const delayedAppId = createEntityId();
        let delayedInsertPromise!: Promise<unknown>;
        let delayedAttempts = 0;
        await withDelayedLiveMysql2Callback({
          matchSql: (sqlText) => /insert\s+into/i.test(sqlText),
          delayMs: 120,
          run: async () => {
            await expect(
              runInTransaction(async (tx) => {
                delayedAttempts += 1;
                delayedInsertPromise = repo.create({
                  data: { teamId, tmbId, appId: delayedAppId },
                  tx
                });
                await new Promise((resolve) => setTimeout(resolve, 30));
                return 'early-return';
              })
            ).rejects.toBeInstanceOf(DbConfigurationError);
          }
        });
        expect(delayedAttempts).toBe(1);
        await expect(delayedInsertPromise).rejects.toBeInstanceOf(DbConfigurationError);
        const delayedCountRes = await sql<{ cnt: string | number }>`
          SELECT COUNT(*) AS cnt FROM app_registrations WHERE app_id = ${delayedAppId}
        `.execute(db);
        expect(Number(delayedCountRes.rows[0]?.cnt)).toBe(0);

        // 2. 同步发起 INSERT 后不 await 立即返回：同样中止并回滚，零落库
        const immediateAppId = createEntityId();
        let immediateInsertPromise!: Promise<unknown>;
        let immediateAttempts = 0;
        await expect(
          runInTransaction(async (tx) => {
            immediateAttempts += 1;
            immediateInsertPromise = repo.create({
              data: { teamId, tmbId, appId: immediateAppId },
              tx
            });
            return 'early-immediate';
          })
        ).rejects.toBeInstanceOf(DbConfigurationError);
        expect(immediateAttempts).toBe(1);
        await expect(immediateInsertPromise).rejects.toBeInstanceOf(DbConfigurationError);
        const immediateCountRes = await sql<{ cnt: string | number }>`
          SELECT COUNT(*) AS cnt FROM app_registrations WHERE app_id = ${immediateAppId}
        `.execute(db);
        expect(Number(immediateCountRes.rows[0]?.cnt)).toBe(0);
      } finally {
        await closeDbRuntime();
        await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
        await adminPool.end().catch(() => undefined);
      }
    }, 60_000);

    it('enforces deadline across BEGIN, ROLLBACK, and post-COMMIT session restore on real SeekDB while preserving confirmed commits', async () => {
      const dbName = buildWorkerIsolatedDatabaseName('fg_wp22_phases');
      const adminPool = createPool({ uri: liveOceanBaseUri, connectionLimit: 2 }).promise();
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );

      const mainWriteUrl = withDatabaseNameInUrl(liveOceanBaseUri, dbName);
      const deps = createOceanBaseRuntimeDeps({
        mainWriteUrl,
        maxConnections: 1,
        queryTimeoutMs: 5_000,
        trxTimeoutMs: 10_000
      });

      try {
        configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl,
          ...deps
        });
        const db = deps.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: false });
        await sql.raw(resolveAppRegistrationOceanBaseDdl()).execute(db);
        const repo = injectRepo(AppRegistrationRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();

        // 先预热连接与 SeekDB 表执行计划，避免冷编译耗时耗尽 800ms 事务预算掩盖 ROLLBACK/恢复阶段的延迟注入
        const warmup = await repo.create({ data: { teamId, tmbId, appId: createEntityId() } });
        expect(warmup._id).toBeTruthy();

        // 1. 延迟 BEGIN 回调 2400ms @ 800ms 预算 -> ~800ms 即超时失败，不等待 2400ms
        let beginDelayedOnce = false;
        const tBegin = Date.now();
        await withDelayedLiveMysql2Callback({
          matchSql: (sqlText) => {
            if (!beginDelayedOnce && sqlText === 'BEGIN') {
              beginDelayedOnce = true;
              return true;
            }
            return false;
          },
          delayMs: 2_400,
          run: async () => {
            await expect(
              runInTransaction(async () => 'never', { timeoutMs: 800 })
            ).rejects.toBeInstanceOf(DbTransactionTimeoutError);
          }
        });
        expect(beginDelayedOnce).toBe(true);
        expect(Date.now() - tBegin).toBeLessThan(1_800);

        // 重建连接后再测 ROLLBACK 延迟（保证预算聚焦在 ROLLBACK 阶段本身）
        await sql`SELECT 1`.execute(db);

        // 2. 业务抛错后延迟 ROLLBACK 回调 2400ms @ 800ms 预算 -> ~800ms 销毁连接回滚并原样抛业务错，零落库
        const rollbackAppId = createEntityId();
        let rollbackDelayedOnce = false;
        const tRollback = Date.now();
        await withDelayedLiveMysql2Callback({
          matchSql: (sqlText) => {
            if (!rollbackDelayedOnce && sqlText === 'ROLLBACK') {
              rollbackDelayedOnce = true;
              return true;
            }
            return false;
          },
          delayMs: 2_400,
          run: async () => {
            await expect(
              runInTransaction(
                async (tx) => {
                  await repo.create({ data: { teamId, tmbId, appId: rollbackAppId }, tx });
                  throw new Error('biz-rollback-timeout-check');
                },
                { timeoutMs: 800 }
              )
            ).rejects.toThrow('biz-rollback-timeout-check');
          }
        });
        expect(rollbackDelayedOnce).toBe(true);
        expect(Date.now() - tRollback).toBeLessThan(1_800);
        expect(await repo.findByTeamAndApp({ teamId, appId: rollbackAppId })).toBeNull();

        // 3. COMMIT 已确认成功后延迟会话恢复 SET SESSION 2400ms @ 800ms 预算 -> ~800ms 丢弃连接并保留成功结果，数据已落库
        const restoreAppId = createEntityId();
        const defaultRestoreSql = buildOceanBaseSessionTimeoutsSql({
          queryTimeoutMs: 5_000,
          trxTimeoutMs: 10_000
        });
        // 先预热唯一连接，避免建连初始化 SET SESSION 命中恢复延迟匹配
        await sql`SELECT 1`.execute(db);
        let restoreDelayedOnce = false;
        const tRestore = Date.now();
        const committed = await withDelayedLiveMysql2Callback({
          matchSql: (sqlText) => {
            if (!restoreDelayedOnce && sqlText === defaultRestoreSql) {
              restoreDelayedOnce = true;
              return true;
            }
            return false;
          },
          delayMs: 2_400,
          run: () =>
            runInTransaction(
              async (tx) => repo.create({ data: { teamId, tmbId, appId: restoreAppId }, tx }),
              { timeoutMs: 800 }
            )
        });
        expect(restoreDelayedOnce).toBe(true);
        expect(Date.now() - tRestore).toBeLessThan(1_800);
        expect(committed.appId).toBe(restoreAppId);
        expect(await repo.findById({ id: committed._id, teamId })).toEqual(committed);

        // 被丢弃的连接由池重建，默认会话超时保持 5s / 10s 未受污染
        const freshVars = await sql<{ qt: string | number; tt: string | number }>`
          SELECT @@session.ob_query_timeout AS qt, @@session.ob_trx_timeout AS tt
        `.execute(db);
        expect(Number(freshVars.rows[0]?.qt)).toBe(5_000_000);
        expect(Number(freshVars.rows[0]?.tt)).toBe(10_000_000);
      } finally {
        await closeDbRuntime();
        await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
        await adminPool.end().catch(() => undefined);
      }
    }, 60_000);

    it('supports snapshot/majority transactions with REPEATABLE READ snapshot, strong primary routing, 6235 conflict retry, WEAK restore, and no isolation leakage', async () => {
      const mainDbName = buildWorkerIsolatedDatabaseName('fg_tx_consistency_main');
      const readDbName = buildWorkerIsolatedDatabaseName('fg_tx_consistency_ro');
      const adminPool = createPool({ uri: liveOceanBaseUri, connectionLimit: 2 }).promise();
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${mainDbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${readDbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );

      const mainWriteUrl = withDatabaseNameInUrl(liveOceanBaseUri, mainDbName);
      const mainReadUrl = withDatabaseNameInUrl(liveOceanBaseUri, readDbName);
      const deps = createOceanBaseRuntimeDeps({
        mainWriteUrl,
        mainReadUrl,
        maxConnections: 1,
        queryTimeoutMs: 5_000,
        trxTimeoutMs: 10_000
      });
      const writerPool = createPool({ uri: mainWriteUrl, connectionLimit: 1 }).promise();

      try {
        configureDbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl,
          mainReadUrl,
          ...deps
        });
        const mainDb = deps.oceanBaseExecutorResolver({
          datasource: 'main',
          useReadReplica: false
        });
        await sql`
          CREATE TABLE \`tx_consistency_probe\` (
            \`id\` VARCHAR(24) NOT NULL,
            \`value\` VARCHAR(64) NOT NULL,
            PRIMARY KEY (\`id\`)
          ) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
        `.execute(mainDb);
        await sql`
          INSERT INTO \`tx_consistency_probe\` (\`id\`, \`value\`) VALUES ('row-1', 'initial'), ('row-2', 'seed-2')
        `.execute(mainDb);

        // 1. snapshot + majority：事务内保持同一快照且固定在主写库强一致会话，写后读与提交落库正常
        let signalWriter!: () => void;
        const snapshotRead = new Promise<void>((resolve) => {
          signalWriter = resolve;
        });
        const externalWrite = (async () => {
          await snapshotRead;
          await writerPool.query(
            "UPDATE `tx_consistency_probe` SET `value` = 'committed-by-other' WHERE `id` = 'row-1'"
          );
        })();

        const snapshotResult = await runInTransaction(
          async (tx) => {
            const trx = unwrapNativeDbSession<ReturnType<typeof deps.oceanBaseExecutorResolver>>(
              tx,
              { dialect: 'oceanbase', datasource: 'main' }
            )!;
            const consistencyRes = await sql<{ rc: string }>`
              SELECT @@session.ob_read_consistency AS rc
            `.execute(trx);
            const beforeRes = await sql<{ value: string }>`
              SELECT \`value\` FROM \`tx_consistency_probe\` WHERE \`id\` = 'row-1'
            `.execute(trx);
            signalWriter();
            await externalWrite;
            const afterRes = await sql<{ value: string }>`
              SELECT \`value\` FROM \`tx_consistency_probe\` WHERE \`id\` = 'row-1'
            `.execute(trx);
            await sql`
              INSERT INTO \`tx_consistency_probe\` (\`id\`, \`value\`) VALUES ('row-tx', 'from-snapshot-tx')
            `.execute(trx);
            const ownWriteRes = await sql<{ value: string }>`
              SELECT \`value\` FROM \`tx_consistency_probe\` WHERE \`id\` = 'row-tx'
            `.execute(trx);
            return {
              readConsistency: consistencyRes.rows[0]?.rc,
              before: beforeRes.rows[0]?.value,
              after: afterRes.rows[0]?.value,
              ownWrite: ownWriteRes.rows[0]?.value
            };
          },
          { readConsistency: 'snapshot', writeDurability: 'majority', timeoutMs: 10_000 }
        );

        expect(snapshotResult).toEqual({
          readConsistency: 'STRONG',
          before: 'initial',
          after: 'initial',
          ownWrite: 'from-snapshot-tx'
        });
        const committedRows = await sql<{ id: string; value: string }>`
          SELECT \`id\`, \`value\` FROM \`tx_consistency_probe\` ORDER BY \`id\`
        `.execute(mainDb);
        expect(committedRows.rows).toEqual([
          { id: 'row-1', value: 'committed-by-other' },
          { id: 'row-2', value: 'seed-2' },
          { id: 'row-tx', value: 'from-snapshot-tx' }
        ]);

        // 2. 默认事务在同一连接上仍按 READ COMMITTED 读取最新提交（SET TRANSACTION 不泄漏到后续事务）
        let signalDefaultWriter!: () => void;
        const defaultRead = new Promise<void>((resolve) => {
          signalDefaultWriter = resolve;
        });
        const defaultExternalWrite = (async () => {
          await defaultRead;
          await writerPool.query(
            "UPDATE `tx_consistency_probe` SET `value` = 'rc-updated' WHERE `id` = 'row-1'"
          );
        })();
        const defaultResult = await runInTransaction(
          async (tx) => {
            const trx = unwrapNativeDbSession<ReturnType<typeof deps.oceanBaseExecutorResolver>>(
              tx,
              { dialect: 'oceanbase', datasource: 'main' }
            )!;
            const beforeRes = await sql<{ value: string }>`
              SELECT \`value\` FROM \`tx_consistency_probe\` WHERE \`id\` = 'row-1'
            `.execute(trx);
            signalDefaultWriter();
            await defaultExternalWrite;
            const afterRes = await sql<{ value: string }>`
              SELECT \`value\` FROM \`tx_consistency_probe\` WHERE \`id\` = 'row-1'
            `.execute(trx);
            return { before: beforeRes.rows[0]?.value, after: afterRes.rows[0]?.value };
          },
          { timeoutMs: 10_000 }
        );
        expect(defaultResult).toEqual({ before: 'committed-by-other', after: 'rc-updated' });

        // 3. snapshot 事务并发写冲突（OceanBase errno 6235）由 runInTransaction 自动重试收敛
        let signalConflictWriter!: () => void;
        const conflictRead = new Promise<void>((resolve) => {
          signalConflictWriter = resolve;
        });
        const conflictWriter = (async () => {
          await conflictRead;
          await writerPool.query(
            "UPDATE `tx_consistency_probe` SET `value` = 'other-before-conflict' WHERE `id` = 'row-2'"
          );
        })();
        let conflictAttempts = 0;
        const conflictWinner = await runInTransaction(
          async (tx) => {
            conflictAttempts += 1;
            const attempt = conflictAttempts;
            const trx = unwrapNativeDbSession<ReturnType<typeof deps.oceanBaseExecutorResolver>>(
              tx,
              { dialect: 'oceanbase', datasource: 'main' }
            )!;
            if (attempt === 1) {
              const readRes = await sql<{ value: string }>`
                SELECT \`value\` FROM \`tx_consistency_probe\` WHERE \`id\` = 'row-2'
              `.execute(trx);
              expect(readRes.rows[0]?.value).toBe('seed-2');
              signalConflictWriter();
              await conflictWriter;
            }
            await sql`
              UPDATE \`tx_consistency_probe\` SET \`value\` = ${`winner-${attempt}`} WHERE \`id\` = 'row-2'
            `.execute(trx);
            return `winner-${attempt}`;
          },
          { readConsistency: 'snapshot', writeDurability: 'majority', timeoutMs: 10_000 }
        );
        expect(conflictAttempts).toBe(2);
        expect(conflictWinner).toBe('winner-2');
        const finalRow2 = await sql<{ value: string }>`
          SELECT \`value\` FROM \`tx_consistency_probe\` WHERE \`id\` = 'row-2'
        `.execute(mainDb);
        expect(finalRow2.rows[0]?.value).toBe('winner-2');

        // 4. 单连接复用：事务前会话为 WEAK 时，提交组与回滚组均在事务内切为 STRONG，结束后恢复 WEAK 且连接 ID/隔离级别不变
        const seedConnRes = await sql<{ cid: string | number }>`
          SELECT CONNECTION_ID() AS cid
        `.execute(mainDb);
        const seedConnectionId = String(seedConnRes.rows[0]?.cid);
        await sql`SET SESSION ob_read_consistency = 'WEAK'`.execute(mainDb);

        const weakCommitSession = await runInTransaction(
          async (tx) => {
            const trx = unwrapNativeDbSession<ReturnType<typeof deps.oceanBaseExecutorResolver>>(
              tx,
              { dialect: 'oceanbase', datasource: 'main' }
            )!;
            const res = await sql<{ cid: string | number; rc: string; iso: string }>`
              SELECT CONNECTION_ID() AS cid,
                     @@session.ob_read_consistency AS rc,
                     @@session.transaction_isolation AS iso
            `.execute(trx);
            return res.rows[0];
          },
          { readConsistency: 'snapshot', writeDurability: 'majority', timeoutMs: 10_000 }
        );
        expect(String(weakCommitSession?.cid)).toBe(seedConnectionId);
        expect(weakCommitSession?.rc).toBe('STRONG');
        expect(weakCommitSession?.iso).toBe('READ-COMMITTED');

        const afterWeakCommit = await sql<{ cid: string | number; rc: string; iso: string }>`
          SELECT CONNECTION_ID() AS cid,
                 @@session.ob_read_consistency AS rc,
                 @@session.transaction_isolation AS iso
        `.execute(mainDb);
        expect(String(afterWeakCommit.rows[0]?.cid)).toBe(seedConnectionId);
        expect(afterWeakCommit.rows[0]?.rc).toBe('WEAK');
        expect(afterWeakCommit.rows[0]?.iso).toBe('READ-COMMITTED');

        let weakRollbackSession: { cid?: string | number; rc?: string; iso?: string } | undefined;
        await expect(
          runInTransaction(
            async (tx) => {
              const trx = unwrapNativeDbSession<ReturnType<typeof deps.oceanBaseExecutorResolver>>(
                tx,
                { dialect: 'oceanbase', datasource: 'main' }
              )!;
              const res = await sql<{ cid: string | number; rc: string; iso: string }>`
                SELECT CONNECTION_ID() AS cid,
                       @@session.ob_read_consistency AS rc,
                       @@session.transaction_isolation AS iso
              `.execute(trx);
              weakRollbackSession = res.rows[0];
              throw new Error('weak-rollback-check');
            },
            { readConsistency: 'snapshot', writeDurability: 'majority', timeoutMs: 10_000 }
          )
        ).rejects.toThrow('weak-rollback-check');
        expect(String(weakRollbackSession?.cid)).toBe(seedConnectionId);
        expect(weakRollbackSession?.rc).toBe('STRONG');
        expect(weakRollbackSession?.iso).toBe('READ-COMMITTED');

        const afterWeakRollback = await sql<{ cid: string | number; rc: string; iso: string }>`
          SELECT CONNECTION_ID() AS cid,
                 @@session.ob_read_consistency AS rc,
                 @@session.transaction_isolation AS iso
        `.execute(mainDb);
        expect(String(afterWeakRollback.rows[0]?.cid)).toBe(seedConnectionId);
        expect(afterWeakRollback.rows[0]?.rc).toBe('WEAK');
        expect(afterWeakRollback.rows[0]?.iso).toBe('READ-COMMITTED');
      } finally {
        await closeDbRuntime();
        await writerPool.end().catch(() => undefined);
        await adminPool.query(`DROP DATABASE IF EXISTS \`${mainDbName}\``).catch(() => undefined);
        await adminPool.query(`DROP DATABASE IF EXISTS \`${readDbName}\``).catch(() => undefined);
        await adminPool.end().catch(() => undefined);
      }
    }, 60_000);
  }
);
