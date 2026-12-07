import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { isCollectionSyncChildrenEnabled } from '@fastgpt/global/core/dataset/collection/utils';
import { planApiFileFolders } from './folder';
import type { ApiFileRecord } from './tree';
import {
  buildApiFileParentUpdates,
  resolveApiFileRecordParent,
  type ApiFileLocalCollection
} from './utils';

/**
 * 基于完整远端树和本地快照计算结构差量，不读写数据库。
 * 预分配目录 ID 用于验证最终树；idMap 只包含已存在节点，执行阶段提交成功后才能补入新目录。
 * 旧文件名单与新增文件分离，避免新增解析任务再次进入本轮内容同步。
 * 新增文件受全量开关 `syncAll` 与父目录 `syncChildren` 守卫约束：
 * `syncAll === true` 时放行全库新增文件（优先级高于子目录残留的 `syncChildren: false`）；
 * `syncAll === false` 时仅允许 `syncChildren !== false` 的父目录下新增文件，避免在暂停目录（含 docA#dir）中重建已被用户删除的正文。
 */
export const buildApiFileSyncPlan = <T extends ApiFileLocalCollection & { name: string }>({
  records,
  collections,
  transientFolderIds = new Set<string>(),
  rootParentIds,
  syncAll = false,
  alwaysAllowNewFileIds = new Set<string>()
}: {
  records: ApiFileRecord[];
  collections: T[];
  transientFolderIds?: Set<string>;
  rootParentIds?: Map<string, string | null>;
  /** 知识库根级全量同步开关（Dataset.syncAll），为 true 时放行全库新增文件并覆盖残留 syncChildren=false。 */
  syncAll?: boolean;
  /** 允许绕过新增守卫的文件 apiFileId（例如旧钉钉目录转正文兼容迁移）。 */
  alwaysAllowNewFileIds?: Set<string>;
}) => {
  const existingByApiId = new Map(
    collections.filter((item) => item.apiFileId).map((item) => [item.apiFileId!, item])
  );
  const idMap = new Map(
    [...existingByApiId].map(([apiFileId, item]) => [apiFileId, String(item._id)])
  );
  const folders = planApiFileFolders({ records, idMap });
  const plannedIdMap = new Map(idMap);
  const plannedFolderByApiId = new Map<string, ApiFileRecord>();
  for (const { record, id } of folders) {
    plannedIdMap.set(record.apiFileId, String(id));
    plannedFolderByApiId.set(record.apiFileId, record);
  }

  /** 判断新增文件是否允许落库：syncAll=true 时放行全部新增文件（覆盖残留暂停目录）；否则遵循直接父目录 syncChildren。 */
  const canCreateNewFile = (record: ApiFileRecord): boolean => {
    if (syncAll || alwaysAllowNewFileIds.has(record.apiFileId)) return true;
    if (record.parentDirId === null) return false;
    const existingParent = existingByApiId.get(record.parentDirId);
    if (existingParent) {
      return isCollectionSyncChildrenEnabled(existingParent);
    }
    const plannedParent = plannedFolderByApiId.get(record.parentDirId);
    if (plannedParent) {
      return plannedParent.syncChildren !== false;
    }
    return false;
  };

  const missingFiles: ApiFileRecord[] = [];
  const existingFileIds: string[] = [];
  const renames: Array<{ collectionId: string; apiFileId: string; name: string }> = [];
  const remoteIds = new Set<string>();
  let existingCount = 0;
  for (const record of records) {
    if (!transientFolderIds.has(record.apiFileId)) remoteIds.add(record.apiFileId);
    const existing = existingByApiId.get(record.apiFileId);
    if (!existing) {
      if (record.type === 'file' && canCreateNewFile(record)) {
        missingFiles.push(record);
      }
      continue;
    }
    const expectedType =
      record.type === 'folder'
        ? DatasetCollectionTypeEnum.folder
        : DatasetCollectionTypeEnum.apiFile;
    if (existing.type !== expectedType) {
      throw new Error(
        `Api file record type conflicts with existing collection: apiFileId=${record.apiFileId}, expected=${expectedType}, actual=${existing.type}`
      );
    }
    existingCount++;
    if (record.type === 'file') existingFileIds.push(record.apiFileId);
    if (existing.name !== record.name)
      renames.push({
        collectionId: String(existing._id),
        apiFileId: record.apiFileId,
        name: record.name
      });
  }

  const parentUpdates = buildApiFileParentUpdates({
    records,
    collections,
    idMap: plannedIdMap,
    rootParentIds,
    syncAll
  });
  const parentChanges = [
    ...folders.map(({ record, id }) => {
      const { parentId } = resolveApiFileRecordParent({
        record,
        idMap: plannedIdMap,
        rootParentIds,
        syncAll
      });
      if (parentId === undefined) throw new Error(`Missing API file parent: ${record.apiFileId}`);
      return { id: String(id), parentId };
    }),
    ...parentUpdates.map((item) => ({ id: item._id, parentId: item.newParentId }))
  ];
  const deleteCandidates = collections.filter(
    (item) => item.apiFileId && !remoteIds.has(item.apiFileId)
  );
  return {
    idMap,
    folders,
    missingFiles,
    existingFileIds,
    existingCount,
    renames,
    parentUpdates,
    parentChanges,
    deleteCandidates
  };
};

/**
 * 用结构操作后的实际快照筛选删除候选。
 * ID 和远端身份必须同时匹配，避免沿用旧快照删除已经替换的记录。
 * 只做候选筛选、不做祖先保护：详情复核可能保留部分候选，保护必须在复核后的最终集合上运行。
 */
export const selectApiFileSyncDeleteCandidates = <T extends ApiFileLocalCollection>({
  candidates,
  collections,
  expectedFileIds = new Set<string>()
}: {
  candidates: ApiFileLocalCollection[];
  collections: T[];
  /** 远端仍保留的正文；正文补建失败时，其派生目录仍是下轮同步范围的唯一凭据。 */
  expectedFileIds?: Set<string>;
}): T[] => {
  const candidateById = new Map(candidates.map((item) => [String(item._id), item.apiFileId]));
  const existingFileIds = new Set(
    collections
      .filter((item) => item.type === DatasetCollectionTypeEnum.apiFile)
      .map((item) => item.apiFileId)
  );
  return collections.filter((item) => {
    if (
      !candidateById.has(String(item._id)) ||
      candidateById.get(String(item._id)) !== item.apiFileId
    ) {
      return false;
    }
    const sourceId = item.metadata?.apiFileSourceId;
    // 正文还在远端且本地尚未补建：保留派生目录作为下轮同步范围的凭据
    return !(
      item.type === DatasetCollectionTypeEnum.folder &&
      typeof sourceId === 'string' &&
      expectedFileIds.has(sourceId) &&
      !existingFileIds.has(sourceId)
    );
  });
};

/**
 * 给有界复核窗口排出叶子优先顺序：候选只按 _id 读取得出确定性顺序时，目录总排在子文件前，
 * 固定窗口会每轮重复复核同一批目录，未被复核的子项又在最终祖先保护里把它们全部保住，永远轮不到子项。
 * 按候选内部的父子关系做 Kahn 后序（子全部出队后父才入队），父节点随后代一起被窗口覆盖；
 * 已删记录退出候选，删除因此从叶向根逐轮收敛。环中节点无法出队，按输入顺序追加到末尾，保证不漏项。
 * 初始队列与追加顺序都沿用输入顺序，输出确定；迭代实现，深树不爆栈。
 */
export const orderApiFileDeleteVerification = <T extends ApiFileLocalCollection>(
  items: T[]
): T[] => {
  const itemById = new Map(items.map((item) => [String(item._id), item]));
  const childCount = new Map(items.map((item) => [String(item._id), 0]));
  const parentById = new Map<string, string>();
  for (const item of items) {
    const id = String(item._id);
    const parentId = item.parentId ? String(item.parentId) : null;
    if (parentId === null || parentId === id || !childCount.has(parentId)) continue;
    childCount.set(parentId, childCount.get(parentId)! + 1);
    parentById.set(id, parentId);
  }

  const queue = items.filter((item) => childCount.get(String(item._id)) === 0);
  const ordered: T[] = [];
  const emitted = new Set<string>();
  for (let index = 0; index < queue.length; index++) {
    const item = queue[index];
    ordered.push(item);
    emitted.add(String(item._id));
    const parentId = parentById.get(String(item._id));
    if (!parentId) continue;
    const remaining = childCount.get(parentId)! - 1;
    childCount.set(parentId, remaining);
    if (remaining === 0) {
      const parent = itemById.get(parentId);
      if (parent) queue.push(parent);
    }
  }
  for (const item of items) {
    if (!emitted.has(String(item._id))) ordered.push(item);
  }
  return ordered;
};

/**
 * 移除所有存活节点仍引用的祖先。部分目录/移动失败或用户目录仍挂在旧树时不能删掉其父级；
 * 迭代遍历也能安全处理历史环。
 * deletes 必须是复核后的最终待删集合：被复核保留的子项要能保护它的父级和派生目录。
 */
export const applyApiFileDeleteAncestorProtection = <T extends ApiFileLocalCollection>({
  deletes,
  collections
}: {
  deletes: T[];
  collections: T[];
}): T[] => {
  const pendingDelete = new Set(deletes.map((item) => String(item._id)));
  const localById = new Map(collections.map((item) => [String(item._id), item]));
  const visited = new Set<string>();
  for (const item of collections) {
    if (pendingDelete.has(String(item._id))) continue;
    let parentId = item.parentId ? String(item.parentId) : null;
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      pendingDelete.delete(parentId);
      const parent = localById.get(parentId);
      parentId = parent?.parentId ? String(parent.parentId) : null;
    }
  }
  return deletes.filter((item) => pendingDelete.has(String(item._id)));
};
