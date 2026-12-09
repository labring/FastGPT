import { expect, it, vi } from 'vitest';
import {
  DatasetTrainingErrorItemReadSchema,
  type DatasetTrainingErrorRepository
} from '@fastgpt/dal/db/repos/datasetTrainingError/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { DatasetTrainingErrorService } from '@fastgpt/service/core/dataset/training/errorQuery';

it('maps collection sources, paused i18n messages, and reports when more errors can be loaded', async () => {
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
  const item = DatasetTrainingErrorItemReadSchema.parse({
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
  const unpaidItem = DatasetTrainingErrorItemReadSchema.parse({
    _id: createEntityId(),
    teamId: scope.teamId,
    tmbId: createEntityId(),
    datasetId: scope.datasetId,
    collectionId,
    mode: TrainingModeEnum.parse,
    q: '',
    a: '',
    chunkIndex: 0,
    expireAt: new Date(0),
    lockTime: new Date('2050-01-01'),
    retryCount: 0,
    weight: 0,
    indexes: [],
    pausedStatus: 'paused_unpaid'
  });
  const capacityItem = DatasetTrainingErrorItemReadSchema.parse({
    _id: createEntityId(),
    teamId: scope.teamId,
    tmbId: createEntityId(),
    datasetId: scope.datasetId,
    collectionId,
    mode: TrainingModeEnum.parse,
    q: '',
    a: '',
    chunkIndex: 0,
    expireAt: new Date(0),
    lockTime: new Date('2050-01-01'),
    retryCount: 0,
    weight: 0,
    indexes: [],
    pausedStatus: 'paused_capacity'
  });
  const { pausedStatus: _omit1, ...expectedItem } = item;
  const { pausedStatus: _omit2, ...expectedUnpaidBase } = unpaidItem;
  const { pausedStatus: _omit3, ...expectedCapacityBase } = capacityItem;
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
        items: [item, unpaidItem, capacityItem],
        errorCount: 4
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
        items: [
          expectedItem,
          {
            ...expectedUnpaidBase,
            errorMsg: i18nT('common:code_error.team_error.ai_points_not_enough')
          },
          {
            ...expectedCapacityBase,
            errorMsg: i18nT('common:code_error.team_error.dataset_size_not_enough')
          }
        ],
        errorCount: 4,
        hasMoreItems: true
      }
    ]
  });
  expect(repo.getCollectionPage).toHaveBeenCalledExactlyOnceWith(page);
});
