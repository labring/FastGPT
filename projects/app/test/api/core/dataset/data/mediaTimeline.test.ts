import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { MAX_DATASET_MEDIA_TIMELINE_SEGMENTS } from '@fastgpt/global/openapi/core/dataset/data/api';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authDatasetCollection: vi.fn(),
  listCollectionMediaTimeline: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (fn: unknown) => fn }));
vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetCollection: mocks.authDatasetCollection
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: () => ({
      listCollectionMediaTimeline: mocks.listCollectionMediaTimeline
    })
  };
});

import handler from '@/pages/api/core/dataset/data/mediaTimeline';

const COLLECTION_ID = '68ad85a7463006c963799a06';
const DATASET_ID = '68ad85a7463006c963799a07';
const TEAM_ID = '68ad85a7463006c963799a08';

const invoke = (collectionId = COLLECTION_ID) => {
  const { req, res } = createNextHttpContext({ body: { collectionId } });
  return handler(req, res);
};

describe('POST /api/core/dataset/data/mediaTimeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authDatasetCollection.mockResolvedValue({
      teamId: TEAM_ID,
      collection: {
        _id: COLLECTION_ID,
        datasetId: DATASET_ID,
        type: DatasetCollectionTypeEnum.video
      }
    });
  });

  it('returns projected timeline items with total/truncated in a single request and strips non-media fields', async () => {
    mocks.listCollectionMediaTimeline.mockResolvedValueOnce({
      list: [
        {
          _id: '68ad85a7463006c963799b01',
          chunkIndex: 0,
          metadata: { startSeconds: 0, endSeconds: 30, title: '开场', internalSecret: 'drop-me' }
        },
        {
          _id: '68ad85a7463006c963799b02',
          chunkIndex: 1,
          metadata: { startSeconds: 30, endSeconds: 60, title: '正文' }
        }
      ],
      total: 650,
      truncated: true
    });

    const result = await invoke();

    expect(mocks.listCollectionMediaTimeline).toHaveBeenCalledWith({
      teamId: TEAM_ID,
      datasetId: DATASET_ID,
      collectionId: COLLECTION_ID,
      limit: MAX_DATASET_MEDIA_TIMELINE_SEGMENTS
    });
    expect(result).toEqual({
      list: [
        {
          _id: '68ad85a7463006c963799b01',
          chunkIndex: 0,
          metadata: { startSeconds: 0, endSeconds: 30, title: '开场' }
        },
        {
          _id: '68ad85a7463006c963799b02',
          chunkIndex: 1,
          metadata: { startSeconds: 30, endSeconds: 60, title: '正文' }
        }
      ],
      total: 650,
      truncated: true
    });
  });

  it('short-circuits non-media collections without hitting DAL', async () => {
    mocks.authDatasetCollection.mockResolvedValueOnce({
      teamId: TEAM_ID,
      collection: {
        _id: COLLECTION_ID,
        datasetId: DATASET_ID,
        type: DatasetCollectionTypeEnum.file
      }
    });

    expect(await invoke()).toEqual({ list: [], total: 0, truncated: false });
    expect(mocks.listCollectionMediaTimeline).not.toHaveBeenCalled();
  });
});
