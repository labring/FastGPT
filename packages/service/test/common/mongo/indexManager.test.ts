import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { connectionMongo, defineIndex, Schema } from '@fastgpt/service/common/mongo';
import {
  isMongoDeprecateIndexEnabled,
  MongoIndexManager
} from '@fastgpt/service/common/mongo/indexManager';
import { withMongoDdlConnection } from '@fastgpt/dal/db/mongo/runtime';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
};

const createModel = ({
  schema,
  prefix = 'MongoIndexManager'
}: {
  schema: Schema;
  prefix?: string;
}) => {
  const suffix = randomUUID().replaceAll('-', '');
  return connectionMongo.model(`${prefix}${suffix}`, schema, `${prefix.toLowerCase()}_${suffix}`);
};

const getIndexNames = async (model: ReturnType<typeof createModel>) =>
  new Set((await model.collection.indexes()).map((index) => index.name));

describe('runtime configuration scope indexes', () => {
  it('uses the domain unique index for the Pro ENV scope alongside business domains', async () => {
    const systemInstanceConfigCollection = coreMongoCollections.find(
      (item) => item.name === 'system_instance_configs'
    );
    expect(systemInstanceConfigCollection).toBeDefined();
    const model = createModel({
      schema: systemInstanceConfigCollection!.schema,
      prefix: 'InstanceScopeIndexes'
    });
    await model.createIndexes();
    await model.create([
      { domain: 'site', overrides: {} },
      { domain: 'proEnv', overrides: { teamMode: 'multi' } }
    ]);
    await expect(model.create({ domain: 'proEnv', overrides: {} })).rejects.toMatchObject({
      code: 11000
    });
    expect(await model.countDocuments()).toBe(2);
  });

  it('keeps startup index sync additive-only when an undeclared legacy scope index exists', async () => {
    const legacyScopeSchema = new Schema({
      type: { type: String, required: true },
      value: { type: Object, required: true }
    });
    defineIndex(legacyScopeSchema, { key: { type: 1 } });
    const model = createModel({ schema: legacyScopeSchema, prefix: 'RuntimeScopeIndexes' });
    await model.collection.createIndex({ type: 1 });
    await model.collection.createIndex(
      { type: 1 },
      {
        name: 'runtime_scope_type_unique',
        unique: true,
        partialFilterExpression: { type: { $in: ['proEnv', 'subPlans', 'langfuse'] } }
      }
    );
    await model.create({ type: 'subPlans', value: { extraDatasetSize: { price: 4 } } });
    await MongoIndexManager.syncModelIndexes({ model, logger });
    expect(await getIndexNames(model)).toContain('runtime_scope_type_unique');
    expect(await getIndexNames(model)).toContain('type_1');
    expect(await model.countDocuments()).toBe(1);
  });
});

describe('dataset synonym index declarations', () => {
  it('declares strict version uniqueness without legacy compatibility metadata', () => {
    const synonymCollection = coreMongoCollections.find((item) => item.name === 'dataset_synonyms');
    const mappingCollection = coreMongoCollections.find(
      (item) => item.name === 'dataset_synonym_mappings'
    );
    expect(synonymCollection).toBeDefined();
    expect(mappingCollection).toBeDefined();

    const indexes = mappingCollection!.indexes;
    const normalizedTermIndex = indexes.find(
      (idx) => 'normalizedStandardizedTerm' in idx.key && 'fileVersion' in idx.key
    );
    const logicalIdIndex = indexes.find(
      (idx) => 'logicalMappingId' in idx.key && 'fileVersion' in idx.key
    );

    expect(normalizedTermIndex?.options).toMatchObject({ unique: true });
    expect(normalizedTermIndex?.options?.partialFilterExpression).toBeUndefined();
    expect(logicalIdIndex?.options).toMatchObject({ unique: true });
    expect(logicalIdIndex?.options?.partialFilterExpression).toBeUndefined();
  });
});

describe('MongoIndexManager.syncModelIndexes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates missing current indexes and preserves undeclared external/customer indexes', async () => {
    const schema = new Schema(
      { currentField: String, customerField: String },
      { autoIndex: false }
    );
    defineIndex(schema, {
      key: { currentField: 1 },
      options: { name: 'current_field_1' }
    });
    const model = createModel({ schema });
    await model.collection.createIndex({ customerField: 1 }, { name: 'customer_custom_1' });

    const result = await MongoIndexManager.syncModelIndexes({ model, logger });

    const indexNames = await getIndexNames(model);
    expect(indexNames).toContain('current_field_1');
    expect(indexNames).toContain('customer_custom_1');
    expect(result.toCreate).toHaveLength(1);
    expect(result.toDrop).toContain('customer_custom_1');
    expect(logger.warn).toHaveBeenCalledWith(
      'Detected MongoDB indexes not declared by FastGPT schema',
      {
        collectionName: model.collection.collectionName,
        indexNames: expect.arrayContaining(['customer_custom_1'])
      }
    );
    expect(logger.info).toHaveBeenCalledWith('MongoDB indexes synchronized', {
      collectionName: model.collection.collectionName,
      created: 1
    });
  });

  it('does not log synchronization info when all current indexes already exist', async () => {
    const schema = new Schema(
      { currentField: String, customerField: String },
      { autoIndex: false }
    );
    defineIndex(schema, {
      key: { currentField: 1 },
      options: { name: 'current_field_1' }
    });
    const model = createModel({ schema });
    await model.collection.createIndex({ currentField: 1 }, { name: 'current_field_1' });
    await model.collection.createIndex({ customerField: 1 }, { name: 'customer_custom_1' });

    await MongoIndexManager.syncModelIndexes({ model, logger });

    expect(await getIndexNames(model)).toContain('customer_custom_1');
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it('reuses an in-flight task for concurrent calls on the same Model', async () => {
    const schema = new Schema({ currentField: String }, { autoIndex: false });
    defineIndex(schema, {
      key: { currentField: 1 },
      options: { name: 'current_field_1' }
    });
    const model = createModel({ schema });
    const createIndexes = vi.spyOn(model, 'createIndexes');

    const [firstResult, secondResult] = await Promise.all([
      MongoIndexManager.syncModelIndexes({ model }),
      MongoIndexManager.syncModelIndexes({ model })
    ]);

    expect(firstResult).toBe(secondResult);
    expect(createIndexes).toHaveBeenCalledTimes(1);
  });

  it('keeps legacy share, current cursor, and customer indexes additive-only while excluding retired chat indexes from schema', async () => {
    const chatCollection = coreMongoCollections.find((item) => item.name === 'chats');
    expect(chatCollection).toBeDefined();
    const chatSchema = chatCollection!.schema;
    const schema = new Schema({}, { autoIndex: false });
    const [key, options] = chatSchema.indexes().find(([key]) => 'publishSource.id' in key)!;
    defineIndex(schema, { key, options });
    const [cursorLogKey, cursorLogOptions] = chatSchema
      .indexes()
      .find(
        ([key]) => JSON.stringify(key) === JSON.stringify({ appId: 1, updateTime: -1, _id: -1 })
      )!;
    defineIndex(schema, { key: cursorLogKey, options: cursorLogOptions });
    const model = createModel({ schema, prefix: 'ChatLeaseIndex' });
    await model.collection.createIndex(
      { shareId: 1, outLinkUid: 1, updateTime: -1 },
      { partialFilterExpression: { shareId: { $exists: true } } }
    );
    await model.collection.createIndex(
      { appId: 1, updateTime: -1 },
      { name: 'appId_1_updateTime_-1' }
    );
    await model.collection.createIndex(
      { chatGenerateStatus: 1, updateTime: 1 },
      {
        name: 'chatGenerateStatus_1_updateTime_1',
        partialFilterExpression: { chatGenerateStatus: 0 }
      }
    );
    await model.collection.createIndex({ customerField: 1 }, { name: 'customer_chat_index' });
    await model.collection.createIndex({ shareId: 1 }, { name: 'customer_share_index' });

    await MongoIndexManager.syncModelIndexes({ model, logger });
    const indexNames = await getIndexNames(model);
    expect(indexNames).toContain('appId_1_updateTime_-1__id_-1');
    expect(indexNames).toContain('appId_1_updateTime_-1');
    expect(indexNames).toContain('chatGenerateStatus_1_updateTime_1');
    expect(indexNames).toContain('shareId_1_outLinkUid_1_updateTime_-1');
    expect(indexNames).toContain(
      'publishSource.type_1_publishSource.id_1_outLinkUid_1_updateTime_-1'
    );
    expect(indexNames).toContain('customer_chat_index');
    expect(indexNames).toContain('customer_share_index');
    expect(chatSchema.path('shareId')).toBeDefined();
    expect(chatSchema.indexes().some(([key]) => 'shareId' in key)).toBe(false);
    expect(chatSchema.path('chatGenerateStatus')).toBeUndefined();
    expect(chatSchema.indexes().some(([key]) => 'chatGenerateStatus' in key)).toBe(false);
    expect(
      chatSchema
        .indexes()
        .some(([key]) => JSON.stringify(key) === JSON.stringify({ appId: 1, updateTime: -1 }))
    ).toBe(false);
  });

  it('replaces model status schema declarations cleanly without deleting undeclared historical indexes on startup', async () => {
    const schema = new Schema({}, { autoIndex: false });
    defineIndex(schema, { key: { modelId: 1, requestEndedAt: -1 } });
    defineIndex(schema, {
      key: { requestEndedAt: 1 },
      options: { expireAfterSeconds: 30 * 24 * 60 * 60 }
    });
    const probeCollection = coreMongoCollections.find(
      (item) => item.name === 'model_status_probe_records'
    );
    expect(probeCollection).toBeDefined();
    const model = createModel({ schema, prefix: 'ModelStatusProbeIndex' });
    await model.collection.createIndex(
      { modelId: 1, testedAt: -1 },
      { name: 'modelId_1_testedAt_-1' }
    );
    await model.collection.createIndex(
      { testedAt: 1 },
      { name: 'testedAt_1', expireAfterSeconds: 30 * 24 * 60 * 60 }
    );

    await MongoIndexManager.syncModelIndexes({ model, logger });

    const indexes = await model.collection.indexes();
    expect(indexes.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        'modelId_1_requestEndedAt_-1',
        'requestEndedAt_1',
        'modelId_1_testedAt_-1',
        'testedAt_1',
        '_id_'
      ])
    );
  });
});

describe('dataset collection index consolidation', () => {
  it('preserves existing indexes and adds indexes for rebuild, training and deletion', async () => {
    const datasetColCollection = coreMongoCollections.find(
      (item) => item.name === 'dataset_collections'
    );
    expect(datasetColCollection).toBeDefined();
    const schema = new Schema({}, { autoIndex: false });
    datasetColCollection!.indexes.forEach(({ key, options }) => {
      defineIndex(schema, { key, options });
    });
    const model = createModel({ schema, prefix: 'CollectionConsolidatedIndex' });
    await model.collection.createIndex({
      teamId: 1,
      datasetId: 1,
      parentId: 1,
      inheritPermission: 1
    });
    await model.collection.createIndex({ teamId: 1, datasetId: 1, tags: 1 });
    await model.collection.createIndex({ teamId: 1, 'metadata.relatedImgId': 1 });
    await model.collection.createIndex({ fileId: 1 }, { name: 'customer_file_lookup' });

    await MongoIndexManager.syncModelIndexes({ model, logger });
    const indexes = await model.collection.indexes();
    const names = new Set(indexes.map(({ name }) => name));
    // 除集合声明外，保留 Mongo 主键、3 条旧索引和 1 条客户索引。
    expect(names.size).toBe(datasetColCollection!.indexes.length + 1 + 3 + 1);
    const rebuildIndex = indexes.find(({ name }) => name === 'fg_dataset_col_rebuild_page');
    expect(Object.entries(rebuildIndex?.key ?? {})).toEqual([
      ['teamId', 1],
      ['datasetId', 1],
      ['deleteTime', 1],
      ['_id', 1]
    ]);
    expect(indexes).toContainEqual(
      expect.objectContaining({
        name: 'fg_dataset_col_pending_delete',
        key: { teamId: 1, datasetId: 1, deleteTime: 1 },
        partialFilterExpression: { deleteTime: { $type: 'date' } }
      })
    );
    expect(indexes).toContainEqual(
      expect.objectContaining({
        name: 'fg_dataset_collection_training_pause',
        key: { 'training.status': 1, 'training.pausedAt': 1, _id: 1 },
        partialFilterExpression: { 'training.status': { $exists: true } }
      })
    );
    expect(names).toContain('teamId_1_fileId_1');
    expect(names).toContain('fg_dataset_col_parent_name_sort');
    expect(names).not.toContain('teamId_1_datasetId_1_tags.tagId_1');
    expect(names).toContain('teamId_1_datasetId_1_tags.tagId_1_tags.value_1');
    expect(names).toContain('teamId_1_datasetId_1_type_1_parentId_1_inheritPermission_1__id_1');
    expect(names).toContain('teamId_1_datasetId_1_forbid_1__id_1');
    expect(names).toContain('customer_file_lookup');
    expect(names).toContain('teamId_1_datasetId_1_tags_1');
    expect(names).toContain('teamId_1_metadata.relatedImgId_1');
    expect(names).toContain('teamId_1_datasetId_1_parentId_1_inheritPermission_1');
  });
});

describe('dataset training TTL index migration', () => {
  it('excludes retired dataset_trainings from DAL index management', () => {
    expect(coreMongoCollections.find((item) => item.name === 'dataset_trainings')).toBeUndefined();
  });
});

describe('dataset rebuild status index migration', () => {
  it('keeps startup index sync additive-only when creating indexStatus index alongside legacy and customer indexes', async () => {
    const schema = new Schema(
      { rebuilding: Boolean, indexStatus: String, teamId: String, datasetId: String },
      { autoIndex: false }
    );
    defineIndex(schema, { key: { indexStatus: 1, teamId: 1, datasetId: 1 } });
    const datasetDataCollection = coreMongoCollections.find(
      (item) => item.name === 'dataset_datas'
    );
    expect(datasetDataCollection).toBeDefined();
    const model = createModel({ schema, prefix: 'DatasetRebuildIndex' });
    await model.collection.createIndex({ rebuilding: 1, teamId: 1, datasetId: 1 });
    await model.collection.createIndex({ rebuilding: 1 }, { name: 'customer_rebuild_status' });
    await MongoIndexManager.syncModelIndexes({ model, logger });
    const names = await getIndexNames(model);
    expect(names.has('rebuilding_1_teamId_1_datasetId_1')).toBe(true);
    expect(names.has('indexStatus_1_teamId_1_datasetId_1')).toBe(true);
    expect(names.has('customer_rebuild_status')).toBe(true);
  });
});

describe('sandbox quota index migration', () => {
  it('syncs all current v3 sandbox indexes safely without dropping undeclared legacy or customer indexes', async () => {
    const sandboxCollection = coreMongoCollections.find(
      (item) => item.name === 'agent_sandbox_instances_v3'
    );
    expect(sandboxCollection).toBeDefined();
    const schema = new Schema({}, { autoIndex: false });
    sandboxCollection!.schema.indexes().forEach(([key, options]) => {
      defineIndex(schema, { key, options });
    });
    const model = createModel({ schema, prefix: 'SandboxQuotaIndex' });
    await model.collection.createIndex({ sourceType: 1, status: 1, provider: 1 });
    await model.collection.createIndex({ sourceType: 1 }, { name: 'customer_sandbox_source' });

    await MongoIndexManager.syncModelIndexes({ model, logger });

    const names = await getIndexNames(model);
    expect(names).toContain('sourceType_1_status_1_provider_1');
    expect(names).toContain('provider_1_sandboxId_1');
    expect(names).toContain('teamId_1_status_1');
    expect(names).toContain('status_1_lastActiveAt_1');
    expect(names).toContain('status_1_operation.heartbeatAt_1');
    expect(names).toContain('sourceType_1_sourceId_1_userId_1');
    expect(names).toContain('fg_sandbox_inst_claim_name');
    expect(names).toContain('customer_sandbox_source');
  });
});

describe('Step 0 Mongo index safety fixes', () => {
  it('parses MONGO_DEPRECATE_INDEX env flag for migration-phase index cleanup', () => {
    const prev = process.env.MONGO_DEPRECATE_INDEX;
    try {
      delete process.env.MONGO_DEPRECATE_INDEX;
      expect(isMongoDeprecateIndexEnabled()).toBe(true);
      process.env.MONGO_DEPRECATE_INDEX = 'false';
      expect(isMongoDeprecateIndexEnabled()).toBe(false);
      process.env.MONGO_DEPRECATE_INDEX = '0';
      expect(isMongoDeprecateIndexEnabled()).toBe(false);
      process.env.MONGO_DEPRECATE_INDEX = 'true';
      expect(isMongoDeprecateIndexEnabled()).toBe(true);
    } finally {
      if (prev === undefined) {
        delete process.env.MONGO_DEPRECATE_INDEX;
      } else {
        process.env.MONGO_DEPRECATE_INDEX = prev;
      }
    }
  });

  it('opens an isolated DDL connection with autoIndex disabled and socketTimeoutMS=0 and closes it after execution', async () => {
    const uri = process.env.MONGODB_URI;
    expect(uri).toBeTruthy();

    let capturedAutoIndex: unknown;
    let capturedReadyStateInside: number | undefined;
    let capturedDdlDb: { connection: { readyState: number } } | undefined;

    await withMongoDdlConnection({
      url: uri!,
      execute: async (ddlDb) => {
        capturedAutoIndex = ddlDb.get('autoIndex');
        capturedReadyStateInside = ddlDb.connection.readyState;
        capturedDdlDb = ddlDb;
      }
    });

    expect(capturedAutoIndex).toBe(false);
    expect(capturedReadyStateInside).toBe(1);
    expect(capturedDdlDb?.connection.readyState).toBe(0);
  });
});
