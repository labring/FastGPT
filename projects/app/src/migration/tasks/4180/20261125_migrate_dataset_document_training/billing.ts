import { createHash } from 'node:crypto';
import type { mongo } from 'mongoose';
import { Types, type ClientSession } from '@fastgpt/service/common/mongo';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { checkTeamAIPoints } from '@fastgpt/service/support/permission/teamLimit';
import { teamPoint } from '@fastgpt/service/support/wallet/sub/utils';
import {
  buildTrainingUsageItems,
  type TrainingUsageModelRef
} from '@fastgpt/service/support/wallet/usage/controller';
import { UsageCollectionName } from '@fastgpt/service/support/wallet/usage/constants';
import { trainingMigrationError as errorMessage } from './errors';
import { getMigrationDb } from './snapshot';
import { MigrationRecordError, type Scope } from './records';

export const getCurrentBalance = async (teamId: Types.ObjectId) => {
  await teamPoint.clearTeamPointsCache(String(teamId));
  try {
    await checkTeamAIPoints(String(teamId), { refreshBalance: true });
    return true;
  } catch (error) {
    if (error === TeamErrEnum.aiPointsNotEnough) return false;
    throw error;
  }
};

/** 轮次和用量跨越驱动重试和迁移断点，按稳定业务键识别。 */
export const getMigrationUsageId = (migrationId: string, collectionId: Types.ObjectId) =>
  deterministicId(`${migrationId}:${collectionId}`);

type Bill = {
  scope: Scope;
  usageId: Types.ObjectId;
  dataset: mongo.Document;
  collection: mongo.Document;
  time: Date;
};

const USAGE_ITEM_COLLECTION_NAME = 'usage_items';

/** 续跑账单和明细与文档训练状态同事务发布。 */
export const createMigrationBill = async (bill: Bill, session: ClientSession) => {
  const db = getMigrationDb();
  const usage = db.collection(UsageCollectionName);
  if (await usage.findOne({ _id: bill.usageId }, { session })) {
    throw new MigrationRecordError(errorMessage('usageIdConflict'));
  }
  const { scope, collection, usageId, time } = bill;
  if (!(collection.tmbId instanceof Types.ObjectId) || typeof collection.name !== 'string') {
    throw new MigrationRecordError(errorMessage('billingOwnerOrNameMissing'));
  }
  const items = getBillItems(bill);
  await usage.insertOne(
    {
      _id: usageId,
      teamId: scope.teamId,
      tmbId: collection.tmbId,
      source: UsageSourceEnum.training,
      appName: collection.name,
      trainingCollectionId: scope.collectionId,
      totalPoints: 0,
      time
    },
    { session }
  );
  await db.collection(USAGE_ITEM_COLLECTION_NAME).insertMany(items, { session });
};

const deterministicId = (input: string) =>
  new Types.ObjectId(createHash('sha256').update(input).digest().subarray(0, 12));

const getBillItems = ({ scope, usageId, dataset, time }: Bill) => {
  const resolveModelField = (id: unknown, name: unknown): TrainingUsageModelRef | undefined => {
    if (id instanceof Types.ObjectId) return { modelId: normalizeEntityId(String(id)) };
    if (typeof id === 'string') {
      const trimmed = id.trim();
      if (trimmed) {
        return isValidEntityId(trimmed)
          ? { modelId: normalizeEntityId(trimmed) }
          : { model: trimmed };
      }
    }
    if (typeof name === 'string') {
      const trimmed = name.trim();
      if (trimmed) return { model: trimmed };
    }
    return undefined;
  };
  const embedding = resolveModelField(dataset.vectorModelId, dataset.vectorModel);
  const agent = resolveModelField(dataset.agentModelId, dataset.agentModel);
  const vlm = resolveModelField(dataset.vlmModelId, dataset.vlmModel);
  if (!embedding) throw new MigrationRecordError(errorMessage('embeddingModelMissing'));

  // 复用共享六类训练明细定义；保留来源字段语义，合法 *ModelId 归一化小写写入 modelId，历史 *Model 保留原值写入 model。
  return buildTrainingUsageItems({
    teamId: String(scope.teamId),
    usageId: String(usageId),
    vector: embedding,
    agent,
    vlm
  }).map((item) => ({
    ...item,
    _id: deterministicId(`${usageId}:${item.itemType}`),
    teamId: scope.teamId,
    usageId,
    time
  }));
};
