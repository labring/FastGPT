import { Mongoose, Schema, type Model } from 'mongoose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineMongoCollection } from '@fastgpt/dal/db/mongo/collection';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { buildWorkerIsolatedDatabaseName } from '@fastgpt/dal/testing';

let histogramRecord: ReturnType<typeof vi.fn>;
let counterAdd: ReturnType<typeof vi.fn>;
let createHistogram: ReturnType<typeof vi.fn>;
let createCounter: ReturnType<typeof vi.fn>;
let getMeter: ReturnType<typeof vi.fn>;
let createDbRuntimeMetrics: typeof import('@fastgpt/service/common/metrics/db').createDbRuntimeMetrics;

describe('createDbRuntimeMetrics', () => {
  // common/db/dalRuntime 会在全局 setup 阶段提前加载 metrics/db，因此先重置模块注册表再注入 OTel mock。
  beforeEach(async () => {
    vi.resetModules();
    histogramRecord = vi.fn();
    counterAdd = vi.fn();
    createHistogram = vi.fn(() => ({ record: histogramRecord }));
    createCounter = vi.fn(() => ({ add: counterAdd }));
    getMeter = vi.fn(() => ({ createHistogram, createCounter }));

    vi.doMock('@fastgpt-sdk/otel/metrics', () => ({
      getMeter
    }));

    ({ createDbRuntimeMetrics } = await import('@fastgpt/service/common/metrics/db'));
  });

  afterEach(async () => {
    await closeDbRuntime();
    vi.doUnmock('@fastgpt-sdk/otel/metrics');
    vi.resetModules();
  });

  it('records dual-engine operation count and duration with low-cardinality pool_role and outcome attributes', () => {
    const metrics = createDbRuntimeMetrics();

    expect(getMeter).toHaveBeenCalledWith('fastgpt.db.runtime');
    expect(createHistogram).toHaveBeenCalledWith(
      'fastgpt.db.operation.duration',
      expect.objectContaining({ unit: 'ms' })
    );
    expect(createCounter).toHaveBeenCalledWith('fastgpt.db.operations.total', expect.any(Object));

    metrics.operationCompleted?.({
      dialect: 'oceanbase',
      datasource: 'main',
      effectiveDatasource: 'main',
      table: 'app_registrations',
      operation: 'select',
      durationMs: 14.5,
      success: true,
      readReplica: true
    });

    expect(counterAdd).toHaveBeenNthCalledWith(1, 1, {
      dialect: 'oceanbase',
      datasource: 'main',
      operation: 'select',
      outcome: 'success',
      pool_role: 'read_replica'
    });
    expect(histogramRecord).toHaveBeenNthCalledWith(1, 14.5, {
      dialect: 'oceanbase',
      datasource: 'main',
      operation: 'select',
      outcome: 'success',
      pool_role: 'read_replica'
    });

    metrics.operationCompleted?.({
      dialect: 'oceanbase',
      datasource: 'log',
      effectiveDatasource: 'log',
      table: 'app_chat_logs',
      operation: 'insert',
      durationMs: 22,
      success: false
    });
    expect(counterAdd).toHaveBeenNthCalledWith(2, 1, {
      dialect: 'oceanbase',
      datasource: 'log',
      operation: 'insert',
      outcome: 'error',
      pool_role: 'log'
    });

    // shared 模式下逻辑 log 流量由主池承接（effectiveDatasource='main'），pool_role 必须记为 primary 而非 log
    metrics.operationCompleted?.({
      dialect: 'mongo',
      datasource: 'log',
      effectiveDatasource: 'main',
      table: 'app_chat_logs',
      operation: 'save/create',
      durationMs: 8,
      success: true
    });
    expect(counterAdd).toHaveBeenNthCalledWith(3, 1, {
      dialect: 'mongo',
      datasource: 'log',
      operation: 'save/create',
      outcome: 'success',
      pool_role: 'primary'
    });

    // 非法耗时值安全钳制为 0，且主写池归类为 primary
    metrics.operationCompleted?.({
      dialect: 'mongo',
      datasource: 'main',
      effectiveDatasource: 'main',
      table: 'apps',
      operation: 'find',
      durationMs: -3,
      success: true
    });
    expect(histogramRecord).toHaveBeenNthCalledWith(4, 0, {
      dialect: 'mongo',
      datasource: 'main',
      operation: 'find',
      outcome: 'success',
      pool_role: 'primary'
    });
  });

  it('derives Mongo log collection pool_role from runtime physical routing across shared and separate topologies', async () => {
    const baseMongoUri = process.env.MONGODB_URI?.trim();
    expect(baseMongoUri).toBeTruthy();

    const mainDbName = buildWorkerIsolatedDatabaseName('fg_wp22_metric_main');
    const logDbName = buildWorkerIsolatedDatabaseName('fg_wp22_metric_log');
    const mainClient = new Mongoose();
    const logClient = new Mongoose();
    mainClient.set('autoIndex', false);
    logClient.set('autoIndex', false);

    // 刻意复用同一 Schema 实例横跨 shared -> separate，验证中间件不缓存旧拓扑的静态 datasource
    const logCollection = defineMongoCollection<{ label: string }>({
      name: 'wp22_metrics_log_probe',
      datasource: 'log',
      schema: new Schema({ label: String }, { versionKey: false })
    });

    await mainClient.connect(baseMongoUri!, { dbName: mainDbName });
    await logClient.connect(baseMongoUri!, { dbName: logDbName });

    try {
      // 1. shared 拓扑：日志集合物理落主连接，OTel pool_role 必须为 primary（不得误标 log）
      await closeDbRuntime();
      const sharedRuntime = configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: baseMongoUri!,
        metrics: createDbRuntimeMetrics(),
        ...createMongoRuntimeDeps({ getMainClient: () => mainClient })
      });
      expect(sharedRuntime.logMode).toBe('shared');

      counterAdd.mockClear();
      histogramRecord.mockClear();
      const sharedModel = sharedRuntime.bindMongoModel<{ label: string }, Model<{ label: string }>>(
        logCollection
      );
      await sharedModel.create({ label: 'shared-entry' });

      expect(
        await mainClient.connection.db
          ?.collection('wp22_metrics_log_probe')
          .countDocuments({ label: 'shared-entry' })
      ).toBe(1);
      expect(
        await logClient.connection.db
          ?.collection('wp22_metrics_log_probe')
          .countDocuments({ label: 'shared-entry' })
      ).toBe(0);
      expect(counterAdd).toHaveBeenCalledWith(1, {
        dialect: 'mongo',
        datasource: 'log',
        operation: 'save/create',
        outcome: 'success',
        pool_role: 'primary'
      });
      expect(histogramRecord).toHaveBeenCalledWith(expect.any(Number), {
        dialect: 'mongo',
        datasource: 'log',
        operation: 'save/create',
        outcome: 'success',
        pool_role: 'primary'
      });

      // 2. separate 拓扑：复用同一 Schema，日志集合物理落独立日志连接，OTel pool_role 必须为 log
      await closeDbRuntime();
      const separateRuntime = configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: baseMongoUri!,
        logWriteUrl: baseMongoUri!,
        metrics: createDbRuntimeMetrics(),
        ...createMongoRuntimeDeps({
          getMainClient: () => mainClient,
          getLogClient: () => logClient
        })
      });
      expect(separateRuntime.logMode).toBe('separate');

      counterAdd.mockClear();
      histogramRecord.mockClear();
      const separateModel = separateRuntime.bindMongoModel<
        { label: string },
        Model<{ label: string }>
      >(logCollection);
      await separateModel.create({ label: 'separate-entry' });

      expect(
        await logClient.connection.db
          ?.collection('wp22_metrics_log_probe')
          .countDocuments({ label: 'separate-entry' })
      ).toBe(1);
      expect(
        await mainClient.connection.db
          ?.collection('wp22_metrics_log_probe')
          .countDocuments({ label: 'separate-entry' })
      ).toBe(0);
      expect(counterAdd).toHaveBeenCalledWith(1, {
        dialect: 'mongo',
        datasource: 'log',
        operation: 'save/create',
        outcome: 'success',
        pool_role: 'log'
      });
      expect(histogramRecord).toHaveBeenCalledWith(expect.any(Number), {
        dialect: 'mongo',
        datasource: 'log',
        operation: 'save/create',
        outcome: 'success',
        pool_role: 'log'
      });
    } finally {
      await closeDbRuntime();
      await mainClient.connection.db?.dropDatabase().catch(() => undefined);
      await logClient.connection.db?.dropDatabase().catch(() => undefined);
      await mainClient.disconnect().catch(() => undefined);
      await logClient.disconnect().catch(() => undefined);
    }
  });
});
