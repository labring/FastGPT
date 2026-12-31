import { createHash } from 'node:crypto';
import { iterateRecoverableUsageIds } from '@fastgpt/dal/redis/workflow/runState';
import { PendingUsageSchema } from '@fastgpt/dal/db/repos/usageTask/repo.type';
import { normalizeMongoNumericFields } from '@fastgpt/dal/db/mongo/query';
import { getSharedMongoConnection } from '@fastgpt/dal/db/mongo/runtime';
import { UsageDomainReadSchema } from '@fastgpt/dal/db/repos/usage/repo.type';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import { TeamUsageOriginSchema } from '@fastgpt/global/support/wallet/usage/origin';
import {
  acceptsUsageUpdate,
  TrainingUsageTypeSchema,
  type SubmitUsageInput
} from '@fastgpt/global/support/wallet/usage/task';
import { UsageItemTypeEnum as Item } from '@fastgpt/global/support/wallet/usage/constants';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { Types } from 'mongoose';
import type { SystemMigrationContext } from '@/migration/registry';
import { UsageMigrationError, type RecordDoc } from './convert';

export const collection = (name: string) =>
  getSharedMongoConnection().connection.collection<RecordDoc>(name);

const sources = [
  {
    name: 'usage_tasks',
    filter: { status: { $in: ['pending', 'blocked'] } },
    projection: { teamId: 1, status: 1, payloadHash: 1, payload: 1 }
  },
  {
    name: 'dataset_collections',
    filter: { 'training.usageId': { $ne: null } },
    projection: { teamId: 1, datasetId: 1, usageId: '$training.usageId' }
  },
  {
    name: 'evals',
    filter: { usageId: { $ne: null } },
    projection: { teamId: 1, tmbId: 1, appId: 1, usageId: 1, evalModelId: 1, finishTime: 1 }
  },
  {
    name: 'chat_checkpoints',
    filter: { usageId: { $ne: null } },
    projection: { teamId: 1, usageId: 1, sourceType: 1, sourceId: 1 }
  }
];

type Reference = Record<string, unknown> & {
  event?: Exclude<SubmitUsageInput, { detailMode: 'create' }>;
};

const reference = (source: string, row: RecordDoc): Reference | undefined => {
  if (source !== 'usage_tasks') return row;
  const parsed = PendingUsageSchema.safeParse(row);
  if (
    row.status === 'blocked' ||
    !parsed.success ||
    row.teamId !== parsed.data.teamId ||
    createHash('sha256').update(JSON.stringify(row.payload)).digest('hex') !==
      parsed.data.payloadHash
  )
    throw new UsageMigrationError(
      row._id,
      'Resolve blocked or invalid usage event before migration'
    );
  const event = parsed.data.payload;
  if (event.detailMode === 'create') return;
  return { teamId: row.teamId, usageId: event.usageId, event };
};

const matchesChat = (row: Reference, bill: RecordDoc) => {
  const target = normalizeEntityId(String(row.sourceId));
  if (!bill.tmbId || !isValidEntityId(target)) return false;
  if (row.sourceType === 'skillEdit')
    return String(bill.skillId) === target && bill.usageScene === 'skill';
  if (String(bill.appId) !== target) return false;
  switch (row.sourceType) {
    case 'app':
      return bill.usageCategory === 'appRun' || bill.usageCategory === 'debug';
    case 'chatAgentHelper':
      return bill.usageScene === 'agentHelper';
    case 'workflowBuilder':
      return bill.usageScene === 'workflowBuilder';
    default:
      return false;
  }
};

// 训练按单号、用途和模型归集，评测只按单号和用途归集。规范化后不能出现两个可写目标。
const activeModels = async (bills: RecordDoc[]) => {
  const targets = bills.filter(
    (bill) => bill.usageCategory === 'evaluation' || bill.source === 'training'
  );
  const models = new Map<string, string>();
  if (!targets.length) return models;
  const byId = new Map(targets.map((bill) => [String(bill._id), bill]));
  const details = collection('usage_items').find(
    { usageId: { $in: targets.map((bill) => bill._id) } },
    { readPreference: 'primary', projection: { usageId: 1, teamId: 1, itemType: 1, modelId: 1 } }
  );
  for await (const item of details) {
    const id = String(item.usageId);
    const bill = byId.get(id);
    const type = Number(item.itemType);
    const model = normalizeEntityId(String(item.modelId ?? ''));
    let key = id + '-' + type;
    if (bill?.source === 'training') {
      if (!TrainingUsageTypeSchema.safeParse(type).success) continue;
      if (!model) throw new UsageMigrationError(item._id, 'Missing active training model');
      key += '-' + model;
    } else if (type !== Item.evaluation_generateAnswer && type !== Item.evaluation_answerAccuracy)
      continue;
    if (String(item.teamId) !== String(bill?.teamId) || models.has(key))
      throw new UsageMigrationError(item._id, 'Conflicting active usage detail');
    models.set(key, model);
  }
  return models;
};

// 重试和编辑样本只重置子项，父评测可能保留 finishTime。按领取条件复查本页已结束的评测。
const activeEvaluations = async (rows: Reference[]) => {
  const finished = rows.filter((row) => row.finishTime).map((row) => row._id);
  if (!finished.length) return rows;
  const retries = await collection('eval_items').distinct(
    'evalId',
    {
      evalId: { $in: finished },
      retry: { $gt: 0 },
      status: { $in: [EvaluationStatusEnum.queuing, EvaluationStatusEnum.evaluating] }
    },
    { readPreference: 'primary' }
  );
  const active = new Set(retries.map(String));
  return rows.filter((row) => !row.finishTime || active.has(String(row._id)));
};

const checkReferences = async (source: string, references: Reference[]) => {
  const rows = source === 'evals' ? await activeEvaluations(references) : references;
  if (!rows.length) return;
  const ids = rows.map((row) => {
    const id = String(row.usageId);
    if (!isValidEntityId(id))
      throw new UsageMigrationError(
        String(row._id ?? source),
        'Invalid usage reference in ' + source
      );
    return new Types.ObjectId(id);
  });
  const bills = await collection('usages')
    .find({ _id: { $in: ids } }, { readPreference: 'primary', projection: { list: { $slice: 1 } } })
    .toArray();
  const byId = new Map(bills.map((row) => [String(row._id), row]));
  const models = await activeModels(bills);
  for (const [index, row] of rows.entries()) {
    const id = ids[index];
    const bill = byId.get(String(id));
    const parsed = UsageDomainReadSchema.safeParse(
      bill && normalizeMongoNumericFields(bill, ['totalPoints', 'totalTokens'])
    );
    if (
      !bill ||
      !parsed.success ||
      (source !== 'wf:run' && parsed.data.teamId !== String(row.teamId)) ||
      (row.event && !acceptsUsageUpdate(parsed.data, row.event)) ||
      (source === 'chat_checkpoints' && !matchesChat(row, bill)) ||
      !TeamUsageOriginSchema.safeParse(parsed.data).success ||
      (Array.isArray(bill.list) && bill.list.length) ||
      (source === 'dataset_collections' &&
        (bill.usageCategory !== 'dataset' ||
          bill.source !== 'training' ||
          String(bill.datasetId) !== String(row.datasetId) ||
          String(bill.trainingCollectionId) !== String(row._id))) ||
      (source === 'evals' &&
        (bill.usageCategory !== 'evaluation' ||
          String(bill.appId) !== String(row.appId) ||
          String(bill.tmbId) !== String(row.tmbId) ||
          bill.relatedObjectId !== String(row._id)))
    ) {
      throw new UsageMigrationError(
        id,
        'Finish old usage referenced by ' + source + ' before migration'
      );
    }
    if (bill.usageCategory === 'evaluation') {
      const scoring = models.get(String(id) + '-' + Item.evaluation_answerAccuracy);
      if (
        !models.has(String(id) + '-' + Item.evaluation_generateAnswer) ||
        !scoring ||
        (row.evalModelId && scoring !== normalizeEntityId(String(row.evalModelId))) ||
        row.event?.items.some(
          (item) => item.itemType === Item.evaluation_answerAccuracy && item.modelId !== scoring
        )
      )
        throw new UsageMigrationError(id, 'Missing or mismatched active evaluation detail');
    }
  }
};

/** 每次接管都从主库复查。旧任务须交还原结算端，推断的展示分类不能作为续写授权。 */
export const checkActiveUsages = async (context: SystemMigrationContext, limit: number) => {
  for (const source of sources) {
    const cursor = collection(source.name).find(source.filter, {
      projection: source.projection,
      batchSize: limit,
      readPreference: 'primary'
    });
    const rows: Reference[] = [];
    let count = 0;
    for await (const row of cursor) {
      context.signal.throwIfAborted();
      const ref = reference(source.name, row);
      if (ref) rows.push(ref);
      if (++count % limit === 0) {
        await context.assertActive();
        if (rows.length) await checkReferences(source.name, rows.splice(0));
      }
    }
    if (rows.length) await checkReferences(source.name, rows);
  }
  // 跨代任务的单号只在 Redis 中，终态无需再核对。状态键不含租户，按单号复核主单本身的归属。
  const runs: Reference[] = [];
  for await (const usageId of iterateRecoverableUsageIds(limit)) {
    context.signal.throwIfAborted();
    runs.push({ usageId });
    if (runs.length >= limit) {
      await context.assertActive();
      await checkReferences('wf:run', runs.splice(0));
    }
  }
  if (runs.length) await checkReferences('wf:run', runs);
};
