import { bullMQ } from '@fastgpt/dal/redis/bullmq/binding';
import { QueueNames } from '@fastgpt/dal/redis/bullmq/names';
import {
  DATASET_VECTOR_INDEX_MIN_ROWS,
  DATASET_VECTOR_INDEX_DROP_ROWS
} from '@fastgpt/global/core/dataset/vectorData/constants';
import { getVectorType } from '../../../common/vectorDB/constants';
import {
  cancelPgDatasetIndexBuild,
  ensurePgDatasetIndex,
  type PgDatasetIndexScope
} from '../../../common/vectorDB/pg/datasetIndex';
import { ensureOpenGaussDatasetIndex } from '../../../common/vectorDB/opengauss/datasetIndex';
import { ensureSharedQueueOpsObserver } from '../../../common/opsQueue/events';
import { getLogger, LogCategories } from '../../../common/logger';
import {
  findDatasetVectorData,
  updateDatasetPgIndexState,
  updateDatasetOpenGaussIndexState
} from './entity';
import type { DatasetVectorData } from '@fastgpt/global/core/dataset/vectorData/type';

const logger = getLogger(LogCategories.INFRA.QUEUE);

/** 创建与清理分别去重，共享维护队列和全局槽位；失败移除任务，等待下次统计重新投递。 */
const getDatasetVectorIndexQueue = () =>
  bullMQ.getQueue<PgDatasetIndexScope>(QueueNames.datasetVectorIndex, {
    defaultJobOptions: {
      attempts: 1,
      removeOnComplete: true,
      removeOnFail: true
    }
  });

/**
 * 真实计数超过一万时创建、低于五千时清理可能存在的索引；中间区间和普通小库不额外投递。
 * 创建与清理分别使用 datasetId-build / datasetId-cleanup，避免建图期间的清理通知被活跃任务吞掉。
 * 回涨后撤销尚在排队的清理任务；已开始的清理继续完成，创建任务随后执行。
 */
export const onDatasetVectorCounted = async ({
  rows,
  ...scope
}: PgDatasetIndexScope & { rows: number }) => {
  const provider = getVectorType();
  if (provider !== 'pg' && provider !== 'opengauss') return;
  const shouldBuild = rows > DATASET_VECTOR_INDEX_MIN_ROWS;
  if (!shouldBuild && rows >= DATASET_VECTOR_INDEX_DROP_ROWS) return;
  const dataset = await findDatasetVectorData(scope);
  if (!dataset) return;
  const data = dataset.vectorData;
  const state = provider === 'pg' ? data?.pgIndex : data?.openGaussIndex;
  const checkedAt = provider === 'pg' ? data?.pgIndexCheckedAt : data?.openGaussIndexCheckedAt;
  // 缺少索引元数据或已确认 none 的小库无需检查目录，避免所有小库都进入维护队列。
  if (!shouldBuild && (!state || state === 'none')) return;

  const queue = getDatasetVectorIndexQueue();
  if (shouldBuild) {
    const cleanupJobId = `${scope.datasetId}-cleanup`;
    if ((await queue.getJobState(cleanupJobId)) === 'waiting') {
      // remove 原子检查任务锁；若清理已被领取则返回 0，保留运行中的清理，创建任务排在它后面。
      await queue.remove(cleanupJobId);
    }
  }

  // 先可靠投递再置 pending；进程中断重投安全，状态更新也不能覆盖正在构建/已完成状态。
  // 接受短暂竞态：旧 build 的 PG 会话已终止、MQ 尚未退出时，新 build 仍会被同名任务去重。
  // 本轮可能暂不建索引，等待下次真实统计重新投递；计数缓存命中不会触发补投。
  const operation = shouldBuild ? 'build' : 'cleanup';
  await queue.add(operation, scope, {
    jobId: `${scope.datasetId}-${operation}`
  });
  if (!shouldBuild) {
    // 清理和创建共用消费槽位，投递方先终止在途创建，清理任务随后回收残留索引。
    if (provider === 'pg') await cancelPgDatasetIndexBuild(scope);
    return;
  }
  if (!state || state === 'none' || state === 'failed') {
    await updateIndexState({ provider, scope, state: 'pending', expectedCheckedAt: checkedAt });
  }
};

const updateIndexState = ({
  provider,
  scope,
  state,
  expectedCheckedAt
}: {
  provider: 'pg' | 'opengauss';
  scope: PgDatasetIndexScope;
  state: NonNullable<DatasetVectorData['pgIndex']>;
  expectedCheckedAt?: Date;
}) =>
  provider === 'pg'
    ? updateDatasetPgIndexState({
        ...scope,
        pgIndex: state,
        ...(state === 'pending' && { expectedCheckedAt })
      })
    : updateDatasetOpenGaussIndexState({
        ...scope,
        openGaussIndex: state,
        ...(state === 'pending' && { expectedCheckedAt })
      });

/** 通过向量库目录核验索引后同步状态，调度前后都检验知识库的有效性。 */
export const processDatasetVectorIndex = async (
  scope: PgDatasetIndexScope,
  { operation }: { operation: 'build' | 'cleanup' }
) => {
  const provider = getVectorType();
  if (provider !== 'pg' && provider !== 'opengauss') return;
  const dataset = await findDatasetVectorData(scope);
  if (!dataset) return;
  const startedAt = Date.now();
  try {
    const options = {
      ...scope,
      allowCreate: operation === 'build',
      onBuilding: async () => {
        // 清理通知可能早于专用 PG 连接建立；此时尚无会话可终止，由建图前检查挡住旧创建任务。
        if (await getDatasetVectorIndexQueue().getJob(`${scope.datasetId}-cleanup`)) return false;
        // deleteTime 条件与状态更新原子判断，挡住进入删除流程前已领取的陈旧任务。
        return await updateIndexState({ provider, scope, state: 'building' });
      },
      onRemoving: async () => {
        await updateIndexState({ provider, scope, state: 'removing' });
      }
    };
    const result =
      provider === 'pg'
        ? await ensurePgDatasetIndex({
            ...options,
            onProgress: (progress) => {
              // blocks 是当前阶段的进度，等待旧事务等阶段没有总量，不能伪装为整个任务百分比。
              logger.info('PG dataset FP16 index build progress', {
                ...scope,
                ...progress,
                phasePercent:
                  progress.blocksTotal > 0
                    ? Math.round((1000 * progress.blocksDone) / progress.blocksTotal) / 10
                    : undefined,
                elapsedMs: Date.now() - startedAt
              });
            }
          })
        : await ensureOpenGaussDatasetIndex(options);
    await updateIndexState({
      provider,
      scope,
      state: 'pgIndex' in result ? result.pgIndex : result.indexState
    });
    logger.info('Dataset HNSW index task completed', {
      provider,
      ...scope,
      operation,
      ...result,
      elapsedMs: Date.now() - startedAt
    });
  } catch (error) {
    // 资源不足也按普通失败处理，暂不通过降低并行度或内存预算保证建图成功。
    // 下次真实统计仍按原预算规则投递，资源限制未解除时可能再次失败；failed 期间走精确检索。
    // Mongo 故障不掩盖原始构建错误；下次真实统计重新投递后再核验，成功索引无需重复构建。
    await updateIndexState({ provider, scope, state: 'failed' }).catch((stateError) =>
      logger.warn('Failed to update dataset index state', { ...scope, error: stateError })
    );
    logger.error('Dataset HNSW index task failed', { provider, ...scope, operation, error });
    throw error;
  }
};

/** 所有应用节点共享一个维护槽位；CREATE / DROP 串行执行，先设置全局并发再启动消费。 */
export const initDatasetVectorIndexWorker = async () => {
  const provider = getVectorType();
  if (provider !== 'pg' && provider !== 'opengauss') return;
  ensureSharedQueueOpsObserver([QueueNames.datasetVectorIndex]);
  await getDatasetVectorIndexQueue().setGlobalConcurrency(1);
  return bullMQ.getWorker<PgDatasetIndexScope>(
    QueueNames.datasetVectorIndex,
    (job) => {
      if (job.name !== 'build' && job.name !== 'cleanup') {
        throw new Error(`Unknown dataset index task: ${job.name}`);
      }
      return processDatasetVectorIndex(job.data, { operation: job.name });
    },
    { concurrency: 1 }
  );
};
