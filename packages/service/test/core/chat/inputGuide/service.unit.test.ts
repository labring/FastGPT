import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  CreateChatInputGuidesWriteSchema,
  DEFAULT_CHAT_INPUT_GUIDE_QUERY_LIMIT,
  UpdateChatInputGuideWriteSchema,
  type ChatInputGuideRepository
} from '@fastgpt/dal/db/repos/chatInputGuide/repo.type';
import { ChatInputGuideService } from '@fastgpt/service/core/chat/inputGuide/service';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createMockRepo = () => {
  const countByAppId = vi.fn<ChatInputGuideRepository['countByAppId']>(async () => 0);
  const findPage = vi.fn<ChatInputGuideRepository['findPage']>(async () => ({
    list: [],
    total: 0
  }));
  const findRecentByAppId = vi.fn<ChatInputGuideRepository['findRecentByAppId']>(async () => []);
  const createManyIgnoreDuplicates = vi.fn<ChatInputGuideRepository['createManyIgnoreDuplicates']>(
    async ({ data }) => {
      CreateChatInputGuidesWriteSchema.parse(data);
      return new Set(data.textList).size;
    }
  );
  const updateTextById = vi.fn<ChatInputGuideRepository['updateTextById']>(async ({ data }) => {
    UpdateChatInputGuideWriteSchema.parse(data);
    return { matchedCount: 1, modifiedCount: 1 };
  });
  const deleteByIds = vi.fn<ChatInputGuideRepository['deleteByIds']>(async () => 0);
  const deleteByAppId = vi.fn<ChatInputGuideRepository['deleteByAppId']>(async () => 0);

  const repo: ChatInputGuideRepository = {
    countByAppId,
    findPage,
    findRecentByAppId,
    createManyIgnoreDuplicates,
    updateTextById,
    deleteByIds,
    deleteByAppId
  };

  return {
    repo,
    countByAppId,
    findPage,
    findRecentByAppId,
    createManyIgnoreDuplicates,
    updateTextById,
    deleteByIds,
    deleteByAppId
  };
};

describe('ChatInputGuideService (DI unit tests)', () => {
  it('forwards countTotal with optional tx and useReadReplica', async () => {
    const mocks = createMockRepo();
    const service = new ChatInputGuideService({ repo: mocks.repo });
    const appId = createEntityId();
    const fakeTx = createTestDbSession();
    mocks.countByAppId.mockResolvedValueOnce(12);

    await expect(service.countTotal({ appId, tx: fakeTx, useReadReplica: true })).resolves.toBe(12);
    expect(mocks.countByAppId).toHaveBeenCalledExactlyOnceWith({
      appId,
      tx: fakeTx,
      useReadReplica: true
    });
  });

  it('forwards paginated list queries with searchKey, offset, limit, tx, and useReadReplica', async () => {
    const mocks = createMockRepo();
    const service = new ChatInputGuideService({ repo: mocks.repo });
    const appId = createEntityId();
    const guideId = createEntityId();
    const fakeTx = createTestDbSession();
    const expected = {
      list: [{ _id: guideId, appId, text: '如何使用工作流？' }],
      total: 1
    };
    mocks.findPage.mockResolvedValueOnce(expected);

    const res = await service.list({
      appId,
      searchKey: '工作流',
      offset: 20,
      limit: 10,
      tx: fakeTx,
      useReadReplica: true
    });

    expect(res).toEqual(expected);
    expect(mocks.findPage).toHaveBeenCalledExactlyOnceWith({
      appId,
      searchKey: '工作流',
      offset: 20,
      limit: 10,
      tx: fakeTx,
      useReadReplica: true
    });
  });

  it('queries recent texts with default limit 6 and filters empty and exact-matching texts', async () => {
    const mocks = createMockRepo();
    const service = new ChatInputGuideService({ repo: mocks.repo });
    const appId = createEntityId();
    const fakeTx = createTestDbSession();

    mocks.findRecentByAppId.mockResolvedValueOnce([
      { _id: createEntityId(), appId, text: 'A+B' },
      { _id: createEntityId(), appId, text: '' },
      { _id: createEntityId(), appId, text: 'A+B 使用方式' },
      { _id: createEntityId(), appId, text: 'a+b 小写变体' }
    ]);

    const texts = await service.queryTexts({
      appId,
      searchKey: 'A+B',
      tx: fakeTx,
      useReadReplica: true
    });

    expect(texts).toEqual(['A+B 使用方式', 'a+b 小写变体']);
    expect(mocks.findRecentByAppId).toHaveBeenCalledExactlyOnceWith({
      appId,
      searchKey: 'A+B',
      limit: DEFAULT_CHAT_INPUT_GUIDE_QUERY_LIMIT,
      tx: fakeTx,
      useReadReplica: true
    });
  });

  it('forwards createMany with copy of textList and returns actual inserted length', async () => {
    const mocks = createMockRepo();
    const service = new ChatInputGuideService({ repo: mocks.repo });
    const appId = createEntityId();
    const fakeTx = createTestDbSession();
    mocks.createManyIgnoreDuplicates.mockResolvedValueOnce(2);

    const inserted = await service.createMany({
      appId,
      textList: ['first', 'first', 'second'],
      tx: fakeTx
    });

    expect(inserted).toBe(2);
    expect(mocks.createManyIgnoreDuplicates).toHaveBeenCalledExactlyOnceWith({
      data: {
        appId,
        textList: ['first', 'first', 'second']
      },
      tx: fakeTx
    });
  });

  it('forwards updateText and propagates DbUniqueConflictError', async () => {
    const mocks = createMockRepo();
    const service = new ChatInputGuideService({ repo: mocks.repo });
    const id = createEntityId();
    const appId = createEntityId();
    const fakeTx = createTestDbSession();

    await expect(
      service.updateText({ id, appId, text: 'updated guide', tx: fakeTx })
    ).resolves.toEqual({ matchedCount: 1, modifiedCount: 1 });
    expect(mocks.updateTextById).toHaveBeenCalledExactlyOnceWith({
      id,
      appId,
      data: { text: 'updated guide' },
      tx: fakeTx
    });

    mocks.updateTextById.mockRejectedValueOnce(
      new DbUniqueConflictError({ table: 'chat_input_guides' })
    );
    await expect(
      service.updateText({ id, appId, text: 'duplicate guide', tx: fakeTx })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);
  });

  it('forwards deleteByIds and deleteByAppId with optional tx', async () => {
    const mocks = createMockRepo();
    const service = new ChatInputGuideService({ repo: mocks.repo });
    const appId = createEntityId();
    const id1 = createEntityId();
    const id2 = createEntityId();
    const fakeTx = createTestDbSession();

    mocks.deleteByIds.mockResolvedValueOnce(2);
    mocks.deleteByAppId.mockResolvedValueOnce(5);

    await expect(service.deleteByIds({ appId, ids: [id1, id2], tx: fakeTx })).resolves.toBe(2);
    expect(mocks.deleteByIds).toHaveBeenCalledExactlyOnceWith({
      appId,
      ids: [id1, id2],
      tx: fakeTx
    });

    await expect(service.deleteByAppId({ appId, tx: fakeTx })).resolves.toBe(5);
    expect(mocks.deleteByAppId).toHaveBeenCalledExactlyOnceWith({
      appId,
      tx: fakeTx
    });
  });
});
