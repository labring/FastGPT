import type { Types } from '../../../common/mongo';
import { defineIndex, getMongoModel, Schema } from '../../../common/mongo';

// GridFS 历史遗留集合（Mongo-only 只读兼容）：OceanBase 模式不建该表并走空降级，不迁入业务 DAL 仓储。
export const bucketName = 'dataset_image';

const MongoDatasetImage = new Schema({
  length: { type: Number, required: true },
  chunkSize: { type: Number, required: true },
  uploadDate: { type: Date, required: true },
  filename: { type: String, required: true },
  contentType: { type: String, required: true },
  metadata: {
    teamId: { type: String, required: true },
    datasetId: { type: String, required: true },
    collectionId: { type: String },
    expiredTime: { type: Date, required: true }
  }
});
defineIndex(MongoDatasetImage, {
  key: { 'metadata.datasetId': 'hashed' }
});
defineIndex(MongoDatasetImage, {
  key: { 'metadata.collectionId': 'hashed' }
});
defineIndex(MongoDatasetImage, { key: { 'metadata.expiredTime': -1 } });

export type DatasetImageSchemaType = {
  _id: Types.ObjectId;
  length: number;
  chunkSize: number;
  uploadDate: Date;
  filename: string;
  contentType: string;
  metadata: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    expiredTime: Date;
  };
};

export const MongoDatasetImageSchema = getMongoModel<DatasetImageSchemaType>(
  `${bucketName}.files`,
  MongoDatasetImage
);
