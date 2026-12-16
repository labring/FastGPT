import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLogger, LogCategories } from '../../../../common/logger';
import { readFromSecondary } from '../../../../common/mongo/utils';

const collectionFindMock = vi.hoisted(() => vi.fn());
vi.mock('@fastgpt/service/core/dataset/collection/schema', () => ({
  DatasetColCollectionName: 'dataset_collections',
  MongoDatasetCollection: { find: collectionFindMock }
}));

import {
  applySharedCollectionMetadataFilters,
  expandCollectionIds
} from '../../../../core/dataset/search/filter/shared';

type NodeFixture = {
  _id: string;
  type: DatasetCollectionTypeEnum;
  children?: string[];
};

type CollectionFilter = {
  _id?: { $in: string[] };
  parentId?: { $in: string[] };
  createTime?: { $gte?: Date; $lte?: Date };
};

const setupTree = (nodes: NodeFixture[], createdInRange: string[] = []) => {
  const nodeMap = new Map(nodes.map((node) => [node._id, node]));
  collectionFindMock.mockImplementation((filter: CollectionFilter) => {
    if (filter.createTime) return Promise.resolve(createdInRange.map((_id) => ({ _id })));
    const ids =
      filter._id?.$in ??
      filter.parentId?.$in.flatMap((id) => nodeMap.get(id)?.children ?? []) ??
      [];
    return { lean: async () => ids.flatMap((id) => nodeMap.get(id) ?? []) };
  });
};

describe('dataset search filter/shared', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns undefined for undefined input and [] for empty input without querying DB', async () => {
    await expect(
      expandCollectionIds({ teamId: 'team-1', datasetIds: ['ds-1'] })
    ).resolves.toBeUndefined();
    await expect(
      expandCollectionIds({ teamId: 'team-1', datasetIds: ['ds-1'], parentCollectionIds: [] })
    ).resolves.toEqual([]);
    expect(collectionFindMock).not.toHaveBeenCalled();
  });

  it('recursively expands nested folders into deduplicated non-folder collection IDs', async () => {
    setupTree([
      {
        _id: 'root-folder',
        type: DatasetCollectionTypeEnum.folder,
        children: ['sub-folder', 'f1']
      },
      { _id: 'sub-folder', type: DatasetCollectionTypeEnum.folder, children: ['f2', 'f1'] },
      { _id: 'f1', type: DatasetCollectionTypeEnum.file },
      { _id: 'f2', type: DatasetCollectionTypeEnum.file },
      { _id: 'f3', type: DatasetCollectionTypeEnum.file }
    ]);

    const expanded = await expandCollectionIds({
      teamId: 'team-1',
      datasetIds: ['ds-1'],
      parentCollectionIds: ['root-folder', 'f3']
    });

    expect(expanded?.sort()).toEqual(['f1', 'f2', 'f3']);
  });

  it('terminates safely on self-referencing and mutually cyclic folder parentId graphs while retaining reachable files', async () => {
    setupTree([
      {
        _id: 'folder-a',
        type: DatasetCollectionTypeEnum.folder,
        children: ['folder-b', 'folder-a', 'file-a']
      },
      {
        _id: 'folder-b',
        type: DatasetCollectionTypeEnum.folder,
        children: ['folder-a', 'file-b']
      },
      { _id: 'file-a', type: DatasetCollectionTypeEnum.file },
      { _id: 'file-b', type: DatasetCollectionTypeEnum.file }
    ]);

    const expanded = await expandCollectionIds({
      teamId: 'team-1',
      datasetIds: ['ds-1'],
      parentCollectionIds: ['folder-a']
    });

    expect(expanded?.sort()).toEqual(['file-a', 'file-b']);
    expect(collectionFindMock.mock.calls.filter(([filter]) => filter.parentId)).toHaveLength(2);
    expect(collectionFindMock).toHaveBeenCalledWith(
      { teamId: 'team-1', datasetId: { $in: ['ds-1'] }, parentId: { $in: ['folder-b'] } },
      '_id',
      readFromSecondary
    );
  });

  it('stops traversal with a warning when synthetic folder depth exceeds max limit', async () => {
    const warnSpy = vi
      .spyOn(getLogger(LogCategories.MODULE.DATASET.COLLECTION), 'warn')
      .mockImplementation(() => {});
    const nodes: NodeFixture[] = [];
    for (let i = 0; i <= 34; i += 1) {
      nodes.push({
        _id: `folder-${i}`,
        type: DatasetCollectionTypeEnum.folder,
        children: [`folder-${i + 1}`, `file-${i}`]
      });
      nodes.push({ _id: `file-${i}`, type: DatasetCollectionTypeEnum.file });
    }
    setupTree(nodes);

    const expanded = await expandCollectionIds({
      teamId: 'team-1',
      datasetIds: ['ds-1'],
      parentCollectionIds: ['folder-0']
    });

    expect(expanded).toContain('file-0');
    expect(expanded).not.toContain('file-34');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('reached max depth'),
      expect.objectContaining({ depth: 32 })
    );
  });

  it('intersects tagCollectionIds, createTime, and expanded collectionIds in applySharedCollectionMetadataFilters', async () => {
    setupTree(
      [
        { _id: 'folder-1', type: DatasetCollectionTypeEnum.folder, children: ['f1', 'f2'] },
        { _id: 'f1', type: DatasetCollectionTypeEnum.file },
        { _id: 'f2', type: DatasetCollectionTypeEnum.file },
        { _id: 'f3', type: DatasetCollectionTypeEnum.file }
      ],
      ['f2', 'f3']
    );

    const matched = await applySharedCollectionMetadataFilters({
      teamId: 'team-1',
      datasetIds: ['ds-1'],
      tagCollectionIds: ['f1', 'f2'],
      metadataMatch: {
        createTime: { $gte: '2026-01-01T00:00:00.000Z', $lte: '2026-12-31T00:00:00.000Z' },
        collectionIds: ['folder-1']
      }
    });
    expect(matched).toEqual(['f2']);
    expect(collectionFindMock).toHaveBeenCalledWith(
      {
        teamId: 'team-1',
        datasetId: { $in: ['ds-1'] },
        createTime: {
          $gte: new Date('2026-01-01T00:00:00.000Z'),
          $lte: new Date('2026-12-31T00:00:00.000Z')
        }
      },
      '_id',
      readFromSecondary
    );

    // 目标目录本身为空时直接短返回 []
    setupTree([{ _id: 'empty-folder', type: DatasetCollectionTypeEnum.folder, children: [] }]);
    const empty = await applySharedCollectionMetadataFilters({
      teamId: 'team-1',
      datasetIds: ['ds-1'],
      tagCollectionIds: ['f1'],
      metadataMatch: { collectionIds: ['empty-folder'] }
    });
    expect(empty).toEqual([]);
  });
});
