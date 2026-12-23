import { createHash } from 'node:crypto';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { VectorTaskRepoToken } from '@fastgpt/dal/db/repos/vectorTask/repo';
import {
  VECTOR_TASK_BATCH_SIZE,
  VectorIdsSchema,
  type VectorScope,
  type VectorTask
} from '@fastgpt/dal/db/repos/vectorTask/repo.type';
import { runInTransaction, withMongoCommitTimeout } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { getLogger, LogCategories } from '../../../common/logger';
import { deleteScopedVectors, listVectorIds } from '../../../common/vectorDB/controller';
import {
  getVectorType,
  getDatasetVectorTableName,
  PG_ADDRESS,
  SEARCH_MONGO_ADDRESS,
  MILVUS_ADDRESS,
  OPENGAUSS_ADDRESS,
  OCEANBASE_ADDRESS,
  SEEKDB_ADDRESS
} from '../../../common/vectorDB/constants';
import type { VectorCollectionScope } from '../../../common/vectorDB/type';

const logger = getLogger(LogCategories.INFRA.VECTOR);

/** 任务只能交给创建时的物理存储，地址指纹不落明文。 */
export const getStoreKey = () => {
  const type = getVectorType();
  const address = (() => {
    switch (type) {
      case 'mongo':
        return SEARCH_MONGO_ADDRESS;
      case 'milvus':
        return MILVUS_ADDRESS;
      case 'opengauss':
        return OPENGAUSS_ADDRESS;
      case 'oceanbase':
        return OCEANBASE_ADDRESS;
      case 'seekdb':
        return SEEKDB_ADDRESS;
      case 'pg':
        return PG_ADDRESS;
    }
  })();
  if (!address) throw new Error('Vector store is not configured');
  const target = address.replace(/:\/\/[^/]*@/, '://');
  return [
    type,
    getDatasetVectorTableName(),
    createHash('sha256').update(target).digest('hex')
  ].join(':');
};

const scoped = ({ teamId, datasetId, collectionId }: VectorCollectionScope): VectorScope => ({
  storeKey: getStoreKey(),
  teamId: String(teamId),
  datasetId: String(datasetId),
  collectionId: String(collectionId)
});

/** 每个实际写入批次独立登记。异常时保留原记录，不猜测跨库提交结果。 */
export const registerVectorWrite = (scope: VectorCollectionScope) =>
  injectRepo(VectorTaskRepoToken).register(scoped(scope));

/** 同事务关闭发布资格并保存实际退出引用的旧行。提交后只处理本批，定时任务处理失败重试。 */
export async function publishVectorChange({
  scope,
  writingId,
  retired = [],
  retained = [],
  tx
}: {
  scope: VectorCollectionScope;
  writingId?: string;
  retired?: string[];
  retained?: string[];
  tx: DbSession;
}) {
  const keep = new Set(retained);
  const vectorIds = retired.filter((id) => !keep.has(id));
  if (!writingId && !vectorIds.length) return;
  const ids = await injectRepo(VectorTaskRepoToken).publish({
    scope: scoped(scope),
    writingId,
    vectorIds,
    tx
  });
  if (ids.length)
    tx.afterCommit(async () => {
      await processVectorTask(ids[0]);
    });
}

/** 同一事务先登记本页实际引用的向量，按集合分组限制物理删除范围。 */
export async function scheduleBatchVectorDeletion({
  teamId,
  rows,
  tx,
  wake = true
}: {
  teamId: string;
  rows: { datasetId: string; collectionId: string; vectorIds: string[] }[];
  tx: DbSession;
  wake?: boolean;
}) {
  const groups = new Map<string, { scope: VectorScope; vectorIds: string[] }>();
  for (const row of rows) {
    if (!row.vectorIds.length) continue;
    const key = row.datasetId + ':' + row.collectionId;
    const group = groups.get(key) ?? { scope: scoped({ ...row, teamId }), vectorIds: [] };
    group.vectorIds.push(...row.vectorIds);
    groups.set(key, group);
  }
  if (!groups.size) return;
  const id = await injectRepo(VectorTaskRepoToken).registerDeletions({
    groups: [...groups.values()],
    tx
  });
  // 每个事务只冲刷首个任务，其余任务沿用定时回收。
  if (wake && id)
    tx.afterCommit(async () => {
      await processVectorTask(id);
    });
  return id;
}

/** 在移除分块前分页提取 ID；网站重建仍使用原知识库，禁止延后按整个库删除。 */
export async function scheduleScopeVectorDeletion({
  teamId,
  datasetIds,
  collectionIds,
  tx
}: {
  teamId: string;
  datasetIds: readonly string[];
  collectionIds?: readonly string[];
  tx: DbSession;
}) {
  const data = injectRepo(DatasetDataRepoToken);
  let afterId: string | undefined;
  let wake = true;
  while (true) {
    const rows = await data.listVectorTargets({ teamId, datasetIds, collectionIds, afterId, tx });
    if (!rows.length) break;
    const taskId = await scheduleBatchVectorDeletion({ teamId, rows, tx, wake });
    if (taskId) wake = false;
    afterId = rows[rows.length - 1]!._id;
  }
}

/** 超时登记自身已被认领，不能再发布。先取物理页，再检查其它在途登记，最后回查主库。 */
async function reconcileCollection(tasks: VectorTask[], scope: VectorScope) {
  const repo = injectRepo(VectorTaskRepoToken);
  const data = injectRepo(DatasetDataRepoToken);
  const { teamId, datasetId, collectionId } = scope;
  let after: string | undefined;
  while (true) {
    const page = await listVectorIds({
      teamId,
      datasetId,
      collectionId,
      after,
      limit: VECTOR_TASK_BATCH_SIZE
    });
    if (!page.length) break;
    const ids = VectorIdsSchema.parse(page);
    if (await repo.hasPublisher(scope)) return;
    const live = new Set(await data.listReferencedVectorIds({ ...scope, vectorIds: ids }));
    const vectorIds = ids.filter((id) => !live.has(id));
    await repo.renew(tasks);
    if (vectorIds.length) {
      await runInTransaction(
        async (tx) => {
          await repo.publish({ scope, vectorIds, tx });
        },
        withMongoCommitTimeout([VectorTaskRepoToken])
      );
    }
    const last = ids[ids.length - 1];
    if (last === after) throw new Error('Vector scan did not advance');
    after = last;
  }
  // 以领取时的回执为准。扫描期间才确认的写入可能落在已扫过的区间，仍需再核对一轮。
  const confirmed = tasks.filter((task) => task.type === 'writing' && task.writeCompleted);
  const unknown = tasks.filter((task) => task.type === 'writing' && !task.writeCompleted);
  await repo.complete(confirmed);
  if (unknown.length) {
    await repo.renew(unknown, true);
    logger.warn('Vector write outcome unknown, retaining registrations for reconciliation', {
      id: unknown[0]._id,
      count: unknown.length,
      teamId,
      datasetId,
      collectionId
    });
  }
}

/** 投递成功不等于删除成功。执行失败时 Mongo 记录保留至下次租约到期。 */
async function processVectorTask(id?: string): Promise<boolean> {
  const repo = injectRepo(VectorTaskRepoToken);
  try {
    const storeKey = getStoreKey();
    const tasks =
      id !== undefined
        ? await repo.claim({ storeKey, id })
        : await runInTransaction(
            (tx) => repo.claim({ storeKey, tx }),
            withMongoCommitTimeout([VectorTaskRepoToken])
          );
    const [task] = tasks;
    if (!task) return false;
    id = task._id;
    const scope = scoped(task);
    if (task.type === 'writing') {
      await reconcileCollection(tasks, scope);
    } else {
      const live = new Set(
        await injectRepo(DatasetDataRepoToken).listReferencedVectorIds({
          ...scope,
          vectorIds: task.vectorIds
        })
      );
      const idList = task.vectorIds.filter((vectorId) => !live.has(vectorId));
      if (idList.length) {
        const { teamId, datasetId, collectionId } = scope;
        await deleteScopedVectors({ teamId, datasetId, collectionId, idList });
      }
      await repo.complete(tasks);
    }
    return true;
  } catch (error) {
    logger.error('Vector task failed, leaving for retry', { id, error });
    return !!id;
  }
}

/** 每个删除任务已按 ID 分批。连续领取到期任务，限时停止领新任务，已领取的仍处理完。 */
export async function processVectorTasks() {
  const deadline = performance.now() + 5 * 60_000;
  while (performance.now() < deadline) {
    if (!(await processVectorTask())) return;
  }
}
