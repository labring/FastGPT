import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as dbContainer from '@fastgpt/dal/db/container';
import type { RepoToken } from '@fastgpt/dal/db/container';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { collectionTagsToTagLabel } from '@fastgpt/service/core/dataset/collection/utils';

describe('collectionTagsToTagLabel', () => {
  const datasetId = createEntityId();
  const tagId1 = createEntityId();
  const tagId2 = createEntityId();
  const findNamesMock = vi.fn();

  beforeEach(() => {
    vi.restoreAllMocks();
    findNamesMock.mockReset().mockResolvedValue([
      { _id: tagId1, tag: 'safety' },
      { _id: tagId2, tag: 'region' }
    ]);

    const origInjectRepo = dbContainer.injectRepo;
    vi.spyOn(dbContainer, 'injectRepo').mockImplementation(
      <TRepo extends object>(token: RepoToken<TRepo>): TRepo => {
        const repo = origInjectRepo(token);
        if (Object.is(token, DatasetCollectionTagV2RepoToken)) {
          return new Proxy(repo, {
            get(target, prop) {
              if (prop === 'findNamesByDatasetAndIds') {
                return findNamesMock;
              }
              return Reflect.get(target, prop, target);
            }
          });
        }
        return repo;
      }
    );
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
