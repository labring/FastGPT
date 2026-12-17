import { expect, it, vi } from 'vitest';
import { Types } from '@fastgpt/service/common/mongo';
import {
  DatasetTrainingErrorCollectionReadSchema,
  DatasetTrainingErrorItemReadSchema,
  type DatasetTrainingErrorRepository
} from '@fastgpt/dal/db/repos/datasetTrainingError/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  GetDatasetTrainingErrorResponseSchema,
  GetTrainingErrorResponseSchema
} from '@fastgpt/global/openapi/core/dataset/training/api';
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

  // 验证携带历史异常 indexes / dataMetadata（含顶层 BSON Date 与 ObjectId）/ imageDescMap 的分块在仓储读边界归一后能无阻断通过 Service 与 OpenAPI 响应校验。
  const embeddedDate = new Date('2026-01-02T00:00:00.000Z');
  const normalMetaItem = DatasetTrainingErrorItemReadSchema.parse({
    _id: createEntityId(),
    teamId: scope.teamId,
    tmbId: createEntityId(),
    datasetId: scope.datasetId,
    collectionId,
    mode: TrainingModeEnum.index,
    q: 'Normal plain meta chunk',
    a: '',
    chunkIndex: 0,
    expireAt: new Date(0),
    lockTime: new Date(0),
    retryCount: 0,
    weight: 0,
    dataMetadata: { source: 'web', syncedAt: embeddedDate },
    indexes: [],
    errorMsg: 'chunk error'
  });
  expect(normalMetaItem.dataMetadata).toEqual({ source: 'web', syncedAt: embeddedDate });

  const dateMetaItem = DatasetTrainingErrorItemReadSchema.parse({
    _id: createEntityId(),
    teamId: scope.teamId,
    tmbId: createEntityId(),
    datasetId: scope.datasetId,
    collectionId,
    mode: TrainingModeEnum.index,
    q: 'Top-level BSON Date chunk',
    a: '',
    chunkIndex: 1,
    expireAt: new Date(0),
    lockTime: new Date(0),
    retryCount: 0,
    weight: 0,
    dataMetadata: new Date('2026-01-01T00:00:00.000Z'),
    indexes: [],
    errorMsg: 'chunk error'
  });
  expect(dateMetaItem.dataMetadata).toBeUndefined();

  const oidMetaItem = DatasetTrainingErrorItemReadSchema.parse({
    _id: createEntityId(),
    teamId: scope.teamId,
    tmbId: createEntityId(),
    datasetId: scope.datasetId,
    collectionId,
    mode: TrainingModeEnum.index,
    q: 'Top-level ObjectId chunk',
    a: '',
    chunkIndex: 2,
    expireAt: new Date(0),
    lockTime: new Date(0),
    retryCount: 0,
    weight: 0,
    dataMetadata: new Types.ObjectId(),
    indexes: [],
    errorMsg: 'chunk error'
  });
  expect(oidMetaItem.dataMetadata).toBeUndefined();

  const tolerantItem = DatasetTrainingErrorItemReadSchema.parse({
    _id: createEntityId(),
    teamId: scope.teamId,
    tmbId: createEntityId(),
    datasetId: scope.datasetId,
    collectionId,
    mode: TrainingModeEnum.index,
    q: 'Dirty chunk',
    a: '',
    chunkIndex: 3,
    expireAt: new Date(0),
    lockTime: new Date(0),
    retryCount: 0,
    weight: 0,
    imageDescMap: { img1: 'valid', img2: 42 },
    dataMetadata: 'legacy-non-object',
    indexes: [{ type: 'future_index_type', text: 'kept index' }],
    errorMsg: 'chunk error'
  });
  expect(tolerantItem.imageDescMap).toEqual({ img1: 'valid' });
  expect(tolerantItem.dataMetadata).toBeUndefined();
  expect(tolerantItem.indexes).toEqual([{ type: UNKNOWN_ENUM_VALUE, text: 'kept index' }]);

  const mixedItems = [normalMetaItem, dateMetaItem, oidMetaItem, tolerantItem];
  repo.getItemPage.mockResolvedValueOnce({ items: mixedItems, total: mixedItems.length });
  const itemRes = await service.getItemPage({ scope, offset: 0, limit: 10 });
  expect(
    GetTrainingErrorResponseSchema.parse({ total: itemRes.total, list: itemRes.items }).list
  ).toHaveLength(4);

  repo.getCollectionPage.mockResolvedValueOnce({
    total: 1,
    list: [
      {
        collection: {
          _id: collectionId,
          name: 'Source',
          type: DatasetCollectionTypeEnum.link,
          rawLink
        },
        items: mixedItems,
        errorCount: mixedItems.length
      }
    ]
  });
  const colRes = await service.getCollectionPage(page);
  expect(GetDatasetTrainingErrorResponseSchema.parse(colRes).list[0].items).toHaveLength(4);
});

it('degrades unknown collection.type, item.mode, and pausedStatus cleanly through DatasetTrainingErrorService', async () => {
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

  const futureCollection = DatasetTrainingErrorCollectionReadSchema.parse({
    _id: collectionId,
    name: 'Future Source',
    type: 'future_collection_type'
  });
  expect(futureCollection.type).toBe(UNKNOWN_ENUM_VALUE);

  const futureItem = DatasetTrainingErrorItemReadSchema.parse({
    _id: createEntityId(),
    teamId: scope.teamId,
    tmbId: createEntityId(),
    datasetId: scope.datasetId,
    collectionId,
    mode: 'future_training_mode',
    q: 'Future chunk',
    a: '',
    chunkIndex: 0,
    expireAt: new Date(0),
    lockTime: new Date('2050-01-01'),
    retryCount: 0,
    weight: 0,
    indexes: [],
    pausedStatus: 'paused_future_quota'
  });
  expect(futureItem.mode).toBe(UNKNOWN_ENUM_VALUE);
  expect(futureItem.pausedStatus).toBeUndefined();

  repo.getItemPage.mockResolvedValueOnce({ items: [futureItem], total: 1 });
  const itemPage = await service.getItemPage({ scope, offset: 0, limit: 10 });
  expect(itemPage.items[0].mode).toBe(UNKNOWN_ENUM_VALUE);
  expect(itemPage.items[0].errorMsg).toBeUndefined();
  expect(
    GetTrainingErrorResponseSchema.parse({ total: itemPage.total, list: itemPage.items }).list[0]
      .mode
  ).toBe(UNKNOWN_ENUM_VALUE);

  repo.getCollectionPage.mockResolvedValueOnce({
    total: 1,
    list: [{ collection: futureCollection, items: [futureItem], errorCount: 1 }]
  });
  const colPage = await service.getCollectionPage({ scope, offset: 0, limit: 10, itemLimit: 5 });
  expect(colPage.list[0].collection.type).toBe(UNKNOWN_ENUM_VALUE);
  expect(colPage.list[0].items[0].mode).toBe(UNKNOWN_ENUM_VALUE);
  expect(colPage.list[0].items[0].errorMsg).toBeUndefined();
  expect(GetDatasetTrainingErrorResponseSchema.parse(colPage).list[0].collection.type).toBe(
    UNKNOWN_ENUM_VALUE
  );
});
