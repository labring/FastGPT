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
  collectionOwnerCursor?: Types.ObjectId | null;
  collectionOwnersCompletedAt?: Date | null;
  skippedSyncDatasetIds?: Types.ObjectId[];
  collectionAclCursor?: Types.ObjectId | null;
  collectionAclsScannedAt?: Date | null;
  collectionsCompletedAt?: Date | null;
  channelCleanupCompletedAt?: Date | null;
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
    collectionOwnerCursor: {
      type: Schema.Types.ObjectId,
      default: null
    },
    collectionOwnersCompletedAt: {
      type: Date,
      default: null
    },
    skippedSyncDatasetIds: {
      type: [{ type: Schema.Types.ObjectId }],
      default: []
    },
    collectionAclCursor: {
      type: Schema.Types.ObjectId,
      default: null
    },
    collectionAclsScannedAt: {
      type: Date,
      default: null
    },
    collectionsCompletedAt: {
      type: Date,
      default: null
    },
    channelCleanupCompletedAt: {
      type: Date,
      default: null
    },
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
  // 仅对集合交接尚未完成的任务拦截接收人再次离职
  {
    key: { teamId: 1, effectiveTargetTmbId: 1 },
    options: {
      name: 'fg_tmlt_team_target',
      partialFilterExpression: { collectionsCompletedAt: null },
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
