import { Schema, type Types } from 'mongoose';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';
import {
  OPEN_API_DEFAULT_MAX_USAGE_POINTS,
  OPEN_API_DEFAULT_NAME,
  OPEN_API_NAME_MAX_LENGTH
} from '../repo.type';

/** 物理集合名保持与旧 `getMongoModel('openapi', ...)` Mongoose 自动复数一致。 */
export const OpenApiCollectionName = 'openapis';

export type OpenApiMongoDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  apiKey: string;
  type: ApiKeyTypeEnum;
  createTime: Date;
  lastUsedTime?: Date;
  appId?: Types.ObjectId;
  appName?: string;
  tagIds: Types.ObjectId[];
  authProxy: boolean;
  disabled: boolean;
  name: string;
  usagePoints: number;
  limit?: {
    expiredTime?: Date;
    maxUsagePoints: number;
  };
};

const OpenApiSchema = new Schema<OpenApiMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.teams,
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: TeamMemberCollectionName,
      required: true
    },
    apiKey: {
      type: String,
      required: true
    },
    type: {
      type: String,
      enum: Object.values(ApiKeyTypeEnum),
      required: true
    },
    createTime: {
      type: Date,
      default: () => new Date()
    },
    lastUsedTime: {
      type: Date
    },
    appId: {
      type: Schema.Types.ObjectId,
      required: false
    },
    appName: {
      type: String
    },
    tagIds: {
      type: [Schema.Types.ObjectId],
      default: []
    },
    authProxy: {
      type: Boolean,
      default: false
    },
    disabled: {
      type: Boolean,
      default: false
    },
    name: {
      type: String,
      default: OPEN_API_DEFAULT_NAME,
      maxlength: OPEN_API_NAME_MAX_LENGTH
    },
    usagePoints: {
      type: Number,
      default: 0
    },
    limit: {
      expiredTime: {
        type: Date
      },
      maxUsagePoints: {
        type: Number,
        default: OPEN_API_DEFAULT_MAX_USAGE_POINTS
      }
    }
  },
  {
    versionKey: false
  }
);

/** 6 条存量索引按原键顺序、方向与命名原样登记，避免现网集合重建冲突。 */
export const openApiMongoCollection = defineMongoCollection<OpenApiMongoDoc>({
  name: OpenApiCollectionName,
  datasource: 'main',
  schema: OpenApiSchema,
  indexes: [
    { key: { teamId: 1 } },
    { key: { apiKey: 1 } },
    { key: { teamId: 1, tmbId: 1, tagIds: 1, _id: -1 } },
    { key: { teamId: 1, tmbId: 1, appId: 1, _id: -1 } },
    { key: { teamId: 1, tmbId: 1, name: 1 } },
    { key: { teamId: 1, type: 1, appId: 1, _id: -1 } }
  ]
});
