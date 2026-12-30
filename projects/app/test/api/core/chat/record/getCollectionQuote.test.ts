import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import type { DatasetDataRepository } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { GetCollectionQuoteResSchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const chatItemRepoOverrides = vi.hoisted((): Partial<ChatItemRepository> => ({}));
const datasetDataRepoOverrides = vi.hoisted((): Partial<DatasetDataRepository> => ({}));

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  authCollectionInChat: vi.fn(),
  getCollectionWithDataset: vi.fn(),
  findChatItem: vi.fn(),
  findQuoteCenterById: vi.fn(),
  listInitialQuotes: vi.fn(),
  listAdjacentQuotes: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withChatItemMock = createDalRepoContainerMock({
    actual,
    tokenName: 'ChatItemRepository',
    overrides: chatItemRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withChatItemMock,
    tokenName: 'DatasetDataRepository',
    overrides: datasetDataRepoOverrides
  });
});

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));

vi.mock('@/service/support/permission/auth/chat', () => ({
  authCollectionInChat: mocks.authCollectionInChat
}));

vi.mock('@fastgpt/service/core/dataset/controller', () => ({
  getCollectionWithDataset: mocks.getCollectionWithDataset
}));

import handler from '@/pages/api/core/chat/record/getCollectionQuote';

const appId = '68ad85a7463006c963799a05';
const chatId = 'chat_quote_auth_regression';
const chatItemDataId = 'quote_ai_response';
const collectionId = '68ad85a7463006c963799a06';
const teamId = '68ad85a7463006c963799a07';
const datasetId = '68ad85a7463006c963799a08';
const initialId = '68ad85a7463006c963799a09';
const chatTime = new Date('2026-06-06T10:14:40.000Z');

const callHandler = (pageSize = 5) => {
  const { req, res } = createNextHttpContext({
    method: 'POST',
    url: '/api/core/chat/record/getCollectionQuote',
    body: {
      appId,
      chatId,
      chatItemDataId,
      collectionId,
      initialId,
      anchor: 0,
      pageSize
    }
  });
  return handler(req, res);
};

const createDatasetData = ({
  id,
  q,
  dataTeamId = teamId,
  dataDatasetId = datasetId,
  dataCollectionId = collectionId,
  chunkIndex = 0
}: {
  id: string;
  q: string;
  dataTeamId?: string;
  dataDatasetId?: string;
  dataCollectionId?: string;
  chunkIndex?: number;
}) => ({
  _id: id,
  teamId: dataTeamId,
  datasetId: dataDatasetId,
  collectionId: dataCollectionId,
  q,
  a: '',
  history: [],
  updateTime: new Date('2026-06-06T10:00:00.000Z'),
  chunkIndex
});

describe('getCollectionQuote handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: 'app',
      sourceId: appId,
      chat: { _id: chatId },
      showFullText: true
    });
    mocks.authCollectionInChat.mockResolvedValue(undefined);
    mocks.getCollectionWithDataset.mockResolvedValue({
      _id: collectionId,
      teamId,
      datasetId
    });
    mocks.findChatItem.mockResolvedValue({ time: chatTime });
    chatItemRepoOverrides.findTimeByDataId = mocks.findChatItem;
    mocks.findQuoteCenterById.mockResolvedValue(null);
    mocks.listInitialQuotes.mockResolvedValue([]);
    mocks.listAdjacentQuotes.mockResolvedValue([]);
    datasetDataRepoOverrides.findQuoteCenterById = mocks.findQuoteCenterById;
    datasetDataRepoOverrides.listInitialQuotes = mocks.listInitialQuotes;
    datasetDataRepoOverrides.listAdjacentQuotes = mocks.listAdjacentQuotes;
  });

  afterEach(() => {
    resetDalRepoOverrides(chatItemRepoOverrides);
    resetDalRepoOverrides(datasetDataRepoOverrides);
  });

  it('keeps native collection pages capped at 30 independently of external chunk batches', async () => {
    await expect(callHandler(31)).rejects.toBeDefined();
    expect(mocks.authChatTargetCrud).not.toHaveBeenCalled();

    await callHandler(30);
    expect(mocks.listInitialQuotes).toHaveBeenCalledWith(expect.objectContaining({ limit: 30 }));
  });

  it('binds initialId center-node lookup to the authorized team, dataset and collection', async () => {
    mocks.findQuoteCenterById.mockResolvedValue(
      createDatasetData({
        id: initialId,
        q: 'authorized quote text'
      })
    );

    await expect(callHandler()).resolves.toMatchObject({
      list: [expect.objectContaining({ q: 'authorized quote text' })],
      hasMorePrev: false,
      hasMoreNext: false
    });

    expect(mocks.authCollectionInChat).toHaveBeenCalledWith({
      sourceType: 'app',
      sourceId: appId,
      chatId,
      collectionIds: [collectionId]
    });
    expect(mocks.authChatTargetCrud).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceType: 'app',
        sourceId: appId,
        chatId
      })
    );
    expect(mocks.findQuoteCenterById).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId,
        datasetId,
        collectionId,
        id: initialId,
        beforeChatTime: chatTime
      })
    );
  });

  it('does not return a foreign initialId when it is outside the authorized baseMatch', async () => {
    const authorizedFallback = createDatasetData({
      id: '68ad85a7463006c963799a10',
      q: 'tenant B authorized quote'
    });
    mocks.listInitialQuotes.mockResolvedValue([authorizedFallback]);

    const result = GetCollectionQuoteResSchema.parse(await callHandler());

    expect(result.list.map((item) => item.q)).toEqual(['tenant B authorized quote']);
    expect(result.list.map((item) => item.q)).not.toContain('tenant A secret quote');
    expect(mocks.findQuoteCenterById).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId,
        datasetId,
        collectionId,
        id: initialId,
        beforeChatTime: chatTime
      })
    );
    expect(mocks.listInitialQuotes).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId,
        datasetId,
        collectionId,
        beforeChatTime: chatTime
      })
    );
  });

  it('rejects invalid initialId instead of falling back to listInitialQuotes', async () => {
    const invoke = (body: Record<string, unknown>) => {
      const { req, res } = createNextHttpContext({
        method: 'POST',
        url: '/api/core/chat/record/getCollectionQuote',
        body
      });
      return handler(req, res);
    };

    await expect(
      invoke({
        appId,
        chatId,
        chatItemDataId,
        collectionId,
        initialId: 'not-an-object-id',
        anchor: 0,
        pageSize: 5
      })
    ).rejects.toThrow('Invalid initialId');

    expect(mocks.findQuoteCenterById).not.toHaveBeenCalled();
    expect(mocks.listInitialQuotes).not.toHaveBeenCalled();
  });

  it('rejects invalid prevId and nextId cursors instead of returning an empty page', async () => {
    const invoke = (body: Record<string, unknown>) => {
      const { req, res } = createNextHttpContext({
        method: 'POST',
        url: '/api/core/chat/record/getCollectionQuote',
        body
      });
      return handler(req, res);
    };

    await expect(
      invoke({
        appId,
        chatId,
        chatItemDataId,
        collectionId,
        prevId: 'invalid-prev-id',
        anchor: 2,
        pageSize: 5
      })
    ).rejects.toThrow('Invalid cursorId');

    await expect(
      invoke({
        appId,
        chatId,
        chatItemDataId,
        collectionId,
        nextId: 'invalid-next-id',
        anchor: 2,
        pageSize: 5
      })
    ).rejects.toThrow('Invalid cursorId');

    expect(mocks.listAdjacentQuotes).not.toHaveBeenCalled();
  });

  it('calls listAdjacentQuotes when prevId or nextId is a valid 24-hex id', async () => {
    const invoke = (body: Record<string, unknown>) => {
      const { req, res } = createNextHttpContext({
        method: 'POST',
        url: '/api/core/chat/record/getCollectionQuote',
        body
      });
      return handler(req, res);
    };
    const validCursorId = '68ad85a7463006c963799a11';
    mocks.listAdjacentQuotes.mockResolvedValue([
      {
        _id: '68ad85a7463006c963799a12',
        teamId,
        datasetId,
        q: 'adjacent chunk',
        a: '',
        history: [],
        updateTime: new Date('2026-06-06T10:00:00.000Z'),
        chunkIndex: 1
      }
    ]);

    const prevRes = GetCollectionQuoteResSchema.parse(
      await invoke({
        appId,
        chatId,
        chatItemDataId,
        collectionId,
        prevId: validCursorId,
        anchor: 2,
        pageSize: 5
      })
    );

    expect(prevRes.list.map((item) => item.q)).toEqual(['adjacent chunk']);
    expect(mocks.listAdjacentQuotes).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'prev',
        cursorId: validCursorId,
        cursorChunkIndex: 2,
        limit: 5
      })
    );

    const nextRes = GetCollectionQuoteResSchema.parse(
      await invoke({
        appId,
        chatId,
        chatItemDataId,
        collectionId,
        nextId: validCursorId,
        anchor: 2,
        pageSize: 5
      })
    );

    expect(nextRes.list.map((item) => item.q)).toEqual(['adjacent chunk']);
    expect(mocks.listAdjacentQuotes).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'next',
        cursorId: validCursorId,
        cursorChunkIndex: 2,
        limit: 5
      })
    );
  });

  it('rejects requests with unAuthChat when showFullText is disabled', async () => {
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceType: 'share',
      sourceId: appId,
      chat: { _id: chatId },
      showCite: true,
      showFullText: false
    });

    await expect(callHandler()).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(mocks.findQuoteCenterById).not.toHaveBeenCalled();
    expect(mocks.listInitialQuotes).not.toHaveBeenCalled();
    expect(mocks.listAdjacentQuotes).not.toHaveBeenCalled();
  });
});
