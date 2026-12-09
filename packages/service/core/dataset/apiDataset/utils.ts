import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { toApiFileDirId, type ApiFileRecord } from './tree';
import type { ApiDatasetServerType } from '@fastgpt/global/core/dataset/apiDataset/type';

/**
 * 已发布版本（<= v4.17.5）使用的整库同步哨兵节点 ID。
 * 仅在升级过渡期（Pro 先于 App 迁移启动、旧导入客户端滚动发布）的读写边界做兼容，
 * 待全量环境升级至 v4.18.0+ 并完成 SYSTEM_ROOT 清洗后可移除。
 */
export const LEGACY_SYSTEM_ROOT_API_FILE_ID = 'SYSTEM_ROOT';

/** 本地 collection 的身份与父级快照；兼容 lean 字符串和 Mongoose ObjectId。 */
export type ApiFileLocalCollection = {
  _id: unknown;
  apiFileId?: string;
  apiFileParentId?: string | null;
  parentId?: unknown;
  type: DatasetCollectionTypeEnum;
  inheritPermission?: boolean;
  syncChildren?: boolean;
  hashRawText?: string;
  metadata?: Record<string, unknown>;
};

export type ApiFileParentUpdate = {
  _id: string;
  type: DatasetCollectionTypeEnum;
  inheritPermission?: boolean;
  oldParentId: string | null;
  newParentId: string | null;
  apiFileParentId: string | null;
};

export type LegacyApiFileFolderMigration = {
  collectionId: string;
  sourceId: string;
  directoryId: string;
  oldParentId: string | null;
  inheritPermission?: boolean;
};

export type ResolvedApiDatasetProvider =
  | {
      type: 'api';
      basePath: string | undefined;
      server: NonNullable<ApiDatasetServerType['apiServer']>;
    }
  | {
      type: 'yuque';
      basePath: string | undefined;
      server: NonNullable<ApiDatasetServerType['yuqueServer']>;
    }
  | {
      type: 'feishu';
      basePath: string | undefined;
      server: NonNullable<ApiDatasetServerType['feishuServer']>;
    }
  | {
      type: 'dingtalk';
      basePath: string | undefined;
      server: NonNullable<ApiDatasetServerType['dingtalkServer']>;
    };

/** 按统一优先级解析当前生效的数据源 provider 及其配置的目录起点，供请求、导入与同步复用。 */
export const resolveApiDatasetProvider = (
  apiDatasetServer?: ApiDatasetServerType
): ResolvedApiDatasetProvider | undefined => {
  const { apiServer, yuqueServer, feishuServer, dingtalkServer } = apiDatasetServer ?? {};

  if (apiServer) {
    return { type: 'api', basePath: apiServer.basePath || undefined, server: apiServer };
  }
  if (yuqueServer) {
    return { type: 'yuque', basePath: yuqueServer.basePath || undefined, server: yuqueServer };
  }
  if (feishuServer) {
    return {
      type: 'feishu',
      basePath: feishuServer.folderToken || undefined,
      server: feishuServer
    };
  }
  if (dingtalkServer) {
    return {
      type: 'dingtalk',
      basePath: dingtalkServer.rootNodeId || undefined,
      server: dingtalkServer
    };
  }
  return undefined;
};

/** 沿用请求 factory 的配置优先级，旧目录正文兼容只适用于实际启用的钉钉 Provider。 */
export const usesDingtalkDataset = (apiDatasetServer?: ApiDatasetServerType) =>
  resolveApiDatasetProvider(apiDatasetServer)?.type === 'dingtalk';

/**
 * 仅自定义 API 的列表/详情返回稳定、可比较的远端修改时间，可用于 updateTime 预筛。
 * 语雀目录列表用 `new Date()` 伪造时间，飞书/钉钉暂未验证，均不启用。
 */
export const canSyncApiFileByUpdateTime = (apiDatasetServer?: ApiDatasetServerType) =>
  resolveApiDatasetProvider(apiDatasetServer)?.type === 'api';

/** 已确认正文内容对应的远端 updateTime（epoch ms）在 collection.metadata 中的落点。 */
export const API_FILE_UPDATE_TIME_METADATA_KEY = 'apiFileUpdateTime';
/** 产生上面时间的来源指纹，与时间成对写入/删除；缺任一键的标记都不可信。 */
export const API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY = 'apiFileUpdateTimeSource';

export type ApiFileUpdateTimeMetadata = {
  updateTimeMs: number;
  sourceKey: string;
};

const readStoredApiFileUpdateTime = (metadata?: Record<string, unknown>) => {
  const value = metadata?.[API_FILE_UPDATE_TIME_METADATA_KEY];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
};

const readStoredApiFileUpdateTimeSource = (metadata?: Record<string, unknown>) => {
  const value = metadata?.[API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

/**
 * 远端正文来源指纹：只有自定义 API 参与预筛；其他 provider（含未配置）返回空串，
 * 使 api ↔ 非 api 的切换也视作来源变化。authorization 不参与：token 轮换不应触发全库重读。
 */
export const getApiFileUpdateTimeSourceKey = (apiDatasetServer?: ApiDatasetServerType) => {
  const provider = resolveApiDatasetProvider(apiDatasetServer);
  if (provider?.type !== 'api') return '';
  return `${provider.server.baseUrl}|${provider.basePath ?? ''}`;
};

/** 远端时间与来源指纹成对的标记；未启用预筛或时间缺失时返回 undefined。 */
export const buildApiFileUpdateTimeMetadata = (
  apiDatasetServer: ApiDatasetServerType | undefined,
  remoteUpdateTime: Date | undefined
): ApiFileUpdateTimeMetadata | undefined => {
  const updateTimeMs = resolveApiFileUpdateTimeMetadata(apiDatasetServer, remoteUpdateTime);
  if (updateTimeMs === undefined) return undefined;
  return { updateTimeMs, sourceKey: getApiFileUpdateTimeSourceKey(apiDatasetServer) };
};

/** 重建集合用的 metadata：剔除旧标记；本轮有有效标记才成对写回，其余键原样保留。 */
export const buildApiFileSyncMetadata = (
  metadata: Record<string, unknown> | undefined,
  marker: ApiFileUpdateTimeMetadata | undefined
) => {
  const rest = { ...(metadata ?? {}) };
  delete rest[API_FILE_UPDATE_TIME_METADATA_KEY];
  delete rest[API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY];
  return marker
    ? {
        ...rest,
        [API_FILE_UPDATE_TIME_METADATA_KEY]: marker.updateTimeMs,
        [API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]: marker.sourceKey
      }
    : rest;
};

/**
 * 批量创建/导入入口的归一：来源以本批 dataset 快照为准补齐，保证时间与来源成对落库。
 * 调用方可能只写时间（如 pro 每日同步），也可能带着旧来源（存量数据），这里统一按当前来源重写；
 * 未启用预筛或时间非法时两个键都剔除。
 */
export const normalizeApiFileUpdateTimeMetadata = (
  metadata: Record<string, unknown> | undefined,
  apiDatasetServer: ApiDatasetServerType | undefined
) => {
  const rest = { ...(metadata ?? {}) };
  const updateTimeMs = readStoredApiFileUpdateTime(rest);
  delete rest[API_FILE_UPDATE_TIME_METADATA_KEY];
  delete rest[API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY];
  if (updateTimeMs === undefined || !canSyncApiFileByUpdateTime(apiDatasetServer)) return rest;
  return {
    ...rest,
    [API_FILE_UPDATE_TIME_METADATA_KEY]: updateTimeMs,
    [API_FILE_UPDATE_TIME_SOURCE_METADATA_KEY]: getApiFileUpdateTimeSourceKey(apiDatasetServer)
  };
};

/** 读取需要回填到 collection.metadata 的远端时间；仅在启用预筛且远端时间合法时返回。 */
export const resolveApiFileUpdateTimeMetadata = (
  apiDatasetServer: ApiDatasetServerType | undefined,
  remoteUpdateTime: Date | undefined
) => {
  if (!canSyncApiFileByUpdateTime(apiDatasetServer) || !remoteUpdateTime) return undefined;
  const remoteMs = remoteUpdateTime.getTime();
  return Number.isFinite(remoteMs) ? remoteMs : undefined;
};

/**
 * updateTime 预筛：仅当自定义 API、正文已成功索引过，且远端时间与来源指纹都与落库标记严格相等时跳过正文拉取。
 * 来源不符（地址/目录起点变化，或旧任务写出的无来源标记）一律退回正文 + MD5 校验。
 */
export const canSkipApiFileContentSync = ({
  collection,
  apiDatasetServer,
  remoteUpdateTime
}: {
  collection: Pick<ApiFileLocalCollection, 'type' | 'hashRawText' | 'metadata'>;
  apiDatasetServer?: ApiDatasetServerType;
  remoteUpdateTime?: Date;
}) => {
  if (collection.type !== DatasetCollectionTypeEnum.apiFile) return false;
  if (!canSyncApiFileByUpdateTime(apiDatasetServer)) return false;
  // 没有 hashRawText 说明正文尚未成功索引（如解析失败），必须重新拉取正文
  if (!collection.hashRawText) return false;
  // 旧任务可能在来源切换后才回填，时间相同也不代表是针对当前来源确认的正文
  if (
    readStoredApiFileUpdateTimeSource(collection.metadata) !==
    getApiFileUpdateTimeSourceKey(apiDatasetServer)
  )
    return false;
  const remoteMs = resolveApiFileUpdateTimeMetadata(apiDatasetServer, remoteUpdateTime);
  return remoteMs !== undefined && readStoredApiFileUpdateTime(collection.metadata) === remoteMs;
};

/**
 * 兼容旧钉钉把带子文档的正文存成目录的记录；只有远端已确认正文、且本地无新格式来源标记时转换。
 * 原目录改用派生身份，保留本地 ID、子树和 ACL。已变成叶子的正文复用原位置及权限，临时目录
 * 参与本轮移动计划但可在正文创建成功后删除；失败后的下一轮可从来源标记继续，不依赖内存状态。
 */
export const planLegacyApiFileFolders = <T extends ApiFileLocalCollection>({
  records,
  collections,
  apiDatasetServer
}: {
  records: ApiFileRecord[];
  collections: T[];
  apiDatasetServer?: ApiDatasetServerType;
}) => {
  const migrations: LegacyApiFileFolderMigration[] = [];
  const permissionSources = new Map<string, string>();
  const rootParentIds = new Map<string, string | null>();
  const transientFolderIds = new Set<string>();
  const plannedRecords = [...records];
  if (!usesDingtalkDataset(apiDatasetServer)) {
    return {
      records,
      collections,
      migrations,
      permissionSources,
      rootParentIds,
      transientFolderIds
    };
  }

  const byApiId = new Map(collections.map((item) => [item.apiFileId, item]));
  const remoteSourceIds = new Set(records.map((item) => item.sourceId));
  for (const record of records) {
    const existing = byApiId.get(record.apiFileId);
    if (
      record.type !== 'file' ||
      existing?.type !== DatasetCollectionTypeEnum.folder ||
      existing.metadata?.apiFileSourceId !== undefined
    )
      continue;
    const directoryId = toApiFileDirId(record.sourceId, 'file');
    if (byApiId.has(directoryId) || remoteSourceIds.has(directoryId)) {
      throw new Error(`Legacy API file directory identity conflicts: ${directoryId}`);
    }
    migrations.push({
      collectionId: String(existing._id),
      sourceId: record.sourceId,
      directoryId,
      oldParentId: existing.parentId ? String(existing.parentId) : null,
      inheritPermission: existing.inheritPermission
    });
  }
  const migrationById = new Map(migrations.map((item) => [item.collectionId, item]));
  const normalizedCollections = collections.map((item) => {
    const migration = migrationById.get(String(item._id));
    return migration
      ? {
          ...item,
          apiFileId: migration.directoryId,
          metadata: {
            ...item.metadata,
            apiFileSourceId: migration.sourceId,
            apiFileLegacyDocument: true
          }
        }
      : item;
  });
  const normalizedByApiId = new Map(normalizedCollections.map((item) => [item.apiFileId, item]));
  const recordIds = new Set(records.map((item) => item.apiFileId));
  for (const record of records) {
    if (record.type !== 'file' || normalizedByApiId.has(record.apiFileId)) continue;
    const directoryId = toApiFileDirId(record.sourceId, 'file');
    const directory = normalizedByApiId.get(directoryId);
    if (
      directory?.type !== DatasetCollectionTypeEnum.folder ||
      directory.metadata?.apiFileLegacyDocument !== true ||
      directory.metadata.apiFileSourceId !== record.sourceId
    )
      continue;
    permissionSources.set(record.apiFileId, String(directory._id));
    if (!recordIds.has(directoryId)) {
      plannedRecords.push({ ...record, apiFileId: directoryId, type: 'folder' });
      transientFolderIds.add(directoryId);
      rootParentIds.set(record.sourceId, directory.parentId ? String(directory.parentId) : null);
    }
  }
  return {
    records: plannedRecords,
    collections: normalizedCollections,
    migrations,
    permissionSources,
    rootParentIds,
    transientFolderIds
  };
};

/**
 * 创建和同步共用的父级解析。导入根可保留已有位置，正文进入派生目录属于真实移动；
 * 远端父 ID 为空只意味着应清除字段，不能据此跳过本地父级校正。
 */
export const resolveApiFileRecordParent = ({
  record,
  idMap,
  targetParentId,
  rootParentIds,
  syncAll = false
}: {
  record: ApiFileRecord;
  idMap: Map<string, string>;
  targetParentId?: string | null;
  /** 旧正文转换为叶子时，首次创建沿用其原目录位置；显式目标仍优先。 */
  rootParentIds?: Map<string, string | null>;
  /** 整库同步（Dataset.syncAll=true）时根级记录明确归属知识库根，需校正脱离旧父级。 */
  syncAll?: boolean;
}) => ({
  parentId:
    record.parentDirId === null
      ? targetParentId !== undefined
        ? targetParentId
        : (rootParentIds?.get(record.sourceId) ?? null)
      : idMap.get(record.parentDirId),
  apiFileParentId: record.apiFileParentId ?? null,
  preserveExistingPlacement: !syncAll && record.parentDirId === null && targetParentId === undefined
});

/** 从远端记录和本地快照生成幂等移动计划；缺失父目录时保留原位，根字段通过 null 表达 unset。 */
export const buildApiFileParentUpdates = ({
  records,
  collections,
  ...parentOptions
}: {
  records: ApiFileRecord[];
  collections: ApiFileLocalCollection[];
} & Omit<Parameters<typeof resolveApiFileRecordParent>[0], 'record'>): ApiFileParentUpdate[] => {
  const existingById = new Map(collections.map((item) => [item.apiFileId, item]));
  const existingByLocalId = new Map(collections.map((item) => [String(item._id), item]));
  const remoteIds = new Set(records.map((item) => item.apiFileId));
  return records.flatMap((record) => {
    const existing = existingById.get(record.apiFileId);
    if (!existing) return [];
    const {
      parentId: resolvedParentId,
      apiFileParentId,
      preserveExistingPlacement
    } = resolveApiFileRecordParent({
      record,
      ...parentOptions
    });
    const oldParentId = existing.parentId ? String(existing.parentId) : null;
    const parentId = (() => {
      if (!preserveExistingPlacement) return resolvedParentId;
      // 局部导入根从“目录＋正文”变回叶子文件时，正文应回到派生目录原来的位置。
      // 普通用户目录仍保留；明确来源或历史同名目录内的正文挂载关系才作为派生目录证据。
      const previousDirectory = oldParentId ? existingByLocalId.get(oldParentId) : undefined;
      if (
        record.type !== 'file' ||
        previousDirectory?.type !== DatasetCollectionTypeEnum.folder ||
        previousDirectory.apiFileId !== toApiFileDirId(record.sourceId, 'file') ||
        remoteIds.has(previousDirectory.apiFileId) ||
        (previousDirectory.metadata?.apiFileSourceId !== undefined &&
          previousDirectory.metadata.apiFileSourceId !== record.sourceId)
      )
        return undefined;
      return previousDirectory.parentId ? String(previousDirectory.parentId) : null;
    })();
    if (parentId === undefined) return [];
    if (oldParentId === parentId && (existing.apiFileParentId ?? null) === apiFileParentId)
      return [];
    return [
      {
        _id: String(existing._id),
        type: existing.type,
        inheritPermission: existing.inheritPermission,
        oldParentId,
        newParentId: parentId,
        apiFileParentId
      }
    ];
  });
};

/**
 * 历史派生目录的 `apiFileId` → 真实远端 ID。
 *
 * 新记录的来源写在 `metadata.apiFileSourceId`；更早的派生目录没有该字段，只能靠本地挂载
 * 关系证明：正文挂在自己的目录内，或目录子节点的远端父级指向该正文。同名 `#dir` 后缀本身
 * 不是证据（provider 允许真实节点就叫 `doc#dir`）。
 */
export const buildLegacyApiFileDirSourceMap = (collections: ApiFileLocalCollection[]) => {
  const localByApiId = new Map(
    collections.filter((item) => item.apiFileId).map((item) => [item.apiFileId!, item])
  );
  const remoteParentsByLocalParent = new Map<string, Set<string>>();
  for (const item of collections) {
    if (!item.parentId || !item.apiFileParentId) continue;
    const parentId = String(item.parentId);
    const remoteParents = remoteParentsByLocalParent.get(parentId) ?? new Set<string>();
    remoteParents.add(item.apiFileParentId);
    remoteParentsByLocalParent.set(parentId, remoteParents);
  }
  const legacySources = new Map<string, string>();
  for (const item of collections) {
    if (item.type !== DatasetCollectionTypeEnum.apiFile || !item.apiFileId) continue;
    const dirId = toApiFileDirId(item.apiFileId, 'file');
    const directory = localByApiId.get(dirId);
    if (directory?.type !== DatasetCollectionTypeEnum.folder) continue;
    const isDerived =
      (String(item.parentId ?? '') === String(directory._id) && item.apiFileParentId !== dirId) ||
      remoteParentsByLocalParent.get(String(directory._id))?.has(item.apiFileId);
    if (isDerived) legacySources.set(dirId, item.apiFileId);
  }
  return legacySources;
};

/**
 * 构建本地集合到真实远端源身份的解析器。
 * 新派生目录保存 metadata.apiFileSourceId；历史派生目录仅在本地挂载关系能证明来源时归并，
 * 不盲目裁剪 provider ID 的 `#dir` 后缀。
 */
export const createApiFileSourceResolver = (collections: ApiFileLocalCollection[]) => {
  const legacySources = buildLegacyApiFileDirSourceMap(collections);

  const resolveIdentity = (item: ApiFileLocalCollection) => {
    if (!item.apiFileId) {
      return { sourceId: undefined, isDerivedFolder: false };
    }
    if (item.type !== DatasetCollectionTypeEnum.folder) {
      return { sourceId: item.apiFileId, isDerivedFolder: false };
    }
    const explicitSourceId = item.metadata?.apiFileSourceId;
    if (typeof explicitSourceId === 'string' && explicitSourceId) {
      return {
        sourceId: explicitSourceId,
        isDerivedFolder: explicitSourceId !== item.apiFileId
      };
    }
    const legacySourceId = legacySources.get(item.apiFileId);
    return {
      sourceId: legacySourceId ?? item.apiFileId,
      isDerivedFolder: legacySourceId !== undefined
    };
  };

  const getSourceId = (item: ApiFileLocalCollection): string | undefined =>
    resolveIdentity(item).sourceId;

  const isDerivedFolder = (item: ApiFileLocalCollection): boolean =>
    resolveIdentity(item).isDerivedFolder;

  return { getSourceId, isDerivedFolder };
};

/**
 * 同步只查询真实远端 ID。新派生目录保存 sourceId，正文尚未落库时也能恢复同步；
 * 历史目录仅在本地挂载关系能证明来源时兼容，不盲目裁剪 provider ID 的后缀。
 * 升级过渡期忽略历史 SYSTEM_ROOT 哨兵本身，并将 apiFileParentId === 'SYSTEM_ROOT' 视作根级。
 */
export const getApiFileSyncRootIds = (collections: ApiFileLocalCollection[]): string[] => {
  const effectiveCollections = collections.filter(
    (item) => item.apiFileId !== LEGACY_SYSTEM_ROOT_API_FILE_ID
  );
  const { getSourceId } = createApiFileSourceResolver(effectiveCollections);
  const sourceIds = new Set(effectiveCollections.map(getSourceId).filter(Boolean));
  return [
    ...new Set(
      effectiveCollections.flatMap((item) => {
        const sourceId = getSourceId(item);
        const effectiveParentId =
          item.apiFileParentId === LEGACY_SYSTEM_ROOT_API_FILE_ID ? null : item.apiFileParentId;
        return sourceId && (!effectiveParentId || !sourceIds.has(effectiveParentId))
          ? [sourceId]
          : [];
      })
    )
  ];
};
