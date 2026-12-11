import { Schema } from 'mongoose';
import {
  TeamCollectionName,
  TeamMemberCollectionName
} from '@fastgpt/global/support/user/team/constant';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const OrgMemberCollectionName = DAL_MONGO_COLLECTION_NAMES.orgMembers;

export type OrgMemberMongoDoc = {
  _id: unknown;
  teamId: unknown;
  orgId: unknown;
  tmbId: unknown;
};

const OrgMemberMongoSchema = new Schema<OrgMemberMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: TeamCollectionName,
      required: true
    },
    orgId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.orgs,
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: TeamMemberCollectionName,
      required: true
    }
  },
  {
    versionKey: false
  }
);

/**
 * 组织成员关系 MongoDB 集合声明（零导入副作用）：
 * - 100% 原位冻结存量两条索引 `{ teamId: 1, orgId: 1, tmbId: 1 }`（unique）与 `{ teamId: 1, tmbId: 1 }`；
 * - 移除历史 Mongoose virtual `org`，关联查询改为同域仓储显式批量回表。
 */
export const orgMemberMongoCollection = defineMongoCollection<OrgMemberMongoDoc>({
  name: OrgMemberCollectionName,
  datasource: 'main',
  schema: OrgMemberMongoSchema,
  indexes: [
    {
      key: { teamId: 1, orgId: 1, tmbId: 1 },
      options: { unique: true }
    },
    {
      key: { teamId: 1, tmbId: 1 }
    }
  ]
});
