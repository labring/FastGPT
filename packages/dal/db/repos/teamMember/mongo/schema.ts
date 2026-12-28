import { Schema } from 'mongoose';
import { TeamMemberStatusMap } from '@fastgpt/global/support/user/team/constant';
import { getRandomUserAvatar } from '@fastgpt/global/support/user/utils';
import { defineMongoCollection } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const TeamMemberCollectionName = DAL_MONGO_COLLECTION_NAMES.teamMembers;

export type TeamMemberMongoDoc = {
  _id: unknown;
  teamId: unknown;
  userId: unknown;
  avatar?: string | null;
  name?: string | null;
  nameSortKey?: string | null;
  isSetMemberName?: boolean | null;
  status?: string | null;
  forbiddenBeforePendingLeave?: boolean | null;
  createTime?: Date | null;
  updateTime?: Date | null;
  lastSwitchTime?: Date | null;
  role?: string | null;
  defaultTeam?: boolean | null;
};

const TeamMemberMongoSchema = new Schema(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.teams,
      required: true
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: DAL_MONGO_COLLECTION_NAMES.users,
      required: true
    },
    avatar: {
      type: String,
      default: () => getRandomUserAvatar()
    },
    name: {
      type: String,
      required: true,
      trim: true,
      default: 'Member'
    },
    /**
     * 基于成员名生成的规范化拼音排序键（0:字母/拼音、1:数字、2:其他），用于团队成员列表按索引排序分页。
     * 由写入入口显式维护；未传 name 回落默认 'Member' 时同步写入对应排序键。
     */
    nameSortKey: {
      type: String,
      default: '0:m:1:member'
    },
    /**
     * 成员名是否由显式来源设置（本人/管理员/邀请/第三方有效下发）。
     * false 表示 name 是待确认的 username 回落值，成员首次登录需强制补齐；owner 创建时应写为 true。
     */
    isSetMemberName: {
      type: Boolean,
      default: false
    },
    status: {
      type: String,
      enum: Object.keys(TeamMemberStatusMap)
    },
    /** 进入 pendingLeave 前是否已由管理员手动停用（forbidden），用于在待交接期间持续阻断已停用凭证并在同步复出时保留停用决定。 */
    forbiddenBeforePendingLeave: {
      type: Boolean
    },
    createTime: {
      type: Date,
      default: () => new Date()
    },
    updateTime: {
      type: Date
    },
    lastSwitchTime: {
      type: Date
    },
    /** @deprecated 仅保留 owner 判定及存量兼容，非 owner 历史值由升级脚本清除。 */
    role: {
      type: String
    },
    /** @deprecated */
    defaultTeam: {
      type: Boolean
    }
  },
  {
    versionKey: false
  }
);

/**
 * `team_members` MongoDB 集合声明（原地冻结 3 条既有索引，增量补充 `fg_team_member_team_id` 支撑按 `_id` 游标分页）。
 */
export const teamMemberMongoCollection = defineMongoCollection<TeamMemberMongoDoc>({
  name: TeamMemberCollectionName,
  datasource: 'main',
  schema: TeamMemberMongoSchema,
  indexes: [
    {
      key: { teamId: 1 },
      options: { background: true }
    },
    {
      key: { userId: 1, teamId: 1 },
      options: { unique: true, background: true }
    },
    {
      key: { teamId: 1, status: 1, nameSortKey: 1, _id: 1 },
      options: { name: 'fg_team_member_status_sort', background: true }
    },
    {
      key: { teamId: 1, _id: 1 },
      options: { name: 'fg_team_member_team_id', background: true }
    }
  ]
});
