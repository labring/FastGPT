import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import {
  canRunOceanBaseDatasetTrainingOrchestrationRecovery,
  isOceanBaseDatasetTrainingOrchestrationActive,
  requireOceanBaseDatasetCollectionRepoMethod
} from '../../../../common/db/datasetTrainingPause';

/** 删除后撤销活跃训练的单页集合上限，保证单笔事务写入行数有界。 */
const REVOKE_PAGE_SIZE = 500;
/** 按知识库 ID 分片扫描的片大小，与集合仓储批量参数预算一致。 */
const REVOKE_DATASET_CHUNK_SIZE = 500;

/**
 * OceanBase 方言下按稳定 `_id` 游标分页、逐批提交撤销指定团队/知识库内活跃训练的提交权。
 * MongoDB 沿用事务内 `revokeActiveTrainingByDatasets`，此函数在 Mongo 模式下直接返回。
 */
export const drainDatasetTrainingRevocation = async ({
  teamId,
  datasetIds
}: {
  teamId: string;
  datasetIds?: readonly string[];
}): Promise<void> => {
  if (!canRunOceanBaseDatasetTrainingOrchestrationRecovery()) {
    return;
  }
  const normalizedTeamId = String(teamId);
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  const listActivePage = requireOceanBaseDatasetCollectionRepoMethod(
    collectionRepo,
    'listActiveTeamTrainingPageForOrchestration'
  );
  const revokeCollections = requireOceanBaseDatasetCollectionRepoMethod(
    collectionRepo,
    'revokeActiveTrainingCollections'
  );
  const datasetChunks: Array<string[] | undefined> =
    datasetIds === undefined
      ? [undefined]
      : (() => {
          const validIds = toUniqueEntityIds(datasetIds);
          const chunks: string[][] = [];
          for (let offset = 0; offset < validIds.length; offset += REVOKE_DATASET_CHUNK_SIZE) {
            chunks.push(validIds.slice(offset, offset + REVOKE_DATASET_CHUNK_SIZE));
          }
          return chunks;
        })();

  for (const datasetChunk of datasetChunks) {
    let afterId: string | undefined;
    for (;;) {
      const { items, nextCursor } = await listActivePage({
        teamId: normalizedTeamId,
        ...(datasetChunk !== undefined ? { datasetIds: datasetChunk } : {}),
        ...(afterId !== undefined ? { afterId } : {}),
        limit: REVOKE_PAGE_SIZE,
        includeParsing: true
      });
      if (items.length > 0) {
        await runInTransaction(
          (tx) =>
            revokeCollections({
              teamId: normalizedTeamId,
              collectionIds: items.map((item) => item.collectionId),
              tx
            }),
          { repos: [DatasetCollectionRepoToken] }
        );
      }
      if (!nextCursor) break;
      afterId = nextCursor;
    }
  }
};

/**
 * 标记知识库删除并撤销在途训练的提交权：
 * - MongoDB 方言保持 `origin/main` 原生单事务路径（零集合/索引改动）；
 * - OceanBase 方言原子写入 `deleteTime` 并在提交后按页短事务撤销活跃训练。
 */
export const markDatasetsForDeletion = async (
  input: { teamId: string; datasetIds?: string[] },
  tx?: DbSession
): Promise<void> => {
  const { teamId, datasetIds } = input;
  const normalizedTeamId = String(teamId);
  const normalizedDatasetIds = datasetIds?.map(String);

  if (!isOceanBaseDatasetTrainingOrchestrationActive()) {
    if (!tx) {
      return runInTransaction((sessionTx) => markDatasetsForDeletion(input, sessionTx), {
        repos: [DatasetRepoToken, DatasetCollectionRepoToken]
      });
    }
    await injectRepo(DatasetRepoToken).markDeleted({
      teamId: normalizedTeamId,
      ...(normalizedDatasetIds !== undefined ? { datasetIds: normalizedDatasetIds } : {}),
      tx
    });
    // 集合版本和 Worker 回写使用同一写锁，也会锁住尚未分配 runId 的活跃轮次。
    await injectRepo(DatasetCollectionRepoToken).revokeActiveTrainingByDatasets({
      teamId: normalizedTeamId,
      ...(normalizedDatasetIds !== undefined ? { datasetIds: normalizedDatasetIds } : {}),
      tx
    });
    return;
  }

  const execute = async (activeTx: DbSession) => {
    await injectRepo(DatasetRepoToken).markDeleted({
      teamId: normalizedTeamId,
      ...(normalizedDatasetIds !== undefined ? { datasetIds: normalizedDatasetIds } : {}),
      tx: activeTx
    });
    // 同一事务先持久化删除决定；撤销训练在提交后分批提交，旧 Worker 通过数据集提交前守卫复验 deleteTime。
    activeTx.afterCommit(() =>
      drainDatasetTrainingRevocation({
        teamId: normalizedTeamId,
        ...(normalizedDatasetIds !== undefined ? { datasetIds: normalizedDatasetIds } : {})
      })
    );
  };

  if (tx) {
    await execute(tx);
    return;
  }
  await runInTransaction(execute, { repos: [DatasetRepoToken, DatasetCollectionRepoToken] });
};
