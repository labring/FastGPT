import { Mongoose, Schema } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { MongoRepositoryBase } from '@fastgpt/dal/db/mongo/base';
import { defineMongoCollection } from '@fastgpt/dal/db/mongo/collection';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime, type DbRuntime } from '@fastgpt/dal/db/runtime';
import { clearTestDalMongoModels, createMongoTestHarness } from '@fastgpt/dal/db/testing';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';

const SimpleReadSchema = z.object({ _id: z.string() });

class DemoMongoRepo extends MongoRepositoryBase<Record<string, unknown>, typeof SimpleReadSchema> {
  constructor(
    collection: ReturnType<typeof defineMongoCollection<Record<string, unknown>>>,
    runtime?: DbRuntime
  ) {
    super({ collection, readSchema: SimpleReadSchema, runtime });
  }

  getBoundModel() {
    return this.model;
  }

  inspectReadOpts(params?: { tx?: DbSession; useReadReplica?: boolean }) {
    return this.readOpts(params);
  }
}

describe('@fastgpt/dal/db/mongo collection & constructor model binding', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('rejects inline field index options and duplicate index names while preserving native Schema hooks', () => {
    expect(() =>
      defineMongoCollection({
        name: 'bad_inline_index',
        schema: new Schema({ teamId: { type: String, index: true } })
      })
    ).toThrow(DbConfigurationError);

    expect(() =>
      defineMongoCollection({
        name: 'bad_inline_unique',
        schema: new Schema({ code: { type: String, unique: true } })
      })
    ).toThrow(DbConfigurationError);

    const manualIndexSchema = new Schema({ teamId: String });
    manualIndexSchema.index({ teamId: 1 });
    expect(() =>
      defineMongoCollection({
        name: 'bad_manual_schema_index',
        schema: manualIndexSchema
      })
    ).toThrow(DbConfigurationError);

    const childSchema = new Schema({ code: { type: String, index: true } });
    expect(() =>
      defineMongoCollection({
        name: 'bad_nested_child_index',
        schema: new Schema({ items: [childSchema] })
      })
    ).toThrow(DbConfigurationError);

    expect(() =>
      defineMongoCollection({
        name: 'dup_indexes',
        schema: new Schema({ teamId: String }),
        indexes: [{ key: { teamId: 1 } }, { key: { teamId: 1 } }]
      })
    ).toThrow(DbConfigurationError);

    const nativeSchema = new Schema({ teamId: String, name: String }, { versionKey: false });
    nativeSchema.virtual('displayName').get(function (this: { name?: string }) {
      return `v:${this.name ?? ''}`;
    });
    const preValidateSpy = vi.fn();
    nativeSchema.pre('validate', function () {
      preValidateSpy();
    });

    const col = defineMongoCollection({
      name: 'native_hooks_demo',
      schema: nativeSchema,
      indexes: [{ key: { teamId: 1 }, options: { name: 'fg_native_team' } }]
    });

    expect(col.name).toBe('native_hooks_demo');
    expect(col.datasource).toBe('main');
    expect(col.schema.virtualpath('displayName')).toBeDefined();
    expect(col.schema.indexes()).toEqual([
      [{ teamId: 1 }, expect.objectContaining({ name: 'fg_native_team' })]
    ]);
  });

  it('binds readonly model idempotently in constructor and routes log collections across shared (main fallback) and separate modes', async () => {
    const mainCol = defineMongoCollection({
      name: 'demo_main_entities',
      datasource: 'main',
      schema: new Schema({ teamId: String }, { versionKey: false }),
      indexes: [{ key: { teamId: 1 } }]
    });
    const logCol = defineMongoCollection({
      name: 'demo_log_entries',
      datasource: 'log',
      schema: new Schema({ teamId: String }, { versionKey: false }),
      indexes: [{ key: { teamId: 1 } }]
    });

    // 1. shared 模式（默认）：log 集合透明回退绑定到 mainClient，零重复建池且不触发 OverwriteModelError
    const mainClient1 = new Mongoose();
    configureDbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://localhost:27017/main',
      ...createMongoRuntimeDeps({ getMainClient: () => mainClient1 })
    });

    const repoA = new DemoMongoRepo(mainCol);
    const repoB = new DemoMongoRepo(mainCol);
    expect(repoA.getBoundModel()).toBe(repoB.getBoundModel());
    expect(repoA.getBoundModel().db).toBe(mainClient1.connection);

    const sharedLogRepo = new DemoMongoRepo(logCol);
    expect(sharedLogRepo.getBoundModel().db).toBe(mainClient1.connection);

    // 2. separate 模式（配置 logWriteUrl）：新 Repo 自动绑定至独立 Mongoose 实例
    await closeDbRuntime();
    const mainClient2 = new Mongoose();
    const separateLogClient = new Mongoose();
    configureDbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://localhost:27017/main',
      logWriteUrl: 'mongodb://localhost:27017/log',
      ...createMongoRuntimeDeps({
        getMainClient: () => mainClient2,
        getLogClient: () => separateLogClient
      })
    });

    const repoC = new DemoMongoRepo(mainCol);
    const separateLogRepo = new DemoMongoRepo(logCol);
    expect(repoC.getBoundModel().db).toBe(mainClient2.connection);
    expect(repoC.getBoundModel()).not.toBe(repoA.getBoundModel());
    expect(separateLogRepo.getBoundModel().db).toBe(separateLogClient.connection);

    // 3. separate 模式但未注入 getLogClient 时暴露配置错误
    await closeDbRuntime();
    const mainClient3 = new Mongoose();
    configureDbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://localhost:27017/main',
      logWriteUrl: 'mongodb://localhost:27017/log',
      ...createMongoRuntimeDeps({ getMainClient: () => mainClient3 })
    });

    expect(() => new DemoMongoRepo(logCol)).toThrow(DbConfigurationError);

    // 4. readOpts：非事务允许 secondaryPreferred，活跃事务内强制忽略从库走主节点
    const readRepo = new DemoMongoRepo(mainCol);
    expect(readRepo.inspectReadOpts()).toEqual({});
    expect(readRepo.inspectReadOpts({ useReadReplica: true })).toEqual({
      readPreference: 'secondaryPreferred'
    });
    const fakeSession = { id: 'mongo-session' };
    const { session } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: fakeSession
    });
    expect(readRepo.inspectReadOpts({ tx: session, useReadReplica: true })).toEqual({
      session: fakeSession
    });

    // 5. closeDbRuntime() 后已构造仓储的 readOpts 必须 fail-closed
    await closeDbRuntime();
    expect(() => readRepo.inspectReadOpts()).toThrow(DbConfigurationError);
  });

  it('rejects schema or collection mismatch on duplicate modelName and reports dialect=mongo in hybrid mode', async () => {
    const client = new Mongoose();
    const firstSchema = new Schema({ a: String }, { versionKey: false });
    const secondSchema = new Schema({ b: Number }, { versionKey: false });

    const firstDef = defineMongoCollection({
      name: 'shared_model_col_a',
      modelName: 'conflict_model_name',
      schema: firstSchema
    });
    const mismatchedSchemaDef = defineMongoCollection({
      name: 'shared_model_col_a',
      modelName: 'conflict_model_name',
      schema: secondSchema
    });
    const mismatchedColDef = defineMongoCollection({
      name: 'shared_model_col_b',
      modelName: 'conflict_model_name',
      schema: firstSchema
    });

    const recordOperation = vi.fn();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      fallbackMongo: {
        mainWriteUrl: 'mongodb://localhost:27017/main',
        ...createMongoRuntimeDeps({ getMainClient: () => client }),
        observability: { recordOperation }
      }
    });

    const firstRepo = new DemoMongoRepo(firstDef);
    expect(firstRepo.getBoundModel().schema).toBe(firstSchema);

    // 1. 同一 Schema 引用且集合名一致时幂等复用既有 Model
    const sameRefRepo = new DemoMongoRepo(firstDef);
    expect(sameRefRepo.getBoundModel()).toBe(firstRepo.getBoundModel());

    // 2. 相同 modelName 复用不同 Schema 实例（含相同顶层结构但新建实例）或不同物理集合名必须立即 fail-closed，绝不静默返回旧模型
    const recreatedSameShapeDef = defineMongoCollection({
      name: 'shared_model_col_a',
      modelName: 'conflict_model_name',
      schema: new Schema({ a: String }, { versionKey: false })
    });
    expect(() => new DemoMongoRepo(recreatedSameShapeDef)).toThrow(DbConfigurationError);
    expect(() => new DemoMongoRepo(mismatchedSchemaDef)).toThrow(DbConfigurationError);
    expect(() => new DemoMongoRepo(mismatchedColDef)).toThrow(DbConfigurationError);

    // 3. 存量非 DAL Model 占用了同一 modelName 时必须 fail-closed，且 clearTestDalMongoModels 不会误删存量非 DAL Model
    const legacySchema = new Schema({ a: String }, { versionKey: false });
    const legacyModel = client.model('legacy_non_dal_model', legacySchema, 'legacy_non_dal_col');
    const collidingDalDef = defineMongoCollection({
      name: 'legacy_non_dal_col',
      modelName: 'legacy_non_dal_model',
      schema: new Schema({ a: String }, { versionKey: false })
    });
    expect(() => new DemoMongoRepo(collidingDalDef)).toThrow(DbConfigurationError);

    clearTestDalMongoModels([client]);
    expect(client.models.legacy_non_dal_model).toBe(legacyModel);
    expect(client.models.conflict_model_name).toBeUndefined();
    expect(new DemoMongoRepo(recreatedSameShapeDef).getBoundModel().schema).toBe(
      recreatedSameShapeDef.schema
    );
  });

  it('rejects nested subdocument schema drift instead of silently dropping fields, and persists new subdocument fields after unified model reset', async () => {
    const harness = await createMongoTestHarness({ collections: [] });
    try {
      const v1Def = defineMongoCollection({
        name: 'subdoc_reload_col',
        modelName: 'subdoc_reload_model',
        schema: new Schema(
          {
            items: [{ label: String }]
          },
          { versionKey: false }
        )
      });
      const v2Def = defineMongoCollection({
        name: 'subdoc_reload_col',
        modelName: 'subdoc_reload_model',
        schema: new Schema(
          {
            items: [{ label: String, quantity: Number }]
          },
          { versionKey: false }
        )
      });

      const v1Repo = new DemoMongoRepo(v1Def, harness.runtime);
      expect(v1Repo.getBoundModel().schema).toBe(v1Def.schema);

      // 未统一重置连接模型前，数组子文档新增 quantity 字段的异构 Schema 必须被严格拒绝，严禁复用旧 Model 静默丢字段
      expect(() => new DemoMongoRepo(v2Def, harness.runtime)).toThrow(DbConfigurationError);

      // 显式统一清理 DAL 模型生命周期后，重新绑定新 Schema 可完整持久化子文档新字段 quantity
      clearTestDalMongoModels([harness.client]);
      const v2Repo = new DemoMongoRepo(v2Def, harness.runtime);
      const created = await v2Repo.getBoundModel().create({
        items: [{ label: 'widget', quantity: 7 }]
      });
      const rawDoc = await harness.client.connection
        .db!.collection('subdoc_reload_col')
        .findOne({ _id: created._id });
      expect(rawDoc).toMatchObject({
        items: [expect.objectContaining({ label: 'widget', quantity: 7 })]
      });
    } finally {
      await harness.close();
    }
  });
});
