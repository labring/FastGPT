import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type {
  DatasetCollectionListFilter,
  DatasetCollectionListItemDTO,
  DatasetCollectionListSortBy,
  DatasetCollectionListSortOrder
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { buildDatasetCollectionNameSortKey } from '../sortKey';

type DatasetCollectionPermissionMetaLookupFn = (params: {
  teamId: string;
  datasetIds: string[];
  tx?: DbSession;
}) => Promise<Map<string, { collectionPermissionEnabled: boolean; isPermissionSync: boolean }>>;

/** 批量解析集合所属的知识库 ID（collectionId -> datasetId），仅查询给定集合 ID。 */
export const findCollectionDatasetIds = async ({
  teamId,
  collectionIds,
  tx
}: {
  teamId: string;
  collectionIds: string[];
  tx?: DbSession;
}): Promise<Map<string, string>> => {
  const uniqueIds = Array.from(new Set(collectionIds.filter(Boolean)));
  if (uniqueIds.length === 0) return new Map();

  const rows = await injectRepo(DatasetCollectionRepoToken).listIdAndDatasetByIds({
    teamId: String(teamId),
    collectionIds: uniqueIds.map(String),
    tx
  });

  return new Map(
    rows.map((row) => [
      normalizeEntityId(String(row._id)),
      normalizeEntityId(String(row.datasetId))
    ])
  );
};

/**
 * 按 `_id` 升序游标分批转移离职成员拥有的非外部托管集合所有权：
 * 每批先通过注入的 `lockDatasetMeta` 对涉及知识库加写锁并确认最新托管/开关状态，
 * 对已开启集合权限的非托管集合通过 `onEnabledBatch` 就地授予新 owner ACL，避免全量加载集合与 ID 列表。
 */
export const transferMemberCollections = async ({
  teamId,
  fromTmbId,
  toTmbId,
  lockDatasetMeta,
  onEnabledBatch,
  batchSize = 500,
  tx
}: {
  teamId: string;
  fromTmbId: string;
  toTmbId: string;
  lockDatasetMeta: DatasetCollectionPermissionMetaLookupFn;
  onEnabledBatch?: (collectionIds: string[]) => Promise<void>;
  batchSize?: number;
  tx?: DbSession;
}): Promise<void> => {
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  const normalizedTeamId = String(teamId);
  const normalizedFromTmbId = String(fromTmbId);
  const normalizedToTmbId = String(toTmbId);
  let cursor: string | undefined;

  while (true) {
    const { items: ownedCollections, nextCursor } = await collectionRepo.listOwnedIdAndDatasetPage({
      teamId: normalizedTeamId,
      tmbId: normalizedFromTmbId,
      afterId: cursor,
      limit: batchSize,
      tx
    });

    if (ownedCollections.length > 0) {
      const datasetIds = Array.from(
        new Set(
          ownedCollections.map((collection) => normalizeEntityId(String(collection.datasetId)))
        )
      );
      const datasetMetaMap = await lockDatasetMeta({
        teamId: normalizedTeamId,
        datasetIds,
        tx
      });

      const transferableCollections = ownedCollections.filter((collection) => {
        const meta = datasetMetaMap.get(normalizeEntityId(String(collection.datasetId)));
        return !meta?.isPermissionSync;
      });
      if (transferableCollections.length > 0) {
        const transferredCollectionIds = transferableCollections.map((collection) =>
          normalizeEntityId(String(collection._id))
        );
        await collectionRepo.transferOwnerByIds({
          teamId: normalizedTeamId,
          collectionIds: transferredCollectionIds,
          fromTmbId: normalizedFromTmbId,
          toTmbId: normalizedToTmbId,
          tx
        });

        if (onEnabledBatch) {
          const enabledOwnedCollectionIds = transferableCollections
            .filter((collection) => {
              const meta = datasetMetaMap.get(normalizeEntityId(String(collection.datasetId)));
              return Boolean(meta?.collectionPermissionEnabled && !meta.isPermissionSync);
            })
            .map((collection) => normalizeEntityId(String(collection._id)));
          if (enabledOwnedCollectionIds.length > 0) {
            await onEnabledBatch(enabledOwnedCollectionIds);
          }
        }
      }
    }

    if (!nextCursor) break;
    cursor = nextCursor;
  }
};

export type BulkRenameDatasetCollectionItem = {
  collectionId: string;
  name: string;
  apiFileId?: string;
};

/**
 * 批量更新集合名称并同步写入 `nameSortKey`。
 * 所有批量改名路径统一经此入口，确保 `nameSortKey` 与 `name` 原子双写。
 */
export const bulkRenameDatasetCollections = async ({
  teamId,
  datasetId,
  items,
  tx
}: {
  teamId: string;
  datasetId: string;
  items: BulkRenameDatasetCollectionItem[];
  tx?: DbSession;
}): Promise<{ modifiedCount: number }> => {
  if (items.length === 0) return { modifiedCount: 0 };

  return injectRepo(DatasetCollectionRepoToken).bulkRename({
    teamId: String(teamId),
    datasetId: String(datasetId),
    items: items.map(({ collectionId, apiFileId, name }) => ({
      collectionId: String(collectionId),
      apiFileId,
      name,
      nameSortKey: buildDatasetCollectionNameSortKey(name)
    })),
    tx
  });
};

/**
 * 探测本次名称排序范围内是否仍存在未回填 `nameSortKey` 的存量集合。
 */
export const hasUnmigratedDatasetCollectionSortKey = async (
  filter: DatasetCollectionListFilter
): Promise<boolean> =>
  injectRepo(DatasetCollectionRepoToken).hasUnmigratedNameSortKey({
    filter,
    useReadReplica: true
  });

/**
 * 查询知识库集合列表当前页。
 * - `sortBy === 'name'`：常态直接按持久化拼音排序键 `nameSortKey` + `_id` 双向扫描；
 *   若过渡期仍存在未回填 `nameSortKey` 的存量集合，自动回落到旧的 `lower(name)` 聚合排序。
 * - `createTime` / `updateTime`：沿用原索引字段直排，不追加非索引兜底键。
 */
export const queryDatasetCollectionListPage = async ({
  filter,
  sortBy,
  sortOrder,
  offset,
  pageSize
}: {
  filter: DatasetCollectionListFilter;
  sortBy: DatasetCollectionListSortBy;
  sortOrder: DatasetCollectionListSortOrder;
  offset: number;
  pageSize: number;
}): Promise<DatasetCollectionListItemDTO[]> =>
  injectRepo(DatasetCollectionRepoToken).listPage({
    filter,
    sortBy,
    sortOrder,
    offset,
    limit: pageSize,
    useReadReplica: true
  });
