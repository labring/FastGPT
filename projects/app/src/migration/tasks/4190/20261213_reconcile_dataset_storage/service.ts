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
  getVectorStoreKey,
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

/**
 * 普通文档训练会创建或复用团队账单。存量修复只用索引层补齐缺失的文本向量，
 * 不进入训练轮次，不写用量，也不改变现有索引、编辑时间、训练状态或词表版本。
 * 外部调用在事务外执行。提交时索引快照必须仍然一致，未发布的新向量由写入登记兜底回收。
 */
async function repairMissingVectors({
  context,
  chunk,
  missing,
  checkpoint
}: {
  context: SystemMigrationContext;
  chunk: Chunk;
  missing: string[];
  checkpoint: DatasetStorageCheckpoint;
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
  if (!current) return false;
  const parsed = DatasetDataIndexItemSchema.array().safeParse(current.indexes);
  if (!parsed.success || parsed.data.length !== chunk.indexes?.length) return false;
  const ids = new Set(missing);
  const positions: number[] = [];
  for (const [i, index] of parsed.data.entries()) {
    if (
      index.dataId !== chunk.indexes[i].dataId ||
      !index.text.trim() ||
      index.type === DatasetDataIndexTypeEnum.imageEmbedding
    )
      return false;
    if (ids.has(index.dataId)) positions.push(i);
  }
  if (!positions.length) return false;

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
    return false;

  // 稳定 ID 无法解析时不能改用默认模型。只修复同一词表版本，避免同一分块混用不同转换规则。
  const models = await getTeamModelHandle({ teamId });
  const model = models.findModelData(
    getDatasetModelReference(
      { vectorModel: dataset.vectorModel, vectorModelId: dataset.vectorModelId },
      'embedding'
    ),
    { type: 'embedding' }
  );
  if (!model?.isActive) return false;
  const synonym = await getDatasetSynonymTransformContext({ teamId, datasetId });
  if ((current.synonymVersion ?? 0) !== synonym.version) return false;

  await context.assertActive();
  const { writingId, indexes } = await new DatasetDataIndexOperation(model).insertVectors({
    ...scope,
    indexes: positions.map((i) => parsed.data[i]),
    transformText: synonym.transformText
  });
  if (!writingId || indexes.length !== positions.length)
    throw new Error('Incomplete repair receipt');
  const updates = Object.fromEntries(
    positions.map((i, n) => [`indexes.${i}.dataId`, validVectorId(indexes[n].dataId)])
  );

  await context.assertActive();
  if (!(await synonym.isCurrent())) return false;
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
      if (!sameModel || !(await collections.findOne(collectionFilter, options))) return false;

      context.signal.throwIfAborted();
      const updated = await chunks().updateOne(
        { ...filter, indexes: current.indexes, synonymVersion: current.synonymVersion ?? null },
        { $set: updates },
        { session }
      );
      if (!updated.matchedCount) return false;
      // 被替换的 ID 已确认缺失，不为这些 ID 投递删除，防止误删后续复用的物理行。
      await publishVectorChange({ scope, writingId, tx });
      // 引用一旦替换，重扫时就无法区分原本存在与本次补建的向量。
      // 将已处理到当前分块的游标和计数一起提交，事务重试时复用同一个快照。
      await context.saveCheckpoint(checkpoint, tx);
      return true;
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
      return true;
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
      { ...primary, projection: { teamId: 1, datasetId: 1, collectionId: 1, 'indexes.dataId': 1 } }
    )
    .sort({ _id: 1 })
    .limit(limit)
    .toArray()) as Chunk[];
  if (!rows.length) return { ...state, chunksDone: true };

  const references: { row: Chunk; ids: string[] }[] = [];
  for (const row of rows) {
    try {
      // 历史索引可能没有 ID。保留同分块的有效引用，非空非法值仍须拦截。
      const ids = (row.indexes ?? []).flatMap(({ dataId }) =>
        dataId === undefined || dataId === null || dataId === '' ? [] : [validVectorId(dataId)]
      );
      references.push({ row, ids });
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
            reason: { message: 'Invalid vector ID or scope' }
          }
        ]
      });
    }
  }
  const found = new Map<string, VectorRow>();
  const keys = [...new Set(references.flatMap(({ ids }) => ids))];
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
  for (const { row, ids } of references) {
    for (const dataId of ids) {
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

  const next = { ...state };
  const matched = new Set<string>();
  const skip = (id: string) => {
    next.skipped++;
    if (next.skippedIds.length < 10) next.skippedIds = [...next.skippedIds, id];
  };
  for (const { row, ids } of references) {
    next.chunks++;
    next.lastId = String(row._id);
    const missing: string[] = [];
    for (const dataId of ids) {
      if (found.has(dataId)) matched.add(dataId);
      else missing.push(dataId);
    }
    // 只计入已处理范围的匹配证据，避免中途接管时依赖尚未扫描的分块。
    next.matched = state.matched + matched.size;
    // 缺少原 ID 时不能可靠地按位置替换。沿用待核查统计，不改写该分块。
    if (ids.length !== (row.indexes?.length ?? 0)) {
      skip(next.lastId);
      continue;
    }
    if (!missing.length) continue;
    const done = await repairMissingVectors({
      context,
      chunk: row,
      missing,
      checkpoint: { ...next, repaired: next.repaired + 1 }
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
    if (done) next.repaired++;
    else skip(next.lastId);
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
    for (const index of row.indexes ?? []) livePage.add(index.dataId);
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
