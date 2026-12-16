import type { DatasetCollectionRepository } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLogger, LogCategories } from '../../../../common/logger';

const {
  listIdsAndTypesByDatasetsAndIdsMock,
  listIdsByDatasetsAndParentsMock,
  listIdsByDatasetsAndCreateTimeMock
} = vi.hoisted(() => ({
  listIdsAndTypesByDatasetsAndIdsMock:
    vi.fn<DatasetCollectionRepository['listIdsAndTypesByDatasetsAndIds']>(),
  listIdsByDatasetsAndParentsMock:
    vi.fn<DatasetCollectionRepository['listIdsByDatasetsAndParents']>(),
  listIdsByDatasetsAndCreateTimeMock:
    vi.fn<DatasetCollectionRepository['listIdsByDatasetsAndCreateTime']>()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../../utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetCollectionRepository',
    overrides: {
      listIdsAndTypesByDatasetsAndIds: listIdsAndTypesByDatasetsAndIdsMock,
      listIdsByDatasetsAndParents: listIdsByDatasetsAndParentsMock,
      listIdsByDatasetsAndCreateTime: listIdsByDatasetsAndCreateTimeMock
    }
  });
});

import {
  applySharedCollectionMetadataFilters,
  expandCollectionIds
} from '../../../../core/dataset/search/filter/shared';

type NodeFixture = {
  _id: string;
  type: DatasetCollectionTypeEnum;
  children?: string[];
};

const setupTree = (nodes: NodeFixture[]) => {
  const nodeMap = new Map(nodes.map((node) => [node._id, node]));
  listIdsAndTypesByDatasetsAndIdsMock.mockImplementation(async ({ ids }) =>
    ids
      .map((id) => nodeMap.get(id))
      .filter((node): node is NodeFixture => node !== undefined)
      .map((node) => ({ _id: node._id, type: node.type }))
  );
  listIdsByDatasetsAndParentsMock.mockImplementation(async ({ parentIds }) =>
    parentIds.flatMap((parentId) => nodeMap.get(parentId)?.children ?? [])
  );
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
    expect(listIdsAndTypesByDatasetsAndIdsMock).not.toHaveBeenCalled();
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
    expect(listIdsByDatasetsAndParentsMock).toHaveBeenCalledTimes(2);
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
    setupTree([
      { _id: 'folder-1', type: DatasetCollectionTypeEnum.folder, children: ['f1', 'f2'] },
      { _id: 'f1', type: DatasetCollectionTypeEnum.file },
      { _id: 'f2', type: DatasetCollectionTypeEnum.file },
      { _id: 'f3', type: DatasetCollectionTypeEnum.file }
    ]);
    listIdsByDatasetsAndCreateTimeMock.mockResolvedValue(['f2', 'f3']);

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
    expect(listIdsByDatasetsAndCreateTimeMock).toHaveBeenCalledWith({
      teamId: 'team-1',
      datasetIds: ['ds-1'],
      createTimeGte: new Date('2026-01-01T00:00:00.000Z'),
      createTimeLte: new Date('2026-12-31T00:00:00.000Z'),
      useReadReplica: true
    });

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
