import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildApiFileRecords,
  buildApiFileTree,
  type ApiFileTreeNode,
  toApiFileDirId,
  type ApiFileTreeSeed
} from '@fastgpt/service/core/dataset/apiDataset/tree';
import { createRemoteTree, generateRemoteTree } from '@test/fixtures/apiDataset/tree';

/** 造一个 listFiles 返回的 server 节点；name 刻意与 id 不同，用于断言 name 被原样透传 */
const file = (id: string, type: 'file' | 'folder', hasChild = false): ApiFileTreeSeed => ({
  id,
  name: `name-${id}`,
  type,
  hasChild
});

/** 4 层树：l1(folder) > l2(folder) > l3(folder) > l4(file) */
const mockFourLevelTree = (listFiles: ReturnType<typeof vi.fn>) => {
  listFiles.mockImplementation(async ({ parentId }: { parentId: string }) => {
    if (parentId === 'l1') return [file('l2', 'folder', true)];
    if (parentId === 'l2') return [file('l3', 'folder', true)];
    if (parentId === 'l3') return [file('l4', 'file')];
    return [];
  });
};

describe('buildApiFileTree', () => {
  const listFiles = vi.fn();
  // 遍历仅使用 listFiles；其余 provider 方法以最小桩满足接口契约。
  const request: Parameters<typeof buildApiFileTree>[0]['request'] = {
    listFiles,
    getFileContent: vi.fn(),
    getFilePreviewUrl: vi.fn(),
    getFileDetail: vi.fn(),
    getFileRawId: (id) => id
  };

  beforeEach(() => {
    listFiles.mockReset();
  });

  it('T1-1: 4 层树父先子后返回，depth 与 serverParentId 逐层正确', async () => {
    mockFourLevelTree(listFiles);

    const nodes = await buildApiFileTree({ request, seeds: [file('l1', 'folder', true)] });

    expect(
      nodes.map((node) => [node.serverId, node.name, node.type, node.depth, node.serverParentId])
    ).toEqual([
      ['l1', 'name-l1', 'folder', 0, null],
      ['l2', 'name-l2', 'folder', 1, 'l1'],
      ['l3', 'name-l3', 'folder', 2, 'l2'],
      ['l4', 'name-l4', 'file', 3, 'l3']
    ]);
    expect(listFiles.mock.calls.map((call) => call[0])).toEqual([
      { parentId: 'l1' },
      { parentId: 'l2' },
      { parentId: 'l3' }
    ]);
  });

  it.each(['base-path', undefined])('显式 listId=%s 决定目录枚举位置', async (listId) => {
    listFiles.mockResolvedValue([]);
    const nodes = await buildApiFileTree({
      request,
      seeds: [{ ...file('custom-root', 'folder', true), listId }]
    });
    expect(listFiles).toHaveBeenCalledExactlyOnceWith({ parentId: listId });
    expect(nodes).toEqual([
      expect.objectContaining({
        serverId: 'custom-root',
        type: 'folder',
        name: 'name-custom-root',
        depth: 0,
        serverParentId: null
      })
    ]);
  });

  it('syncChildren=false 且 expandChildren=false 的占位祖先种子不展开子级，但显式子种子会挂到其下', async () => {
    listFiles.mockImplementation(async ({ parentId }: { parentId: string }) => {
      if (parentId === 'child') return [file('leaf', 'file')];
      return [];
    });
    const nodes = await buildApiFileTree({
      request,
      seeds: [
        { ...file('ancestor', 'folder', true), syncChildren: false, expandChildren: false },
        { ...file('child', 'folder', true), serverParentId: 'ancestor' }
      ]
    });
    expect(listFiles).toHaveBeenCalledExactlyOnceWith({ parentId: 'child' });
    expect(
      nodes.map(({ serverId, serverParentId, depth, syncChildren }) => [
        serverId,
        serverParentId,
        depth,
        syncChildren
      ])
    ).toEqual([
      ['ancestor', null, 0, false],
      ['child', 'ancestor', 1, undefined],
      ['leaf', 'child', 2, undefined]
    ]);
  });

  it.each([
    { name: '空输入', seeds: [], expected: [], parents: [] },
    {
      name: '无子目录',
      seeds: [file('empty-folder', 'folder')],
      expected: [['empty-folder', 'empty-folder', 'folder', false]],
      parents: []
    },
    {
      name: '叶子正文',
      seeds: [file('f1', 'file')],
      expected: [['f1', 'f1#dir', 'file', false]],
      parents: []
    },
    {
      name: '重复根只展开一次',
      seeds: [file('dup', 'folder', true), file('dup', 'folder', true)],
      expected: [['dup', 'dup', 'folder', true]],
      parents: ['dup']
    }
  ])('$name：只输出唯一根，按 hasChild 决定是否拉取', async ({ seeds, expected, parents }) => {
    listFiles.mockResolvedValue([]);
    const nodes = await buildApiFileTree({ request, seeds });
    expect(
      nodes.map(({ serverId, dirId, type, hasChild, name, depth, serverParentId }) => [
        serverId,
        dirId,
        type,
        hasChild,
        name,
        depth,
        serverParentId
      ])
    ).toEqual(
      expected.map(([id, dirId, type, hasChild]) => [
        id,
        dirId,
        type,
        hasChild,
        `name-${id}`,
        0,
        null
      ])
    );
    expect(listFiles.mock.calls.map(([args]) => args.parentId)).toEqual(parents);
  });

  it('T1-7b: 子目录先于祖先传入时，以祖先遍历出的层级覆盖根级占位', async () => {
    listFiles.mockImplementation(async ({ parentId }: { parentId: string }) => {
      if (parentId === 'other') return [file('other-file', 'file')];
      if (parentId === 'a') return [file('b', 'folder', true)];
      if (parentId === 'b') return [file('c', 'folder', true), file('sibling', 'file')];
      if (parentId === 'c') return [file('d', 'file')];
      return [];
    });

    const nodes = await buildApiFileTree({
      request,
      seeds: [file('other', 'folder', true), file('b', 'folder', true), file('a', 'folder', true)]
    });

    expect(
      nodes.map(({ serverId, serverParentId, depth }) => [serverId, serverParentId, depth])
    ).toEqual([
      ['other', null, 0],
      ['a', null, 0],
      ['other-file', 'other', 1],
      ['b', 'a', 1],
      ['c', 'b', 2],
      ['sibling', 'b', 2],
      ['d', 'c', 3]
    ]);
    expect(listFiles.mock.calls.map((call) => call[0])).toEqual([
      { parentId: 'other' },
      { parentId: 'b' },
      { parentId: 'c' },
      { parentId: 'a' }
    ]);
  });

  it('T1-7c: provider 返回祖先回环时不改写为循环层级', async () => {
    listFiles.mockImplementation(async ({ parentId }: { parentId: string }) => {
      if (parentId === 'a') return [file('b', 'folder', true)];
      if (parentId === 'b') return [file('a', 'folder', true)];
      return [];
    });

    const nodes = await buildApiFileTree({ request, seeds: [file('a', 'folder', true)] });

    expect(
      nodes.map(({ serverId, serverParentId, depth }) => [serverId, serverParentId, depth])
    ).toEqual([
      ['a', null, 0],
      ['b', 'a', 1]
    ]);
    expect(listFiles).toHaveBeenCalledTimes(2);
  });

  it('skips unknown-type seeds and unknown recursive children without fetching their children while keeping file nodes with hasChild', async () => {
    const unknownSeed: ApiFileTreeSeed = JSON.parse(
      JSON.stringify({
        id: 'future-root',
        name: 'Future Root',
        type: 'future',
        hasChild: true
      })
    );
    const unknownChild: ApiFileTreeSeed = JSON.parse(
      JSON.stringify({
        id: 'future-child',
        name: 'Future Child',
        type: 'future',
        hasChild: true
      })
    );

    listFiles.mockImplementation(async ({ parentId }: { parentId: string }) => {
      if (parentId === 'future-root') return [file('leaked-root-child', 'file')];
      if (parentId === 'future-child') return [file('leaked-nested-child', 'file')];
      if (parentId === 'doc-with-child') return [unknownChild, file('doc-sub-file', 'file')];
      return [];
    });

    // 默认策略（供 Pro 全量/定时同步删除对账使用）：根级与嵌套未知节点均直接抛错中止，防止不完整快照触发误删。
    await expect(
      buildApiFileTree({
        request,
        seeds: [unknownSeed, file('doc-with-child', 'file', true)]
      })
    ).rejects.toThrow('Unsupported API file item type');
    await expect(
      buildApiFileTree({
        request,
        seeds: [file('doc-with-child', 'file', true)]
      })
    ).rejects.toThrow('Unsupported API file item type');

    listFiles.mockClear();
    // 显式 onUnknownNode: 'skip'（供新增导入使用）：跳过未知节点不拉取子级，保留合法的带子项 file。
    const nodes = await buildApiFileTree({
      request,
      seeds: [unknownSeed, file('doc-with-child', 'file', true)],
      onUnknownNode: 'skip'
    });
    const records = buildApiFileRecords(nodes);

    // 未知节点不得触发子级拉取，且不得生成自身或 #dir 派生目录及子文件记录
    expect(listFiles).toHaveBeenCalledExactlyOnceWith({ parentId: 'doc-with-child' });
    expect(nodes.map((node) => [node.serverId, node.type, node.dirId])).toEqual([
      ['doc-with-child', 'file', 'doc-with-child#dir'],
      ['doc-sub-file', 'file', 'doc-sub-file#dir']
    ]);
    expect(records.map((record) => [record.apiFileId, record.type, record.parentDirId])).toEqual([
      ['doc-with-child#dir', 'folder', null],
      ['doc-with-child', 'file', 'doc-with-child#dir'],
      ['doc-sub-file', 'file', 'doc-with-child#dir']
    ]);
    const invalidRecordNode: ApiFileTreeNode = JSON.parse(
      JSON.stringify({
        serverId: 'future-node',
        serverParentId: null,
        dirId: 'future-node',
        type: 'future',
        name: 'Future',
        depth: 0,
        hasChild: true
      })
    );
    expect(() => buildApiFileRecords([invalidRecordNode])).toThrow(
      'Unsupported API file item type'
    );
  });

  it('T1-8: listFiles reject 时异常上抛', async () => {
    listFiles.mockRejectedValue(new Error('list files failed'));

    await expect(
      buildApiFileTree({ request, seeds: [file('l1', 'folder', true)] })
    ).rejects.toThrow('list files failed');
  });
  it('列表返回的 updateTime 透传到正文记录，目录记录不携带', async () => {
    const updateTime = '2024-11-26T03:05:24.759Z';
    listFiles.mockResolvedValueOnce([{ ...file('doc', 'file'), updateTime }]);

    const records = buildApiFileRecords(
      await buildApiFileTree({ request, seeds: [file('root', 'folder', true)] })
    );

    expect(records.find((record) => record.type === 'file')).toMatchObject({
      apiFileId: 'doc',
      updateTime
    });
    expect(records.find((record) => record.type === 'folder')).not.toHaveProperty('updateTime');
  });
  it('原始数字时间规整为字符串，非法或缺失时间省略字段', async () => {
    listFiles.mockResolvedValueOnce([
      { ...file('numeric', 'file'), updateTime: 1735689600 },
      { ...file('invalid', 'file'), updateTime: {} },
      file('missing', 'file')
    ]);

    const records = buildApiFileRecords(
      await buildApiFileTree({ request, seeds: [file('root', 'folder', true)] })
    );

    expect(records.find((record) => record.apiFileId === 'numeric')?.updateTime).toBe(
      '1735689600'
    );
    expect(records.find((record) => record.apiFileId === 'invalid')).not.toHaveProperty(
      'updateTime'
    );
    expect(records.find((record) => record.apiFileId === 'missing')).not.toHaveProperty(
      'updateTime'
    );
  });
  it('自动祖先占位被显式种子升级后补齐远端时间', async () => {
    const updateTime = '2024-11-26T03:05:24.759Z';
    listFiles.mockResolvedValue([]);

    const records = buildApiFileRecords(
      await buildApiFileTree({
        request,
        seeds: [
          { ...file('doc', 'file', true), isAutoAncestor: true, expandChildren: false },
          { ...file('doc', 'file'), updateTime }
        ]
      })
    );

    expect(records.find((record) => record.type === 'file')?.updateTime).toBe(updateTime);
  });
  it('4 万文件无遗漏、无重复，所有父目录都先于子记录生成', async () => {
    const tree = createRemoteTree(
      generateRemoteTree({ folderCounts: [4, 10, 10], filesPerLeaf: 100 })
    );
    listFiles.mockImplementation(async ({ parentId }) =>
      (tree.children.get(parentId) ?? []).map((node) =>
        file(node.key, node.type === 'folder' ? 'folder' : 'file', node.type === 'folder')
      )
    );
    const nodes = await buildApiFileTree({ request, seeds: [file('root', 'folder', true)] });
    const records = buildApiFileRecords(nodes);
    expect(listFiles).toHaveBeenCalledTimes(445);
    expect(records).toHaveLength(40445);
    expect(records.filter(({ type }) => type === 'file')).toHaveLength(40000);
    expect(new Set(records.map(({ apiFileId }) => apiFileId)).size).toBe(records.length);
    const directories = new Set<string>();
    for (const record of records) {
      if (record.parentDirId !== null) expect(directories.has(record.parentDirId)).toBe(true);
      if (record.type === 'folder') directories.add(record.apiFileId);
    }
  });
});

describe('buildApiFileRecords', () => {
  const node = (overrides: Partial<ApiFileTreeNode> = {}): ApiFileTreeNode => ({
    serverId: 'dir',
    serverParentId: null,
    dirId: 'dir',
    type: 'folder',
    name: 'Directory',
    depth: 0,
    hasChild: true,
    ...overrides
  });

  it('folder / 带子文档的 file / 普通 file 产出各自的记录', () => {
    const records = buildApiFileRecords([
      node(),
      node({ serverId: 'doc', dirId: 'doc#dir', type: 'file', serverParentId: 'dir', depth: 1 }),
      node({
        serverId: 'plain',
        dirId: 'plain#dir',
        type: 'file',
        hasChild: false,
        serverParentId: 'dir',
        depth: 1
      }),
      node({
        serverId: 'child',
        dirId: 'child#dir',
        type: 'file',
        hasChild: false,
        serverParentId: 'doc',
        depth: 2
      })
    ]);

    expect(
      records.map((record) => [
        record.apiFileId,
        record.apiFileParentId,
        record.parentDirId,
        record.type,
        record.depth
      ])
    ).toEqual([
      ['dir', null, null, 'folder', 0],
      ['doc#dir', 'dir', 'dir', 'folder', 1],
      ['doc', 'dir', 'doc#dir', 'file', 1],
      ['plain', 'dir', 'dir', 'file', 1],
      ['child', 'doc', 'doc#dir', 'file', 2]
    ]);
  });

  it('派生目录 id 与 provider id 冲突时拒绝生成记录', () => {
    expect(() =>
      buildApiFileRecords([
        node({ serverId: 'doc', dirId: 'doc#dir', type: 'file' }),
        node({ serverId: 'doc#dir', dirId: 'doc#dir', hasChild: false })
      ])
    ).toThrow('Api file directory id conflicts with provider id: doc#dir');
  });

  it('空输入不生成记录，缺失父节点回退到根目录', () => {
    expect(buildApiFileRecords([])).toEqual([]);
    expect(buildApiFileRecords([node({ serverParentId: 'missing', hasChild: false })])).toEqual([
      {
        sourceId: 'dir',
        apiFileId: 'dir',
        apiFileParentId: 'missing',
        parentDirId: null,
        type: 'folder',
        name: 'Directory',
        depth: 0
      }
    ]);
  });
});

describe('toApiFileDirId', () => {
  it.each(['folder', 'file'] as const)('%s 保持旧数据目录 ID 约定', (type) => {
    expect(toApiFileDirId('doc', type)).toBe(type === 'folder' ? 'doc' : 'doc#dir');
  });
});
