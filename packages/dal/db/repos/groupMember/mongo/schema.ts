import { Schema } from 'mongoose';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { TeamMemberCollectionName } from '@fastgpt/global/support/user/team/constant';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const GroupMemberCollectionName = DAL_MONGO_COLLECTION_NAMES.groupMembers;

export type GroupMemberMongoDoc = {
  _id: unknown;
  groupId: unknown;
  tmbId: unknown;
  role?: string | null;
};

const GroupMemberMongoSchema = new Schema<GroupMemberMongoDoc>(
  {
    groupId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.memberGroups,
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: TeamMemberCollectionName,
      required: true
    },
    role: {
      type: String,
      enum: Object.values(GroupMemberRole),
      required: true,
      default: GroupMemberRole.member
    }
  },
  {
    versionKey: false
  }
);

/**
 * 群组成员关系 MongoDB 集合声明（零导入副作用）：
 * - 100% 原位冻结存量两条索引 `{ groupId: 1 }` 与 `{ tmbId: 1 }`（默认索引名 `groupId_1` / `tmbId_1`）；
 * - 移除历史 Mongoose virtual `group`，关联查询改为同域仓储批量回表彻底消除 `.populate('group')`。
 */
export const groupMemberMongoCollection = defineMongoCollection<GroupMemberMongoDoc>({
  name: GroupMemberCollectionName,
  datasource: 'main',
  schema: GroupMemberMongoSchema,
  indexes: [{ key: { groupId: 1 } }, { key: { tmbId: 1 } }]
});
