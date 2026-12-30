import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  DatasetCollectionTagTypeEnum,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexTypeEnum,
  getDatasetIndexMapData
} from '@fastgpt/global/core/dataset/data/constants';
import { isDatasetDataEditableIndexType } from '@fastgpt/global/core/dataset/data/utils';
import { isKnownTrainingMode } from '@fastgpt/global/core/dataset/utils';
import type {
  DatasetDataItemType,
  DatasetItemType,
  DatasetListItemType,
  DatasetTagType
} from '@fastgpt/global/core/dataset/type';
import type { APIFileItemReadType } from '@fastgpt/global/core/dataset/apiDataset/type';
import type { DatasetCollectionsListItemType } from '@fastgpt/global/openapi/core/dataset/collection/api';
import { Permission } from '@fastgpt/global/support/permission/controller';
import { normalizeDatasetDataItem, normalizeDatasetDetail } from '@/web/core/dataset/readBoundary';
import { formatIndexesForRequest } from '@/pageComponents/dataset/detail/components/InputDataModal/useInputDataModal';
import {
  canEditTrainingErrorItem,
  canRetryAllTrainingErrors
} from '@/pageComponents/dataset/detail/CollectionCard/trainingErrorUtils';
import {
  canBatchOperateDataset,
  filterBatchOperableDatasets,
  isDatasetItemOperable
} from '@/pageComponents/dataset/list/utils';
import {
  canOpenCollectionItem,
  canTagCollectionItem,
  getDeletableBatchCollections,
  getDownloadableBatchCollectionIds,
  getSelectableCollections,
  getWritableBatchCollections,
  isCollectionItemOperable
} from '@/pageComponents/dataset/detail/CollectionCard/collectionListUtils';
import {
  canManageDatasetTag,
  collectionTagsToRows,
  hasUnknownCollectionTagRow,
  isUnknownCollectionTagRow,
  unusedTagSelectOptions
} from '@/pageComponents/dataset/detail/CollectionCard/tagForm';
import {
  canConfirmCatalogSelection,
  mapApiCatalogItemsToFolderNodes
} from '@/pageComponents/dataset/apiDatasetCatalogUtils';

const ownerPermission = new Permission({ isOwner: true });
const readOnlyPermission = new Permission({ isOwner: false });

describe('Must-Fix 1: data detail unknown index read-only protection', () => {
  it('preserves explicit unknown index type as read-only and never submits it as custom', () => {
    const rawDetailPayload: DatasetDataItemType = JSON.parse(
      JSON.stringify({
        id: '68ad85a7463006c963799a05',
        teamId: '68ad85a7463006c963799a01',
        datasetId: '68ad85a7463006c963799a02',
        collectionId: '68ad85a7463006c963799a03',
        q: 'hello',
        updateTime: '2026-01-01T00:00:00.000Z',
        sourceName: 'doc.md',
        chunkIndex: 0,
        isOwner: true,
        indexes: [
          { dataId: 'v-future', type: 'futureIndex', text: 'future-text' },
          { dataId: 'v-legacy', text: 'legacy-text' },
          { dataId: 'v-default', type: DatasetDataIndexTypeEnum.default, text: 'default-text' },
          { dataId: 'v-custom', type: DatasetDataIndexTypeEnum.custom, text: 'custom-text' }
        ]
      })
    );
    const normalized = normalizeDatasetDataItem(rawDetailPayload);

    expect(normalized.indexes.map((item) => item.type)).toEqual([
      UNKNOWN_ENUM_VALUE,
      DatasetDataIndexTypeEnum.custom,
      DatasetDataIndexTypeEnum.default,
      DatasetDataIndexTypeEnum.custom
    ]);
    expect(isDatasetDataEditableIndexType(normalized.indexes[0]?.type)).toBe(false);
    expect(getDatasetIndexMapData(normalized.indexes[0]!.type)).toEqual({
      label: 'common:UnKnow',
      color: 'gray'
    });
    expect(isDatasetDataEditableIndexType(normalized.indexes[1]?.type)).toBe(true);

    const requestIndexes = formatIndexesForRequest(
      normalized.indexes.map((item, idx) => ({
        ...item,
        clientId: `c-${idx}`,
        fold: false
      }))
    );
    expect(requestIndexes).toEqual([
      { type: DatasetDataIndexTypeEnum.custom, text: 'legacy-text' },
      { type: DatasetDataIndexTypeEnum.custom, text: 'custom-text' }
    ]);
  });
});

describe('Must-Fix 2: training error write guards (allowlist)', () => {
  it('blocks retry, edit, and delete for both raw future_mode and normalized unknown', () => {
    expect(isKnownTrainingMode('future_mode')).toBe(false);
    expect(canEditTrainingErrorItem('future_mode')).toBe(false);

    expect(isKnownTrainingMode(UNKNOWN_ENUM_VALUE)).toBe(false);
    expect(canEditTrainingErrorItem(UNKNOWN_ENUM_VALUE)).toBe(false);

    expect(isKnownTrainingMode(TrainingModeEnum.index)).toBe(true);
    expect(canEditTrainingErrorItem(TrainingModeEnum.index)).toBe(true);

    expect(isKnownTrainingMode(TrainingModeEnum.rebuildIndex)).toBe(true);
    expect(canEditTrainingErrorItem(TrainingModeEnum.rebuildIndex)).toBe(false);
  });

  it('disables retry-all when unknown modes exist or unloaded pages/groups cannot be verified', () => {
    // 集合级：混排、仅未知、未加载完且无服务端完整统计、父级统计含未知 -> 一律禁用
    expect(
      canRetryAllTrainingErrors({
        scopeType: 'collection',
        items: [{ mode: TrainingModeEnum.index }, { mode: UNKNOWN_ENUM_VALUE }],
        total: 2
      })
    ).toBe(false);
    expect(
      canRetryAllTrainingErrors({
        scopeType: 'collection',
        items: [{ mode: UNKNOWN_ENUM_VALUE }],
        total: 1
      })
    ).toBe(false);
    expect(
      canRetryAllTrainingErrors({
        scopeType: 'collection',
        items: [{ mode: TrainingModeEnum.index }],
        total: 25
      })
    ).toBe(false);
    expect(
      canRetryAllTrainingErrors({
        scopeType: 'collection',
        items: [{ mode: TrainingModeEnum.index }],
        total: 25,
        unknownErrorCount: 2
      })
    ).toBe(false);
    // 集合级：全部加载且已知，或父级完整统计确认 unknownErrorCount === 0 且已加载全为已知 -> 允许
    expect(
      canRetryAllTrainingErrors({
        scopeType: 'collection',
        items: [{ mode: TrainingModeEnum.index }],
        total: 1
      })
    ).toBe(true);
    expect(
      canRetryAllTrainingErrors({
        scopeType: 'collection',
        items: [{ mode: TrainingModeEnum.index }],
        total: 25,
        unknownErrorCount: 0
      })
    ).toBe(true);

    // 知识库分组级：混排、未加载全部分组、分组内仍有 hasMoreItems -> 一律禁用；全部加载且全为已知 -> 允许
    expect(
      canRetryAllTrainingErrors({
        scopeType: 'dataset',
        groups: [
          {
            errorCount: 2,
            hasMoreItems: false,
            items: [{ mode: TrainingModeEnum.index }, { mode: UNKNOWN_ENUM_VALUE }]
          }
        ],
        total: 1
      })
    ).toBe(false);
    expect(
      canRetryAllTrainingErrors({
        scopeType: 'dataset',
        groups: [
          {
            errorCount: 1,
            hasMoreItems: false,
            items: [{ mode: TrainingModeEnum.index }]
          }
        ],
        total: 2
      })
    ).toBe(false);
    expect(
      canRetryAllTrainingErrors({
        scopeType: 'dataset',
        groups: [
          {
            errorCount: 6,
            hasMoreItems: true,
            items: [{ mode: TrainingModeEnum.index }]
          }
        ],
        total: 1
      })
    ).toBe(false);
    expect(
      canRetryAllTrainingErrors({
        scopeType: 'dataset',
        groups: [
          {
            errorCount: 2,
            hasMoreItems: false,
            items: [{ mode: TrainingModeEnum.index }, { mode: TrainingModeEnum.qa }]
          }
        ],
        total: 1
      })
    ).toBe(true);
  });
});

describe('Must-Fix 3: mixed known and unknown dataset, collection, and tag eligibility', () => {
  it('excludes unknown datasets from row interaction, select-all, and batch submit even for owners', () => {
    const knownDataset = {
      _id: 'ds-known',
      type: DatasetTypeEnum.dataset,
      permission: ownerPermission
    } as DatasetListItemType;
    const unknownOwnerDataset = {
      _id: 'ds-unknown',
      type: UNKNOWN_ENUM_VALUE,
      permission: ownerPermission
    } as DatasetListItemType;
    const readOnlyKnownDataset = {
      _id: 'ds-ro',
      type: DatasetTypeEnum.dataset,
      permission: readOnlyPermission
    } as DatasetListItemType;
    const mixed = [knownDataset, unknownOwnerDataset, readOnlyKnownDataset];

    expect(isDatasetItemOperable(knownDataset)).toBe(true);
    expect(isDatasetItemOperable(unknownOwnerDataset)).toBe(false);
    expect(canBatchOperateDataset(knownDataset)).toBe(true);
    expect(canBatchOperateDataset(unknownOwnerDataset)).toBe(false);
    expect(canBatchOperateDataset(readOnlyKnownDataset)).toBe(false);

    expect(filterBatchOperableDatasets(mixed).map((d) => d._id)).toEqual(['ds-known']);
    expect(
      filterBatchOperableDatasets(mixed, ['ds-known', 'ds-unknown']).map((d) => d._id)
    ).toEqual(['ds-known']);
  });

  it('excludes unknown collections from navigation, select-all, row switch/tag, and batch delete/download', () => {
    const knownFile = {
      _id: 'col-file',
      type: DatasetCollectionTypeEnum.file,
      permission: ownerPermission
    } as DatasetCollectionsListItemType;
    const navigableFolder = {
      _id: 'col-nav',
      type: DatasetCollectionTypeEnum.folder,
      folderAccessMode: 'navigate' as const,
      permission: readOnlyPermission
    } as DatasetCollectionsListItemType;
    const unknownOwnerCol = {
      _id: 'col-unknown',
      type: UNKNOWN_ENUM_VALUE,
      permission: ownerPermission
    } as DatasetCollectionsListItemType;
    const mixed = [knownFile, navigableFolder, unknownOwnerCol];

    expect(isCollectionItemOperable(knownFile)).toBe(true);
    expect(isCollectionItemOperable(navigableFolder)).toBe(false);
    expect(isCollectionItemOperable(unknownOwnerCol)).toBe(false);

    expect(canOpenCollectionItem(knownFile)).toBe(true);
    expect(canOpenCollectionItem(navigableFolder)).toBe(true);
    expect(canOpenCollectionItem(unknownOwnerCol)).toBe(false);

    expect(
      canTagCollectionItem({ datasetType: DatasetTypeEnum.dataset, collection: knownFile })
    ).toBe(true);
    expect(
      canTagCollectionItem({ datasetType: DatasetTypeEnum.dataset, collection: unknownOwnerCol })
    ).toBe(false);
    expect(canTagCollectionItem({ datasetType: UNKNOWN_ENUM_VALUE, collection: knownFile })).toBe(
      false
    );

    expect(getSelectableCollections(mixed).map((c) => c._id)).toEqual(['col-file']);
    expect(getWritableBatchCollections(mixed).map((c) => c._id)).toEqual(['col-file']);
    expect(getDeletableBatchCollections(mixed).map((c) => c._id)).toEqual(['col-file']);
    expect(getDownloadableBatchCollectionIds(mixed)).toEqual(['col-file']);
  });

  it('blocks both edit/delete and option selection for unknown tag types while keeping legacy string tags', () => {
    const knownTag: DatasetTagType = {
      _id: 't1',
      tag: 'Known',
      tagType: DatasetCollectionTagTypeEnum.string
    };
    const unknownTag: DatasetTagType = {
      _id: 't2',
      tag: 'Future',
      tagType: UNKNOWN_ENUM_VALUE
    };

    expect(canManageDatasetTag(knownTag)).toBe(true);
    expect(canManageDatasetTag(unknownTag)).toBe(false);
    expect(
      unusedTagSelectOptions({
        tags: [knownTag, unknownTag],
        rows: [],
        currentRowId: 'r1'
      })
    ).toEqual([{ label: 'Known', value: 't1' }]);

    // 集合已同时绑定普通标签和未知高版本标签：保留原行与值，识别未知行以锁定整行并禁用整组覆盖保存
    const mixedRows = collectionTagsToRows(
      [
        { tag: 'Known', value: 'alpha' },
        { tag: 'Future', value: 'future-raw-val' }
      ],
      [knownTag, unknownTag]
    );
    expect(mixedRows.map((row) => [row.tagId, row.value])).toEqual([
      ['t1', 'alpha'],
      ['t2', 'future-raw-val']
    ]);
    expect(isUnknownCollectionTagRow(mixedRows[0]!, [knownTag, unknownTag])).toBe(false);
    expect(isUnknownCollectionTagRow(mixedRows[1]!, [knownTag, unknownTag])).toBe(true);
    expect(hasUnknownCollectionTagRow(mixedRows, [knownTag, unknownTag])).toBe(true);

    const knownOnlyRows = collectionTagsToRows(
      [{ tag: 'Known', value: 'alpha' }],
      [knownTag, unknownTag]
    );
    expect(hasUnknownCollectionTagRow(knownOnlyRows, [knownTag, unknownTag])).toBe(false);
  });
});

describe('Must-Fix 5: API dataset root catalog selector unknown node guards', () => {
  it('blocks expanding and confirming unknown nodes while keeping folder and file-with-children selectable', () => {
    const catalogItems: Pick<APIFileItemReadType, 'id' | 'name' | 'type'>[] = [
      { id: 'u1', name: 'Future Node', type: UNKNOWN_ENUM_VALUE },
      { id: 'f1', name: 'Doc With Children', type: 'file' },
      { id: 'd1', name: 'Normal Folder', type: 'folder' }
    ];
    const children = mapApiCatalogItemsToFolderNodes(catalogItems);
    const tree = [
      {
        id: 'root',
        name: 'Root',
        open: true,
        isSelectable: true,
        children
      }
    ];

    expect(children.map((node) => [node.id, node.isSelectable])).toEqual([
      ['u1', false],
      ['f1', true],
      ['d1', true]
    ]);
    expect(canConfirmCatalogSelection(tree, 'u1')).toBe(false);
    expect(canConfirmCatalogSelection(tree, 'f1')).toBe(true);
    expect(canConfirmCatalogSelection(tree, 'd1')).toBe(true);
    expect(canConfirmCatalogSelection(tree, 'root')).toBe(true);
    expect(canConfirmCatalogSelection(tree, '')).toBe(false);
  });
});

describe('normalizeDatasetDetail externalDatasetMeta.supportedEvents read boundary', () => {
  it('preserves known external dataset events and maps unknown future events to UNKNOWN_ENUM_VALUE', () => {
    const rawDetail: DatasetItemType = JSON.parse(
      JSON.stringify({
        _id: '68ad85a7463006c963799a05',
        teamId: '68ad85a7463006c963799a01',
        tmbId: '68ad85a7463006c963799a02',
        parentId: null,
        name: 'External KB',
        avatar: 'core/dataset/commonDatasetColor',
        intro: '',
        type: DatasetTypeEnum.externalDataset,
        status: 'active',
        updateTime: '2026-01-01T00:00:00.000Z',
        externalDatasetMeta: {
          available: true,
          supportedEvents: ['search', 'getDocument', 'futureCustomEvent']
        }
      })
    );

    const normalized = normalizeDatasetDetail(rawDetail);

    expect(normalized.externalDatasetMeta?.supportedEvents).toEqual([
      'search',
      'getDocument',
      UNKNOWN_ENUM_VALUE
    ]);
  });
});
