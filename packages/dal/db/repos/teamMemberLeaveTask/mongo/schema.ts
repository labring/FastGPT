import { Schema, type Types } from 'mongoose';
import { defineMongoCollection, type MongoCollectionIndexDef } from '../../../mongo/collection';
import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';

export const TeamMemberLeaveTaskCollectionName = DAL_MONGO_COLLECTION_NAMES.teamMemberLeaveTasks;

export type TeamMemberLeaveTaskMongoDoc = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  tmbId: Types.ObjectId;
  targetTmbId: Types.ObjectId;
  effectiveTargetTmbId: Types.ObjectId;
  fallbackAt?: Date | null;
  fallbackReason?: string | null;
  runId?: string | null;
  leaseUntil?: Date | null;
  stage: 'owners' | 'acls';
  cursor?: Types.ObjectId | null;
  isolatedAt?: Date | null;
  isolationError?: string | null;
  createTime: Date;
  updateTime: Date;
};

const TeamMemberLeaveTaskMongoSchema = new Schema<TeamMemberLeaveTaskMongoDoc>(
  {
    teamId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    tmbId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    targetTmbId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    effectiveTargetTmbId: {
      type: Schema.Types.ObjectId,
      required: true
    },
    fallbackAt: {
      type: Date,
      default: null
    },
    fallbackReason: {
      type: String,
      default: null
    },
    runId: {
      type: String,
      default: null
    },
    leaseUntil: {
      type: Date,
      default: null
    },
    stage: { type: String, enum: ['owners', 'acls'], required: true },
    cursor: { type: Schema.Types.ObjectId, default: null },
    isolatedAt: {
      type: Date,
      default: null
    },
    isolationError: {
      type: String,
      default: null
    },
    createTime: {
      type: Date,
      required: true,
      default: () => new Date()
    },
    updateTime: {
      type: Date,
      required: true,
      default: () => new Date()
    }
  },
  { versionKey: false }
);

const TEAM_MEMBER_LEAVE_TASK_MONGO_INDEXES: readonly MongoCollectionIndexDef[] = [
  // 防重创建、复邀点查、syncUser 批查与整队删除前缀扫描共用
  {
    key: { teamId: 1, tmbId: 1 },
    options: {
      name: 'fg_tmlt_team_tmb',
      unique: true,
      background: true
    }
  },
  // 任务完成即删除，所有存续任务都要保护接收人
  {
    key: { teamId: 1, effectiveTargetTmbId: 1 },
    options: {
      name: 'fg_tmlt_team_recipient',
      background: true
    }
  },
  // 10 分钟 Cron 补偿扫描按 (createTime, _id) 升序键集游标遍历
  {
    key: { createTime: 1, _id: 1 },
    options: {
      name: 'fg_tmlt_create_id',
      background: true
    }
  }
];

/** `team_member_leave_tasks` 主库集合声明（零导入副作用）。 */
export const teamMemberLeaveTaskMongoCollection =
  defineMongoCollection<TeamMemberLeaveTaskMongoDoc>({
    name: TeamMemberLeaveTaskCollectionName,
    datasource: 'main',
    schema: TeamMemberLeaveTaskMongoSchema,
    indexes: TEAM_MEMBER_LEAVE_TASK_MONGO_INDEXES
  });
