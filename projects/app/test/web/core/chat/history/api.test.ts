import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/web/common/api/request';
import { ChatGenerateStatusEnum } from '@fastgpt/global/core/chat/constants';
import { getChatHistories, getChatHistoryStatus } from '@/web/core/chat/history/api';

vi.mock('@/web/common/api/request', () => ({ POST: vi.fn(), PUT: vi.fn(), DELETE: vi.fn() }));

describe('getChatHistoryStatus', () => {
  beforeEach(() => vi.clearAllMocks());

  it('deduplicates and splits a long sidebar into bounded requests while preserving auth', async () => {
    const chatIds = Array.from({ length: 201 }, (_, index) => `chat-${index}`);
    vi.mocked(POST).mockImplementation(
      async <T>({ data }: { url: string; data?: any }) =>
        ({
          list: data.chatIds.map((chatId: string) => ({ chatId }))
        }) as T
    );
    const outLinkAuthData = { shareId: 'share-1', outLinkUid: 'visitor-1' };
    const result = await getChatHistoryStatus({
      chatIds: [...chatIds, 'chat-0'],
      outLinkAuthData
    });
    expect(POST).toHaveBeenCalledTimes(2);
    expect(POST).toHaveBeenNthCalledWith(1, {
      url: '/core/chat/history/getHistoryStatus',
      data: {
        chatIds: chatIds.slice(0, 200),
        outLinkAuthData
      }
    });
    expect(POST).toHaveBeenNthCalledWith(2, {
      url: '/core/chat/history/getHistoryStatus',
      data: {
        chatIds: ['chat-200'],
        outLinkAuthData
      }
    });
    expect(result.list.map((item) => item.chatId)).toEqual(chatIds);
  });

  it('does not query an empty list', async () => {
    await expect(getChatHistoryStatus({ appId: 'app-1', chatIds: [] })).resolves.toEqual({
      list: []
    });
    expect(POST).not.toHaveBeenCalled();
  });

  it('rejects the whole refresh when a later batch fails', async () => {
    const error = new Error('Redis unavailable');
    vi.mocked(POST)
      .mockResolvedValueOnce({ list: [{ chatId: 'chat-0' }] })
      .mockRejectedValueOnce(error);
    await expect(
      getChatHistoryStatus({
        appId: 'app-1',
        chatIds: Array.from({ length: 201 }, (_, index) => `chat-${index}`)
      })
    ).rejects.toBe(error);
  });

  it('degrades unknown numeric chatGenerateStatus to done and rejects malformed list envelopes', async () => {
    vi.mocked(POST).mockResolvedValueOnce({
      total: 3,
      list: [
        { appId: 'app-1', chatId: 'c1', title: 'A', updateTime: new Date(), chatGenerateStatus: 0 },
        {
          appId: 'app-1',
          chatId: 'c2',
          title: 'B',
          updateTime: new Date(),
          chatGenerateStatus: 99
        },
        { appId: 'app-1', chatId: 'c3', title: 'C', updateTime: new Date() }
      ]
    });
    const histories = await getChatHistories({ appId: 'app-1', offset: 0, pageSize: 20 });
    expect(histories.list.map((item) => item.chatGenerateStatus)).toEqual([
      ChatGenerateStatusEnum.generating,
      ChatGenerateStatusEnum.done,
      undefined
    ]);

    vi.mocked(POST).mockResolvedValueOnce({
      list: [{ chatId: 'c2', updateTime: new Date(), chatGenerateStatus: 2 }]
    });
    const status = await getChatHistoryStatus({ appId: 'app-1', chatIds: ['c2'] });
    expect(status.list[0]?.chatGenerateStatus).toBe(ChatGenerateStatusEnum.done);

    vi.mocked(POST).mockResolvedValueOnce(null);
    await expect(getChatHistories({ appId: 'app-1', offset: 0, pageSize: 20 })).rejects.toThrow(
      TypeError
    );
    vi.mocked(POST).mockResolvedValueOnce({ list: 'bad' });
    await expect(getChatHistoryStatus({ appId: 'app-1', chatIds: ['c2'] })).rejects.toThrow(
      TypeError
    );
  });
});
