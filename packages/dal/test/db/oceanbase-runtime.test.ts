import { sql } from 'kysely';
import * as mysql2 from 'mysql2';
import { createPool } from 'mysql2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbTransactionTimeoutError } from '@fastgpt/dal/db/errors';
import {
  buildOceanBaseMysqlPoolOptions,
  buildOceanBaseSessionTimeoutsSql,
  createOceanBaseKyselyLogger,
  createOceanBaseRuntimeDeps,
  DEFAULT_OCEANBASE_CONNECT_TIMEOUT_MS,
  DEFAULT_OCEANBASE_IDLE_TIMEOUT_MS,
  DEFAULT_OCEANBASE_KEEP_ALIVE_INITIAL_DELAY_MS,
  DEFAULT_OCEANBASE_POOL_LIMIT,
  DEFAULT_OCEANBASE_QUEUE_LIMIT,
  extractOceanBaseQueryMeta,
  normalizeOceanBaseTopologyUrls
} from '@fastgpt/dal/db/oceanbase/runtime';
import { AppRegistrationRepoToken } from '@fastgpt/dal/db/repos/appRegistration/repo';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction, unwrapNativeDbSession } from '@fastgpt/dal/db/transaction';
import { buildWorkerIsolatedDatabaseName, createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { verifyOceanBaseDdlsIdempotent } from '@fastgpt/dal/testing/schemaGuard';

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

    // 4. OceanBase 会话超时 SQL 单位为微秒
    expect(buildOceanBaseSessionTimeoutsSql({ queryTimeoutMs: 30_000, trxTimeoutMs: 60_000 })).toBe(
      'SET SESSION ob_query_timeout = 30000000, SESSION ob_trx_timeout = 60000000'
    );
    expect(() =>
      buildOceanBaseSessionTimeoutsSql({ queryTimeoutMs: -5, trxTimeoutMs: 60_000 })
    ).toThrow(DbConfigurationError);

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

type LiveResetInterceptMode = 'pass' | 'hang' | { delayMs: number; onLateCallback?: () => void };

/**
 * 在真实 SeekDB 连接的 `mysql2` 底层 `Connection.prototype.reset` 处注入延迟或暂扣驱动回调，
 * 并在 `finally` 中完整恢复原型方法与清理定时器，用于实库验证 `resetOnRelease` 超时与迟到回调拦截。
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

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const patchedReset = function (this: unknown, cb?: unknown): unknown {
    const mode = decideMode();
    if (mode === 'pass' || typeof cb !== 'function') {
      return Reflect.apply(originalReset, this, [cb]);
    }
    if (mode === 'hang') {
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
        queryTimeoutMs: 400,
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
        const varsRes = await sql<{ qt: string | number; tt: string | number }>`
        SELECT @@session.ob_query_timeout AS qt, @@session.ob_trx_timeout AS tt
      `.execute(db);
        expect(Number(varsRes.rows[0]?.qt)).toBe(400_000);
        expect(Number(varsRes.rows[0]?.tt)).toBe(1_500_000);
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
    }, 20_000);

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

        // 在 main 与 mainRead 各自建表，并在 mainRead 写入一条仅副本可见的标记记录以验证真实池路由
        for (const ddl of coreOceanBaseDdls) {
          await sql.raw(ddl).execute(mainDb);
          await sql.raw(ddl).execute(readDb);
        }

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
    }, 25_000);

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
        for (const ddl of coreOceanBaseDdls) {
          await sql.raw(ddl).execute(db);
        }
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
            { timeoutMs: 300 }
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
              await new Promise((resolve) => setTimeout(resolve, 450));
            },
            { timeoutMs: 200 }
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
    }, 25_000);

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
            queryTimeoutMs: 450,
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
          expect(Number(first?.qt), `resetOnRelease=${resetFlag} checkout #1 qt`).toBe(450_000);
          expect(Number(first?.tt), `resetOnRelease=${resetFlag} checkout #1 tt`).toBe(1_400_000);
          expect(Number(second?.qt), `resetOnRelease=${resetFlag} checkout #2 qt`).toBe(450_000);
          expect(Number(second?.tt), `resetOnRelease=${resetFlag} checkout #2 tt`).toBe(1_400_000);
        }
      } finally {
        await closeDbRuntime();
        await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
        await adminPool.end().catch(() => undefined);
      }
    }, 25_000);

    it('reclaims single-connection pool slot on unresponsive or delayed resetOnRelease and blocks late callbacks on real SeekDB', async () => {
      const dbName = buildWorkerIsolatedDatabaseName('fg_wp22_rst_hang');
      const adminPool = createPool({ uri: liveOceanBaseUri, connectionLimit: 2 }).promise();
      await adminPool.query(
        `CREATE DATABASE IF NOT EXISTS \`${dbName}\` DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`
      );
      const setupUrl = withDatabaseNameInUrl(liveOceanBaseUri, dbName);
      const setupPool = createPool({ uri: setupUrl, connectionLimit: 1 }).promise();

      try {
        for (const ddl of coreOceanBaseDdls) {
          await setupPool.query(ddl);
        }
        const teamId = createEntityId();
        const tmbId = createEntityId();
        // 使用默认超时的 setupPool 预热 SeekDB 新表执行计划，避免冷编译抖动耗尽 200ms 测试预算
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

        // 1. 延迟 reset 驱动回调 700ms（池查询与事务超时 200ms）：
        //    第一笔事务提交后，第二笔应在 ~200ms 丢弃旧连接并取到全新 CONNECTION_ID()；
        //    等 700ms 迟到回调真正到达后，第三笔仍复用健康新连接（绝不复用到被丢弃旧连接）。
        const deps1 = createOceanBaseRuntimeDeps({
          mainWriteUrl,
          maxConnections: 1,
          queryTimeoutMs: 200,
          trxTimeoutMs: 200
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

        // 预热单连接池的首条连接，同时覆盖“连接已建好后再拦截 Connection.prototype.reset”的动态原型解析路径
        await sql`SELECT 1`.execute(
          deps1.oceanBaseExecutorResolver({ datasource: 'main', useReadReplica: false })
        );

        let resolveLateCallback!: () => void;
        const lateCallbackFired = new Promise<void>((resolve) => {
          resolveLateCallback = resolve;
        });
        let delayedOnce = false;
        const delayedAppId = createEntityId();

        await withInterceptedLiveMysql2Reset({
          decideMode: () => {
            if (!delayedOnce) {
              delayedOnce = true;
              return {
                delayMs: 700,
                onLateCallback: () => resolveLateCallback()
              };
            }
            return 'pass';
          },
          run: async () => {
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
              { timeoutMs: 200 }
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
              { timeoutMs: 200 }
            );
            expect(delayedOnce).toBe(true);
            expect(Date.now() - tSecond).toBeLessThan(550);
            expect(secondTx.cid).not.toBe(firstTx.cid);
            expect(secondTx.qt).toBe(200_000);
            expect(secondTx.tt).toBe(200_000);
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
              { timeoutMs: 200 }
            );
            expect(thirdTx.cid).toBe(secondTx.cid);
            expect(thirdTx.cid).not.toBe(firstTx.cid);
            expect(thirdTx.qt).toBe(200_000);
            expect(thirdTx.tt).toBe(200_000);
          }
        });

        // 2. reset 彻底无应答（回调永久暂扣）：
        //    第一笔提交成功后第二笔应在有限等待内取到新连接，且在途 reset 期间 closeDbRuntime 立即完成不挂起。
        await closeDbRuntime();
        const deps2 = createOceanBaseRuntimeDeps({
          mainWriteUrl,
          maxConnections: 1,
          queryTimeoutMs: 200,
          trxTimeoutMs: 200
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
              { timeoutMs: 200 }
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
              { timeoutMs: 200 }
            );
            expect(Date.now() - tSecond).toBeLessThan(550);
            expect(secondTx.cid).not.toBe(firstTx.cid);
            expect(secondTx.qt).toBe(200_000);
            expect(secondTx.tt).toBe(200_000);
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
              { timeoutMs: 200 }
            );
            const tClose = Date.now();
            await closeDbRuntime();
            expect(Date.now() - tClose).toBeLessThan(150);
          }
        });
      } finally {
        await closeDbRuntime();
        await setupPool.end().catch(() => undefined);
        await adminPool.query(`DROP DATABASE IF EXISTS \`${dbName}\``).catch(() => undefined);
        await adminPool.end().catch(() => undefined);
      }
    }, 25_000);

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
        for (const ddl of coreOceanBaseDdls) {
          await sql.raw(ddl).execute(db);
        }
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
    }, 25_000);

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
        for (const ddl of coreOceanBaseDdls) {
          await sql.raw(ddl).execute(db);
        }
        const repo = injectRepo(AppRegistrationRepoToken);
        const teamId = createEntityId();
        const tmbId = createEntityId();

        // 先预热连接与 SeekDB 表执行计划，避免冷编译耗时耗尽 150ms 事务预算掩盖 ROLLBACK/恢复阶段的延迟注入
        const warmup = await repo.create({ data: { teamId, tmbId, appId: createEntityId() } });
        expect(warmup._id).toBeTruthy();

        // 1. 延迟 BEGIN 回调 450ms @ 150ms 预算 -> ~150ms 即超时失败，不等待 450ms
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
          delayMs: 450,
          run: async () => {
            await expect(
              runInTransaction(async () => 'never', { timeoutMs: 150 })
            ).rejects.toBeInstanceOf(DbTransactionTimeoutError);
          }
        });
        expect(beginDelayedOnce).toBe(true);
        expect(Date.now() - tBegin).toBeLessThan(360);

        // 重建连接后再测 ROLLBACK 延迟（保证预算聚焦在 ROLLBACK 阶段本身）
        await sql`SELECT 1`.execute(db);

        // 2. 业务抛错后延迟 ROLLBACK 回调 450ms @ 150ms 预算 -> ~150ms 销毁连接回滚并原样抛业务错，零落库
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
          delayMs: 450,
          run: async () => {
            await expect(
              runInTransaction(
                async (tx) => {
                  await repo.create({ data: { teamId, tmbId, appId: rollbackAppId }, tx });
                  throw new Error('biz-rollback-timeout-check');
                },
                { timeoutMs: 150 }
              )
            ).rejects.toThrow('biz-rollback-timeout-check');
          }
        });
        expect(rollbackDelayedOnce).toBe(true);
        expect(Date.now() - tRollback).toBeLessThan(360);
        expect(await repo.findByTeamAndApp({ teamId, appId: rollbackAppId })).toBeNull();

        // 3. COMMIT 已确认成功后延迟会话恢复 SET SESSION 450ms @ 150ms 预算 -> ~150ms 丢弃连接并保留成功结果，数据已落库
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
          delayMs: 450,
          run: () =>
            runInTransaction(
              async (tx) => repo.create({ data: { teamId, tmbId, appId: restoreAppId }, tx }),
              { timeoutMs: 150 }
            )
        });
        expect(restoreDelayedOnce).toBe(true);
        expect(Date.now() - tRestore).toBeLessThan(360);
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
    }, 25_000);
  }
);
