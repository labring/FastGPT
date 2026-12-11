import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authCollectionInChat } from '@/service/support/permission/auth/chat';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

const chatItemRepoOverrides = vi.hoisted((): Partial<ChatItemRepository> => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'ChatItemRepository',
    overrides: chatItemRepoOverrides
  });
});

describe('authCollectionInChat', () => {
  const areCollectionsCitedMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    areCollectionsCitedMock.mockResolvedValue(false);
    chatItemRepoOverrides.areCollectionsCitedInLatestAiItems = areCollectionsCitedMock;
  });

  afterEach(() => {
    resetDalRepoOverrides(chatItemRepoOverrides);
  });

  it('should authorize when repository confirms all collection ids are cited', async () => {
    areCollectionsCitedMock.mockResolvedValue(true);

    const result = await authCollectionInChat({
      collectionIds: ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012'],
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439010',
      chatId: 'chat1'
    });

    expect(result).toBeUndefined();
  });

  it('should reject when repository does not confirm all collection ids', async () => {
    areCollectionsCitedMock.mockResolvedValue(false);

    await expect(
      authCollectionInChat({
        collectionIds: ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012'],
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439010',
        chatId: 'chat1'
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetFile);
  });

  it('should reject when repository returns false for a single collection', async () => {
    areCollectionsCitedMock.mockResolvedValue(false);

    await expect(
      authCollectionInChat({
        collectionIds: ['507f1f77bcf86cd799439011'],
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439010',
        chatId: 'chat1'
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetFile);
  });

  it('should pass stringified sourceId and collectionIds to the repository', async () => {
    areCollectionsCitedMock.mockResolvedValue(true);
    const appId = '507f1f77bcf86cd799439010';
    const collectionIds = ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012'];

    await authCollectionInChat({
      collectionIds,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1'
    });

    expect(areCollectionsCitedMock).toHaveBeenCalledExactlyOnceWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: 'chat1',
      collectionIds
    });
  });
});
