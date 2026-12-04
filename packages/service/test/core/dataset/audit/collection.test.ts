import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatasetCollectionTagV2Repository } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo.type';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import {
  DatasetCollectionTagTypeEnum,
  DatasetCollectionTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { AuditResourceTypeEnum } from '@fastgpt/global/support/user/audit/type';

const { mockGetDatasetCollectionPaths, mockFindTagNamesByDatasetAndIds } = vi.hoisted(() => ({
  mockGetDatasetCollectionPaths: vi.fn<() => Promise<unknown[]>>(),
  mockFindTagNamesByDatasetAndIds:
    vi.fn<DatasetCollectionTagV2Repository['findNamesByDatasetAndIds']>()
}));

vi.mock('@fastgpt/service/core/dataset/collection/paths', () => ({
  getDatasetCollectionPaths: mockGetDatasetCollectionPaths
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const { createDatasetCollectionTagV2ContainerMock } =
    await import('@test/utils/datasetCollectionTagV2Fixture');
  return createDatasetCollectionTagV2ContainerMock(
    await importOriginal<typeof import('@fastgpt/dal/db/container')>(),
    {
      findNamesByDatasetAndIds: mockFindTagNamesByDatasetAndIds
    }
  );
});

import {
  buildCollectionCreateAuditLog,
  buildCollectionExportAuditLog,
  buildCollectionTagAuditLogs,
  buildCollectionUpdateAuditChanges
} from '@fastgpt/service/core/dataset/audit/collection';

const collection = { name: 'source:file', forbid: false };

describe('buildCollectionUpdateAuditChanges', () => {
  it('skips omitted and unchanged attributes', () => {
    expect(buildCollectionUpdateAuditChanges({ collection, update: {} })).toEqual([]);
    expect(
      buildCollectionUpdateAuditChanges({
        collection,
        update: { name: collection.name, forbid: false }
      })
    ).toEqual([]);
    expect(buildCollectionUpdateAuditChanges({ collection, update: { name: '' } })).toEqual([]);
  });

  it('keeps separate rename, status and move snapshots in one update', () => {
    expect(
      buildCollectionUpdateAuditChanges({
        collection,
        update: { name: 'target:file', forbid: true },
        move: { oldPath: 'docs/source/source:file', newPath: 'docs/target/target:file' }
      })
    ).toEqual([
      {
        event: DatasetAuditEventEnum.DATASET_COLLECTION_RENAME,
        params: {
          oldName: 'source:file',
          newName: 'target:file'
        }
      },
      {
        event: DatasetAuditEventEnum.DATASET_COLLECTION_DISABLE,
        params: {}
      },
      {
        event: DatasetAuditEventEnum.DATASET_COLLECTION_MOVE,
        params: {
          oldPath: 'docs/source/source:file',
          newPath: 'docs/target/target:file'
        }
      }
    ]);
  });

  it('records enabling a disabled collection', () => {
    expect(
      buildCollectionUpdateAuditChanges({
        collection: { ...collection, forbid: true },
        update: { forbid: false }
      })
    ).toEqual([
      {
        event: DatasetAuditEventEnum.DATASET_COLLECTION_ENABLE,
        params: {}
      }
    ]);
  });
});

describe('buildCollectionCreateAuditLog', () => {
  beforeEach(() => {
    mockGetDatasetCollectionPaths.mockReset();
  });

  it('assembles matching resource snapshot, objectType and location from one collection type', async () => {
    mockGetDatasetCollectionPaths.mockResolvedValueOnce([
      { parentId: 'folder-1', parentName: '指南' }
    ]);

    const log = await buildCollectionCreateAuditLog({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      dataset: {
        _id: '507f1f77bcf86cd799439011',
        teamId: 'team-1',
        name: '产品手册'
      },
      collection: {
        _id: '507f1f77bcf86cd799439012',
        name: '接入说明.txt',
        type: DatasetCollectionTypeEnum.file,
        parentId: 'folder-1'
      }
    });

    expect(log).toEqual({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      event: DatasetAuditEventEnum.DATASET_COLLECTION_CREATE,
      resources: [
        {
          type: AuditResourceTypeEnum.collection,
          id: '507f1f77bcf86cd799439012',
          name: '接入说明.txt',
          datasetId: '507f1f77bcf86cd799439011',
          collectionType: DatasetCollectionTypeEnum.file
        }
      ],
      params: {
        objectType: 'common:core.dataset.file',
        location: '产品手册/指南'
      }
    });
  });

  it('marks folder collections as collectionFolder and falls back to dataset name on path errors', async () => {
    mockGetDatasetCollectionPaths.mockRejectedValueOnce(new Error('db unavailable'));

    const log = await buildCollectionCreateAuditLog({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      dataset: {
        _id: '507f1f77bcf86cd799439011',
        teamId: 'team-1',
        name: '产品手册'
      },
      collection: {
        _id: '507f1f77bcf86cd799439013',
        name: '归档目录',
        type: DatasetCollectionTypeEnum.folder,
        parentId: 'folder-1'
      }
    });

    expect(log.resources).toEqual([
      {
        type: AuditResourceTypeEnum.collectionFolder,
        id: '507f1f77bcf86cd799439013',
        name: '归档目录',
        datasetId: '507f1f77bcf86cd799439011',
        collectionType: DatasetCollectionTypeEnum.folder
      }
    ]);
    expect(log.params).toEqual({
      objectType: 'common:core.dataset.folder',
      location: '产品手册'
    });
  });
});

describe('buildCollectionExportAuditLog', () => {
  it('builds source-read and qa-export audit logs with resource teamId', () => {
    expect(
      buildCollectionExportAuditLog({
        tmbId: 'tmb-1',
        collection: {
          _id: '507f1f77bcf86cd799439012',
          teamId: 'team-resource',
          datasetId: '507f1f77bcf86cd799439011',
          name: '指南.pdf',
          type: DatasetCollectionTypeEnum.file
        },
        event: DatasetAuditEventEnum.DATASET_COLLECTION_SOURCE_READ
      })
    ).toEqual({
      teamId: 'team-resource',
      tmbId: 'tmb-1',
      event: DatasetAuditEventEnum.DATASET_COLLECTION_SOURCE_READ,
      resources: [
        {
          type: AuditResourceTypeEnum.collection,
          id: '507f1f77bcf86cd799439012',
          name: '指南.pdf',
          datasetId: '507f1f77bcf86cd799439011',
          collectionType: DatasetCollectionTypeEnum.file
        }
      ],
      params: {}
    });
  });
});

describe('buildCollectionTagAuditLogs', () => {
  beforeEach(() => {
    mockFindTagNamesByDatasetAndIds.mockReset();
  });

  it('returns empty without querying tags when no tag changed', async () => {
    const logs = await buildCollectionTagAuditLogs({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      datasetId: '507f1f77bcf86cd799439011',
      changes: [
        {
          collection: { _id: '507f1f77bcf86cd799439012', name: '指南.pdf' },
          addedTagIds: [],
          removedTagIds: []
        }
      ]
    });

    expect(logs).toEqual([]);
    expect(mockFindTagNamesByDatasetAndIds).not.toHaveBeenCalled();
  });

  it('resolves tag names via findNamesByDatasetAndIds (including mixed-case OID) and falls back to tagId when missing or failed', async () => {
    mockFindTagNamesByDatasetAndIds.mockResolvedValueOnce([
      {
        _id: '507f1f77bcf86cd7994390aa',
        tag: '部门'
      }
    ]);

    const logs = await buildCollectionTagAuditLogs({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      datasetId: '507f1f77bcf86cd799439011',
      changes: [
        {
          collection: {
            _id: '507f1f77bcf86cd799439012',
            name: '新文件名.pdf',
            type: DatasetCollectionTypeEnum.file
          },
          addedTagIds: ['507F1F77BCF86CD7994390AA', 'tag-missing'],
          removedTagIds: ['507F1F77BCF86CD7994390AA']
        }
      ]
    });

    expect(mockFindTagNamesByDatasetAndIds).toHaveBeenCalledWith({
      teamId: 'team-1',
      datasetId: '507f1f77bcf86cd799439011',
      ids: ['507F1F77BCF86CD7994390AA', 'tag-missing']
    });
    expect(logs).toEqual([
      {
        tmbId: 'tmb-1',
        teamId: 'team-1',
        event: DatasetAuditEventEnum.DATASET_COLLECTION_TAG_ADD,
        resources: [
          {
            type: AuditResourceTypeEnum.collection,
            id: '507f1f77bcf86cd799439012',
            name: '新文件名.pdf',
            datasetId: '507f1f77bcf86cd799439011',
            collectionType: DatasetCollectionTypeEnum.file
          }
        ],
        params: {
          tagName: '部门, tag-missing'
        }
      },
      {
        tmbId: 'tmb-1',
        teamId: 'team-1',
        event: DatasetAuditEventEnum.DATASET_COLLECTION_TAG_REMOVE,
        resources: [
          {
            type: AuditResourceTypeEnum.collection,
            id: '507f1f77bcf86cd799439012',
            name: '新文件名.pdf',
            datasetId: '507f1f77bcf86cd799439011',
            collectionType: DatasetCollectionTypeEnum.file
          }
        ],
        params: {
          tagName: '部门'
        }
      }
    ]);

    mockFindTagNamesByDatasetAndIds.mockRejectedValueOnce(new Error('db unavailable'));
    const fallbackLogs = await buildCollectionTagAuditLogs({
      teamId: 'team-1',
      tmbId: 'tmb-1',
      datasetId: '507f1f77bcf86cd799439011',
      changes: [
        {
          collection: { _id: '507f1f77bcf86cd799439012', name: '指南.pdf' },
          addedTagIds: ['tag-1'],
          removedTagIds: []
        }
      ]
    });
    expect(fallbackLogs[0]?.params).toEqual({
      tagName: 'tag-1'
    });
  });
});
