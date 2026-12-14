import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';

export const LEGACY_DATASET_TRAINING_COLLECTION_NAME = 'dataset_trainings' as const;

export type LegacyDatasetTrainingRawDoc = {
  _id?: Types.ObjectId;
  teamId?: Types.ObjectId;
  tmbId?: Types.ObjectId;
  datasetId?: Types.ObjectId;
  collectionId?: Types.ObjectId;
  billId?: string;
  mode?: string;
  retryCount?: number;
  lockTime?: Date;
  expireAt?: Date;
  documentTrainingMigrationId?: string;
} & Record<string, unknown>;

type LegacyDatasetTrainingIdInput = string | Types.ObjectId;

const toLegacyIdFilter = (value: LegacyDatasetTrainingIdInput) => {
  if (value instanceof Types.ObjectId) {
    return { $in: [value, value.toHexString()] };
  }
  if (isValidEntityId(value)) {
    const normalized = normalizeEntityId(value);
    const values: Array<Types.ObjectId | string> = [new Types.ObjectId(normalized), normalized];
    if (value !== normalized) {
      values.push(value);
    }
    return { $in: values };
  }
  return value;
};

/** 获取已退场历史集合 `dataset_trainings` 的原始 MongoDB 句柄，仅供测试断言无旧队列写入或验证历史文档未被改写。 */
export const getLegacyDatasetTrainingCollection = () =>
  connectionMongo.connection.collection<LegacyDatasetTrainingRawDoc>(
    LEGACY_DATASET_TRAINING_COLLECTION_NAME
  );

/**
 * 统计历史 `dataset_trainings` 集合中匹配指定知识库或集合作用域的文档数量。
 * 同时匹配 `ObjectId` 与字符串形态，避免原生查询在回归误写任一 BSON 形态时出现假阴性。
 */
export const countLegacyDatasetTrainingDocs = ({
  datasetId,
  collectionId
}: {
  datasetId?: LegacyDatasetTrainingIdInput;
  collectionId?: LegacyDatasetTrainingIdInput;
}): Promise<number> => {
  const filter: Record<string, unknown> = {};
  if (datasetId !== undefined) {
    filter.datasetId = toLegacyIdFilter(datasetId);
  }
  if (collectionId !== undefined) {
    filter.collectionId = toLegacyIdFilter(collectionId);
  }
  return getLegacyDatasetTrainingCollection().countDocuments(filter);
};
