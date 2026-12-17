import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { collectionTagsToTagLabel } from '@fastgpt/service/core/dataset/collection/utils';

const findNamesMock = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDatasetCollectionTagV2ContainerMock }, actual] = await Promise.all([
    import('@test/utils/datasetCollectionTagV2Fixture'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDatasetCollectionTagV2ContainerMock(actual, {
    findNamesByDatasetAndIds: findNamesMock
  });
});

describe('collectionTagsToTagLabel', () => {
  const datasetId = createEntityId();
  const tagId1 = createEntityId();
  const tagId2 = createEntityId();

  beforeEach(() => {
    findNamesMock.mockReset().mockResolvedValue([
      { _id: tagId1, tag: 'safety' },
      { _id: tagId2, tag: 'region' }
    ]);
  });

  it('forwards tx and disables read replica when inside a transaction', async () => {
    const managed = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });

    try {
      const result = await collectionTagsToTagLabel({
        datasetId,
        tags: [tagId1.toUpperCase(), { tagId: tagId2, value: 'CN' }],
        tx: managed.session,
        useReadReplica: true
      });

      expect(findNamesMock).toHaveBeenCalledWith({
        datasetId,
        ids: [tagId1.toUpperCase(), tagId2],
        tx: managed.session,
        useReadReplica: false
      });
      expect(result).toEqual(['safety', { tag: 'region', value: 'CN' }]);
    } finally {
      managed.dispose('committed');
    }
  });

  it('defaults to read replica outside transactions and honors explicit opt-out', async () => {
    await collectionTagsToTagLabel({
      datasetId,
      tags: [tagId1]
    });
    expect(findNamesMock).toHaveBeenLastCalledWith({
      datasetId,
      ids: [tagId1],
      useReadReplica: true
    });

    await collectionTagsToTagLabel({
      datasetId,
      tags: [tagId1],
      useReadReplica: false
    });
    expect(findNamesMock).toHaveBeenLastCalledWith({
      datasetId,
      ids: [tagId1],
      useReadReplica: false
    });
  });
});
