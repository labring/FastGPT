import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';
import { DatasetQaTrainingStatusSchema } from '../repo.type';
import type { DatasetDataSystemPageRange } from '@fastgpt/global/core/dataset/pageRange';

export const DatasetQaTrainingCollectionName = DAL_MONGO_COLLECTION_NAMES.datasetQaTrainings;

export type DatasetQaTrainingMongoDoc = {
  teamId: unknown;
  tmbId: unknown;
  datasetId: unknown;
  collectionId: unknown;
  q?: string | null;
  chunkIndex?: number | null;
  dataMetadata?: Record<string, unknown> | null;
  systemPageRange?: DatasetDataSystemPageRange | null;
  status: 'active' | 'error';
  errorMsg?: string | null;
  createTime?: Date | null;
  updateTime?: Date | null;
};

const DatasetQaTrainingMongoSchema = new Schema(
  {
    teamId: { type: Schema.Types.ObjectId, required: true },
    tmbId: { type: Schema.Types.ObjectId, required: true },
    datasetId: { type: Schema.Types.ObjectId, required: true },
    collectionId: { type: Schema.Types.ObjectId, required: true },
    q: { type: String, default: '' },
    chunkIndex: { type: Number, default: 0 },
    dataMetadata: Schema.Types.Mixed,
    systemPageRange: Schema.Types.Mixed,
    status: {
      type: String,
      enum: DatasetQaTrainingStatusSchema.options,
      required: true,
      default: 'active'
    },
    errorMsg: String
  },
  {
    minimize: false,
    versionKey: false,
    timestamps: { createdAt: 'createTime', updatedAt: 'updateTime' }
  }
);

/** DatasetQaTraining MongoDB 纯声明式集合定义（零导入副作用，由 MongoRepositoryBase 构造期自动绑定 Model）。 */
export const datasetQaTrainingMongoCollection = defineMongoCollection<DatasetQaTrainingMongoDoc>({
  name: DatasetQaTrainingCollectionName,
  datasource: 'main',
  schema: DatasetQaTrainingMongoSchema,
  indexes: [
    {
      key: { teamId: 1, datasetId: 1, collectionId: 1, status: 1, chunkIndex: 1, _id: 1 },
      options: { name: 'fg_dataset_qa_training_scope_stage_order' }
    }
  ]
});
