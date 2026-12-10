import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export type AdminTeamSelectorMemberMongoDoc = {
  _id: unknown;
  teamId: unknown;
  userId: unknown;
  status?: string | null;
  lastSwitchTime?: Date | null;
};

const AdminTeamSelectorMemberMongoSchema = new Schema(
  {
    teamId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    status: { type: String },
    lastSwitchTime: { type: Date }
  },
  {
    versionKey: false,
    strict: false
  }
);

/**
 * 管理员团队选择器跨集合只读视图 Mongo 集合声明（独立 `dal_*` modelName 避免与
 * `teamMemberMongoCollection` 碰撞；本身为纯只读聚合视图，不拥有物理索引定义）。
 */
export const adminTeamSelectorMongoCollection =
  defineMongoCollection<AdminTeamSelectorMemberMongoDoc>({
    name: DAL_MONGO_COLLECTION_NAMES.teamMembers,
    modelName: 'dal_admin_team_selector_view',
    datasource: 'main',
    schema: AdminTeamSelectorMemberMongoSchema
  });
