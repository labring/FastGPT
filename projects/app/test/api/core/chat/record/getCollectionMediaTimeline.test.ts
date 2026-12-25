import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { MAX_DATASET_MEDIA_TIMELINE_SEGMENTS } from '@fastgpt/global/openapi/core/dataset/data/api';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  authCollectionInChat: vi.fn(),
  getCollectionWithDataset: vi.fn(),
  findTimeByDataId: vi.fn(),
  listCollectionMediaTimeline: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (fn: unknown) => fn }));
vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));
vi.mock('@/service/support/permission/auth/chat', () => ({
  authCollectionInChat: mocks.authCollectionInChat
}));
vi.mock('@fastgpt/service/core/dataset/controller', () => ({
  getCollectionWithDataset: mocks.getCollectionWithDataset
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: (token: { name?: string }) =>
      token?.name === 'ChatItemRepository'
        ? { findTimeByDataId: mocks.findTimeByDataId }
        : { listCollectionMediaTimeline: mocks.listCollectionMediaTimeline }
  };
});

import handler from '@/pages/api/core/chat/record/getCollectionMediaTimeline';

const APP_ID = '68ad85a7463006c963799a01';
const COLLECTION_ID = '68ad85a7463006c963799a06';
const DATASET_ID = '68ad85a7463006c963799a07';
const TEAM_ID = '68ad85a7463006c963799a08';
const CHAT_TIME = new Date('2026-06-10T10:00:00.000Z');

const invoke = (overrides: Record<string, unknown> = {}) => {
  const { req, res } = createNextHttpContext({
    body: {
      appId: APP_ID,
      chatId: 'chat-1',
      chatItemDataId: 'item-1',
      collectionId: COLLECTION_ID,
      ...overrides
    }
  });
  return handler(req, res);
};

describe('POST /api/core/chat/record/getCollectionMediaTimeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authChatTargetCrud.mockResolvedValue({
      sourceId: APP_ID,
      showFullText: true,
      chat: { chatId: 'chat-1' }
    });
    mocks.authCollectionInChat.mockResolvedValue(undefined);
    mocks.getCollectionWithDataset.mockResolvedValue({
      _id: COLLECTION_ID,
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      type: DatasetCollectionTypeEnum.video
    });
    mocks.findTimeByDataId.mockResolvedValue({ time: CHAT_TIME });
  });

  it('rejects requests when showFullText is false (two-tier share permission guard)', async () => {
    mocks.authChatTargetCrud.mockResolvedValueOnce({
      sourceId: APP_ID,
      showFullText: false,
      chat: { chatId: 'chat-1' }
    });

    await expect(invoke()).rejects.toBe(ChatErrEnum.unAuthChat);
    expect(mocks.listCollectionMediaTimeline).not.toHaveBeenCalled();
  });

  it('returns projected timeline bounded by chatTime when showFullText is true', async () => {
    mocks.listCollectionMediaTimeline.mockResolvedValueOnce({
      list: [
        {
          _id: '68ad85a7463006c963799c01',
          chunkIndex: 0,
          metadata: { startSeconds: 0, endSeconds: 45, title: '概览' }
        }
      ],
      total: 1,
      truncated: false
    });

    const result = await invoke();

    expect(mocks.listCollectionMediaTimeline).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      collectionId: COLLECTION_ID,
      beforeChatTime: CHAT_TIME,
      limit: MAX_DATASET_MEDIA_TIMELINE_SEGMENTS
    });
    expect(result).toEqual({
      list: [
        {
          _id: '68ad85a7463006c963799c01',
          chunkIndex: 0,
          metadata: { startSeconds: 0, endSeconds: 45, title: '概览' }
        }
      ],
      total: 1,
      truncated: false
    });
  });
});
