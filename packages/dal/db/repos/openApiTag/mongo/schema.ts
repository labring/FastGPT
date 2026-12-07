import { Schema, type Types } from 'mongoose';
import { OpenApiTagTypeSchema } from '@fastgpt/global/openapi/support/openapi/tag';
import { defineMongoCollection } from '../../../mongo/collection';
import { DEFAULT_OPEN_API_TAG_ORDER, OPEN_API_TAG_NAME_MAX_LENGTH } from '../repo.type';

export const OpenApiTagCollectionName = 'openapi_tags';

export type OpenApiTagMongoDoc = {
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  name: string;
  normalizedName: string;
  type: string;
  order?: number | null;
  createTime: Date;
  updateTime: Date;
};

const OpenApiTagMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    name: {
      type: String,
      required: true,
      maxlength: OPEN_API_TAG_NAME_MAX_LENGTH
    },
    normalizedName: {
      type: String,
      required: true
    },
    type: {
      type: String,
      enum: [...OpenApiTagTypeSchema.options],
      required: true
    },
    order: {
      type: Number,
      default: DEFAULT_OPEN_API_TAG_ORDER
    },
    createTime: {
      type: Date,
      default: () => new Date()
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    }
  },
  { versionKey: false }
);

/** OpenApiTag MongoDB 纯声明式集合定义（零导入副作用，原样冻结存量索引，由 MongoRepositoryBase 构造期绑定 Model）。 */
export const openApiTagMongoCollection = defineMongoCollection<OpenApiTagMongoDoc>({
  name: OpenApiTagCollectionName,
  datasource: 'main',
  schema: OpenApiTagMongoSchema,
  indexes: [
    // 原样保留存量现行索引键名（teamId_1_tmbId_1_normalizedName_1 与 teamId_1_tmbId_1_type_1_order_1），零重建兼容既有 Mongo 集群
    {
      key: { teamId: 1, tmbId: 1, normalizedName: 1 },
      options: { unique: true }
    },
    {
      key: { teamId: 1, tmbId: 1, type: 1, order: 1 }
    }
  ]
});
