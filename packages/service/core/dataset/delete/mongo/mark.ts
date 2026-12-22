import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';

/** 删除后撤销活跃训练的单页集合上限，保证单笔事务写入行数有界。 */
const REVOKE_PAGE_SIZE = 500;
/** 按知识库 ID 分片扫描的片大小，与集合仓储批量参数预算一致。 */
const REVOKE_DATASET_CHUNK_SIZE = 500;

const normalizeValidDatasetIds = (datasetIds: readonly string[]) =>
  Array.from(
    new Set(datasetIds.filter((id) => isValidEntityId(id)).map((id) => normalizeEntityId(id)))
  );

/**
 * 按稳定 `_id` 游标分页、逐批提交撤销指定团队/知识库内活跃训练的提交权。
 * 每批在新事务内执行且只处理当前页集合，过程可中断并从剩余活跃集合续跑。
 */
export const drainDatasetTrainingRevocation = async ({
  teamId,
  datasetIds
}: {
  teamId: string;
  datasetIds?: readonly string[];
}): Promise<void> => {
  const normalizedTeamId = String(teamId);
  const collectionRepo = injectRepo(DatasetCollectionRepoToken);
  const datasetChunks: Array<string[] | undefined> =
    datasetIds === undefined
      ? [undefined]
      : (() => {
          const validIds = normalizeValidDatasetIds(datasetIds);
          const chunks: string[][] = [];
          for (let offset = 0; offset < validIds.length; offset += REVOKE_DATASET_CHUNK_SIZE) {
            chunks.push(validIds.slice(offset, offset + REVOKE_DATASET_CHUNK_SIZE));
          }
          return chunks;
        })();

  for (const datasetChunk of datasetChunks) {
    let afterId: string | undefined;
    for (;;) {
      const { items, nextCursor } = await collectionRepo.listActiveTeamTrainingPage({
        teamId: normalizedTeamId,
        ...(datasetChunk !== undefined ? { datasetIds: datasetChunk } : {}),
        ...(afterId !== undefined ? { afterId } : {}),
        limit: REVOKE_PAGE_SIZE,
        includeParsing: true
      });
      if (items.length > 0) {
        await runInTransaction(
          (tx) =>
            collectionRepo.revokeActiveTrainingCollections({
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
 * 原子标记知识库删除（`deleteTime`）并在提交后分批撤销活跃训练提交权。
 * 传入 `tx` 时仅登记删除决定与提交后撤销回调，由外层事务统一提交或回滚；
 * 未传 `tx` 时自开短事务提交决定，再完成有界分批撤销。
 */
export const markDatasetsForDeletion = async (
  input: { teamId: string; datasetIds?: string[] },
  tx?: DbSession
): Promise<void> => {
  const { teamId, datasetIds } = input;
  const normalizedTeamId = String(teamId);
  const normalizedDatasetIds = datasetIds?.map(String);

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
