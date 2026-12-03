import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { OwnerRoleVal, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import type { RepoToken } from '@fastgpt/dal/db/container';
import type { CollaboratorItemType } from '@fastgpt/global/support/permission/collaborator';

const findPermissionSyncContext = vi.fn();
const collectionFind = vi.fn();
const getApiDatasetRequest = vi.fn();
const fetchApiFilePermissions = vi.fn();
const findByResourceIds = vi.fn();
const resolveApiDatasetPermissionItems = vi.fn();
const applyCollectionPermissionStates = vi.fn();

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: <TRepo extends object>(token: RepoToken<TRepo>) => {
      if (token.name === 'DatasetApiSyncRepository') {
        return { findPermissionSyncContext };
      }
      return actual.injectRepo(token);
    }
  };
});
vi.mock('@fastgpt/service/core/dataset/collection/schema', () => ({
  MongoDatasetCollection: { find: collectionFind }
}));
vi.mock('@fastgpt/service/core/dataset/apiDataset/index', () => ({ getApiDatasetRequest }));
vi.mock('@fastgpt/service/core/dataset/apiDataset/permission/adapters', () => ({
  fetchApiFilePermissions
}));
vi.mock('@fastgpt/service/support/permission/repository/resourcePermissionRepo', () => ({
  resourcePermissionRepo: { findByResourceIds }
}));
vi.mock('@fastgpt/service/core/dataset/apiDataset/permission/resolver', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@fastgpt/service/core/dataset/apiDataset/permission/resolver')
    >();
  return { ...actual, resolveApiDatasetPermissionItems };
});
vi.mock('@fastgpt/service/core/dataset/apiDataset/permission/writer', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@fastgpt/service/core/dataset/apiDataset/permission/writer')
    >();
  return { ...actual, applyCollectionPermissionStates };
});

const { syncCollectionPermissions } =
  await import('@fastgpt/service/core/dataset/apiDataset/permission/sync');

const lean = <T>(rows: T[]) => ({ lean: vi.fn().mockResolvedValue(rows) });

type CollectionRow = {
  _id: string;
  apiFileId: string | null;
  apiFileParentId?: string | null;
  type: string;
  parentId: string | null;
  inheritPermission?: boolean;
  metadata?: { apiFileSourceId?: unknown };
};

/**
 * 按查询条件供应 collection 行：`_id` 查询取根行，`parentId` 查询取子行，
 * 不带这两个条件的查询（全量同步）取 all。
 */
const mockCollectionFind = ({
  roots = [],
  children = [],
  all = []
}: {
  roots?: CollectionRow[];
  children?: CollectionRow[];
  all?: CollectionRow[];
}) => {
  collectionFind.mockImplementation(
    (filter: { _id?: { $in: string[] }; parentId?: { $in: string[] } }) => {
      if (filter._id) {
        return lean(roots.filter((row) => filter._id!.$in.includes(row._id)));
      }
      if (filter.parentId) {
        return lean(children.filter((row) => filter.parentId!.$in.includes(String(row.parentId))));
      }
      return lean(all);
    }
  );
};

const teamId = '64b7f4c2f1a2b3c4d5e6f700';
const datasetId = '64b7f4c2f1a2b3c4d5e6f701';

const makeDataset = (apiDatasetServer: Record<string, unknown> | undefined) => ({
  teamId,
  tmbId: 'owner-tmb',
  collectionPermissionEnabled: true,
  apiDatasetServer
});

beforeEach(() => {
  vi.clearAllMocks();
  findPermissionSyncContext.mockResolvedValue(makeDataset({ apiServer: {}, permissionSync: true }));
  collectionFind.mockReturnValue(lean([]));
  getApiDatasetRequest.mockResolvedValue({});
  fetchApiFilePermissions.mockResolvedValue(new Map());
  findByResourceIds.mockResolvedValue([]);
  resolveApiDatasetPermissionItems.mockResolvedValue(new Map());
  applyCollectionPermissionStates.mockResolvedValue({ updated: 0 });
});

describe('syncCollectionPermissions', () => {
  it('rejects when the dataset does not exist', async () => {
    findPermissionSyncContext.mockResolvedValue(null);

    await expect(syncCollectionPermissions({ teamId, datasetId })).rejects.toBe(
      DatasetErrEnum.unExist
    );
  });

  it('returns zeros without fetching when permission sync is off', async () => {
    findPermissionSyncContext.mockResolvedValue(makeDataset({ apiServer: {} }));

    const stats = await syncCollectionPermissions({ teamId, datasetId });

    expect(stats).toEqual({ checked: 0, updated: 0, skipped: 0, failed: 0 });
    expect(getApiDatasetRequest).not.toHaveBeenCalled();
    expect(collectionFind).not.toHaveBeenCalled();
  });

  it('skips missing snapshots, applies owner fallback to [] and writes only changed nodes', async () => {
    const collections = [
      { _id: 'c1', apiFileId: 'f1', type: 'file', parentId: null, inheritPermission: true },
      { _id: 'c2', apiFileId: 'f2', type: 'folder', parentId: null, inheritPermission: true },
      { _id: 'c3', apiFileId: 'f3', type: 'file', parentId: 'c2', inheritPermission: false },
      { _id: 'c4', apiFileId: 'f4', type: 'file', parentId: 'c2', inheritPermission: false }
    ];
    mockCollectionFind({ all: collections });

    const targetOfC3: CollaboratorItemType[] = [
      { tmbId: 'tmb-1', permission: ReadRoleVal },
      { tmbId: 'owner-tmb', permission: OwnerRoleVal }
    ];
    fetchApiFilePermissions.mockResolvedValue(
      new Map([
        ['f1', { apiFileId: 'f1', status: 'ok', permissions: undefined }],
        ['f2', { apiFileId: 'f2', status: 'ok', permissions: [] }],
        [
          'f3',
          {
            apiFileId: 'f3',
            status: 'ok',
            permissions: [{ tmbId: 'tmb-1', permission: ReadRoleVal }]
          }
        ],
        ['f4', { apiFileId: 'f4', status: 'ok', permissions: [] }]
      ])
    );
    resolveApiDatasetPermissionItems.mockResolvedValue(
      new Map([
        ['f1', undefined],
        ['f2', []],
        ['f3', [{ tmbId: 'tmb-1', permission: ReadRoleVal }]],
        ['f4', []]
      ])
    );
    findByResourceIds.mockResolvedValue([
      { resourceId: 'c3', tmbId: 'tmb-1', permission: ReadRoleVal },
      // c4 已独立且 ACL 与目标一致（含 owner 兜底），不应重复写
      { resourceId: 'c4', tmbId: 'owner-tmb', permission: OwnerRoleVal }
    ]);
    applyCollectionPermissionStates.mockResolvedValue({ updated: 2 });

    const stats = await syncCollectionPermissions({ teamId, datasetId });

    expect(stats).toEqual({ checked: 4, updated: 2, skipped: 2, failed: 0 });
    // 抓取只做一次，且覆盖所有带 apiFileId 的节点
    expect(fetchApiFilePermissions).toHaveBeenCalledWith(
      expect.objectContaining({ apiFileIds: ['f1', 'f2', 'f3', 'f4'] })
    );
    expect(resolveApiDatasetPermissionItems).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId,
        itemsByFileId: new Map([
          ['f1', undefined],
          ['f2', []],
          ['f3', [{ tmbId: 'tmb-1', permission: ReadRoleVal }]],
          ['f4', []]
        ])
      })
    );

    const { states } = applyCollectionPermissionStates.mock.calls[0][0];
    expect(states.map((state: { collectionId: string }) => state.collectionId)).toEqual([
      'c2',
      'c3'
    ]);
    // [] → 独立态 + owner 兜底
    expect(states[0]).toMatchObject({
      collectionId: 'c2',
      type: 'folder',
      parentId: null,
      isIndependent: false,
      changed: true,
      collaborators: [{ tmbId: 'owner-tmb', permission: OwnerRoleVal }]
    });
    // 非空且无管理主体 → 追加 owner 兜底
    expect(states[1].collaborators).toEqual(targetOfC3);
    expect(states[1].currentCollaborators).toEqual([{ tmbId: 'tmb-1', permission: ReadRoleVal }]);
  });

  it('returns zeros without fetching when collection permission is not enabled', async () => {
    findPermissionSyncContext.mockResolvedValue({
      ...makeDataset({ apiServer: {}, permissionSync: true }),
      collectionPermissionEnabled: false
    });

    const stats = await syncCollectionPermissions({ teamId, datasetId });

    // 开启态检查不通过时写进去的 ACL 没有任何读者，只告警跳过，不把 job 判失败
    expect(stats).toEqual({ checked: 0, updated: 0, skipped: 0, failed: 0 });
    expect(getApiDatasetRequest).not.toHaveBeenCalled();
    expect(collectionFind).not.toHaveBeenCalled();
  });

  it('counts failed nodes, skips them and never resolves or writes them', async () => {
    mockCollectionFind({
      all: [{ _id: 'c1', apiFileId: 'f1', type: 'file', parentId: null, inheritPermission: false }]
    });
    fetchApiFilePermissions.mockResolvedValue(
      new Map([['f1', { apiFileId: 'f1', status: 'failed' }]])
    );

    const stats = await syncCollectionPermissions({ teamId, datasetId });

    expect(stats).toEqual({ checked: 1, updated: 0, skipped: 0, failed: 1 });
    expect(resolveApiDatasetPermissionItems).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId,
        itemsByFileId: new Map()
      })
    );
    expect(applyCollectionPermissionStates.mock.calls[0][0].states).toEqual([]);
    expect(applyCollectionPermissionStates.mock.calls[0][0].preserveResourceIds).toEqual(['c1']);
  });

  it('protects failed inheriting child from parent folder propagation while letting omitted-permission sibling inherit', async () => {
    mockCollectionFind({
      all: [
        {
          _id: 'dir-1',
          apiFileId: 'f-dir',
          type: 'folder',
          parentId: null,
          inheritPermission: false
        },
        {
          _id: 'file-failed',
          apiFileId: 'f-failed',
          type: 'file',
          parentId: 'dir-1',
          inheritPermission: true
        },
        {
          _id: 'file-inherit',
          apiFileId: 'f-inherit',
          type: 'file',
          parentId: 'dir-1',
          inheritPermission: true
        }
      ]
    });
    fetchApiFilePermissions.mockResolvedValue(
      new Map([
        [
          'f-dir',
          {
            apiFileId: 'f-dir',
            status: 'ok',
            permissions: [{ tmbId: 'tmb-new', permission: ReadRoleVal }]
          }
        ],
        ['f-failed', { apiFileId: 'f-failed', status: 'failed' }],
        ['f-inherit', { apiFileId: 'f-inherit', status: 'ok', permissions: undefined }]
      ])
    );
    resolveApiDatasetPermissionItems.mockResolvedValue(
      new Map([
        ['f-dir', [{ tmbId: 'tmb-new', permission: ReadRoleVal }]],
        ['f-inherit', undefined]
      ])
    );
    applyCollectionPermissionStates.mockResolvedValue({ updated: 1 });

    const stats = await syncCollectionPermissions({ teamId, datasetId });

    expect(stats).toEqual({ checked: 3, updated: 1, skipped: 1, failed: 1 });
    const applyCall = applyCollectionPermissionStates.mock.calls[0][0];
    expect(applyCall.states.map((state: { collectionId: string }) => state.collectionId)).toEqual([
      'dir-1'
    ]);
    // 失败的继承态子节点必须进入 preserveResourceIds，避免被 dir-1 物化覆写；
    // 外部未返回 permissions 的 file-inherit 不进入 preserveResourceIds，继续随父目录继承。
    expect(applyCall.preserveResourceIds).toEqual(['file-failed']);
  });

  it('falls back to dataset owner when non-empty external permissions resolve to nothing', async () => {
    mockCollectionFind({
      all: [
        { _id: 'c1', apiFileId: 'f1', type: 'file', parentId: null, inheritPermission: false },
        { _id: 'c2', apiFileId: 'f2', type: 'file', parentId: null, inheritPermission: false }
      ]
    });
    fetchApiFilePermissions.mockResolvedValue(
      new Map([
        [
          'f1',
          {
            apiFileId: 'f1',
            status: 'ok',
            permissions: [{ tmbId: 'ghost-owner', permission: OwnerRoleVal }]
          }
        ],
        [
          'f2',
          { apiFileId: 'f2', status: 'ok', permissions: [{ tmbId: 'left-user', permission: 4 }] }
        ]
      ])
    );
    resolveApiDatasetPermissionItems.mockResolvedValue(
      new Map([
        ['f1', []],
        ['f2', []]
      ])
    );
    findByResourceIds.mockResolvedValue([
      // c1 原有旧协作者应被撤权并兜底成仅 dataset owner
      { resourceId: 'c1', tmbId: 'old-reader', permission: ReadRoleVal },
      // c2 已经只有 dataset owner，幂等跳过
      { resourceId: 'c2', tmbId: 'owner-tmb', permission: OwnerRoleVal }
    ]);
    applyCollectionPermissionStates.mockResolvedValue({ updated: 1 });

    const stats = await syncCollectionPermissions({ teamId, datasetId });

    expect(stats).toEqual({ checked: 2, updated: 1, skipped: 1, failed: 0 });
    expect(applyCollectionPermissionStates.mock.calls[0][0].states).toEqual([
      {
        collectionId: 'c1',
        type: 'file',
        parentId: null,
        collaborators: [{ tmbId: 'owner-tmb', permission: OwnerRoleVal }],
        currentCollaborators: [{ tmbId: 'old-reader', permission: ReadRoleVal }],
        isIndependent: true,
        changed: true
      }
    ]);
  });

  it('forwards the deadline to fetching and writing', async () => {
    const deadlineAt = Date.now() + 60_000;
    mockCollectionFind({
      all: [{ _id: 'c1', apiFileId: 'f1', type: 'file', parentId: null, inheritPermission: false }]
    });
    fetchApiFilePermissions.mockResolvedValue(
      new Map([['f1', { apiFileId: 'f1', status: 'ok', permissions: [] }]])
    );
    resolveApiDatasetPermissionItems.mockResolvedValue(new Map([['f1', []]]));

    await syncCollectionPermissions({ teamId, datasetId, deadlineAt });

    expect(fetchApiFilePermissions).toHaveBeenCalledWith(expect.objectContaining({ deadlineAt }));
    expect(applyCollectionPermissionStates).toHaveBeenCalledWith(
      expect.objectContaining({ deadlineAt })
    );
  });

  it('expands targeted roots into the subtree and syncs only nodes with apiFileId', async () => {
    const rootId = '64b7f4c2f1a2b3c4d5e6f7a1';
    const otherRootId = '64b7f4c2f1a2b3c4d5e6f7a2';
    const localFolderId = 'local-folder';
    mockCollectionFind({
      roots: [
        { _id: rootId, apiFileId: 'f1', type: 'folder', parentId: null, inheritPermission: false }
      ],
      children: [
        // 没有 apiFileId 的本地目录也要继续下钻
        { _id: localFolderId, apiFileId: null, type: 'folder', parentId: rootId },
        {
          _id: 'c2',
          apiFileId: 'f2',
          type: 'file',
          parentId: localFolderId,
          inheritPermission: true
        }
      ]
    });
    fetchApiFilePermissions.mockResolvedValue(
      new Map([
        ['f1', { apiFileId: 'f1', status: 'ok', permissions: undefined }],
        ['f2', { apiFileId: 'f2', status: 'ok', permissions: [] }]
      ])
    );
    resolveApiDatasetPermissionItems.mockResolvedValue(new Map([['f2', []]]));
    applyCollectionPermissionStates.mockResolvedValue({ updated: 1 });

    const stats = await syncCollectionPermissions({
      teamId,
      datasetId,
      collectionIds: [rootId, otherRootId]
    });

    // 先按根 _id 查，再按 parentId 逐层展开；不走全量查询
    expect(collectionFind.mock.calls[0][0]).toMatchObject({ _id: { $in: [rootId, otherRootId] } });
    expect(collectionFind.mock.calls[1][0].parentId.$in).toEqual([rootId]);
    expect(collectionFind.mock.calls[2][0].parentId.$in).toEqual([localFolderId]);
    for (const [filter] of collectionFind.mock.calls) {
      expect(filter).toMatchObject({ teamId, datasetId });
      expect(filter).not.toHaveProperty('apiFileId');
    }
    expect(fetchApiFilePermissions).toHaveBeenCalledWith(
      expect.objectContaining({ apiFileIds: ['f1', 'f2'] })
    );
    expect(stats).toEqual({ checked: 2, updated: 1, skipped: 1, failed: 0 });
  });

  it('returns zeros without querying when no targeted root id is valid', async () => {
    const stats = await syncCollectionPermissions({
      teamId,
      datasetId,
      collectionIds: ['not-an-objectid', '']
    });

    expect(stats).toEqual({ checked: 0, updated: 0, skipped: 0, failed: 0 });
    expect(collectionFind).not.toHaveBeenCalled();
    expect(fetchApiFilePermissions).not.toHaveBeenCalled();
  });

  it('deduplicates targeted roots before querying', async () => {
    const rootId = '64b7f4c2f1a2b3c4d5e6f7a1';
    const otherRootId = '64b7f4c2f1a2b3c4d5e6f7a2';

    await syncCollectionPermissions({
      teamId,
      datasetId,
      collectionIds: [rootId, rootId, otherRootId]
    });

    const firstFilter = collectionFind.mock.calls[0][0] as { _id: { $in: string[] } };
    expect(firstFilter._id.$in).toHaveLength(2);
    expect(new Set(firstFilter._id.$in)).toEqual(new Set([rootId, otherRootId]));
  });

  it('stops on a dirty parentId cycle instead of looping forever', async () => {
    const rootId = '64b7f4c2f1a2b3c4d5e6f7a1';
    // 脏数据：节点把自己挂成了自己的孩子，visited 去重后不再追加 frontier
    const rootRow = {
      _id: rootId,
      apiFileId: 'f1',
      type: 'folder',
      parentId: rootId,
      inheritPermission: false
    };
    mockCollectionFind({ roots: [rootRow], children: [rootRow] });

    await syncCollectionPermissions({ teamId, datasetId, collectionIds: [rootId] });

    expect(collectionFind).toHaveBeenCalledTimes(2);
    expect(fetchApiFilePermissions).toHaveBeenCalledWith(
      expect.objectContaining({ apiFileIds: ['f1'] })
    );
  });

  it('aborts before fetching when the dataset lease is already lost', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      syncCollectionPermissions({
        teamId,
        datasetId,
        lease: { signal: controller.signal, assertValid: vi.fn() }
      })
    ).rejects.toMatchObject({ name: 'PermissionSyncCancelledError' });
    expect(fetchApiFilePermissions).not.toHaveBeenCalled();
  });

  it('does not write when the dataset lease is lost after fetching', async () => {
    const leaseError = new Error('lease lost');
    // 起始、解析前、构建 states 前各检查一次；第三次起失败 → 不进入 writer
    const assertValid = vi
      .fn()
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(undefined)
      .mockImplementation(() => {
        throw leaseError;
      });
    mockCollectionFind({
      all: [{ _id: 'c1', apiFileId: 'f1', type: 'file', parentId: null, inheritPermission: true }]
    });
    fetchApiFilePermissions.mockResolvedValue(
      new Map([['f1', { apiFileId: 'f1', status: 'ok', permissions: [] }]])
    );
    resolveApiDatasetPermissionItems.mockResolvedValue(new Map([['f1', []]]));

    await expect(
      syncCollectionPermissions({
        teamId,
        datasetId,
        lease: { signal: new AbortController().signal, assertValid }
      })
    ).rejects.toMatchObject({ name: 'PermissionSyncCancelledError', cause: leaseError });
    expect(fetchApiFilePermissions).toHaveBeenCalled();
    expect(applyCollectionPermissionStates).not.toHaveBeenCalled();
  });

  it('queries the external permission once for a document and its derived directory', async () => {
    mockCollectionFind({
      all: [
        { _id: 'c1', apiFileId: 'f1', type: 'file', parentId: null, inheritPermission: true },
        {
          _id: 'c2',
          apiFileId: 'f1#dir',
          type: 'folder',
          parentId: null,
          inheritPermission: true,
          metadata: { apiFileSourceId: 'f1' }
        }
      ]
    });
    const target: CollaboratorItemType[] = [{ tmbId: 'tmb-1', permission: ReadRoleVal }];
    fetchApiFilePermissions.mockResolvedValue(
      new Map([['f1', { apiFileId: 'f1', status: 'ok', permissions: target }]])
    );
    resolveApiDatasetPermissionItems.mockResolvedValue(new Map([['f1', target]]));

    await syncCollectionPermissions({ teamId, datasetId });

    // 派生目录用 metadata.apiFileSourceId 还原真实外部 ID：只拉一次，两条 collection 共用结论
    expect(fetchApiFilePermissions).toHaveBeenCalledWith(
      expect.objectContaining({ apiFileIds: ['f1'] })
    );
    expect(resolveApiDatasetPermissionItems).toHaveBeenCalledWith(
      expect.objectContaining({ itemsByFileId: new Map([['f1', target]]) })
    );
    const [states] = applyCollectionPermissionStates.mock.calls[0] as [
      { states: { collectionId: string; collaborators: CollaboratorItemType[] }[] }
    ];
    expect(states.states.map((state) => state.collectionId)).toEqual(['c1', 'c2']);
    for (const state of states.states) {
      expect(state.collaborators).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tmbId: 'tmb-1', permission: ReadRoleVal }),
          expect.objectContaining({ tmbId: 'owner-tmb', permission: OwnerRoleVal })
        ])
      );
    }
  });

  it('resolves a legacy derived directory from mount evidence but leaves a real #dir node alone', async () => {
    mockCollectionFind({
      all: [
        { _id: 'c1', apiFileId: 'f1', type: 'apiFile', parentId: 'c2', inheritPermission: true },
        { _id: 'c2', apiFileId: 'f1#dir', type: 'folder', parentId: null, inheritPermission: true },
        // 没有挂载证据的同名节点：外部可能真的就叫 f9#dir，不能裁后缀
        { _id: 'c3', apiFileId: 'f9#dir', type: 'folder', parentId: null, inheritPermission: true }
      ]
    });
    fetchApiFilePermissions.mockResolvedValue(
      new Map([
        ['f1', { apiFileId: 'f1', status: 'ok', permissions: [] }],
        ['f9#dir', { apiFileId: 'f9#dir', status: 'ok', permissions: [] }]
      ])
    );
    resolveApiDatasetPermissionItems.mockResolvedValue(
      new Map([
        ['f1', []],
        ['f9#dir', []]
      ])
    );

    await syncCollectionPermissions({ teamId, datasetId });

    expect(fetchApiFilePermissions).toHaveBeenCalledWith(
      expect.objectContaining({ apiFileIds: ['f1', 'f9#dir'] })
    );
    const [states] = applyCollectionPermissionStates.mock.calls[0] as [
      { states: { collectionId: string }[] }
    ];
    expect(states.states.map((state) => state.collectionId)).toEqual(['c1', 'c2', 'c3']);
  });
});
