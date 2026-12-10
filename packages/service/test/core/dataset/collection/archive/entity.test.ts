import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  iterateArchiveItemsByParentIds: vi.fn(),
  iterateArchiveImageFilesByCollectionIds: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../../../utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withCollectionMock = createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetCollectionRepository',
    overrides: {
      iterateArchiveItemsByParentIds: mocks.iterateArchiveItemsByParentIds
    }
  });
  return createDalRepoContainerMock({
    actual: withCollectionMock,
    tokenName: 'DatasetDataRepository',
    overrides: {
      iterateArchiveImageFilesByCollectionIds: mocks.iterateArchiveImageFilesByCollectionIds
    }
  });
});

import {
  iterateArchiveCollectionsByParentIds,
  iterateArchiveImageFilesByCollectionIds
} from '@fastgpt/service/core/dataset/collection/archive/entity';

describe('iterateArchiveCollectionsByParentIds', () => {
  it('uses a bounded Mongo cursor and closes it when iteration stops early', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mocks.iterateArchiveItemsByParentIds.mockImplementation(async function* () {
      try {
        yield {
          _id: 'collection-1',
          parentId: 'folder-1',
          name: 'File',
          type: 'file',
          fileId: 'dataset/dataset-1/file-1'
        };
        yield {
          _id: 'collection-2',
          parentId: 'folder-1',
          name: 'Unread file',
          type: 'file',
          fileId: 'dataset/dataset-1/file-2'
        };
      } finally {
        await close();
      }
    });

    const iterator = iterateArchiveCollectionsByParentIds({
      teamId: 'team-1',
      datasetId: 'dataset-1',
      parentIds: ['folder-1']
    });

    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: {
        collectionId: 'collection-1',
        parentId: 'folder-1',
        name: 'File',
        type: 'file',
        fileId: 'dataset/dataset-1/file-1'
      }
    });
    await iterator.return(undefined);

    expect(mocks.iterateArchiveItemsByParentIds).toHaveBeenCalledWith({
      teamId: 'team-1',
      datasetId: 'dataset-1',
      parentIds: ['folder-1'],
      batchSize: 500
    });
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('iterateArchiveImageFilesByCollectionIds', () => {
  it('reads image keys within the dataset boundary and closes its cursor', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mocks.iterateArchiveImageFilesByCollectionIds.mockImplementation(async function* () {
      try {
        yield {
          _id: 'data-1',
          collectionId: 'collection-1',
          imageId: 'dataset/dataset-1/image-1'
        };
      } finally {
        await close();
      }
    });

    const files = [];
    for await (const file of iterateArchiveImageFilesByCollectionIds({
      teamId: 'team-1',
      datasetId: 'dataset-1',
      collectionIds: ['collection-1']
    })) {
      files.push(file);
    }

    expect(files).toEqual([
      {
        dataId: 'data-1',
        collectionId: 'collection-1',
        imageId: 'dataset/dataset-1/image-1'
      }
    ]);
    expect(mocks.iterateArchiveImageFilesByCollectionIds).toHaveBeenCalledWith({
      teamId: 'team-1',
      datasetId: 'dataset-1',
      collectionIds: ['collection-1'],
      batchSize: 500
    });
    expect(close).toHaveBeenCalledOnce();
  });

  it('returns empty and closes the cursor when dataset_datas has no matching image keys', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    mocks.iterateArchiveImageFilesByCollectionIds.mockImplementation(async function* () {
      try {
        // empty stream
      } finally {
        await close();
      }
    });

    const files = [];
    for await (const file of iterateArchiveImageFilesByCollectionIds({
      teamId: 'team-1',
      datasetId: 'dataset-1',
      collectionIds: ['collection-1']
    })) {
      files.push(file);
    }

    expect(files).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
  });
});
