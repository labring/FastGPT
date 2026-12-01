import { expect, it, vi } from 'vitest';
import type { DatasetTrainingErrorRepository } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { TrainingErrorItemSchema } from '@fastgpt/global/openapi/core/dataset/training/api';
import { DatasetTrainingErrorService } from '@fastgpt/service/core/dataset/training/errorQuery';

it('maps collection sources and reports when more errors can be loaded', async () => {
  const repo = {
    hasErrors: vi.fn<DatasetTrainingErrorRepository['hasErrors']>(),
    getItemPage: vi.fn<DatasetTrainingErrorRepository['getItemPage']>(),
    getCollectionPage: vi.fn<DatasetTrainingErrorRepository['getCollectionPage']>()
  };
  const service = new DatasetTrainingErrorService({ repo });
  const collectionId = createEntityId();
  const scope = {
    teamId: createEntityId(),
    datasetId: createEntityId(),
    collectionIds: [collectionId]
  };
  const page = { scope, offset: 1, limit: 1, itemLimit: 1 };
  const item = TrainingErrorItemSchema.parse({
    _id: createEntityId(),
    teamId: scope.teamId,
    tmbId: createEntityId(),
    datasetId: scope.datasetId,
    collectionId,
    mode: TrainingModeEnum.qa,
    q: 'Source text',
    a: '',
    chunkIndex: 0,
    expireAt: new Date(0),
    lockTime: new Date(0),
    retryCount: 0,
    weight: 0,
    indexes: [],
    errorMsg: 'QA failed'
  });
  const rawLink = 'https://example.com/source';
  repo.getCollectionPage.mockResolvedValue({
    total: 2,
    list: [
      {
        collection: {
          _id: collectionId,
          name: 'Source',
          type: DatasetCollectionTypeEnum.link,
          rawLink
        },
        items: [item],
        errorCount: 3
      }
    ]
  });

  await expect(service.getCollectionPage(page)).resolves.toEqual({
    total: 2,
    list: [
      {
        collection: {
          _id: collectionId,
          collectionId,
          name: 'Source',
          type: DatasetCollectionTypeEnum.link,
          sourceId: rawLink,
          sourceName: 'Source'
        },
        items: [item],
        errorCount: 3,
        hasMoreItems: true
      }
    ]
  });
  expect(repo.getCollectionPage).toHaveBeenCalledExactlyOnceWith(page);
});
