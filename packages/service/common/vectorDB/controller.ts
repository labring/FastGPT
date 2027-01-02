import { VectorInsertOutcomeUnknownError } from './type';
import { getSystemInstanceConfig } from '../system/systemInstanceConfig/runtime';
import { trackVectorRecallLease } from '../opsPerf/datasetSearch';
/* vector crud */
import { VectorCountCache, type VectorCountScope } from '@fastgpt/dal/redis/caches/vectorCount';
import { PgVectorCtrl } from './pg';
import { ObVectorCtrl } from './oceanbase';
import { SeekVectorCtrl } from './seekdb';
import { OpenGaussVectorCtrl } from './opengauss';
import { getVectors, type GetVectorsRateLimitWaiter } from '../../core/ai/embedding';
import type { GetVectorsProps } from '../../core/ai/embedding';
import type {
  VectorControllerType,
  VectorCollectionScope,
  InsertVectorControllerPropsType,
  VectorStoreHooks,
  GetVectorCountPropsType
} from './type';
import { type EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { getVectorType, type VectorType } from './constants';
import { MilvusCtrl } from './milvus';
import { MongoVectorCtrl } from './mongo';
import { getFullTextAdapter } from './fullText/controller';
import { isSqlFullTextDataError } from './fullText/utils';
import { isUserConfigError } from '@fastgpt/global/common/error/utils';
import { retryFn, withTimeout } from '@fastgpt/global/common/system/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { getLogger, LogCategories } from '../logger';
import { LeaseCache } from '@fastgpt/dal/redis/caches/lease';

/** 根据部署配置创建向量存储控制器，迁移验收也通过同一实现写入探测向量。 */
export const createVectorController = (
  type: VectorType = getVectorType()
): VectorControllerType => {
  switch (type) {
    case 'mongo':
      return new MongoVectorCtrl();
    case 'seekdb':
      return new SeekVectorCtrl({ type: 'seekdb' });
    case 'oceanbase':
      return new ObVectorCtrl({ type: 'oceanbase' });
    case 'milvus':
      return new MilvusCtrl();
    case 'opengauss':
      return new OpenGaussVectorCtrl();
    case 'pg':
    default:
      return new PgVectorCtrl();
  }
};

const initialVectorType = getVectorType();
const Vector = createVectorController(initialVectorType);
const vectorControllers = new Map<VectorType, VectorControllerType>([[initialVectorType, Vector]]);
const getVectorController = (type: VectorType = getVectorType()): VectorControllerType => {
  let controller = vectorControllers.get(type);
  if (!controller) {
    controller = createVectorController(type);
    vectorControllers.set(type, controller);
  }
  return controller;
};
const recallLease = new LeaseCache();
// 执行期间每 10 秒续租；释放失败时，额度在最后一次续租后 30 秒过期。
const RECALL_LEASE_TTL_MS = 30_000;
const vectorCountCache = new VectorCountCache({
  logger: getLogger(LogCategories.INFRA.REDIS)
});

// 启动入口和 API 可能属于不同 Next bundle，回调不能保存在各自的模块副本中。
const vectorStoreHooksKey = Symbol.for('fastgpt.vectorStore.hooks');

/** 启动时由业务入口注入计数通知；provider 保持不依赖 MQ 的纯向量存取职责。 */
export const initVectorStore = async (hooks: VectorStoreHooks = {}) => {
  Reflect.set(globalThis, vectorStoreHooksKey, hooks);
  const type = getVectorType();
  const initialized = await getVectorController(type).init();
  if (initialized !== false && type !== 'milvus') {
    // 仅在基础向量表/集合初始化成功后，统一由启动入口后台准备原生全文索引，避免基础 DDL 失败后留下额外库变更。
    void getFullTextAdapter(type)
      .prepare()
      .catch((error) => {
        getLogger(LogCategories.INFRA.VECTOR).warn('Full-text background index build failed', {
          provider: type,
          error
        });
      });
  }
};
const normalizeRecallScope = <
  T extends {
    teamId: string;
    datasetIds: string[];
    forbidCollectionIdList: string[];
    filterCollectionIdList?: string[];
  }
>(
  props: T
): T => ({
  ...props,
  teamId: normalizeEntityId(String(props.teamId)),
  datasetIds: props.datasetIds.map((id) => normalizeEntityId(String(id))),
  forbidCollectionIdList: props.forbidCollectionIdList.map((id) => normalizeEntityId(String(id))),
  ...(props.filterCollectionIdList !== undefined
    ? {
        filterCollectionIdList: props.filterCollectionIdList.map((id) =>
          normalizeEntityId(String(id))
        )
      }
    : {})
});

/**
 * 所有向量库召回共用跨实例并发额度；每次数据库重试都重新获取额度并读取最新配置。
 * 未配置并发上限时直接召回；lease 协调错误直接上抛，避免重复排队加重过载。
 */
export const recallFromVectorStore: VectorControllerType['embRecall'] = async (props) => {
  const normalizedProps = normalizeRecallScope(props);
  const result = await retryFn(() =>
    trackVectorRecallLease({
      runWithLease: (fn) =>
        recallLease.withConcurrency({
          key: 'vector:recall',
          label: 'vector-recall',
          concurrency: () => getSystemInstanceConfig().vector.vectorRecallConcurrency ?? 0,
          ttlMs: RECALL_LEASE_TTL_MS,
          renewIntervalMs: 10_000,
          fn
        }),
      runRecall: () => Vector.embRecall(normalizedProps)
    })
  );

  if (!result.success) throw result.error;
  return result.value;
};

/** 所有向量库统一原生全文召回入口，返回向量行 ID/collectionId/score，重试由控制层统一包装。 */
export const recallFullTextFromVectorStore: VectorControllerType['fullTextRecall'] = (props) => {
  const normalizedProps = normalizeRecallScope(props);
  return retryFn(() => getVectorController().fullTextRecall(normalizedProps), {
    // 非法查询或数据契约异常重放必败，立即上抛避免 3 × 500ms 无效等待。
    shouldRetry: (error) => !isUserConfigError(error) && !isSqlFullTextDataError(error)
  });
};

type DatasetVectorInput = string | GetVectorsProps['inputs'][number];

/** 增删成功后同时清除团队及受影响知识库的计数，知识库上下文不参与物理删除过滤。 */
const invalidateVectorCounts = async ({
  teamId,
  datasetIds
}: {
  teamId: string;
  datasetIds: string[];
}) => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  await Promise.all([
    vectorCountCache.invalidate({ teamId: normalizedTeamId }),
    ...[...new Set(datasetIds.map((id) => normalizeEntityId(String(id))))].map((datasetId) =>
      vectorCountCache.invalidate({ teamId: normalizedTeamId, datasetId })
    )
  ]);
};

const normalizeCollectionScope = <T extends VectorCollectionScope>(props: T): T => ({
  ...props,
  teamId: normalizeEntityId(String(props.teamId)),
  datasetId: normalizeEntityId(String(props.datasetId)),
  collectionId: normalizeEntityId(String(props.collectionId))
});

/**
 * 统一写入知识库索引向量。
 *
 * `inputs` 的 text/image 类型只用于告诉 embedding 模型如何生成向量；
 * 进入向量库时已经统一成 number[][]，向量库本身不区分文本向量或图片向量。
 * 传入 string 时保持旧行为，默认按文本生成 embedding。
 */
export const insertDatasetDataVector = async ({
  model,
  beforeInsert,
  inputs,
  waitForRateLimit,
  ...props
}: Omit<InsertVectorControllerPropsType, 'vectors'> & {
  inputs: DatasetVectorInput[];
  beforeInsert: () => Promise<void>;
  model: EmbeddingModelDataType;
  waitForRateLimit?: GetVectorsRateLimitWaiter;
}) => {
  if (inputs.length === 0) {
    return {
      tokens: 0,
      insertIds: []
    };
  }

  const embeddingInputs = inputs.map((input) =>
    typeof input === 'string'
      ? {
          type: 'text' as const,
          input
        }
      : input
  );
  const { vectors, tokens } = await getVectors({
    model,
    inputs: embeddingInputs,
    type: 'db',
    waitForRateLimit
  });
  if (vectors.length !== inputs.length) throw new Error('Embedding count mismatch');
  // 适配器先校验、分词和准备写入。只有完成登记后的错误才可能涉及已落盘的向量。
  let registered = false;
  let insertIds: string[];
  const normalizedProps = normalizeCollectionScope(props);
  try {
    ({ insertIds } = await Vector.insert({ ...normalizedProps, vectors }, async () => {
      await beforeInsert();
      registered = true;
    }));
    if (
      !Array.isArray(insertIds) ||
      insertIds.length !== inputs.length ||
      new Set(insertIds).size !== inputs.length ||
      insertIds.some((id) => typeof id !== 'string' || !/^\S+$/.test(id))
    )
      throw new Error('Invalid vector insert receipt');
  } catch (cause) {
    if (!registered) throw cause;
    throw new VectorInsertOutcomeUnknownError(cause);
  }

  await invalidateVectorCounts({
    teamId: normalizedProps.teamId,
    datasetIds: [normalizedProps.datasetId]
  });

  return {
    tokens,
    insertIds
  };
};

export const listVectorRows: VectorControllerType['listVectorRows'] = (props) =>
  Vector.listVectorRows(props);

export const listVectorIds: VectorControllerType['listVectorIds'] = (props) =>
  Vector.listVectorIds(normalizeCollectionScope(props));

/** 精确回收任务必须把全部归属条件传给物理存储。 */
export const deleteScopedVectors = async (props: VectorCollectionScope & { idList: string[] }) => {
  if (!props.idList.length) throw new Error('Vector deletion requires IDs');
  const normalizedProps = normalizeCollectionScope(props);
  await Vector.delete(normalizedProps);
  await invalidateVectorCounts({
    teamId: normalizedProps.teamId,
    datasetIds: [normalizedProps.datasetId]
  });
};

const pendingVectorCounts = new Map<string, Promise<number>>();

/** 缓存命中直接返回；并发 miss 合并查询，异步回填 Redis 并通知业务，不持久化到 Mongo。 */
const getCachedVectorCount = async (
  scope: VectorCountScope,
  {
    refresh = false,
    notifyDatasetCounted = true
  }: { refresh?: boolean; notifyDatasetCounted?: boolean } = {}
) => {
  if (!refresh) {
    const cacheCount = await vectorCountCache.get(scope);
    if (cacheCount !== undefined) return cacheCount;
  }

  // 同一节点的并发 miss 合并为一次 COUNT，避免检索高峰放大冷统计开销。
  const key = JSON.stringify(scope);
  const pending = pendingVectorCounts.get(key);
  if (pending) return pending;
  const counting = (async () => {
    const count = await Vector.getVectorCount(scope);
    void vectorCountCache.set({ ...scope, count });
    const datasetId = scope.datasetId;
    const hooks = Reflect.get(globalThis, vectorStoreHooksKey) as VectorStoreHooks | undefined;
    const onDatasetCounted = hooks?.onDatasetCounted;
    if (notifyDatasetCounted && datasetId && onDatasetCounted) {
      // 通知失败不改变统计结果；下一次真实统计仍会再通知，缓存命中不重复投递。
      void withTimeout({
        promise: Promise.resolve().then(() =>
          onDatasetCounted({
            teamId: scope.teamId,
            datasetId,
            rows: count
          })
        ),
        timeoutMs: 3000,
        timeoutMessage: 'Dataset vector count notification timed out'
      }).catch((error) =>
        getLogger(LogCategories.INFRA.QUEUE).warn('Dataset vector count notification failed', {
          ...scope,
          error
        })
      );
    }
    return count;
  })().finally(() => pendingVectorCounts.delete(key));
  pendingVectorCounts.set(key, counting);
  return counting;
};

/** 团队总数沿用原有缓存优先策略。 */
export const getVectorCountByTeamId = (teamId: string) =>
  getCachedVectorCount({ teamId: normalizeEntityId(String(teamId)) });

/**
 * 团队及知识库总数共用缓存；集合级和全局统计直接查询。
 * 升级扫描可刷新缓存并关闭异步通知，由迁移自身在检查 lease 后可靠投递。
 */
export const getVectorCount = (
  props: GetVectorCountPropsType,
  options: { refresh?: boolean; notifyDatasetCounted?: boolean } = {}
) => {
  const normalizedProps: GetVectorCountPropsType = {
    ...(props.teamId !== undefined ? { teamId: normalizeEntityId(String(props.teamId)) } : {}),
    ...(props.datasetId !== undefined
      ? { datasetId: normalizeEntityId(String(props.datasetId)) }
      : {}),
    ...(props.collectionId !== undefined
      ? { collectionId: normalizeEntityId(String(props.collectionId)) }
      : {})
  };
  if (!normalizedProps.teamId || normalizedProps.collectionId)
    return Vector.getVectorCount(normalizedProps);
  return getCachedVectorCount(
    {
      teamId: normalizedProps.teamId,
      ...(normalizedProps.datasetId ? { datasetId: normalizedProps.datasetId } : {})
    },
    options
  );
};
