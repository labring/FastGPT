import { createHash } from 'node:crypto';
import type { mongo } from 'mongoose';
import { Types, type ClientSession } from '@fastgpt/service/common/mongo';
import { isObjectId } from '@fastgpt/global/common/string/utils';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { checkTeamAIPoints } from '@fastgpt/service/support/permission/teamLimit';
import { teamPoint } from '@fastgpt/service/support/wallet/sub/utils';
import { getTrainingUsageItems } from '@fastgpt/service/support/wallet/usage/controller';
import {
  UsageCollectionName,
  UsageItemCollectionName
} from '@fastgpt/service/support/wallet/usage/constants';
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
  await db.collection(UsageItemCollectionName).insertMany(items, { session });
};

const deterministicId = (input: string) =>
  new Types.ObjectId(createHash('sha256').update(input).digest().subarray(0, 12));

const getBillItems = ({ scope, usageId, dataset, time }: Bill) => {
  const model = (id: unknown, name: unknown) => {
    if (typeof id === 'string' && id.trim()) return id.trim();
    if (id instanceof Types.ObjectId) return String(id);
    return typeof name === 'string' && name.trim() ? name.trim() : undefined;
  };
  const embedding = model(dataset.vectorModelId, dataset.vectorModel);
  const agent = model(dataset.agentModelId, dataset.agentModel);
  const vlm = model(dataset.vlmModelId, dataset.vlmModel);
  if (!embedding) throw new MigrationRecordError(errorMessage('embeddingModelMissing'));

  // 与业务建单使用相同的零用量明细，迁移单独提供可重放的 ID 与切换时间。
  return getTrainingUsageItems({
    teamId: String(scope.teamId),
    usageId: String(usageId),
    vectorModelId: embedding,
    agentModelId: agent,
    vllmModelId: vlm
  }).map(({ modelId, ...item }) => ({
    ...item,
    // 仅将合法 ObjectId 写入 modelId；旧知识库回退到模型名时写入历史兼容字段 model，避免账单按 _id 强转报错。
    ...(modelId && isObjectId(modelId) ? { modelId } : { model: modelId }),
    _id: deterministicId(`${usageId}:${item.itemType}`),
    teamId: scope.teamId,
    usageId,
    time
  }));
};
