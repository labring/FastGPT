import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { Mongoose } from 'mongoose';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { configureDalRuntime } from '../../../../common/db/dalRuntime';
import { connectionMongo } from '../../../../common/mongo';
import { MongoSystemConfigs } from '../../../../common/system/config/schema';
import {
  batchUpdateDomainConfigs,
  getSystemInstanceConfigSnapshot
} from '../../../../common/system/systemInstanceConfig/controller';
import { SystemConfigsTypeEnum } from '@fastgpt/global/common/system/config/constants';

const systemInstanceConfigCollection = coreMongoCollections.find(
  (collection) => collection.name === 'system_instance_configs'
);
if (!systemInstanceConfigCollection) {
  throw new Error('system_instance_configs collection missing from coreMongoCollections');
}

describe('system configuration database consistency', () => {
  let connection: ReturnType<typeof connectionMongo.createConnection>;

  beforeAll(async () => {
    // 使用同一个隔离测试库，以真实的连接级副本偏好验证模型可以覆盖它。
    connection = await connectionMongo
      .createConnection(inject('MONGODB_URI'), {
        readPreference: 'secondaryPreferred',
        autoCreate: false,
        autoIndex: false
      })
      .asPromise();
  });

  afterAll(async () => {
    await connection?.close();
  });

  it.each([
    {
      name: 'legacy system settings',
      modelName: MongoSystemConfigs.modelName,
      schema: MongoSystemConfigs.schema,
      collectionName: MongoSystemConfigs.collection.name,
      document: { type: SystemConfigsTypeEnum.fastgpt, value: { feConfigs: {} } }
    },
    {
      name: 'instance settings',
      modelName: systemInstanceConfigCollection.name,
      schema: systemInstanceConfigCollection.schema,
      collectionName: systemInstanceConfigCollection.name,
      document: { domain: 'site', overrides: { name: 'Primary config' } }
    }
  ])(
    'reads $name from primary and acknowledges writes with majority',
    async ({ modelName, schema, collectionName, document }) => {
      expect(connection.getClient().readPreference.mode).toBe('secondaryPreferred');
      const model = connection.model(modelName, schema, collectionName);
      const find = vi.spyOn(model.collection, 'find');
      const findOne = vi.spyOn(model.collection, 'findOne');
      const aggregate = vi.spyOn(model.collection, 'aggregate');
      const insertOne = vi.spyOn(model.collection, 'insertOne');

      try {
        await model.create(document);
        expect(insertOne.mock.calls[0]?.[1]?.writeConcern).toMatchObject({ w: 'majority' });
        expect(await model.find({}).lean()).toHaveLength(1);
        expect(await model.findOne({}).lean()).not.toBeNull();
        expect(await model.aggregate([{ $match: {} }])).toHaveLength(1);

        for (const read of [find, findOne, aggregate]) {
          const preference = read.mock.calls[0]?.[1]?.readPreference;
          expect(typeof preference === 'string' ? preference : preference?.mode).toBe('primary');
        }
      } finally {
        find.mockRestore();
        findOne.mockRestore();
        aggregate.mockRestore();
        insertOne.mockRestore();
      }
    }
  );

  it('commits batchUpdateDomainConfigs with majority writeConcern and reads snapshot with snapshot readConcern on a w:1 connection', async () => {
    const w1Mongoose = new Mongoose();
    w1Mongoose.set('strictQuery', 'throw');
    w1Mongoose.set('autoIndex', false);
    await w1Mongoose.connect(inject('MONGODB_URI'), {
      dbName: connectionMongo.connection.name,
      writeConcern: { w: 1 },
      monitorCommands: true,
      autoCreate: false,
      autoIndex: false
    });
    const startedCommands: Array<{ commandName: string; command: Record<string, unknown> }> = [];
    const listener = (event: { commandName: string; command: Record<string, unknown> }) => {
      startedCommands.push({ commandName: event.commandName, command: event.command });
    };
    const nativeClient = w1Mongoose.connection.getClient();
    nativeClient.on('commandStarted', listener);

    try {
      await closeDbRuntime();
      const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => w1Mongoose });
      configureDbRuntime({
        dialect: 'mongo',
        mainWriteUrl: inject('MONGODB_URI'),
        ...mongoDeps
      });

      await batchUpdateDomainConfigs({
        items: [{ domain: 'site', expectedRevision: 0, overrides: { name: 'Majority Site' } }],
        actor: { actor: 'admin', userId: 'u-consistency' }
      });

      const commitCmd = startedCommands.find((entry) => entry.commandName === 'commitTransaction');
      expect(commitCmd?.command.writeConcern).toMatchObject({ w: 'majority' });

      startedCommands.length = 0;
      const { snapshot } = await getSystemInstanceConfigSnapshot();
      expect(snapshot.site.name).toBe('Majority Site');

      const snapshotFindCmd = startedCommands.find(
        (entry) => entry.commandName === 'find' && entry.command.find === 'system_instance_configs'
      );
      expect(snapshotFindCmd?.command.readConcern).toMatchObject({ level: 'snapshot' });
    } finally {
      nativeClient.off('commandStarted', listener);
      await closeDbRuntime();
      await w1Mongoose.disconnect();
      configureDalRuntime({
        dialect: 'mongo',
        mainWriteUrl: inject('MONGODB_URI'),
        logWriteUrl: process.env.MONGODB_LOG_URI
      });
    }
  });
});
