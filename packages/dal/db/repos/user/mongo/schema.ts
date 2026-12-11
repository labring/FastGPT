import { Schema } from 'mongoose';
import { LangEnum } from '@fastgpt/global/common/i18n/type';
import { UserStatusEnum, userStatusMap } from '@fastgpt/global/support/user/constant';
import { UserTagsSchema } from '@fastgpt/global/support/user/type';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const UserCollectionName = DAL_MONGO_COLLECTION_NAMES.users;

export type UserMongoDoc = {
  _id: unknown;
  status?: string | null;
  username: string;
  password?: string | null;
  passwordUpdateTime?: Date | null;
  createTime?: Date | null;
  openaiAccount?: {
    key?: string | null;
    baseUrl?: string | null;
  } | null;
  timezone?: string | null;
  language?: string | null;
  lastLoginTmbId?: unknown;
  fastgpt_sem?: Record<string, unknown> | null;
  phonePrefix?: number | null;
  contact?: string | null;
  tags?: string[] | null;
  meta?: Record<string, unknown> | null;
  avatar?: string | null;
};

const UserMongoSchema = new Schema(
  {
    status: {
      type: String,
      enum: Object.keys(userStatusMap),
      default: UserStatusEnum.active
    },
    username: {
      // 可以是手机/邮箱，新的验证都只用手机
      type: String,
      required: true
    },
    // 密码双层哈希编解码统一由 Repository 边界显式执行，避免 Mongoose setter/getter 在 .lean() 与跨方言下分叉。
    password: {
      type: String,
      required: false,
      select: false
    },
    passwordUpdateTime: Date,
    createTime: {
      type: Date,
      default: () => new Date()
    },
    openaiAccount: {
      type: {
        key: String,
        baseUrl: String
      }
    },
    timezone: {
      type: String,
      default: 'Asia/Shanghai'
    },
    language: {
      type: String,
      default: LangEnum.zh_CN
    },
    lastLoginTmbId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.teamMembers
    },

    fastgpt_sem: Object,

    phonePrefix: Number,
    contact: String,

    tags: {
      type: [String],
      enum: UserTagsSchema.enum
    },
    meta: Object,
    /** @deprecated */
    avatar: String
  },
  {
    versionKey: false
  }
);

/**
 * `users` MongoDB 集合声明（原地冻结 3 条既有索引，不重命名、不新增墓碑）。
 */
export const userMongoCollection = defineMongoCollection<UserMongoDoc>({
  name: UserCollectionName,
  datasource: 'main',
  schema: UserMongoSchema,
  indexes: [
    {
      key: { username: 1 },
      options: { unique: true }
    },
    {
      key: { status: 1, _id: -1 }
    },
    {
      key: { createTime: -1 }
    }
  ]
});
