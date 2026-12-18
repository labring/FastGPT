import { Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import type { MongoCollectionDefinition } from '@fastgpt/dal/db/mongo/collection';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import {
  createMongoTestHarness,
  captureAndExplainMongoQuery,
  type MongoTestHarness
} from '@fastgpt/dal/testing';
import { chatItemMongoCollection } from '../../../../db/repos/chatItem/mongo/schema';
import { chatItemResponseMongoCollection } from '../../../../db/repos/chatItemResponse/mongo/schema';
import { chatSubagentItemMongoCollection } from '../../../../db/repos/chatSubagentItem/mongo/schema';
import { chatCheckpointMongoCollection } from '../../../../db/repos/chatCheckpoint/mongo/schema';

describe('chat cleanup pages', () => {
  let db: MongoTestHarness;
  beforeAll(async () => {
    db = await createMongoTestHarness({
      collections: [
        chatItemMongoCollection,
        chatItemResponseMongoCollection,
        chatSubagentItemMongoCollection,
        chatCheckpointMongoCollection
      ]
    });
  });
  afterAll(async () => db.close());

  const sourceType = ChatSourceTypeEnum.app;
  const sourceId = new Types.ObjectId();
  const params = { sourceType, sourceId: sourceId.toHexString(), limit: 2 };
  function checkPages<T>({
    collection,
    remove,
    sourceField = 'appId',
    typeField = 'sourceType',
    chatField = 'chatId'
  }: {
    collection: MongoCollectionDefinition<T>;
    remove: (args: typeof params & { chatIds?: string[] }) => Promise<number>;
    sourceField?: string;
    typeField?: string;
    chatField?: string;
  }) {
    it(`${collection.name} uses an indexed bounded page and preserves unrelated rows`, async () => {
      const model = db.getModel(collection);
      const whole = collection.name === chatCheckpointMongoCollection.name;
      const row = { [sourceField]: sourceId, [typeField]: sourceType };
      const only = whole ? params : { ...params, chatIds: ['a', 'b', 'c'] };
      for (const chatId of ['a', 'b', 'c', 'other', 'sibling']) {
        await db.insertRawRow({
          collection: collection.name,
          doc: {
            ...row,
            [chatField]: chatId,
            [typeField]: chatId === 'sibling' ? ChatSourceTypeEnum.skillEdit : sourceType,
            [sourceField]: whole && chatId === 'other' ? new Types.ObjectId() : sourceId,
            ...(collection.name === chatItemMongoCollection.name ? { deleteTime: new Date() } : {}),
            ...(collection.name === chatSubagentItemMongoCollection.name
              ? { subSessionId: new Types.ObjectId(), runSeq: 1 }
              : {})
          }
        });
      }
      expect(await remove({ ...params, sourceId: 'bad' })).toBe(0);
      if (!whole) expect(await remove({ ...params, chatIds: [] })).toBe(0);
      const plan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          expect(await remove(only)).toBe(2);
        }
      });
      expect(plan.explain.hasCollscan).toBe(false);
      expect(plan.explain.hasSort).toBe(false);
      expect(await remove(only)).toBe(1);
      expect(await remove(only)).toBe(0);
      expect(await model.collection.distinct(chatField)).toEqual(['other', 'sibling']);
    });
  }
  checkPages({
    collection: chatItemMongoCollection,
    remove: (args) => injectRepo(ChatItemRepoToken).deleteBySource(args)
  });
  checkPages({
    collection: chatItemResponseMongoCollection,
    remove: (args) => injectRepo(ChatItemResponseRepoToken).deleteBySource(args)
  });
  checkPages({
    collection: chatSubagentItemMongoCollection,
    remove: (args) => injectRepo(ChatSubagentItemRepoToken).deleteBySource(args),
    sourceField: 'rootSourceId',
    typeField: 'rootSourceType',
    chatField: 'rootChatId'
  });
  checkPages({
    collection: chatCheckpointMongoCollection,
    remove: (args) => injectRepo(ChatCheckpointRepoToken).deleteBySource(args),
    sourceField: 'sourceId'
  });

  it('reselects when a competing delete removed the entire first page', async () => {
    const model = db.getModel(chatItemResponseMongoCollection);
    const appId = new Types.ObjectId();
    for (const chatId of ['a', 'b', 'c'])
      await db.insertRawRow({
        collection: chatItemResponseMongoCollection.name,
        doc: { sourceType, appId, chatId }
      });
    const original = model.collection.deleteMany.bind(model.collection);
    const race = vi
      .spyOn(model.collection, 'deleteMany')
      .mockImplementationOnce(async (filter, options) => {
        await original(filter, options);
        return original(filter, options);
      });
    try {
      expect(
        await injectRepo(ChatItemResponseRepoToken).deleteBySource({
          ...params,
          sourceId: appId.toHexString()
        })
      ).toBe(1);
      expect(await model.collection.countDocuments({ appId })).toBe(0);
    } finally {
      race.mockRestore();
    }
  });
});
