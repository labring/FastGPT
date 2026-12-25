import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import type { DatasetDataBackupExportRowDTO } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { getDatasetDataExternalIndexes } from '@fastgpt/global/core/dataset/data/utils';
import { isMediaCollectionType } from '@fastgpt/global/core/dataset/utils';

export const DEFAULT_DATASET_BACKUP_EXPORT_BATCH_SIZE = 500;

export type DatasetBackupExportSchema = {
  maxIndexCount: number;
  hasMetadata: boolean;
};

export type DatasetBackupExportReadParams = {
  teamId: string;
  datasetId: string;
  readableCollectionIds?: readonly string[];
  deletingCollectionIds?: readonly string[];
  maxRows?: number;
  batchSize?: number;
  signal?: AbortSignal;
  useReadReplica?: boolean;
};

/**
 * 全库备份导出统一有界读取器：
 * 1. 按 `(teamId, datasetId, _id)` 复合索引逐批仅扫 `{ _id, collectionId }`，查询条件不含无界 `$in`/`$nin`；
 * 2. 每批先在内存中过滤 ACL 可读集合与清理中集合，再对本批去重后的候选集合 ID 一次回表过滤音视频集合（无跨批缓存状态丢失风险）；
 * 3. 仅按本批放行的分块 ID 批量读取正文并保持原 `_id` 升序，游标按原始扫描末行推进，行数上限在过滤后计数。
 */
export async function* iterateExportableDatasetBackupRows({
  teamId,
  datasetId,
  readableCollectionIds,
  deletingCollectionIds,
  maxRows = 50_000,
  batchSize = DEFAULT_DATASET_BACKUP_EXPORT_BATCH_SIZE,
  signal,
  useReadReplica = true
}: DatasetBackupExportReadParams): AsyncGenerator<DatasetDataBackupExportRowDTO> {
  if (maxRows <= 0) return;
  // 空权限集直接短路，不发任何数据库查询。
  if (readableCollectionIds !== undefined && readableCollectionIds.length === 0) {
    return;
  }

  const readableSet =
    readableCollectionIds !== undefined
      ? new Set(readableCollectionIds.map((id) => normalizeEntityId(String(id))))
      : undefined;
  const deletingSet = new Set(
    (deletingCollectionIds ?? []).map((id) => normalizeEntityId(String(id)))
  );

  const datasetDataRepo = injectRepo(DatasetDataRepoToken);
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  // 过渡期兼容：待独立 OceanBase 适配 PR 接入游标方法前，无游标方法时回退既有流式备份接口以保持原功能可用。
  if (!datasetDataRepo.listBackupExportCursorBatch || !datasetDataRepo.findBackupExportRowsByIds) {
    if (!datasetDataRepo.iterateBackupExportRows) return;
    const excludedCollectionIds =
      readableSet === undefined && deletingSet.size > 0 ? Array.from(deletingSet) : undefined;
    const collectionIds =
      readableSet !== undefined
        ? Array.from(readableSet).filter((id) => !deletingSet.has(id))
        : undefined;
    if (collectionIds !== undefined && collectionIds.length === 0) return;
    for await (const row of datasetDataRepo.iterateBackupExportRows({
      teamId,
      datasetId,
      ...(collectionIds !== undefined ? { collectionIds } : {}),
      ...(excludedCollectionIds !== undefined ? { excludedCollectionIds } : {}),
      maxRows,
      signal,
      useReadReplica
    })) {
      signal?.throwIfAborted();
      yield row;
    }
    return;
  }

  let afterId: string | undefined;
  let emittedRows = 0;

  while (emittedRows < maxRows) {
    signal?.throwIfAborted();
    const { items, nextCursor } = await datasetDataRepo.listBackupExportCursorBatch({
      teamId,
      datasetId,
      afterId,
      batchSize,
      useReadReplica
    });
    signal?.throwIfAborted();

    if (items.length > 0) {
      const prefiltered = items.filter((item) => {
        if (readableSet !== undefined && !readableSet.has(item.collectionId)) {
          return false;
        }
        if (deletingSet.has(item.collectionId)) {
          return false;
        }
        return true;
      });

      if (prefiltered.length > 0) {
        const batchCollectionIds = Array.from(
          new Set(prefiltered.map((item) => item.collectionId).filter((id) => id.length > 0))
        );
        const collections =
          batchCollectionIds.length > 0
            ? await collectionRepo.listIdsAndTypesByDatasetsAndIds({
                teamId,
                datasetIds: [datasetId],
                ids: batchCollectionIds,
                useReadReplica
              })
            : [];
        const mediaCollectionIds = new Set(
          collections.filter((col) => isMediaCollectionType(col.type)).map((col) => col._id)
        );

        const remaining = maxRows - emittedRows;
        const allowedRowKeys: string[] = [];
        for (const item of prefiltered) {
          if (mediaCollectionIds.has(item.collectionId)) {
            continue;
          }
          allowedRowKeys.push(item.rowKey);
          if (allowedRowKeys.length >= remaining) {
            break;
          }
        }

        if (allowedRowKeys.length > 0) {
          const rows = await datasetDataRepo.findBackupExportRowsByIds({
            teamId,
            datasetId,
            ids: allowedRowKeys,
            useReadReplica
          });
          for (const row of rows) {
            signal?.throwIfAborted();
            yield row;
            emittedRows += 1;
            if (emittedRows >= maxRows) {
              return;
            }
          }
        }
      }
    }

    if (!nextCursor) {
      break;
    }
    afterId = nextCursor;
  }
}

/** 复用同一套有界游标与过滤逻辑计算导出表头（最大自定义索引列数及是否包含 metadata）。 */
export const resolveExportableDatasetBackupSchema = async (
  params: DatasetBackupExportReadParams
): Promise<DatasetBackupExportSchema> => {
  let maxIndexCount = 0;
  let hasMetadata = false;

  for await (const doc of iterateExportableDatasetBackupRows(params)) {
    const externalIndexCount = getDatasetDataExternalIndexes(doc.indexes).length;
    if (externalIndexCount > maxIndexCount) {
      maxIndexCount = externalIndexCount;
    }
    if (doc.metadata) {
      hasMetadata = true;
    }
  }

  return { maxIndexCount, hasMetadata };
};
