import { describe, expect, it } from 'vitest';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';

const chatCollection = coreMongoCollections.find((item) => item.name === 'chats');
if (!chatCollection) {
  throw new Error('chats collection definition not found in coreMongoCollections');
}
const chatSchema = chatCollection.schema;

const hasIndex = (
  indexes: ReturnType<typeof chatSchema.indexes>,
  keys: Record<string, 1 | -1>,
  options?: Record<string, unknown>
) =>
  indexes.some(([indexKeys, indexOptions]) => {
    return (
      JSON.stringify(indexKeys) === JSON.stringify(keys) &&
      (!options ||
        Object.entries(options).every(
          ([key, value]) =>
            Boolean(indexOptions) &&
            Object.getOwnPropertyDescriptor(indexOptions, key)?.value === value
        ))
    );
  });

const findIndex = (indexes: ReturnType<typeof chatSchema.indexes>, keys: Record<string, 1 | -1>) =>
  indexes.find(([indexKeys]) => JSON.stringify(indexKeys) === JSON.stringify(keys));

describe('chat schema indexes', () => {
  it('requires sourceType for new chat writes without silently defaulting to app', () => {
    const sourceTypePath = chatSchema.path('sourceType');

    expect(sourceTypePath?.options.required).toBe(true);
    expect(sourceTypePath?.options.default).toBeUndefined();
  });

  it('declares source-aware unique chat identity index', () => {
    const indexes = chatSchema.indexes();
    const sourceAwareIndex = findIndex(indexes, { sourceType: 1, appId: 1, chatId: 1 });

    expect(sourceAwareIndex?.[1]?.unique).toBe(true);
  });

  it('declares cursor search and retention indexes while excluding redundant prefix indexes', () => {
    expect(hasIndex(chatSchema.indexes(), { appId: 1, updateTime: -1, _id: -1 })).toBe(true);
    expect(hasIndex(chatSchema.indexes(), { appId: 1, updateTime: -1 })).toBe(false);
    expect(hasIndex(chatSchema.indexes(), { teamId: 1, updateTime: -1, _id: -1 })).toBe(true);
    expect(hasIndex(chatSchema.indexes(), { teamId: 1, updateTime: -1 })).toBe(false);
  });

  it('keeps deprecated share field while excluding retired chat indexes from schema declarations', () => {
    expect(chatSchema.path('shareId')).toBeDefined();
    expect(hasIndex(chatSchema.indexes(), { shareId: 1, outLinkUid: 1, updateTime: -1 })).toBe(
      false
    );
    expect(hasIndex(chatSchema.indexes(), { chatGenerateStatus: 1, updateTime: 1 })).toBe(false);
  });
});
