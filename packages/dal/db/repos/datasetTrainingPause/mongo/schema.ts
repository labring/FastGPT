import { Schema, type Types } from 'mongoose';
import { DatasetCollectionTrainingPausedStatusSchema } from '@fastgpt/global/core/dataset/type';
import type { DatasetCollectionTrainingPausedStatus } from '@fastgpt/global/core/dataset/type';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const DatasetTrainingPauseCollectionName = DAL_MONGO_COLLECTION_NAMES.datasetTrainingPauses;

/** 按团队持久化的训练暂停决定文档（每团队至多一条，`_id` 即团队 ID）。 */
export const DatasetTrainingPauseMongoSchema = new Schema(
  {
    _id: { type: Schema.Types.ObjectId, required: true },
    teamId: { type: Schema.Types.ObjectId, required: true },
    status: {
      type: String,
      enum: DatasetCollectionTrainingPausedStatusSchema.options
    },
    pausedAt: Date,
    // 决定版本：每次登记/替换递增，供分页与恢复精确匹配本轮决定。
    version: { type: Number, required: true, default: 0 },
    // 门禁版本：分页校验与 Worker 提交锁共同递增，用于串行化并发恢复/替换。
    gateVersion: { type: Number, required: true, default: 0 }
  },
  { versionKey: false }
);

export type DatasetTrainingPauseMongoDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  status?: DatasetCollectionTrainingPausedStatus | null;
  pausedAt?: Date | null;
  version?: number | null;
  gateVersion?: number | null;
};

export const datasetTrainingPauseMongoCollection =
  defineMongoCollection<DatasetTrainingPauseMongoDoc>({
    name: DatasetTrainingPauseCollectionName,
    datasource: 'main',
    schema: DatasetTrainingPauseMongoSchema,
    indexes: [
      {
        key: { status: 1, teamId: 1 },
        options: {
          name: 'fg_dataset_training_pause_team',
          partialFilterExpression: { status: { $exists: true } }
        }
      }
    ]
  });
