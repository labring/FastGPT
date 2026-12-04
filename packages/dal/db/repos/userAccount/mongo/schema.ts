import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const UserAccountCollectionName = 'user_external_accounts';

export const USER_ACCOUNT_IDENTITY_INDEX_NAME = 'fg_user_acct_identity_uq';
export const USER_ACCOUNT_USER_TYPE_INDEX_NAME = 'fg_user_acct_user_type_idx';
export const USER_ACCOUNT_TYPE_USER_INDEX_NAME = 'fg_user_acct_type_user_idx';

export type UserAccountMongoDoc = {
  _id?: unknown;
  userId: unknown;
  type: string;
  externalId: string;
  rawUsername?: string | null;
  boundAt: Date;
  lastLoginAt?: Date | null;
  updateTime: Date;
};

const UserAccountMongoSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    type: {
      type: String,
      required: true
    },
    externalId: {
      type: String,
      required: true
    },
    rawUsername: {
      type: String
    },
    boundAt: {
      type: Date,
      required: true
    },
    lastLoginAt: {
      type: Date
    },
    updateTime: {
      type: Date,
      required: true
    }
  },
  {
    timestamps: false,
    versionKey: false
  }
);

/** 外部身份绑定表 MongoDB 纯声明式集合定义（所有新增索引遵循 fg_ 命名规范）。 */
export const userAccountMongoCollection = defineMongoCollection<UserAccountMongoDoc>({
  name: UserAccountCollectionName,
  datasource: 'main',
  schema: UserAccountMongoSchema,
  indexes: [
    {
      key: { type: 1, externalId: 1 },
      options: { name: USER_ACCOUNT_IDENTITY_INDEX_NAME, unique: true }
    },
    {
      key: { userId: 1, type: 1 },
      options: { name: USER_ACCOUNT_USER_TYPE_INDEX_NAME }
    },
    {
      key: { type: 1, userId: 1 },
      options: { name: USER_ACCOUNT_TYPE_USER_INDEX_NAME }
    }
  ]
});
