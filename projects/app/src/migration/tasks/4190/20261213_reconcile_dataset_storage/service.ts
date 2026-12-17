import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { VectorTaskRepoToken } from '@fastgpt/dal/db/repos/vectorTask/repo';
import {
  VECTOR_TASK_BATCH_SIZE,
  VectorScopeSchema,
  type VectorScope
} from '@fastgpt/dal/db/repos/vectorTask/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  DatasetDataIndexStatusEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import { DatasetDataIndexItemSchema } from '@fastgpt/global/core/dataset/type';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';
import { listVectorRows } from '@fastgpt/service/common/vectorDB/controller';
import { getVectorType } from '@fastgpt/service/common/vectorDB/constants';
import {
  assertNumericVectorIds,
  VectorInsertOutcomeUnknownError,
  type VectorRow
} from '@fastgpt/service/common/vectorDB/type';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { getDatasetSynonymTransformContext } from '@fastgpt/service/core/dataset/synonym/service';
import {
  getStoreKey as getVectorStoreKey,
  publishVectorChange
} from '@fastgpt/service/core/dataset/vectorTask/service';
import { DatasetDataIndexOperation } from '@/service/core/dataset/data/dataIndex';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import { checkpointSchema, type DatasetStorageCheckpoint } from './index';

const chunks = () => connectionMongo.connection.collection('dataset_datas');
const datasets = () => connectionMongo.connection.collection('datasets');
const primary = { readPreference: 'primary' } as const;
const limit = Math.min(systemMigrationBatchSize, VECTOR_TASK_BATCH_SIZE);

export const readBounds = async () => {
  const end = await chunks().findOne({}, { ...primary, projection: { _id: 1 }, sort: { _id: -1 } });
  return { storeKey: getVectorStoreKey(), endId: end ? String(end._id) : null, before: Date.now() };
};

export const assertSameStore = (storeKey: string) => {
  if (storeKey !== getVectorStoreKey())
    throw new Error('Vector store changed during reconciliation');
};

type Chunk = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  datasetId: Types.ObjectId;
  collectionId: Types.ObjectId;
  indexes?: { dataId?: string | null }[];
  indexesInvalidObject?: boolean;
};

const scopeOf = (row: Chunk | VectorRow, storeKey: string) =>
  VectorScopeSchema.parse({
    storeKey,
    teamId: String(row.teamId),
    datasetId: String(row.datasetId),
    collectionId: String(row.collectionId)
  });

const validVectorId = (id: string) => {
  if (typeof id !== 'string' || !/^\S{1,128}$/.test(id)) throw new Error('Invalid vector ID');
  if (getVectorType() !== 'mongo') assertNumericVectorIds([id]);
  return id;
};

// 按分块计数。部分补建的分块既有成功项，也有待核查项，两个计数随同一断点保存。
function withSkippedChunk(state: DatasetStorageCheckpoint, id: string) {
  return {
    ...state,
    skipped: state.skipped + 1,
    skippedIds: state.skippedIds.length < 10 ? [...state.skippedIds, id] : state.skippedIds
  };
}

/**
 * 普通文档训练会创建或复用团队账单。存量修复只用索引层补齐缺失的文本向量，
 * 不进入训练轮次，不写用量，也不改变现有索引、编辑时间、训练状态或词表版本。
 * 外部调用在事务外执行。提交时索引快照必须仍然一致，未发布的新向量由写入登记兜底回收。
 */
async function repairMissingVectors({
  context,
  chunk,
  missing,
  state
}: {
  context: SystemMigrationContext;
  chunk: Chunk;
  missing: number[];
  state: DatasetStorageCheckpoint;
}) {
  const { teamId, datasetId, collectionId } = scopeOf(chunk, getVectorStoreKey());
  const scope = { teamId, datasetId, collectionId };
  const owner = {
    teamId: chunk.teamId,
    datasetId: chunk.datasetId,
    collectionId: chunk.collectionId
  };
  const filter = {
    _id: chunk._id,
    ...owner,
    $or: [{ indexStatus: { $exists: false } }, { indexStatus: DatasetDataIndexStatusEnum.indexed }],
    indexError: { $ne: true },
    draftIndexes: null,
    synonymRebuildingVersion: null
  };
  const current = await chunks().findOne(filter, {
    ...primary,
    projection: { indexes: 1, synonymVersion: 1 }
  });
  const snapshot = current?.indexes;
  if (!current || !Array.isArray(snapshot) || snapshot.length !== chunk.indexes?.length) return;
  // 逐项核对原位置，只解析缺失项，已有图片或历史索引不参与文本补建。
  const targets = missing.flatMap((position) => {
    const original = chunk.indexes?.[position]?.dataId;
    const parsed = DatasetDataIndexItemSchema.safeParse(snapshot[position]);
    if (
      !original ||
      !parsed.success ||
      parsed.data.dataId !== original ||
      !parsed.data.text.trim() ||
      parsed.data.type === DatasetDataIndexTypeEnum.imageEmbedding
    )
      return [];
    return [{ position, index: parsed.data }];
  });
  if (!targets.length) return;

  const datasetFilter = { _id: owner.datasetId, teamId: owner.teamId, deleteTime: null };
  const collectionFilter = {
    _id: owner.collectionId,
    teamId: owner.teamId,
    datasetId: owner.datasetId
  };
  const collections = connectionMongo.connection.collection('dataset_collections');
  const dataset = await datasets().findOne(datasetFilter, {
    ...primary,
    projection: { vectorModelId: 1, vectorModel: 1 }
  });
  if (
    !dataset ||
    !(await collections.findOne(collectionFilter, { ...primary, projection: { _id: 1 } }))
  )
    return;

  // 稳定 ID 无法解析时不能改用默认模型。只修复同一词表版本，避免同一分块混用不同转换规则。
  const models = await getTeamModelHandle({ teamId });
  const model = models.findModelData(
    getDatasetModelReference(
      { vectorModel: dataset.vectorModel, vectorModelId: dataset.vectorModelId },
      'embedding'
    ),
    { type: 'embedding' }
  );
  if (!model?.isActive) return;
  const synonym = await getDatasetSynonymTransformContext({ teamId, datasetId });
  if ((current.synonymVersion ?? 0) !== synonym.version) return;

  await context.assertActive();
  const { writingId, indexes } = await new DatasetDataIndexOperation(model).insertVectors({
    ...scope,
    indexes: targets.map(({ index }) => index),
    transformText: synonym.transformText
  });
  if (!writingId || indexes.length !== targets.length) throw new Error('Incomplete repair receipt');
  const updates = Object.fromEntries(
    targets.map(({ position }, n) => [
      `indexes.${position}.dataId`,
      validVectorId(indexes[n].dataId)
    ])
  );

  await context.assertActive();
  if (!(await synonym.isCurrent())) return;
  const repaired = { ...state, repaired: state.repaired + 1 };
  const checkpoint =
    targets.length < missing.length ? withSkippedChunk(repaired, String(chunk._id)) : repaired;
  return runInTransaction(
    async (tx) => {
      const session = bridgeDbSessionToClientSession(tx);
      if (!session) throw new Error('Missing reconciliation transaction');
      const options = { session, projection: { _id: 1 } };
      const sameModel = await datasets().findOne(
        {
          ...datasetFilter,
          vectorModelId: dataset.vectorModelId ?? null,
          vectorModel: dataset.vectorModel ?? null
        },
        options
      );
      if (!sameModel || !(await collections.findOne(collectionFilter, options))) return;

      context.signal.throwIfAborted();
      const updated = await chunks().updateOne(
        { ...filter, indexes: snapshot, synonymVersion: current.synonymVersion ?? null },
        { $set: updates },
        { session }
      );
      if (!updated.matchedCount) return;
      // 被替换的 ID 已确认缺失，不为这些 ID 投递删除，防止误删后续复用的物理行。
      await publishVectorChange({ scope, writingId, tx });
      // 引用一旦替换，重扫时就无法区分原本存在与本次补建的向量。
      // 将已处理到当前分块的游标和计数一起提交，事务重试时复用同一个快照。
      await context.saveCheckpoint(checkpoint, tx);
      return checkpoint;
    },
    { dialect: 'mongo' }
  ).catch(async (error) => {
    if (!isDbTransactionOutcomeUnknownError(error)) throw error;
    // 事务已经提交但回执丢失时，必须同时命中本次写入的新 ID 和同一断点。
    const persisted = await context
      .getCheckpoint(checkpointSchema, { refresh: true })
      .catch(() => undefined);
    if (
      persisted?.lastId === checkpoint.lastId &&
      persisted?.repaired === checkpoint.repaired &&
      (await chunks()
        .findOne({ _id: chunk._id, ...owner, ...updates }, { ...primary, projection: { _id: 1 } })
        .catch(() => null))
    )
      return checkpoint;
    throw error;
  });
}

export async function scanChunks(context: SystemMigrationContext, state: DatasetStorageCheckpoint) {
  if (!state.endId) return { ...state, chunksDone: true };
  const rows = (await chunks()
    .find(
      {
        _id: {
          $lte: new Types.ObjectId(state.endId),
          ...(state.lastId && { $gt: new Types.ObjectId(state.lastId) })
        }
      },
      {
        ...primary,
        projection: {
          teamId: 1,
          datasetId: 1,
          collectionId: 1,
          // 点路径投影会丢掉历史 null 或标量。逐项保留占位，补建时才能按原下标更新；
          // 历史损坏块若 indexes 为非数组标量或元素非对象，先兜底为 [] / {}，避免 $map 触发 Mongo 28651；
          // 若 indexes 为单个非数组 BSON object（可能持有有效引用），单独标记并在后续校验中显式报错。
          indexesInvalidObject: { $eq: [{ $type: '$indexes' }, 'object'] },
          indexes: {
            $cond: {
              if: { $isArray: '$indexes' },
              then: {
                $map: {
                  input: '$indexes',
                  as: 'item',
                  in: {
                    $cond: {
                      if: { $eq: [{ $type: '$$item' }, 'object'] },
                      then: { dataId: '$$item.dataId' },
                      else: {}
                    }
                  }
                }
              },
              else: []
            }
          }
        }
      }
    )
    .sort({ _id: 1 })
    .limit(limit)
    .toArray()) as Chunk[];
  if (!rows.length) return { ...state, chunksDone: true };

  const ids = new Set<string>();
  for (const row of rows) {
    try {
      if (row.indexesInvalidObject) {
        throw new Error('Invalid non-array object indexes');
      }
      // 历史索引可能没有 ID。保留同分块的有效引用，非空非法值仍须拦截。
      for (const { dataId } of row.indexes ?? []) {
        if (dataId !== undefined && dataId !== null && dataId !== '')
          ids.add(validVectorId(dataId));
      }
      if (row.indexes?.length) {
        if (
          [row.teamId, row.datasetId, row.collectionId].some(
            (id) => !(id instanceof Types.ObjectId)
          )
        )
          throw new Error('Invalid chunk ownership');
        scopeOf(row, state.storeKey);
      }
    } catch {
      return context.fail({
        message: 'Invalid chunk reference',
        failedRecords: [
          {
            stageKey: 'chunks',
            data: { chunkId: String(row._id) },
            reason: {
              message: row.indexesInvalidObject
                ? 'Invalid non-array object indexes'
                : 'Invalid vector ID or scope'
            }
          }
        ]
      });
    }
  }
  const found = new Map<string, VectorRow>();
  const keys = [...ids];
  for (let i = 0; i < keys.length; i += VECTOR_TASK_BATCH_SIZE) {
    context.signal.throwIfAborted();
    const batch = keys.slice(i, i + VECTOR_TASK_BATCH_SIZE);
    const expected = new Set(batch);
    const physical = await listVectorRows({ ids: batch });
    for (const item of physical) {
      if (!expected.has(item.id) || found.has(item.id))
        throw new Error('Invalid vector lookup result');
      found.set(item.id, item);
    }
  }

  // 同一 ID 指向其他归属可能是接错库。整批先核验，再决定是否允许任何写入。
  for (const row of rows) {
    for (const { dataId } of row.indexes ?? []) {
      if (!dataId) continue;
      const item = found.get(dataId);
      if (
        item &&
        (item.teamId !== String(row.teamId) ||
          item.datasetId !== String(row.datasetId) ||
          item.collectionId !== String(row.collectionId))
      ) {
        return context.fail({
          message: 'Vector ownership mismatch',
          failedRecords: [
            {
              stageKey: 'chunks',
              data: { chunkId: String(row._id) },
              reason: { message: 'Verify vector store and ownership' }
            }
          ]
        });
      }
    }
  }

  let next = { ...state };
  const matched = new Set<string>();
  for (const row of rows) {
    next.chunks++;
    next.lastId = String(row._id);
    const missing: number[] = [];
    for (const [position, { dataId }] of (row.indexes ?? []).entries()) {
      if (dataId && found.has(dataId)) matched.add(dataId);
      else missing.push(position);
    }
    // 只计入已处理范围的匹配证据，避免中途接管时依赖尚未扫描的分块。
    next.matched = state.matched + matched.size;
    if (!missing.length) continue;
    const committed = await repairMissingVectors({
      context,
      chunk: row,
      missing,
      state: next
    }).catch((error) => {
      context.signal.throwIfAborted();
      const uncertain =
        error instanceof VectorInsertOutcomeUnknownError ||
        isDbTransactionOutcomeUnknownError(error);
      // 模型错误可能包含索引正文或凭证，管理端只暴露定位所需的分块 ID。
      return context.fail({
        message: uncertain
          ? 'Vector repair outcome unknown. Verify the stored references before retrying.'
          : 'Failed to restore missing vectors',
        failedRecords: [
          {
            stageKey: 'chunks',
            data: { chunkId: String(row._id) },
            reason: {
              message: uncertain
                ? 'Write outcome unknown. Check vector registration and chunk references.'
                : 'Check embedding model and vector storage before retrying'
            }
          }
        ]
      });
    });
    next = committed ? { ...committed } : withSkippedChunk(next, next.lastId);
  }
  return next;
}

export async function scanVectors(
  context: SystemMigrationContext,
  state: DatasetStorageCheckpoint
) {
  const rows = await listVectorRows({
    before: new Date(state.before),
    after: state.after ?? undefined,
    limit
  });
  if (!rows.length) {
    const done = { ...state, vectorsDone: true };
    await context.saveCheckpoint(done);
    return done;
  }
  const groups = new Map<string, { scope: VectorScope; ids: string[] }>();
  let after = state.after;
  for (const row of rows) {
    const id = validVectorId(row.id);
    if (after && (getVectorType() === 'mongo' ? id <= after : BigInt(id) <= BigInt(after)))
      throw new Error('Unordered physical vector page');
    after = id;
    const scope = scopeOf(row, state.storeKey);
    const key = [scope.teamId, scope.datasetId, scope.collectionId].join(':');
    const group = groups.get(key) ?? { scope, ids: [] };
    group.ids.push(id);
    groups.set(key, group);
  }

  // 绝大部分向量有引用，按现有复合索引一次查整页，避免每个集合两次往返。
  // 此处只排除确定活跃的行；候选仍须在检查发布权后再次从主库确认。
  const livePage = new Set<string>();
  const filters = [...groups.values()].map(({ scope, ids }) => ({
    teamId: new Types.ObjectId(scope.teamId),
    datasetId: new Types.ObjectId(scope.datasetId),
    collectionId: new Types.ObjectId(scope.collectionId),
    'indexes.dataId': { $in: ids }
  }));
  const liveRows = chunks().find(
    { $or: filters },
    { ...primary, projection: { _id: 0, 'indexes.dataId': 1 } }
  );
  for await (const row of liveRows) {
    const rawIndexes: unknown = row.indexes;
    const items: unknown[] = Array.isArray(rawIndexes) ? rawIndexes : [rawIndexes];
    for (const item of items) {
      if (isPlainRecord(item) && 'dataId' in item && typeof item.dataId === 'string') {
        livePage.add(item.dataId);
      }
    }
  }

  const tasks = injectRepo(VectorTaskRepoToken);
  const data = injectRepo(DatasetDataRepoToken);
  const registrations: { scope: VectorScope; vectorIds: string[] }[] = [];
  let retired = 0;
  let protectedCount = 0;
  for (const { scope, ids: pageIds } of groups.values()) {
    const ids = pageIds.filter((id) => !livePage.has(id));
    if (!ids.length) continue;
    context.signal.throwIfAborted();
    // 没有任何两端匹配证据时禁止按空库清理。顺序与超时写入恢复一致：物理页 → 发布权 → 主库引用。
    if (!state.matched || (await tasks.hasPublisher(scope))) {
      protectedCount += ids.length;
      continue;
    }
    const live = new Set(await data.listReferencedVectorIds({ ...scope, vectorIds: ids }));
    const orphans = ids.filter((id) => !live.has(id));
    if (!orphans.length) continue;
    // 已有删除登记由原任务消费，避免重复投递。
    const pending = await connectionMongo.connection
      .collection('vector_tasks')
      .find(
        { ...scope, type: 'deleting', vectorIds: { $in: orphans } },
        { ...primary, projection: { vectorIds: 1 } }
      )
      .toArray();
    const registered = new Set(pending.flatMap((task) => task.vectorIds));
    const vectorIds = orphans.filter((id) => !registered.has(id));
    if (vectorIds.length) registrations.push({ scope, vectorIds });
    retired += orphans.length;
  }
  const next = {
    ...state,
    after,
    vectors: state.vectors + rows.length,
    retired: state.retired + retired,
    protectedCount: state.protectedCount + protectedCount
  };
  await context.assertActive();
  if (!registrations.length) {
    await context.saveCheckpoint(next);
    return next;
  }
  // 物理读取与归属复核均在事务外。单页最多 500 条，任务对消费者可见时游标和计数必须已提交。
  await runInTransaction(
    async (tx) => {
      for (const registration of registrations) {
        context.signal.throwIfAborted();
        const created = await tasks.publish({ ...registration, tx });
        if (created.length !== 1) throw new Error('Vector deletion was not registered');
      }
      await context.saveCheckpoint(next, tx);
    },
    { dialect: 'mongo' }
  ).catch(async (error) => {
    if (!isDbTransactionOutcomeUnknownError(error)) throw error;
    const persisted = await context
      .getCheckpoint(checkpointSchema, { refresh: true })
      .catch(() => undefined);
    context.signal.throwIfAborted();
    if (persisted?.after !== next.after || persisted?.retired !== next.retired)
      throw new Error(
        'Vector deletion registration outcome unknown. Verify the checkpoint before retrying.'
      );
  });
  return next;
}
