import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { SystemMigrationFailureInput } from '@fastgpt/global/migration/schema';
import * as indexSync from '@fastgpt/dal/db/mongo/indexSync';
import { Types } from '@fastgpt/service/common/mongo';
import { getAIModelCollection } from '@test/utils/aiModelFixture';
import chineseMessages from '@fastgpt/web/i18n/zh-CN/system_migration.json';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SystemMigrationContext } from '@/migration/registry';
import { cleanupLegacyModelIndexes } from '@/migration/tasks/4180/20261209_cleanup_mongo_indexes';

const createContext = () =>
  ({
    migrationId: '20261209_cleanup_mongo_indexes',
    runId: 'test-run',
    signal: new AbortController().signal,
    getCheckpoint: async () => undefined,
    saveCheckpoint: async () => undefined,
    getFailedRecords: async () => [],
    reportFailedRecords: async () => undefined,
    reportProgress: vi.fn(async () => undefined),
    assertActive: async () => undefined,
    fail: vi.fn(async ({ message }: SystemMigrationFailureInput): Promise<never> => {
      throw new Error(message);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  }) satisfies SystemMigrationContext;

beforeEach(() => {
  const options = new Intl.DateTimeFormat().resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
    ...options,
    locale: 'zh-CN'
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('reports replacement index build failures with a localized summary and MongoDB details', async () => {
  const context = createContext();
  const detail = 'MongoDB rejected the replacement index definition';
  vi.spyOn(indexSync, 'syncMongoCollectionIndexes').mockRejectedValueOnce(new Error(detail));
  const summary =
    chineseMessages['migrations.20261209_cleanup_mongo_indexes.errors.replacementBuildFailed'];

  await expect(cleanupLegacyModelIndexes(context)).rejects.toThrow(`${summary}\n${detail}`);
  expect(context.fail).toHaveBeenCalledWith({ message: `${summary}\n${detail}` });
  expect(context.reportProgress).not.toHaveBeenCalled();
});

it('switches both legacy unique indexes before allowing reuse of a deleted model name', async () => {
  const collection = getAIModelCollection();
  const systemIndex = await collection.createIndex(
    { scope: 1, model: 1 },
    { unique: true, partialFilterExpression: { scope: ModelScopeEnum.system } }
  );
  const memberIndex = await collection.createIndex(
    { scope: 1, tmbId: 1, model: 1 },
    { unique: true, partialFilterExpression: { scope: ModelScopeEnum.team } }
  );
  const customerIndex = await collection.createIndex({ name: 1 }, { name: 'customer_model_name' });
  const indexNames = async () => (await collection.listIndexes().toArray()).map(({ name }) => name);
  const replacementIndexes = ['fg_ai_model_system_name', 'fg_ai_model_member_name'];

  vi.stubEnv('MONGO_DEPRECATE_INDEX', 'false');
  const context = createContext();
  const message = chineseMessages['migrations.20261209_cleanup_mongo_indexes.errors.deferred'];
  const reason = {
    message: chineseMessages['migrations.20261209_cleanup_mongo_indexes.errors.skipDisabled']
  };
  await expect(cleanupLegacyModelIndexes(context)).rejects.toThrow(message);
  expect(context.fail).toHaveBeenCalledWith({
    message,
    failedRecords: [systemIndex, memberIndex].map((indexName) => ({
      stageKey: 'cleanup',
      data: { collection: collection.name, indexName, datasource: 'main' },
      reason
    }))
  });
  expect(await indexNames()).toEqual(
    expect.arrayContaining([systemIndex, memberIndex, ...replacementIndexes])
  );

  vi.stubEnv('MONGO_DEPRECATE_INDEX', 'true');
  await expect(cleanupLegacyModelIndexes(createContext())).resolves.toMatchObject({
    droppedCount: 2
  });
  const after = await indexNames();
  expect(after).toEqual(expect.arrayContaining([...replacementIndexes, customerIndex]));
  expect(after).not.toContain(systemIndex);
  expect(after).not.toContain(memberIndex);
  await expect(cleanupLegacyModelIndexes(createContext())).resolves.toMatchObject({
    missingCount: 2
  });

  for (const owner of [
    { scope: ModelScopeEnum.system },
    { scope: ModelScopeEnum.team, teamId: new Types.ObjectId(), tmbId: new Types.ObjectId() }
  ]) {
    const model = {
      ...owner,
      model: 'same-name',
      type: ModelTypeEnum.embedding,
      name: 'Same Name',
      provider: 'Other',
      config: {}
    };
    // 升级前的模型没有 deleteTime，也必须和新版未删除模型共用唯一约束。
    const { insertedId } = await collection.insertOne({ ...model, _id: new Types.ObjectId() });
    await expect(
      collection.insertOne({ ...model, _id: new Types.ObjectId(), deleteTime: null })
    ).rejects.toMatchObject({
      code: 11000
    });
    await collection.updateOne({ _id: insertedId }, { $set: { deleteTime: new Date() } });
    await collection.insertOne({ ...model, _id: new Types.ObjectId(), deleteTime: new Date() });
    await collection.insertOne({ ...model, _id: new Types.ObjectId(), deleteTime: null });
    await expect(collection.countDocuments({ ...owner, model: model.model })).resolves.toBe(3);
  }
});
