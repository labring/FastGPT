import { bucketName, MongoDatasetImageSchema, type DatasetImageSchemaType } from './schema';
import { connectionMongo, Types, type MongoGridFSBucketReadStream } from '../../../common/mongo';
import { isOceanBasePrimaryDialect } from '../../../common/db/dialect';
import { UserError } from '@fastgpt/global/common/error/utils';

const getGridBucket = () => {
  return new connectionMongo.mongo.GridFSBucket(connectionMongo.connection.db!, {
    bucketName: bucketName
  });
};

export const getDatasetImageReadData = async (
  imageId: string
): Promise<{
  stream: MongoGridFSBucketReadStream;
  fileInfo: DatasetImageSchemaType;
}> => {
  // OceanBase 模式未建 GridFS `dataset_image.files` 集合，直接按只读空降级返回未找到。
  if (isOceanBasePrimaryDialect()) {
    return Promise.reject(new UserError('Image not found'));
  }

  // Get file metadata to get contentType
  const fileInfo = await MongoDatasetImageSchema.findOne({
    _id: new Types.ObjectId(imageId)
  }).lean<DatasetImageSchemaType>();
  if (!fileInfo) {
    return Promise.reject(new UserError('Image not found'));
  }

  const gridBucket = getGridBucket();
  return {
    stream: gridBucket.openDownloadStream(new Types.ObjectId(imageId)),
    fileInfo
  };
};
