import { spawn } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDbRuntime } from '@fastgpt/dal/db/runtime';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { resetWorkflowShutdownStop } from '@fastgpt/service/common/system/abort';

const mocks = vi.hoisted(() => ({
  isProfiling: vi.fn(() => false),
  recordDbOperation: vi.fn(),
  recordMongoOperation: vi.fn(),
  dbMetricsCompleted: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock('@fastgpt/service/common/profiling', () => ({
  isProfiling: mocks.isProfiling,
  recordDbOperation: mocks.recordDbOperation,
  recordMongoOperation: mocks.recordMongoOperation
}));

vi.mock('@fastgpt/service/common/metrics/db', () => ({
  createDbRuntimeMetrics: () => ({
    operationCompleted: mocks.dbMetricsCompleted
  })
}));

vi.mock('@fastgpt/service/common/logger', () => ({
  getLogger: () => mocks.logger,
  LogCategories: {
    INFRA: {
      MONGO: ['infra', 'mongo'],
      OCEANBASE: ['infra', 'oceanbase']
    },
    MODULE: {
      WORKFLOW: {
        STATUS: ['module', 'workflow', 'status']
      }
    }
  }
}));

const validInvokeTokenSecret = 'fastgpt_test_invoke_token_secret_32';

const loadDalRuntime = async () => {
  vi.resetModules();
  const [dalRuntimeMod, errorsMod, runtimeMod] = await Promise.all([
    import('@fastgpt/service/common/db/dalRuntime'),
    import('@fastgpt/dal/db/errors'),
    import('@fastgpt/dal/db/runtime')
  ]);
  return { ...dalRuntimeMod, ...errorsMod, ...runtimeMod };
};

type SignalListener = (signal: NodeJS.Signals) => void;

/** 最小进程替身：记录信号监听器并以 `vi.fn` 捕获 `exit`（附 `exited` Promise），供退出编排单测复用。 */
const createProcessMock = () => {
  const listeners = new Map<NodeJS.Signals, Set<SignalListener>>();
  const exitDeferred = Promise.withResolvers<number | undefined>();
  const processRef = {
    on: vi.fn((signal: NodeJS.Signals, listener: SignalListener) => {
      const set = listeners.get(signal) ?? new Set<SignalListener>();
      set.add(listener);
      listeners.set(signal, set);
    }),
    removeListener: vi.fn((signal: NodeJS.Signals, listener: SignalListener) => {
      listeners.get(signal)?.delete(listener);
    }),
    listeners: vi.fn((signal: NodeJS.Signals) => [...(listeners.get(signal) ?? [])]),
    exit: vi.fn((code?: number) => {
      exitDeferred.resolve(code);
    })
  };
  return {
    processRef,
    exited: exitDeferred.promise,
    emit: (signal: NodeJS.Signals) => {
      for (const listener of [...(listeners.get(signal) ?? [])]) listener(signal);
    },
    listenerCount: (signal: NodeJS.Signals) => listeners.get(signal)?.size ?? 0
  };
};

const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('@fastgpt/service/common/db/dalRuntime', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await closeDbRuntime();
    mocks.isProfiling.mockReturnValue(false);
    vi.stubEnv('FILE_TOKEN_KEY', 'filetokenkey');
    vi.stubEnv('AES256_SECRET_KEY', 'fastgptsecret');
    vi.stubEnv('INVOKE_TOKEN_SECRET', validInvokeTokenSecret);
    vi.stubEnv('MONGODB_URI', 'mongodb://127.0.0.1:27017/fastgpt');
    vi.stubEnv('MONGODB_LOG_URI', '');
    vi.stubEnv('DB_DIALECT', undefined);
    vi.stubEnv('OCEANBASE_DB_URI', undefined);
    vi.stubEnv('OCEANBASE_LOG_DB_URI', undefined);
    vi.stubEnv('OCEANBASE_DB_READ_URI', undefined);
    vi.stubEnv('OCEANBASE_URL', undefined);
    vi.stubEnv('SEEKDB_URL', undefined);
  });

  afterEach(async () => {
    await closeDbRuntime();
    resetWorkflowShutdownStop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('defaults to mongo dialect with shared/separate logMode and forwards profiling metrics', async () => {
    const { configureDalRuntime, closeDbRuntime: closeReloaded } = await loadDalRuntime();

    const sharedRuntime = configureDalRuntime();
    expect(sharedRuntime.dialect).toBe('mongo');
    expect(sharedRuntime.logMode).toBe('shared');
    expect(sharedRuntime.hasSeparateLogDatabase()).toBe(false);
    expect(sharedRuntime.hasReadReplica()).toBe(false);

    mocks.isProfiling.mockReturnValue(true);
    sharedRuntime.recordOperation({
      table: 'apps',
      operation: 'find',
      durationMs: 12,
      success: true
    });
    expect(mocks.recordDbOperation).toHaveBeenCalledWith({
      dialect: 'mongo',
      table: 'apps',
      durationMs: 12
    });
    expect(mocks.dbMetricsCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        dialect: 'mongo',
        datasource: 'main',
        table: 'apps',
        operation: 'find',
        durationMs: 12,
        success: true
      })
    );

    await closeReloaded();

    vi.stubEnv('MONGODB_LOG_URI', 'mongodb://127.0.0.1:27017/fastgpt_log');
    const { configureDalRuntime: reloadConfigure } = await loadDalRuntime();
    const separateRuntime = reloadConfigure();
    expect(separateRuntime.dialect).toBe('mongo');
    expect(separateRuntime.logMode).toBe('separate');
    expect(separateRuntime.hasSeparateLogDatabase()).toBe(true);
  });

  it('configures oceanbase dialect with shared/separate logMode, read replica, and idempotency', async () => {
    vi.stubEnv('DB_DIALECT', 'oceanbase');
    vi.stubEnv('DB_MAX_LINK', '25');
    vi.stubEnv('OCEANBASE_DB_URI', 'mysql://root@127.0.0.1:2881/fastgpt');

    const { configureDalRuntime, closeDbRuntime: closeReloaded } = await loadDalRuntime();
    const first = configureDalRuntime();
    expect(first.dialect).toBe('oceanbase');
    expect(first.logMode).toBe('shared');
    expect(first.hasReadReplica()).toBe(false);
    expect(first.maxConnections).toBe(25);

    const second = configureDalRuntime();
    expect(second).toBe(first);

    await closeReloaded();

    vi.stubEnv('OCEANBASE_LOG_DB_URI', 'mysql://root@127.0.0.1:2883/fastgpt_log');
    vi.stubEnv('OCEANBASE_DB_READ_URI', 'mysql://root@127.0.0.1:2882/fastgpt_ro');
    const { configureDalRuntime: reloadSeparate } = await loadDalRuntime();
    const separate = reloadSeparate();
    expect(separate.dialect).toBe('oceanbase');
    expect(separate.logMode).toBe('separate');
    expect(separate.hasSeparateLogDatabase()).toBe(true);
    expect(separate.hasReadReplica()).toBe(true);

    mocks.isProfiling.mockReturnValue(true);
    separate.recordOperation({
      datasource: 'log',
      table: 'app_chat_logs',
      operation: 'insert',
      durationMs: 18,
      success: true
    });
    expect(mocks.recordDbOperation).toHaveBeenCalledWith({
      dialect: 'oceanbase',
      table: 'app_chat_logs',
      durationMs: 18
    });
    expect(mocks.dbMetricsCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        dialect: 'oceanbase',
        datasource: 'log',
        table: 'app_chat_logs',
        operation: 'insert',
        durationMs: 18,
        success: true
      })
    );

    // 未开启单请求 profiling 时，OTel 耗时监控依然持续上报
    mocks.isProfiling.mockReturnValue(false);
    mocks.recordDbOperation.mockClear();
    mocks.dbMetricsCompleted.mockClear();
    separate.recordOperation({
      datasource: 'main',
      table: 'app_registrations',
      operation: 'select',
      durationMs: 9,
      success: true,
      readReplica: true
    });
    expect(mocks.recordDbOperation).not.toHaveBeenCalled();
    expect(mocks.dbMetricsCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        dialect: 'oceanbase',
        datasource: 'main',
        table: 'app_registrations',
        operation: 'select',
        durationMs: 9,
        success: true,
        readReplica: true
      })
    );
  });

  it('never falls back to vector DB OCEANBASE_URL or SEEKDB_URL when OCEANBASE_DB_URI is missing', async () => {
    vi.stubEnv('OCEANBASE_URL', 'mysql://root@127.0.0.1:2881/vector');
    vi.stubEnv('SEEKDB_URL', 'mysql://root@127.0.0.1:2881/seekdb');
    vi.stubEnv('OCEANBASE_DB_URI', undefined);

    const { configureDalRuntime, DbConfigurationError } = await loadDalRuntime();
    expect(() => configureDalRuntime({ dialect: 'oceanbase' })).toThrow(DbConfigurationError);
  });

  it('closes both RedisRuntime and DbRuntime before exiting on SIGTERM via registerDalRuntimeShutdown', async () => {
    vi.stubEnv('DB_DIALECT', 'oceanbase');
    vi.stubEnv('OCEANBASE_DB_URI', 'mysql://root@127.0.0.1:2881/fastgpt');

    const {
      configureDalRuntime,
      registerDalRuntimeShutdown,
      getConfiguredDbRuntime,
      closeDbRuntime
    } = await loadDalRuntime();
    const dbRuntime = configureDalRuntime();
    expect(dbRuntime.getState()).toBe('open');

    const redisClose = vi.fn(async () => undefined);
    const { processRef, emit, listenerCount } = createProcessMock();

    registerDalRuntimeShutdown({
      closeResources: [redisClose, closeDbRuntime],
      processRef,
      signals: ['SIGTERM']
    });

    emit('SIGTERM');
    await flushAsync();

    expect(redisClose).toHaveBeenCalledTimes(1);
    expect(dbRuntime.getState()).toBe('closed');
    expect(getConfiguredDbRuntime()).toBeUndefined();
    expect(processRef.exit).toHaveBeenCalledWith(0);
    expect(listenerCount('SIGTERM')).toBe(0);
  });

  it('restores host listeners on unregister and exits with code 1 after all resources settle on close failure', async () => {
    const { registerDalRuntimeShutdown } = await loadDalRuntime();
    const { processRef, emit, listenerCount } = createProcessMock();

    const prior = vi.fn();
    processRef.on('SIGTERM', prior);
    const unregister = registerDalRuntimeShutdown({
      processRef,
      closeResources: [vi.fn(async () => undefined)],
      signals: ['SIGTERM']
    });
    unregister();
    expect(listenerCount('SIGTERM')).toBe(1);
    emit('SIGTERM');
    expect(prior).toHaveBeenCalledWith('SIGTERM');

    // 资源关闭失败时仍等待全部资源 settle，通过 error 字段上报原始异常并以 1 退出
    processRef.removeListener('SIGTERM', prior);
    const secondClose = vi.fn(async () => undefined);
    const failError = new Error('db close failed');
    const logger = { info: vi.fn(), error: vi.fn() };
    registerDalRuntimeShutdown({
      processRef,
      logger,
      closeResources: [vi.fn(async () => Promise.reject(failError)), secondClose],
      signals: ['SIGTERM']
    });
    emit('SIGTERM');
    await flushAsync();

    expect(secondClose).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      'DAL runtime close failed after process shutdown signal',
      { error: failError }
    );
    expect(processRef.exit).toHaveBeenCalledWith(1);

    // 多个资源同时关闭失败时用 AggregateError 经 error 字段一次保留全部异常
    const multiMock = createProcessMock();
    const multiLogger = { info: vi.fn(), error: vi.fn() };
    const redisError = new Error('redis close failed');
    const dbError = new Error('db close failed');
    registerDalRuntimeShutdown({
      processRef: multiMock.processRef,
      logger: multiLogger,
      closeResources: [
        vi.fn(async () => Promise.reject(redisError)),
        vi.fn(async () => Promise.reject(dbError))
      ],
      signals: ['SIGTERM']
    });
    multiMock.emit('SIGTERM');
    await flushAsync();

    expect(multiLogger.error).toHaveBeenCalledWith(
      'DAL runtime close failed after process shutdown signal',
      expect.objectContaining({ error: expect.any(AggregateError) })
    );
    const loggedError: unknown = multiLogger.error.mock.calls[0]?.[1]?.error;
    expect(loggedError).toBeInstanceOf(AggregateError);
    if (loggedError instanceof AggregateError) {
      expect(loggedError.errors).toEqual([redisError, dbError]);
    }
    expect(multiMock.processRef.exit).toHaveBeenCalledWith(1);
  });

  it('drains an in-flight HTTP request and survives duplicate OS SIGTERM signals in a real child process', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '../../../../..');
    const appRequire = createRequire(path.join(repoRoot, 'projects/app/package.json'));
    const tsxLoaderPath = appRequire.resolve('tsx');

    const childScript = `
import http from 'node:http';
import { configureDbRuntime, closeDbRuntime } from './packages/dal/db/runtime';
import { registerDalRuntimeShutdown } from './packages/service/common/db/dalRuntime';

const server = http.createServer((_req, res) => {
  console.log('EVENT:http_req_start');
  setTimeout(() => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok-after-drain');
    console.log('EVENT:http_req_end');
  }, 250);
});

let cleanupStarted = false;
process.on('SIGTERM', (signal) => {
  if (cleanupStarted) return;
  cleanupStarted = true;
  (async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    console.log('EVENT:http_server_closed');
    process.exit(signal === 'SIGINT' ? 130 : 143);
  })();
});

configureDbRuntime({
  dialect: 'oceanbase',
  mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
  closeHandler: async () => {
    console.log('EVENT:db_close_start');
    await new Promise((resolve) => setTimeout(resolve, 200));
    console.log('EVENT:db_close_done');
  }
});

registerDalRuntimeShutdown({
  closeResources: [
    async () => {
      console.log('EVENT:redis_close_start');
      await new Promise((resolve) => setTimeout(resolve, 40));
      console.log('EVENT:redis_close_done');
    },
    closeDbRuntime
  ]
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  if (addr && typeof addr === 'object') {
    console.log('PORT:' + addr.port);
  }
});
`;

    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      reqStatus: number;
      reqBody: string;
    }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', tsxLoaderPath, '--input-type=module', '-e', childScript],
        {
          cwd: repoRoot,
          env: {
            ...process.env,
            FILE_TOKEN_KEY: 'filetokenkey',
            AES256_SECRET_KEY: 'fastgptsecret',
            INVOKE_TOKEN_SECRET: validInvokeTokenSecret
          },
          stdio: ['ignore', 'pipe', 'pipe']
        }
      );

      let stdout = '';
      let reqStatus = 0;
      let reqBody = '';
      let startedReq = false;
      let sentDuplicateSigterm = false;

      child.stdout.on('data', (chunk: Buffer) => {
        const text = chunk.toString();
        stdout += text;
        const portMatch = text.match(/PORT:(\d+)/);
        if (portMatch && !startedReq) {
          startedReq = true;
          const req = http.get(`http://127.0.0.1:${portMatch[1]}/`, (res) => {
            reqStatus = res.statusCode ?? 0;
            res.on('data', (data: Buffer) => {
              reqBody += data.toString();
            });
          });
          req.on('error', reject);
          setTimeout(() => child.kill('SIGTERM'), 50);
        }
        if (text.includes('EVENT:db_close_start') && !sentDuplicateSigterm) {
          sentDuplicateSigterm = true;
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGTERM'), 40);
        }
      });

      child.on('error', reject);
      child.on('exit', (code, signal) => {
        resolve({ code, signal, stdout, reqStatus, reqBody });
      });
    });

    expect(result.code).toBe(143);
    expect(result.signal).toBeNull();
    expect(result.reqStatus).toBe(200);
    expect(result.reqBody).toBe('ok-after-drain');
    expect(result.stdout).toContain('EVENT:http_server_closed');
    expect(result.stdout).toContain('EVENT:redis_close_done');
    expect(result.stdout).toContain('EVENT:db_close_done');
    expect(result.stdout.indexOf('EVENT:http_server_closed')).toBeLessThan(
      result.stdout.indexOf('EVENT:db_close_start')
    );
  }, 15_000);

  it('bounds host drain wait with hostDrainTimeoutMs to prevent deadlocks when host listeners do not call process.exit', async () => {
    const { registerDalRuntimeShutdown } = await loadDalRuntime();
    const { processRef, emit } = createProcessMock();
    const closeSpy = vi.fn(async () => undefined);
    const nonExitingHostListener = vi.fn();

    const logger = { info: vi.fn(), error: vi.fn() };
    processRef.on('SIGTERM', nonExitingHostListener);
    registerDalRuntimeShutdown({
      processRef,
      logger,
      closeResources: [closeSpy],
      signals: ['SIGTERM'],
      hostDrainTimeoutMs: 40,
      closeTimeoutMs: 200
    });

    emit('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(nonExitingHostListener).toHaveBeenCalledWith('SIGTERM');
    expect(logger.error).toHaveBeenCalledWith(
      'Timed out waiting for host shutdown listeners to request process exit',
      expect.objectContaining({ signal: 'SIGTERM', hostDrainTimeoutMs: 40 })
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(processRef.exit).toHaveBeenCalledWith(0);
  });

  it('keeps pure OceanBase mode without fallbackMongo when MONGODB_URI is not explicitly set, and fails fast atomically when requireLegacyMongo is true', async () => {
    vi.stubEnv('DB_DIALECT', 'oceanbase');
    vi.stubEnv('OCEANBASE_DB_URI', 'mysql://root@127.0.0.1:2881/fastgpt');
    vi.stubEnv('MONGODB_URI', '');

    const { configureDalRuntime, getConfiguredDbRuntime, DbConfigurationError } =
      await loadDalRuntime();

    expect(() => configureDalRuntime({ requireLegacyMongo: true })).toThrow(DbConfigurationError);
    // 门禁失败时不得残留半装配的全局 OceanBase Runtime
    expect(getConfiguredDbRuntime()).toBeUndefined();

    const runtime = configureDalRuntime();
    expect(runtime.dialect).toBe('oceanbase');
    expect(getConfiguredDbRuntime('oceanbase')).toBe(runtime);
    expect(getConfiguredDbRuntime('mongo')).toBeUndefined();
  });

  it('flips isProcessDraining synchronously on SIGTERM before host listeners run and resets on re-registration', async () => {
    const { registerDalRuntimeShutdown, isProcessDraining } = await loadDalRuntime();
    const { processRef, emit } = createProcessMock();

    const drainingInsidePriorHostListener: boolean[] = [];
    const drainingInsideLateHostListener: boolean[] = [];
    processRef.on('SIGTERM', () => {
      drainingInsidePriorHostListener.push(isProcessDraining());
      processRef.exit(143);
    });

    const unregisterFirst = registerDalRuntimeShutdown({
      processRef,
      signals: ['SIGTERM'],
      closeResources: [vi.fn(async () => undefined)]
    });
    expect(isProcessDraining()).toBe(false);

    // 注册参数变化时（如新增不同回调）不能误判幂等复用，必须替换为新注册。
    const drainSpy = vi.fn(async () => undefined);
    const unregisterSecond = registerDalRuntimeShutdown({
      processRef,
      signals: ['SIGTERM'],
      drainWorkflowWorkers: drainSpy,
      closeResources: [vi.fn(async () => undefined)]
    });
    expect(unregisterSecond).not.toBe(unregisterFirst);

    processRef.on('SIGTERM', () => {
      drainingInsideLateHostListener.push(isProcessDraining());
    });

    emit('SIGTERM');
    // 收到信号同一 tick 内即同步置位，不等待任何微任务。
    expect(isProcessDraining()).toBe(true);
    expect(drainingInsideLateHostListener).toEqual([true]);
    expect(drainSpy).toHaveBeenCalledTimes(1);

    await flushAsync();
    expect(drainingInsidePriorHostListener).toEqual([true]);
    expect(processRef.exit).toHaveBeenCalledWith(143);

    // 重新注册时重置 draining 状态。
    const secondMock = createProcessMock();
    registerDalRuntimeShutdown({
      processRef: secondMock.processRef,
      signals: ['SIGTERM'],
      closeResources: [vi.fn(async () => undefined)]
    });
    expect(isProcessDraining()).toBe(false);
  });

  it('enforces two-stage serial shutdown: drains workflow workers and host HTTP in parallel before closing non-workflow BullMQ then DB/Redis', async () => {
    const { registerDalRuntimeShutdown } = await loadDalRuntime();
    const { processRef, emit } = createProcessMock();
    const originalExitSpy = processRef.exit;

    const events: string[] = [];
    const workflowDrainGate = Promise.withResolvers<void>();
    const hostDrainGate = Promise.withResolvers<void>();
    const bullmqCloseGate = Promise.withResolvers<void>();
    let dbOpen = true;
    let redisOpen = true;

    processRef.on('SIGTERM', () => {
      events.push('host_drain_start');
      void hostDrainGate.promise.then(() => {
        expect(dbOpen).toBe(true);
        expect(redisOpen).toBe(true);
        events.push('host_drain_done');
        processRef.exit(143);
      });
    });

    const drainWorkflowWorkers = vi.fn(() => {
      events.push('workflow_drain_start');
      return workflowDrainGate.promise.then(() => {
        expect(dbOpen).toBe(true);
        expect(redisOpen).toBe(true);
        events.push('workflow_drain_done');
      });
    });
    const closeBullMQRuntime = vi.fn(() => {
      expect(dbOpen).toBe(true);
      expect(redisOpen).toBe(true);
      events.push('bullmq_close_start');
      return bullmqCloseGate.promise.then(() => {
        events.push('bullmq_close_done');
      });
    });
    const closeRedis = vi.fn(async () => {
      events.push('redis_close');
      redisOpen = false;
    });
    const closeDb = vi.fn(async () => {
      events.push('db_close');
      dbOpen = false;
    });

    registerDalRuntimeShutdown({
      processRef,
      signals: ['SIGTERM'],
      drainWorkflowWorkers,
      closeBullMQRuntime,
      closeResources: [closeRedis, closeDb]
    });

    emit('SIGTERM');
    // 同步触发 workflow worker 停拉新与排空。
    expect(drainWorkflowWorkers).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['workflow_drain_start']);

    await flushAsync();
    // 阶段 A 并行推进：宿主排空与工作流排空均已启动，此时 B1/B2 绝不执行。
    expect(events).toEqual(['workflow_drain_start', 'host_drain_start']);
    expect(closeBullMQRuntime).not.toHaveBeenCalled();
    expect(closeRedis).not.toHaveBeenCalled();
    expect(closeDb).not.toHaveBeenCalled();

    // 即使宿主 HTTP 先排空完成并调用 process.exit(143)，工作流 Worker 未退出前仍不能进入阶段 B。
    hostDrainGate.resolve();
    await flushAsync();
    expect(events).toEqual(['workflow_drain_start', 'host_drain_start', 'host_drain_done']);
    expect(closeBullMQRuntime).not.toHaveBeenCalled();
    expect(closeRedis).not.toHaveBeenCalled();
    expect(closeDb).not.toHaveBeenCalled();
    expect(originalExitSpy).not.toHaveBeenCalled();

    // 工作流排空完成后进入阶段 B1（关闭其余非工作流 BullMQ Worker/Queue），期间 DB/Redis 仍未关闭。
    workflowDrainGate.resolve();
    await flushAsync();
    expect(closeBullMQRuntime).toHaveBeenCalledTimes(1);
    expect(closeRedis).not.toHaveBeenCalled();
    expect(closeDb).not.toHaveBeenCalled();
    expect(originalExitSpy).not.toHaveBeenCalled();

    // 阶段 B1 完成后才进入阶段 B2 并发关闭 Redis 与 DB/Mongo，最终按宿主退出码退出。
    bullmqCloseGate.resolve();
    await flushAsync();
    expect(closeRedis).toHaveBeenCalledTimes(1);
    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(originalExitSpy).toHaveBeenCalledWith(143);
    expect(processRef.exit).toBe(originalExitSpy);
    expect(events.indexOf('workflow_drain_done')).toBeLessThan(
      events.indexOf('bullmq_close_start')
    );
    expect(events.indexOf('host_drain_done')).toBeLessThan(events.indexOf('bullmq_close_start'));
    expect(events.indexOf('bullmq_close_done')).toBeLessThan(events.indexOf('redis_close'));
    expect(events.indexOf('bullmq_close_done')).toBeLessThan(events.indexOf('db_close'));
  });

  it('continues closing DB/Redis, enforces cumulative Phase B budget, and exits with code 1 when stage B1/B2 fails or times out', async () => {
    const { registerDalRuntimeShutdown } = await loadDalRuntime();

    // 1. B1 抛错：记日志、继续执行 B2、退出码为 1。
    const failMock = createProcessMock();
    const failLogger = { info: vi.fn(), error: vi.fn() };
    const bullmqError = new Error('bullmq close failed');
    const dbCloseOnFail = vi.fn(async () => undefined);
    registerDalRuntimeShutdown({
      processRef: failMock.processRef,
      logger: failLogger,
      signals: ['SIGTERM'],
      closeBullMQRuntime: vi.fn(async () => Promise.reject(bullmqError)),
      closeResources: [dbCloseOnFail]
    });
    failMock.emit('SIGTERM');
    await expect(failMock.exited).resolves.toBe(1);

    expect(failLogger.error).toHaveBeenCalledWith(
      'BullMQ runtime close failed after process shutdown signal',
      { signal: 'SIGTERM', error: bullmqError }
    );
    expect(dbCloseOnFail).toHaveBeenCalledTimes(1);

    vi.useFakeTimers();
    try {
      // 2. B1 卡死：最多占用 closeTimeoutMs 一半，剩余预算仍留给 B2 释放连接并退出 1。
      const hungB1 = createProcessMock();
      const hungB1Log = { info: vi.fn(), error: vi.fn() };
      const dbClosed = vi.fn(() => new Promise<void>((r) => setTimeout(r, 30)));
      registerDalRuntimeShutdown({
        processRef: hungB1.processRef,
        logger: hungB1Log,
        signals: ['SIGTERM'],
        closeBullMQRuntime: () => new Promise<void>(() => {}),
        closeResources: [dbClosed],
        closeTimeoutMs: 100
      });
      hungB1.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(50);
      expect(dbClosed).toHaveBeenCalledTimes(1);
      expect(hungB1.processRef.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30);
      await expect(hungB1.exited).resolves.toBe(1);
      expect(hungB1Log.error).toHaveBeenCalledWith(
        'Timed out closing BullMQ runtime after process shutdown signal',
        { signal: 'SIGTERM', closeTimeoutMs: 100, bullmqCloseBudgetMs: 50 }
      );

      // 3. B1 + B2 累计超 closeTimeoutMs（40ms + 70ms > 100ms）：在 100ms 准时超时退出 1。
      const cumulative = createProcessMock();
      const cumulativeLog = { info: vi.fn(), error: vi.fn() };
      registerDalRuntimeShutdown({
        processRef: cumulative.processRef,
        logger: cumulativeLog,
        signals: ['SIGTERM'],
        closeBullMQRuntime: () => new Promise<void>((r) => setTimeout(r, 40)),
        closeResources: [() => new Promise<void>((r) => setTimeout(r, 70))],
        closeTimeoutMs: 100
      });
      cumulative.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(99);
      expect(cumulative.processRef.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(cumulative.exited).resolves.toBe(1);
      expect(cumulativeLog.error).toHaveBeenCalledWith(
        'Timed out closing DAL runtimes after process shutdown signal',
        { signal: 'SIGTERM', closeTimeoutMs: 100, remainingCloseBudgetMs: 60 }
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('catches sync/async workflow drain errors without skipping stage B close', async () => {
    const { registerDalRuntimeShutdown } = await loadDalRuntime();

    // 同步抛错
    const syncMock = createProcessMock();
    const syncLogger = { info: vi.fn(), error: vi.fn() };
    const syncError = new Error('sync drain boom');
    const syncCloseBullMQ = vi.fn(async () => undefined);
    const syncCloseDb = vi.fn(async () => undefined);
    registerDalRuntimeShutdown({
      processRef: syncMock.processRef,
      logger: syncLogger,
      signals: ['SIGTERM'],
      drainWorkflowWorkers: () => {
        throw syncError;
      },
      closeBullMQRuntime: syncCloseBullMQ,
      closeResources: [syncCloseDb]
    });
    syncMock.emit('SIGTERM');
    await flushAsync();

    expect(syncLogger.error).toHaveBeenCalledWith(
      'Workflow worker drain failed after process shutdown signal',
      { signal: 'SIGTERM', error: syncError }
    );
    expect(syncCloseBullMQ).toHaveBeenCalledTimes(1);
    expect(syncCloseDb).toHaveBeenCalledTimes(1);
    expect(syncMock.processRef.exit).toHaveBeenCalledWith(0);

    // 异步拒绝
    const asyncMock = createProcessMock();
    const asyncLogger = { info: vi.fn(), error: vi.fn() };
    const asyncError = new Error('async drain boom');
    const asyncCloseBullMQ = vi.fn(async () => undefined);
    const asyncCloseDb = vi.fn(async () => undefined);
    registerDalRuntimeShutdown({
      processRef: asyncMock.processRef,
      logger: asyncLogger,
      signals: ['SIGTERM'],
      drainWorkflowWorkers: async () => Promise.reject(asyncError),
      closeBullMQRuntime: asyncCloseBullMQ,
      closeResources: [asyncCloseDb]
    });
    asyncMock.emit('SIGTERM');
    await flushAsync();

    expect(asyncLogger.error).toHaveBeenCalledWith(
      'Workflow worker drain failed after process shutdown signal',
      { signal: 'SIGTERM', error: asyncError }
    );
    expect(asyncCloseBullMQ).toHaveBeenCalledTimes(1);
    expect(asyncCloseDb).toHaveBeenCalledTimes(1);
    expect(asyncMock.processRef.exit).toHaveBeenCalledWith(0);
  });

  it('triggers local shutdown stop signal on workflow drain timeout so createChatStopController converges and persists before DB/Redis close', async () => {
    const dalRuntimeMod = await loadDalRuntime();
    const [abortMod, stopMod, stopCacheMod] = await Promise.all([
      import('@fastgpt/service/common/system/abort'),
      import('@fastgpt/service/core/chat/stop'),
      import('@fastgpt/dal/redis/caches/workflowStopSignal')
    ]);
    vi.spyOn(stopCacheMod.WorkflowStopSignalCache.prototype, 'isStopping').mockResolvedValue(false);
    const redisSetStopSpy = vi
      .spyOn(stopCacheMod.WorkflowStopSignalCache.prototype, 'set')
      .mockResolvedValue(undefined);
    vi.spyOn(stopCacheMod.WorkflowStopSignalCache.prototype, 'clear').mockResolvedValue(undefined);

    const { registerDalRuntimeShutdown } = dalRuntimeMod;
    const { getWorkflowShutdownSignal, raceWithAbortSignal } = abortMod;
    const { createChatStopController } = stopMod;

    const { processRef, emit, exited } = createProcessMock();
    const timeline: string[] = [];
    let dbOpen = true;
    let redisOpen = true;
    let persistedWhileDbOpen = false;
    let observedStopReason: unknown;

    vi.useFakeTimers();
    try {
      registerDalRuntimeShutdown({
        processRef,
        signals: ['SIGTERM'],
        workflowDrainTimeoutMs: 25,
        workflowShutdownGraceMs: 200,
        drainWorkflowWorkers: async ({ timeoutMs, onTimeout, shutdownGraceMs }) => {
          expect(timeoutMs).toBe(25);
          expect(shutdownGraceMs).toBe(200);

          const stopController = await createChatStopController({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: 'app-shutdown-test',
            chatId: 'chat-shutdown-test'
          });

          // 模拟一条长工作流通过 stop.md 的 stopSignal + raceWithAbortSignal 运行并在中断后落库收尾。
          const inFlightRun = (async () => {
            try {
              const outcome = await raceWithAbortSignal(
                new Promise<string>(() => {}),
                stopController.stopSignal
              );
              expect(outcome).toEqual({ aborted: true });
              expect(stopController.checkIsStopping()).toBe(true);
              observedStopReason = stopController.stopSignal.reason;
              timeline.push('workflow_stop_received');

              // 宽限期内模拟落库收尾：此时 DB 与 Redis 必须仍然连通。
              await new Promise((resolve) => setTimeout(resolve, 15));
              persistedWhileDbOpen = dbOpen && redisOpen;
              timeline.push('workflow_persisted_interrupted');
            } finally {
              await stopController.cleanup();
            }
          })();

          // 模拟排空预算到期，触发默认 onWorkflowDrainTimeout（即 triggerWorkflowShutdownStop）。
          await new Promise((resolve) => setTimeout(resolve, timeoutMs));
          timeline.push('drain_timeout_trigger');
          await onTimeout();

          await inFlightRun;
          timeline.push('workflow_drain_finished');
        },
        closeBullMQRuntime: async () => {
          expect(dbOpen).toBe(true);
          expect(redisOpen).toBe(true);
          timeline.push('bullmq_closed');
        },
        closeResources: [
          async () => {
            redisOpen = false;
            timeline.push('redis_closed');
          },
          async () => {
            dbOpen = false;
            timeline.push('db_closed');
          }
        ]
      });

      emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(25);
      await vi.advanceTimersByTimeAsync(15);
      await expect(exited).resolves.toBe(0);
    } finally {
      vi.useRealTimers();
    }

    expect(getWorkflowShutdownSignal().aborted).toBe(true);
    expect(getWorkflowShutdownSignal().reason).toBe('shutdown');
    expect(observedStopReason).toBe('shutdown');
    // 本地 shutdown 停止信号绝不向 Redis 写入用户 Stop 标记。
    expect(redisSetStopSpy).not.toHaveBeenCalled();
    expect(persistedWhileDbOpen).toBe(true);
    expect(timeline.slice(0, 5)).toEqual([
      'drain_timeout_trigger',
      'workflow_stop_received',
      'workflow_persisted_interrupted',
      'workflow_drain_finished',
      'bullmq_closed'
    ]);
    expect(new Set(timeline.slice(5))).toEqual(new Set(['redis_closed', 'db_closed']));
  });

  it('auto-configures STREAM_REDIS_URL via registerDalRuntimeShutdown and closes streamRedisRuntime in Stage B2', async () => {
    const dalRuntimeMod = await loadDalRuntime();
    const [redisRuntimeMod, streamConnectionMod, mongoMod] = await Promise.all([
      import('@fastgpt/dal/redis/runtime'),
      import('@fastgpt/dal/redis/runtime/connection'),
      import('@fastgpt/service/common/mongo')
    ]);
    const { configureRedisRuntime, getConfiguredRedisRuntime } = redisRuntimeMod;
    const {
      configureStreamRedisRuntime,
      getConfiguredStreamRedisRuntime,
      closeStreamRedisRuntime
    } = streamConnectionMod;

    // 防止默认停机回调断开共享测试 Mongo 连接池，确保不影响 suite 级 afterAll 清理。
    vi.spyOn(mongoMod.connectionMongo, 'disconnect').mockResolvedValue(undefined);
    vi.spyOn(mongoMod.connectionLogMongo, 'disconnect').mockResolvedValue(undefined);

    const quit = vi.fn(async () => 'OK' as const);
    const disconnect = vi.fn();
    const fakeClient: Pick<
      import('@fastgpt/dal/redis/runtime').RedisClient,
      'status' | 'options' | 'on' | 'quit' | 'disconnect'
    > = {
      status: 'ready',
      options: {},
      on: vi.fn(),
      quit,
      disconnect
    };

    try {
      // 1. 商业版/未显式调用 configureStreamRedisRuntime 的进程在配置 STREAM_REDIS_URL 后可经共享入口自动对齐独立流式库
      if (!getConfiguredRedisRuntime()) {
        configureRedisRuntime({
          redisUrl: 'redis://default-shutdown-test:6379/0',
          clientFactory: () => fakeClient as import('@fastgpt/dal/redis/runtime').RedisClient
        });
      }
      expect(
        dalRuntimeMod.ensureStreamRedisRuntimeConfigured({
          streamRedisUrl: 'redis://stream-auto-test:6379/2',
          defaultRedisUrl: 'redis://default-shutdown-test:6379/0'
        })
      ).toBe(true);
      expect(getConfiguredStreamRedisRuntime()).toBeDefined();
      await closeStreamRedisRuntime();

      // 2. 停机 Stage B2 正确关闭 streamRedisRuntime
      const streamRuntime = configureStreamRedisRuntime({
        redisUrl: 'redis://stream-shutdown-test:6379/2',
        clientFactory: () => fakeClient as import('@fastgpt/dal/redis/runtime').RedisClient
      });
      streamRuntime.getCommandConnection();
      expect(getConfiguredStreamRedisRuntime()).toBe(streamRuntime);

      const { processRef, emit, exited } = createProcessMock();
      dalRuntimeMod.registerDalRuntimeShutdown({
        processRef,
        signals: ['SIGTERM'],
        drainWorkflowWorkers: async () => undefined,
        closeBullMQRuntime: async () => undefined
      });

      emit('SIGTERM');
      await expect(exited).resolves.toBe(0);

      expect(getConfiguredStreamRedisRuntime()).toBeUndefined();
      expect(quit).toHaveBeenCalledTimes(1);
    } finally {
      await closeStreamRedisRuntime();
    }
  });

  it('invokes pre-shutdown hooks in Stage A before Stage B, logs hook errors without blocking, and supports idempotent unregister', async () => {
    const { registerBeforeDalShutdownHook, registerDalRuntimeShutdown } = await loadDalRuntime();
    const { processRef, emit, exited } = createProcessMock();
    const logger = { info: vi.fn(), error: vi.fn() };
    const events: string[] = [];
    const hookGate = Promise.withResolvers<void>();
    const hookError = new Error('hook failed');

    const unregisterAsync = registerBeforeDalShutdownHook(async () => {
      events.push('hook_async_start');
      await hookGate.promise;
      events.push('hook_async_done');
    });
    const unregisterFail = registerBeforeDalShutdownHook(() => {
      events.push('hook_sync_throw');
      throw hookError;
    });
    const unregisterRemoved = registerBeforeDalShutdownHook(() => {
      events.push('hook_removed');
    });
    unregisterRemoved();
    unregisterRemoved();

    registerDalRuntimeShutdown({
      processRef,
      logger,
      signals: ['SIGTERM'],
      closeBullMQRuntime: async () => {
        events.push('bullmq_close');
      },
      closeResources: [
        async () => {
          events.push('db_redis_close');
        }
      ]
    });

    try {
      emit('SIGTERM');
      expect(events).toEqual(['hook_async_start', 'hook_sync_throw']);
      await flushAsync();
      // Stage B must not start while async pre-shutdown hook is still running.
      expect(events).toEqual(['hook_async_start', 'hook_sync_throw']);

      hookGate.resolve();
      await expect(exited).resolves.toBe(0);
      expect(events).toEqual([
        'hook_async_start',
        'hook_sync_throw',
        'hook_async_done',
        'bullmq_close',
        'db_redis_close'
      ]);
      expect(logger.error).toHaveBeenCalledWith(
        'Pre-shutdown hook failed after process shutdown signal',
        { signal: 'SIGTERM', error: hookError }
      );
    } finally {
      unregisterAsync();
      unregisterFail();
    }
  });
});
