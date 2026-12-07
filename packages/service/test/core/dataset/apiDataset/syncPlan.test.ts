import { describe, expect, it } from 'vitest';
import { Types } from '@fastgpt/service/common/mongo';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  applyApiFileDeleteAncestorProtection,
  buildApiFileSyncPlan,
  orderApiFileDeleteVerification,
  selectApiFileSyncDeleteCandidates
} from '@fastgpt/service/core/dataset/apiDataset/syncPlan';
import type { ApiFileRecord } from '@fastgpt/service/core/dataset/apiDataset/tree';
import type { ApiFileLocalCollection } from '@fastgpt/service/core/dataset/apiDataset/utils';

const local = (
  apiFileId?: string,
  fields: Partial<ApiFileLocalCollection & { name: string }> = {}
) => ({
  _id: new Types.ObjectId(),
  name: apiFileId ?? 'manual',
  type: DatasetCollectionTypeEnum.folder,
  apiFileId,
  parentId: null,
  ...fields
});
const record = (apiFileId: string, fields: Partial<ApiFileRecord> = {}): ApiFileRecord => ({
  apiFileId,
  sourceId: apiFileId,
  apiFileParentId: null,
  parentDirId: null,
  depth: 0,
  type: 'folder',
  name: apiFileId,
  ...fields
});
/** 旧组合语义（候选筛选后立即做祖先保护），仅用于锁定拆分前的既有行为。 */
const composedDeletes = <T extends ApiFileLocalCollection>({
  candidates,
  collections,
  expectedFileIds
}: {
  candidates: ApiFileLocalCollection[];
  collections: T[];
  expectedFileIds?: Set<string>;
}) =>
  applyApiFileDeleteAncestorProtection({
    deletes: selectApiFileSyncDeleteCandidates({ candidates, collections, expectedFileIds }),
    collections
  });

describe('buildApiFileSyncPlan', () => {
  it('一次计算目录、文件、改名、移动、删除与内容候选，规划不修改输入或已提交映射', () => {
    const manual = local();
    const oldFolder = local('oldFolder', { parentId: null });
    const oldFile = local('oldFile', {
      type: DatasetCollectionTypeEnum.apiFile,
      parentId: oldFolder._id,
      apiFileParentId: 'oldFolder',
      inheritPermission: true
    });
    const gone = local('gone', { parentId: null });
    const collections = [manual, oldFolder, oldFile, gone];
    const records = [
      record('newFolder'),
      record('oldFolder', { name: 'folder renamed' }),
      record('oldFile', {
        type: 'file',
        name: 'file renamed',
        apiFileParentId: 'newFolder',
        parentDirId: 'newFolder',
        depth: 1
      }),
      record('newFile', { type: 'file', parentDirId: 'newFolder', depth: 1 })
    ];
    const before = JSON.stringify({ collections, records });
    const plan = buildApiFileSyncPlan({ collections, records, syncAll: true });
    const newFolderId = String(plan.folders[0].id);
    expect(JSON.stringify({ collections, records })).toBe(before);
    expect(plan.idMap.has('newFolder')).toBe(false);
    expect(plan.missingFiles.map((item) => item.apiFileId)).toEqual(['newFile']);
    expect(plan.existingFileIds).toEqual(['oldFile']);
    expect(plan.existingCount).toBe(2);
    expect(plan.renames.map((item) => [item.apiFileId, item.name])).toEqual([
      ['oldFolder', 'folder renamed'],
      ['oldFile', 'file renamed']
    ]);
    expect(plan.parentUpdates).toContainEqual(
      expect.objectContaining({
        _id: String(oldFile._id),
        oldParentId: String(oldFolder._id),
        newParentId: newFolderId,
        apiFileParentId: 'newFolder',
        inheritPermission: true
      })
    );
    expect(plan.parentChanges).toContainEqual({ id: newFolderId, parentId: null });
    expect(plan.deleteCandidates).toEqual([gone]);
  });

  it('导入根文档新增子级时预规划派生目录和正文移动，局部根保持用户位置', () => {
    const manual = local();
    const body = local('doc', { type: DatasetCollectionTypeEnum.apiFile, parentId: manual._id });
    const plan = buildApiFileSyncPlan({
      collections: [manual, body],
      records: [
        record('doc#dir', { sourceId: 'doc' }),
        record('doc', { type: 'file', parentDirId: 'doc#dir', depth: 1 }),
        record('child', { type: 'file', parentDirId: 'doc#dir', apiFileParentId: 'doc', depth: 1 })
      ]
    });
    expect(plan.parentChanges).toEqual([
      { id: String(plan.folders[0].id), parentId: null },
      { id: String(body._id), parentId: String(plan.folders[0].id) }
    ]);
    expect(plan.existingFileIds).toEqual(['doc']);
    expect(plan.missingFiles.map((item) => item.apiFileId)).toEqual(['child']);
    const unchanged = buildApiFileSyncPlan({
      collections: [manual, body],
      records: [record('doc', { type: 'file' })]
    });
    expect(unchanged.parentChanges).toEqual([]);
    expect(unchanged.renames).toEqual([]);
  });

  it('syncAll=false 时由父目录 syncChildren=false 阻断新增文件（含 docA#dir 删正文），syncAll=true 时覆盖残留暂停状态', () => {
    const pausedFolder = local('paused', { syncChildren: false });
    const derivedPaused = local('docA#dir', {
      syncChildren: false,
      metadata: { apiFileSourceId: 'docA' }
    });
    const keptChild = local('childA', {
      type: DatasetCollectionTypeEnum.apiFile,
      parentId: derivedPaused._id,
      apiFileParentId: 'docA'
    });
    const records = [
      record('rootNew', { type: 'file' }),
      record('paused'),
      record('pausedNew', {
        type: 'file',
        parentDirId: 'paused',
        apiFileParentId: 'paused',
        depth: 1
      }),
      record('docA#dir', { sourceId: 'docA' }),
      record('docA', { type: 'file', parentDirId: 'docA#dir', depth: 1 }),
      record('childA', {
        type: 'file',
        parentDirId: 'docA#dir',
        apiFileParentId: 'docA',
        depth: 1
      }),
      record('newChildA', {
        type: 'file',
        parentDirId: 'docA#dir',
        apiFileParentId: 'docA',
        depth: 1
      })
    ];

    const planSyncAllOff = buildApiFileSyncPlan({
      collections: [pausedFolder, derivedPaused, keptChild],
      records,
      syncAll: false
    });
    expect(planSyncAllOff.missingFiles).toEqual([]);
    expect(planSyncAllOff.existingFileIds).toEqual(['childA']);

    const planSyncAllOn = buildApiFileSyncPlan({
      collections: [pausedFolder, derivedPaused, keptChild],
      records,
      syncAll: true
    });
    expect(planSyncAllOn.missingFiles.map((item) => item.apiFileId)).toEqual([
      'rootNew',
      'pausedNew',
      'docA',
      'newChildA'
    ]);

    const planWithBypass = buildApiFileSyncPlan({
      collections: [pausedFolder, derivedPaused, keptChild],
      records,
      syncAll: false,
      alwaysAllowNewFileIds: new Set(['docA'])
    });
    expect(planWithBypass.missingFiles.map((item) => item.apiFileId)).toEqual(['docA']);
  });

  it.each([
    ['folder', DatasetCollectionTypeEnum.apiFile],
    ['file', DatasetCollectionTypeEnum.folder]
  ] as const)('拒绝远端 %s 与本地类型不匹配', (type, localType) => {
    expect(() =>
      buildApiFileSyncPlan({
        records: [record('conflict', { type })],
        collections: [local('conflict', { type: localType })]
      })
    ).toThrow('Api file record type conflicts with existing collection: apiFileId=conflict');
  });

  it('计划缺失父目录时立即报错，空计划不产生操作', () => {
    expect(() =>
      buildApiFileSyncPlan({
        records: [record('child', { parentDirId: 'missing' })],
        collections: []
      })
    ).toThrow('Missing API file parent: child');
    const plan = buildApiFileSyncPlan({ records: [], collections: [] });
    expect(plan.idMap.size).toBe(0);
    for (const field of [
      'folders',
      'missingFiles',
      'existingFileIds',
      'renames',
      'parentUpdates',
      'parentChanges',
      'deleteCandidates'
    ] as const)
      expect(plan[field]).toEqual([]);
  });
});

describe('候选筛选 + 祖先保护的组合语义', () => {
  it('实际移动成功后允许清理旧目录，移动失败时保留整条祖先链', () => {
    const ancestor = local('ancestor');
    const old = local('old', { parentId: ancestor._id });
    const retained = local('retained', {
      parentId: old._id,
      type: DatasetCollectionTypeEnum.apiFile
    });
    const gone = local('gone');
    const candidates = [ancestor, old, gone];
    expect(composedDeletes({ candidates, collections: [ancestor, old, retained, gone] })).toEqual([
      gone
    ]);
    expect(
      composedDeletes({
        candidates,
        collections: [ancestor, old, { ...retained, parentId: null }, gone]
      })
    ).toEqual(candidates);
  });

  it('用户目录和本轮新增节点同样保护仍引用的删除候选，多个引用共享祖先遍历', () => {
    const old = local('old');
    const manual = local(undefined, { parentId: old._id });
    const created = local('created', { parentId: old._id });
    expect(composedDeletes({ candidates: [old], collections: [old, manual, created] })).toEqual([]);
  });

  it('重建后的新 ID、已消失候选及 ID 被复用为其他远端身份均不能误删', () => {
    const old = local('old');
    const replaced = local('old');
    expect(composedDeletes({ candidates: [old], collections: [replaced] })).toEqual([]);
    expect(composedDeletes({ candidates: [old], collections: [] })).toEqual([]);
    expect(
      composedDeletes({
        candidates: [old],
        collections: [{ ...old, apiFileId: 'different' }]
      })
    ).toEqual([]);
  });

  it('历史环和缺失父级不导致无限遍历，纯删除子树无需保护', () => {
    const a = local('a');
    const b = local('b', { parentId: a._id });
    a.parentId = b._id;
    const manual = local(undefined, { parentId: a._id });
    const orphan = local(undefined, { parentId: 'missing' });
    expect(composedDeletes({ candidates: [a, b], collections: [a, b, manual, orphan] })).toEqual(
      []
    );
    expect(composedDeletes({ candidates: [a, b], collections: [a, b] })).toEqual([a, b]);
  });

  it('正文创建失败时保留其派生目录和祖先，正文成功后允许删除临时目录', () => {
    const ancestor = local('ancestor');
    const directory = local('doc#dir', {
      parentId: ancestor._id,
      metadata: { apiFileSourceId: 'doc' }
    });
    const candidates = [ancestor, directory];
    expect(
      composedDeletes({
        candidates,
        collections: candidates,
        expectedFileIds: new Set(['doc'])
      })
    ).toEqual([]);
    const body = local('doc', { type: DatasetCollectionTypeEnum.apiFile, parentId: null });
    expect(
      composedDeletes({
        candidates,
        collections: [...candidates, body],
        expectedFileIds: new Set(['doc'])
      })
    ).toEqual(candidates);
  });
  it('万层祖先链以迭代方式保护，输入保持不变', () => {
    const collections = Array.from({ length: 10000 }, (_, i) => ({
      _id: String(i),
      apiFileId: String(i),
      type: DatasetCollectionTypeEnum.folder,
      parentId: i ? String(i - 1) : null
    }));
    const before = JSON.stringify(collections);
    expect(
      composedDeletes({
        candidates: collections,
        collections: [...collections, local(undefined, { parentId: '9999' })]
      })
    ).toEqual([]);
    expect(JSON.stringify(collections)).toBe(before);
  });
});

describe('orderApiFileDeleteVerification', () => {
  const node = (id: string, parentId: string | null = null) => ({
    _id: id,
    apiFileId: id,
    type: DatasetCollectionTypeEnum.folder,
    parentId
  });

  it('父在子前输入时输出子先于父，父在全部候选子项之后入队，同级保持输入顺序', () => {
    const root = node('root');
    const a = node('a', 'root');
    const b = node('b', 'root');
    const ordered = orderApiFileDeleteVerification([root, a, b]);
    expect(ordered.map((row) => row._id)).toEqual(['a', 'b', 'root']);
  });

  it('多层树上逐层向根推进，父级不在候选内的节点直接视为叶子', () => {
    const grand = node('grand');
    const parent = node('parent', 'grand');
    const child = node('child', 'parent');
    const outside = node('outside', 'kept');
    expect(
      orderApiFileDeleteVerification([grand, parent, child, outside]).map((row) => row._id)
    ).toEqual(['child', 'outside', 'parent', 'grand']);
  });

  it('历史环无法出队时按输入顺序追加到末尾，不漏项', () => {
    const a = node('a', 'b');
    const b = node('b', 'a');
    const leaf = node('leaf');
    expect(orderApiFileDeleteVerification([a, b, leaf]).map((row) => row._id)).toEqual([
      'leaf',
      'a',
      'b'
    ]);
    const before = JSON.stringify([a, b, leaf]);
    orderApiFileDeleteVerification([a, b, leaf]);
    expect(JSON.stringify([a, b, leaf])).toBe(before);
  });

  it('万层链以迭代方式输出叶到根，不修改输入', () => {
    const rows = Array.from({ length: 10000 }, (_, i) => node(String(i), i ? String(i - 1) : null));
    const before = JSON.stringify(rows);
    const ordered = orderApiFileDeleteVerification(rows);
    expect(ordered).toHaveLength(rows.length);
    expect(ordered[0]._id).toBe('9999');
    expect(ordered[ordered.length - 1]._id).toBe('0');
    expect(JSON.stringify(rows)).toBe(before);
  });
});

describe('selectApiFileSyncDeleteCandidates / applyApiFileDeleteAncestorProtection', () => {
  it('候选筛选不做父级保护，保护必须使用复核后的最终保留集合', () => {
    const parent = local('parent');
    const child = local('child', {
      type: DatasetCollectionTypeEnum.apiFile,
      parentId: parent._id
    });

    // 子项仍在本地时，候选筛选阶段父级仍是候选，是否保留交给复核后的保护阶段
    expect(
      selectApiFileSyncDeleteCandidates({ candidates: [parent], collections: [parent, child] })
    ).toEqual([parent]);
    // 详情复核保留子项（暂时查不到）后，父级必须一起保留，避免留下孤儿
    expect(
      applyApiFileDeleteAncestorProtection({ deletes: [parent], collections: [parent, child] })
    ).toEqual([]);
  });

  it('派生目录无保留后代时删除，正文仍挂在其下时被保护', () => {
    const directory = local('doc#dir', { metadata: { apiFileSourceId: 'doc' } });
    const body = local('doc', {
      type: DatasetCollectionTypeEnum.apiFile,
      parentId: directory._id
    });
    expect(
      applyApiFileDeleteAncestorProtection({
        deletes: [directory],
        collections: [directory, body]
      })
    ).toEqual([]);
    // 正文已 re-parent 到根：派生目录失去最后一个后代，可以塌掉
    expect(
      applyApiFileDeleteAncestorProtection({
        deletes: [directory],
        collections: [directory, { ...body, parentId: null }]
      })
    ).toEqual([directory]);
  });

  it('整棵复核删除时全部删除，幸存子项保护整条祖先链', () => {
    const ancestor = local('ancestor');
    const old = local('old', { parentId: ancestor._id });
    const child = local(undefined, { parentId: old._id });
    expect(
      applyApiFileDeleteAncestorProtection({
        deletes: [ancestor, old],
        collections: [ancestor, old, child]
      })
    ).toEqual([]);
    expect(
      applyApiFileDeleteAncestorProtection({
        deletes: [ancestor, old],
        collections: [ancestor, old, { ...child, parentId: null }]
      })
    ).toEqual([ancestor, old]);
  });
});
