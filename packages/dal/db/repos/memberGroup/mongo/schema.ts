import { Schema } from 'mongoose';
import { TeamCollectionName } from '@fastgpt/global/support/user/team/constant';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const MemberGroupCollectionName = DAL_MONGO_COLLECTION_NAMES.memberGroups;

export type MemberGroupMongoDoc = {
  _id: unknown;
  teamId: unknown;
  name: string;
  avatar?: string | null;
  updateTime?: Date | null;
};

const MemberGroupMongoSchema = new Schema<MemberGroupMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: TeamCollectionName,
      required: true
    },
    name: {
      type: String,
      required: true
    },
    avatar: {
      type: String
    },
    updateTime: {
      type: Date,
      default: () => new Date()
    }
  },
  {
    versionKey: false,
    timestamps: {
      updatedAt: 'updateTime'
    }
  }
);

/**
 * 团队成员分组 MongoDB 集合声明（零导入副作用）：
 * - 100% 原位冻结存量唯一索引 `{ teamId: 1, name: 1 }`（默认索引名 `teamId_1_name_1`）；
 * - 保留 `timestamps: { updatedAt: 'updateTime' }` 以维持写入与更新时 `updateTime` 自动维护语义。
 */
export const memberGroupMongoCollection = defineMongoCollection<MemberGroupMongoDoc>({
  name: MemberGroupCollectionName,
  datasource: 'main',
  schema: MemberGroupMongoSchema,
  indexes: [
    {
      key: { teamId: 1, name: 1 },
      options: { unique: true }
    }
  ]
});
