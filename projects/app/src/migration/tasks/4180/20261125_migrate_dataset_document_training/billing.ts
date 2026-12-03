import { createHash } from 'node:crypto';
import type { mongo } from 'mongoose';
import { Types, type ClientSession } from '@fastgpt/service/common/mongo';
import { isObjectId } from '@fastgpt/global/common/string/utils';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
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

type UsageItemModelField = { modelId: string } | { model: string };

const getBillItems = ({ scope, usageId, dataset, time }: Bill) => {
  const resolveModelField = (id: unknown, name: unknown): UsageItemModelField | undefined => {
    if (id instanceof Types.ObjectId) return { modelId: String(id) };
    if (typeof id === 'string') {
      const trimmed = id.trim();
      if (trimmed) return isObjectId(trimmed) ? { modelId: trimmed } : { model: trimmed };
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

  const modelByItemType: Partial<Record<UsageItemTypeEnum, UsageItemModelField>> = {
    [UsageItemTypeEnum.training_vector]: embedding,
    [UsageItemTypeEnum.training_paragraph]: agent,
    [UsageItemTypeEnum.training_qa]: agent,
    [UsageItemTypeEnum.training_autoIndex]: agent,
    [UsageItemTypeEnum.training_imageIndex]: vlm,
    [UsageItemTypeEnum.training_imageParse]: vlm
  };
  const toModelToken = (field?: UsageItemModelField) =>
    field ? ('modelId' in field ? field.modelId : field.model) : undefined;

  // 与业务建单使用相同的零用量明细，迁移单独提供可重放的 ID 与切换时间。
  return getTrainingUsageItems({
    teamId: String(scope.teamId),
    usageId: String(usageId),
    vectorModelId: toModelToken(embedding)!,
    agentModelId: toModelToken(agent),
    vllmModelId: toModelToken(vlm)
  }).map(({ modelId: _unused, ...item }) => ({
    ...item,
    // 保留来源字段语义：仅合法 *ModelId 写入 modelId，来自 *Model 的历史名称（含形似 ObjectId 的名称）始终写入 model。
    ...modelByItemType[item.itemType],
    _id: deterministicId(`${usageId}:${item.itemType}`),
    teamId: scope.teamId,
    usageId,
    time
  }));
};
