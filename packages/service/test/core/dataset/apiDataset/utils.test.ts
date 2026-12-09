import { describe, expect, it } from 'vitest';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  API_FILE_UPDATE_TIME_METADATA_KEY,
  API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY,
  buildApiFileParentUpdates,
  buildApiFileSyncMetadata,
  buildApiFileUpdateTimeMetadata,
  canSkipApiFileContentSync,
  canSyncApiFileByUpdateTime,
  createApiFileSourceResolver,
  getApiFileUpdateTimeSourceKey,
  LEGACY_SYSTEM_ROOT_API_FILE_ID,
  normalizeApiFileUpdateTimeMetadata,
  planLegacyApiFileFolders,
  getApiFileSyncRootIds,
  resolveApiFileRecordParent,
  resolveApiFileUpdateTimeMetadata,
  type ApiFileLocalCollection
} from '@fastgpt/service/core/dataset/apiDataset/utils';
import type { ApiDatasetServerType } from '@fastgpt/global/core/dataset/apiDataset/type';
import type { ApiFileRecord } from '@fastgpt/service/core/dataset/apiDataset/tree';

const record = (overrides: Partial<ApiFileRecord> = {}): ApiFileRecord => ({
  sourceId: 'doc',
  apiFileId: 'doc',
  apiFileParentId: null,
  parentDirId: null,
  type: 'file',
  name: 'Document',
  depth: 0,
  ...overrides
});
const collection = (overrides: Partial<ApiFileLocalCollection> = {}): ApiFileLocalCollection => ({
  _id: 'local-doc',
  apiFileId: 'doc',
  type: DatasetCollectionTypeEnum.apiFile,
  parentId: null,
  ...overrides
});

describe('resolveApiFileRecordParent', () => {
  it.each([undefined, 'selected-parent'])(
    '根级记录落位与已有位置保留规则：%s',
    (targetParentId) => {
      expect(
        resolveApiFileRecordParent({ record: record(), idMap: new Map(), targetParentId })
      ).toEqual({
        parentId: targetParentId ?? null,
        apiFileParentId: null,
        preserveExistingPlacement: !targetParentId
      });
    }
  );
  it('syncAll=true 时根级记录落到知识库根且不保留旧父级位置', () => {
    expect(
      resolveApiFileRecordParent({
        record: record(),
        idMap: new Map(),
        syncAll: true
      })
    ).toEqual({
      parentId: null,
      apiFileParentId: null,
      preserveExistingPlacement: false
    });
  });
  it('缺失目录不回退到根，正文派生目录不因远端父级为空而跳过', () => {
    expect(
      resolveApiFileRecordParent({ record: record({ parentDirId: 'doc#dir' }), idMap: new Map() })
        .parentId
    ).toBeUndefined();
    expect(
      resolveApiFileRecordParent({
        record: record({ parentDirId: 'doc#dir' }),
        idMap: new Map([['doc#dir', 'derived']])
      })
    ).toEqual({
      parentId: 'derived',
      apiFileParentId: null,
      preserveExistingPlacement: false
    });
  });
});

describe('buildApiFileParentUpdates', () => {
  it.each([null, 'manual-parent'])('局部根正文失去子级后移回派生目录原位置：%s', (parentId) => {
    expect(
      buildApiFileParentUpdates({
        records: [record()],
        idMap: new Map(),
        collections: [
          collection({ parentId: 'derived', apiFileParentId: 'obsolete' }),
          collection({
            _id: 'derived',
            apiFileId: 'doc#dir',
            type: DatasetCollectionTypeEnum.folder,
            parentId,
            metadata: { apiFileSourceId: 'doc' }
          })
        ]
      })
    ).toEqual([
      {
        _id: 'local-doc',
        type: DatasetCollectionTypeEnum.apiFile,
        inheritPermission: undefined,
        oldParentId: 'derived',
        newParentId: parentId,
        apiFileParentId: null
      }
    ]);
  });
  it('兼容有正文挂载证据的历史派生目录，不依赖来源字段存在', () => {
    expect(
      buildApiFileParentUpdates({
        records: [record()],
        idMap: new Map(),
        collections: [
          collection({ parentId: 'derived' }),
          collection({
            _id: 'derived',
            apiFileId: 'doc#dir',
            type: DatasetCollectionTypeEnum.folder
          })
        ]
      })[0].newParentId
    ).toBeNull();
  });
  it.each([
    'remote-directory-retained',
    'different-source',
    'file-parent',
    'manual-folder',
    'folder-record'
  ])('不折叠非派生目录或仍被远端保留的目录：%s', (scenario) => {
    const directory = collection({
      _id: 'parent',
      apiFileId: scenario === 'manual-folder' ? 'manual' : 'doc#dir',
      type:
        scenario === 'file-parent'
          ? DatasetCollectionTypeEnum.apiFile
          : DatasetCollectionTypeEnum.folder,
      metadata: { apiFileSourceId: scenario === 'different-source' ? 'doc#dir' : 'doc' }
    });
    const records = [record({ type: scenario === 'folder-record' ? 'folder' : 'file' })];
    if (scenario === 'remote-directory-retained')
      records.push(record({ sourceId: 'doc#dir', apiFileId: 'doc#dir', type: 'folder' }));
    expect(
      buildApiFileParentUpdates({
        records,
        idMap: new Map(),
        collections: [collection({ parentId: 'parent' }), directory]
      })
    ).toEqual([]);
  });
  it('正文移入新派生目录并清除旧远端父字段；再次执行无更新', () => {
    const records = [record({ parentDirId: 'doc#dir' })];
    const idMap = new Map([['doc#dir', 'derived']]);
    expect(
      buildApiFileParentUpdates({
        records,
        idMap,
        collections: [collection({ apiFileParentId: 'obsolete' })]
      })
    ).toEqual([
      {
        _id: 'local-doc',
        type: DatasetCollectionTypeEnum.apiFile,
        inheritPermission: undefined,
        oldParentId: null,
        newParentId: 'derived',
        apiFileParentId: null
      }
    ]);
    expect(
      buildApiFileParentUpdates({
        records,
        idMap,
        collections: [collection({ parentId: 'derived' })]
      })
    ).toEqual([]);
  });
  it('新记录、导入根和父层写入失败均不产生错误移动', () => {
    expect(
      buildApiFileParentUpdates({ records: [record()], idMap: new Map(), collections: [] })
    ).toEqual([]);
    expect(
      buildApiFileParentUpdates({
        records: [record()],
        idMap: new Map(),
        collections: [collection({ parentId: 'manual' })]
      })
    ).toEqual([]);
    expect(
      buildApiFileParentUpdates({
        records: [record({ parentDirId: 'missing' })],
        idMap: new Map(),
        collections: [collection()]
      })
    ).toEqual([]);
  });
});

describe('createApiFileSourceResolver', () => {
  it('真实目录 folder 与 folder#dir 并存时不误判为派生目录', () => {
    const folder = collection({
      _id: 'folder-id',
      apiFileId: 'folder',
      type: DatasetCollectionTypeEnum.folder
    });
    const suffixFolder = collection({
      _id: 'suffix-folder-id',
      apiFileId: 'folder#dir',
      type: DatasetCollectionTypeEnum.folder
    });
    const resolver = createApiFileSourceResolver([folder, suffixFolder]);
    expect(resolver.getSourceId(folder)).toBe('folder');
    expect(resolver.isDerivedFolder(folder)).toBe(false);
    expect(resolver.getSourceId(suffixFolder)).toBe('folder#dir');
    expect(resolver.isDerivedFolder(suffixFolder)).toBe(false);
  });

  it('带 apiFileSourceId 或可证明父子关系的目录识别为派生目录', () => {
    const modernDerived = collection({
      _id: 'modern-dir',
      apiFileId: 'doc-a#dir',
      type: DatasetCollectionTypeEnum.folder,
      metadata: { apiFileSourceId: 'doc-a' }
    });
    const legacyDerived = collection({
      _id: 'legacy-dir',
      apiFileId: 'doc-b#dir',
      type: DatasetCollectionTypeEnum.folder
    });
    const legacyDoc = collection({
      _id: 'legacy-doc',
      apiFileId: 'doc-b',
      parentId: 'legacy-dir',
      type: DatasetCollectionTypeEnum.apiFile
    });
    const resolver = createApiFileSourceResolver([modernDerived, legacyDerived, legacyDoc]);
    expect(resolver.getSourceId(modernDerived)).toBe('doc-a');
    expect(resolver.isDerivedFolder(modernDerived)).toBe(true);
    expect(resolver.getSourceId(legacyDerived)).toBe('doc-b');
    expect(resolver.isDerivedFolder(legacyDerived)).toBe(true);
    expect(resolver.getSourceId(legacyDoc)).toBe('doc-b');
    expect(resolver.isDerivedFolder(legacyDoc)).toBe(false);
  });
});

describe('getApiFileSyncRootIds', () => {
  it('真实远端 doc#dir 目录不会仅因存在同名正文就被误归并', () => {
    expect(
      getApiFileSyncRootIds([
        collection({
          _id: 'real-folder',
          apiFileId: 'doc#dir',
          type: DatasetCollectionTypeEnum.folder
        }),
        collection(),
        collection({
          apiFileId: undefined,
          type: DatasetCollectionTypeEnum.folder,
          metadata: { apiFileSourceId: 'manual' }
        })
      ])
    ).toEqual(['doc#dir', 'doc']);
  });
  it('历史正文尚未重挂时，可由子文档挂载关系证明派生目录来源', () => {
    expect(
      getApiFileSyncRootIds([
        collection({
          _id: 'derived',
          apiFileId: 'doc#dir',
          type: DatasetCollectionTypeEnum.folder
        }),
        collection(),
        collection({
          _id: 'child',
          apiFileId: 'child',
          apiFileParentId: 'doc',
          parentId: 'derived'
        })
      ])
    ).toEqual(['doc']);
  });

  it('新目录无正文时仍使用远端 sourceId，后代不会被错误当作导入根', () => {
    expect(
      getApiFileSyncRootIds([
        collection({
          apiFileId: 'doc#dir',
          type: DatasetCollectionTypeEnum.folder,
          metadata: { apiFileSourceId: 'doc' }
        }),
        collection({ apiFileId: 'child', apiFileParentId: 'doc' })
      ])
    ).toEqual(['doc']);
  });
  it('历史派生目录和正文归并同一同步根，不裁剪任意真实 provider ID', () => {
    expect(
      getApiFileSyncRootIds([
        collection({
          _id: 'derived',
          apiFileId: 'doc#dir',
          type: DatasetCollectionTypeEnum.folder
        }),
        collection({ parentId: 'derived' }),
        collection({ apiFileId: 'real#dir', type: DatasetCollectionTypeEnum.folder }),
        collection({
          apiFileId: LEGACY_SYSTEM_ROOT_API_FILE_ID,
          type: DatasetCollectionTypeEnum.folder
        }),
        collection({
          apiFileId: 'legacy-child',
          apiFileParentId: LEGACY_SYSTEM_ROOT_API_FILE_ID,
          parentId: 'legacy-root'
        }),
        collection({ apiFileId: undefined })
      ])
    ).toEqual(['doc', 'real#dir', 'legacy-child']);
  });
});

describe('createApiFileSourceResolver', () => {
  it('真实目录显式记录自身来源时，不被其下 V1 同名文档误判为派生目录', () => {
    const realFolder = collection({
      _id: 'real-dir',
      apiFileId: 'custom-doc#dir',
      type: DatasetCollectionTypeEnum.folder,
      metadata: { apiFileSourceId: 'custom-doc#dir' }
    });
    const v1Doc = collection({
      _id: 'v1-doc',
      apiFileId: 'custom-doc',
      type: DatasetCollectionTypeEnum.apiFile,
      parentId: 'real-dir'
    });
    const derivedFolder = collection({
      _id: 'derived-dir',
      apiFileId: 'doc#dir',
      type: DatasetCollectionTypeEnum.folder,
      metadata: { apiFileSourceId: 'doc' }
    });

    const resolver = createApiFileSourceResolver([realFolder, v1Doc, derivedFolder]);
    expect(resolver.getSourceId(realFolder)).toBe('custom-doc#dir');
    expect(resolver.isDerivedFolder(realFolder)).toBe(false);
    expect(resolver.getSourceId(derivedFolder)).toBe('doc');
    expect(resolver.isDerivedFolder(derivedFolder)).toBe(true);
  });
});

describe('planLegacyApiFileFolders', () => {
  const apiDatasetServer = { dingtalkServer: { appKey: 'key', userId: 'user' } };
  const legacy = () =>
    collection({
      type: DatasetCollectionTypeEnum.folder,
      metadata: { custom: 'keep' },
      parentId: 'manual'
    });
  it.each([true, false])(
    '旧正文有子级=%s 时保留目录 ID、子树与 ACL；叶子沿用原位置',
    (hasChild) => {
      const records = hasChild
        ? [record({ apiFileId: 'doc#dir', type: 'folder' }), record({ parentDirId: 'doc#dir' })]
        : [record()];
      const collections = [legacy()];
      const before = JSON.stringify({ records, collections });
      const plan = planLegacyApiFileFolders({ records, collections, apiDatasetServer });
      expect(plan.collections[0]).toMatchObject({
        _id: 'local-doc',
        apiFileId: 'doc#dir',
        parentId: 'manual',
        type: DatasetCollectionTypeEnum.folder,
        metadata: { custom: 'keep', apiFileSourceId: 'doc', apiFileLegacyDocument: true }
      });
      expect(plan.migrations).toEqual([
        {
          collectionId: 'local-doc',
          sourceId: 'doc',
          directoryId: 'doc#dir',
          oldParentId: 'manual',
          inheritPermission: undefined
        }
      ]);
      expect(plan.permissionSources).toEqual(new Map([['doc', 'local-doc']]));
      expect(plan.transientFolderIds).toEqual(new Set(hasChild ? [] : ['doc#dir']));
      if (!hasChild) {
        expect(plan.rootParentIds.get('doc')).toBe('manual');
        expect(
          resolveApiFileRecordParent({
            record: record(),
            idMap: new Map(),
            rootParentIds: plan.rootParentIds
          }).parentId
        ).toBe('manual');
        expect(
          resolveApiFileRecordParent({
            record: record(),
            idMap: new Map(),
            rootParentIds: plan.rootParentIds,
            targetParentId: null
          })
        ).toMatchObject({ parentId: null, preserveExistingPlacement: false });
      }
      expect(JSON.stringify({ records, collections })).toBe(before);
      const retry = planLegacyApiFileFolders({
        records,
        collections: plan.collections,
        apiDatasetServer
      });
      expect(retry.migrations).toEqual([]);
      expect(retry.permissionSources).toEqual(plan.permissionSources);
      const completed = planLegacyApiFileFolders({
        records,
        collections: [...plan.collections, collection()],
        apiDatasetServer
      });
      expect(completed.permissionSources.size).toBe(0);
      expect(completed.transientFolderIds.size).toBe(0);
    }
  );
  it.each([
    undefined,
    { apiServer: { baseUrl: 'https://api.test' } },
    { yuqueServer: { userId: 'user' } },
    { feishuServer: { appId: 'app', folderToken: 'folder' } },
    { ...apiDatasetServer, apiServer: { baseUrl: 'https://api.test' } }
  ])('其他 Provider 或优先配置保持原类型冲突保护：%j', (config) => {
    const collections = [legacy()],
      records = [record()];
    const plan = planLegacyApiFileFolders({ records, collections, apiDatasetServer: config });
    expect(plan.collections).toBe(collections);
    expect(plan.records).toBe(records);
    expect(plan.migrations).toEqual([]);
  });
  it('已有来源标记的真实目录不冒充旧正文，非正文也不转换', () => {
    for (const records of [[record()], [record({ type: 'folder' })]]) {
      const existing = collection({
        type: DatasetCollectionTypeEnum.folder,
        metadata: { apiFileSourceId: 'doc' }
      });
      expect(
        planLegacyApiFileFolders({ records, collections: [existing], apiDatasetServer }).migrations
      ).toEqual([]);
    }
  });
  it.each(['local', 'remote'])('派生身份与 %s 记录冲突时在写入前拒绝', (kind) => {
    const records = [
      record(),
      ...(kind === 'remote' ? [record({ sourceId: 'doc#dir', apiFileId: 'doc#dir' })] : [])
    ];
    const collections = [
      legacy(),
      ...(kind === 'local' ? [collection({ _id: 'other', apiFileId: 'doc#dir' })] : [])
    ];
    expect(() => planLegacyApiFileFolders({ records, collections, apiDatasetServer })).toThrow(
      'Legacy API file directory identity conflicts'
    );
  });
  it('非兼容派生目录不提供权限复制来源', () => {
    const directory = collection({
      type: DatasetCollectionTypeEnum.folder,
      apiFileId: 'doc#dir',
      metadata: { apiFileSourceId: 'doc' }
    });
    expect(
      planLegacyApiFileFolders({ records: [record()], collections: [directory], apiDatasetServer })
        .permissionSources.size
    ).toBe(0);
  });
});

describe('updateTime prefilter', () => {
  const apiServer: ApiDatasetServerType = {
    apiServer: { baseUrl: 'https://api.example.com' }
  };
  const remoteTime = new Date('2024-11-26T03:05:24.759Z');
  const remoteMs = remoteTime.getTime();
  const sourceKey = 'https://api.example.com|';

  it('仅自定义 API provider 启用', () => {
    expect(canSyncApiFileByUpdateTime(apiServer)).toBe(true);
    expect(canSyncApiFileByUpdateTime({ yuqueServer: { userId: 'u' } })).toBe(false);
    expect(canSyncApiFileByUpdateTime({ feishuServer: { appId: 'a', folderToken: 'f' } })).toBe(
      false
    );
    expect(
      canSyncApiFileByUpdateTime({
        dingtalkServer: { appKey: 'a', userId: 'u' }
      })
    ).toBe(false);
    expect(canSyncApiFileByUpdateTime(undefined)).toBe(false);
  });

  it('时间元数据只在启用且时间合法时返回毫秒值', () => {
    expect(resolveApiFileUpdateTimeMetadata(apiServer, remoteTime)).toBe(remoteMs);
    expect(resolveApiFileUpdateTimeMetadata(apiServer, undefined)).toBeUndefined();
    expect(resolveApiFileUpdateTimeMetadata(undefined, remoteTime)).toBeUndefined();
    expect(
      resolveApiFileUpdateTimeMetadata({ yuqueServer: { userId: 'u' } }, remoteTime)
    ).toBeUndefined();
  });

  it('来源指纹只由地址与目录起点决定', () => {
    expect(getApiFileUpdateTimeSourceKey(apiServer)).toBe('https://api.example.com|');
    expect(
      getApiFileUpdateTimeSourceKey({
        apiServer: { baseUrl: 'https://api.example.com', basePath: 'docs' }
      })
    ).toBe('https://api.example.com|docs');
    // 地址/目录变化必须产生不同指纹；token 轮换不参与
    expect(
      getApiFileUpdateTimeSourceKey({
        apiServer: { baseUrl: 'https://api.other.com', basePath: 'docs' }
      })
    ).toBe('https://api.other.com|docs');
    expect(
      getApiFileUpdateTimeSourceKey({
        apiServer: { baseUrl: 'https://api.example.com', authorization: 'new-token' }
      })
    ).toBe('https://api.example.com|');
    // 非自定义 provider 与未配置统一为空串，使 api ↔ 非 api 切换也视作来源变化
    expect(getApiFileUpdateTimeSourceKey({ yuqueServer: { userId: 'u' } })).toBe('');
    expect(getApiFileUpdateTimeSourceKey(undefined)).toBe('');
  });

  const pairedMetadata = (updateTimeMs = remoteMs, source = sourceKey) => ({
    [API_FILE_UPDATE_TIME_METADATA_KEY]: updateTimeMs,
    [API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]: source
  });

  const syncable = (overrides: Partial<ApiFileLocalCollection> = {}) =>
    collection({
      hashRawText: 'hash',
      metadata: pairedMetadata(),
      ...overrides
    });

  it('时间与已确认时间严格相等时跳过正文', () => {
    expect(
      canSkipApiFileContentSync({
        collection: syncable(),
        apiDatasetServer: apiServer,
        remoteUpdateTime: remoteTime
      })
    ).toBe(true);
  });

  const canSkip = (overrides: Partial<Parameters<typeof canSkipApiFileContentSync>[0]> = {}) =>
    canSkipApiFileContentSync(
      // 显式 undefined 必须原样传入，不能用解构默认值还原成有效时间
      Object.assign(
        { collection: syncable(), apiDatasetServer: apiServer, remoteUpdateTime: remoteTime },
        overrides
      )
    );

  it('任一时间/身份条件不满足都退回正文校验', () => {
    expect(canSkip({ remoteUpdateTime: undefined })).toBe(false);
    expect(canSkip({ remoteUpdateTime: new Date(remoteMs + 1) })).toBe(false);
    expect(canSkip({ apiDatasetServer: undefined })).toBe(false);
    expect(canSkip({ apiDatasetServer: { yuqueServer: { userId: 'u' } } })).toBe(false);
    expect(canSkip({ collection: syncable({ hashRawText: undefined }) })).toBe(false);
    expect(canSkip({ collection: syncable({ metadata: {} }) })).toBe(false);
    expect(
      canSkip({
        collection: syncable({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: 'x' } })
      })
    ).toBe(false);
    expect(canSkip({ collection: syncable({ type: DatasetCollectionTypeEnum.folder }) })).toBe(
      false
    );
  });

  it('标记必须与来源成对：只有时间、只有来源或来源不符都不跳过', () => {
    // 旧任务在清理后回填的无来源标记不可信
    expect(
      canSkip({
        collection: syncable({ metadata: { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs } })
      })
    ).toBe(false);
    expect(
      canSkip({
        collection: syncable({
          metadata: { [API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]: sourceKey }
        })
      })
    ).toBe(false);
    // 同 ID、同时间但来源不同（地址或目录起点变化）必须重读正文
    expect(
      canSkip({
        collection: syncable({ metadata: pairedMetadata(remoteMs, 'https://a.example.com|') })
      })
    ).toBe(false);
    expect(
      canSkip({
        collection: syncable({ metadata: pairedMetadata(remoteMs, 'https://api.example.com|docs') })
      })
    ).toBe(false);
    // 仅轮换凭据不改变来源
    expect(
      canSkip({
        apiDatasetServer: { apiServer: { baseUrl: 'https://api.example.com', authorization: 'new' } }
      })
    ).toBe(true);
  });

  it('标记与来源成对构造/剔除', () => {
    expect(buildApiFileUpdateTimeMetadata(apiServer, remoteTime)).toEqual({
      updateTimeMs: remoteMs,
      sourceKey
    });
    expect(buildApiFileUpdateTimeMetadata(apiServer, undefined)).toBeUndefined();
    expect(buildApiFileUpdateTimeMetadata(undefined, remoteTime)).toBeUndefined();

    expect(buildApiFileSyncMetadata({ other: 'keep' }, undefined)).toEqual({ other: 'keep' });
    expect(
      buildApiFileSyncMetadata(
        { other: 'keep', ...pairedMetadata(remoteMs - 1, 'stale') },
        { updateTimeMs: remoteMs, sourceKey }
      )
    ).toEqual({ other: 'keep', ...pairedMetadata() });
  });

  it('批量创建归一：按 dataset 补来源，非自定义 provider 剔除标记', () => {
    expect(
      normalizeApiFileUpdateTimeMetadata(
        { other: 'keep', [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs },
        apiServer
      )
    ).toEqual({ other: 'keep', ...pairedMetadata() });
    expect(
      normalizeApiFileUpdateTimeMetadata({ ...pairedMetadata(), other: 'keep' }, undefined)
    ).toEqual({ other: 'keep' });
    expect(
      normalizeApiFileUpdateTimeMetadata(
        { [API_FILE_UPDATE_TIME_METADATA_KEY]: remoteMs },
        { yuqueServer: { userId: 'u' } }
      )
    ).toEqual({});
  });
});
