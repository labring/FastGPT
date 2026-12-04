import { Schema } from 'mongoose';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  AdminAuditEventEnum,
  TeamAuditEventList
} from '@fastgpt/global/support/user/audit/constants';
import {
  AuditResourcesSchema,
  AuditResourceTypeEnum,
  isCollectionAuditResource,
  type AuditResourceType
} from '@fastgpt/global/support/user/audit/type';
import { defineMongoCollection } from '../../../mongo/collection';
import { TeamAuditScopeValues, type TeamAuditScope } from '../repo.type';

/**
 * 存量 `getMongoLogModel('operationLogs', TeamAuditSchema)` 未传第三参数时由 Mongoose 自动小写化为
 * 物理集合 `operationlogs`。DAL 显式传入 `def.name` 禁止隐式改名，因此此处必须原样冻结为 `'operationlogs'`。
 */
export const TeamAuditCollectionName = 'operationlogs';

export type TeamAuditMongoResourceDoc = {
  type?: string;
  id?: string | null;
  name?: string | null;
  avatar?: string | null;
  datasetId?: unknown;
  parentId?: unknown;
  collectionType?: string | null;
  deleted?: boolean | null;
  appId?: unknown;
  appType?: string | null;
  skillId?: unknown;
  collectionId?: unknown;
};

export type TeamAuditMongoDoc = {
  _id?: unknown;
  tmbId?: unknown;
  scope?: TeamAuditScope | null;
  teamId: unknown;
  timestamp: Date;
  event: string;
  resources?: TeamAuditMongoResourceDoc[] | null;
  metadata?: Record<string, unknown> | null;
};

const TeamAuditResourceSubSchema = new Schema(
  {
    type: {
      type: String,
      enum: Object.values(AuditResourceTypeEnum),
      required: true
    },
    id: String,
    name: String,
    avatar: String,
    datasetId: Schema.Types.ObjectId,
    parentId: Schema.Types.ObjectId,
    collectionType: { type: String, enum: Object.values(DatasetCollectionTypeEnum) },
    deleted: Boolean
  },
  { _id: false, strict: 'throw' }
);

const toPlainResourceForValidation = (item: AuditResourceType): AuditResourceType => {
  if (!isCollectionAuditResource(item)) {
    return item;
  }
  return {
    ...item,
    ...(item.datasetId ? { datasetId: String(item.datasetId) } : {}),
    ...(item.parentId ? { parentId: String(item.parentId) } : {})
  };
};

const TeamAuditMongoSchema = new Schema(
  {
    tmbId: {
      type: Schema.Types.ObjectId,
      ref: 'team_members',
      required: function (this: { scope?: TeamAuditScope }) {
        return this.scope !== 'system';
      }
    },
    scope: {
      type: String,
      enum: TeamAuditScopeValues
    },
    teamId: {
      type: Schema.Types.ObjectId,
      ref: 'teams',
      required: true
    },
    timestamp: {
      type: Date,
      default: () => new Date()
    },
    event: {
      type: String,
      enum: [...TeamAuditEventList, ...Object.values(AdminAuditEventEnum)],
      required: true
    },
    // 保存受操作实体类型、ID、名称/头像快照及父级上下文；资源删除后仍可展示且导出无需回查业务库。
    resources: {
      type: [TeamAuditResourceSubSchema],
      default: undefined,
      validate: {
        // Mongoose 子文档含内部属性且 datasetId/parentId 为 ObjectId，转为普通对象后统一复用共享 schema 校验。
        validator: (resources: { toObject: () => AuditResourceType[] }) =>
          AuditResourcesSchema.safeParse(resources.toObject().map(toPlainResourceForValidation))
            .success,
        message: 'Each audit resource must contain a valid type and an id or name'
      }
    },
    metadata: {
      type: Object,
      default: undefined
    }
  },
  {
    minimize: false,
    timestamps: false,
    versionKey: false
  }
);

/**
 * TeamAudit MongoDB 纯声明式集合定义（日志数据源 `log`，零导入副作用，原样冻结全部 4 条存量索引）。
 */
export const teamAuditMongoCollection = defineMongoCollection<TeamAuditMongoDoc>({
  name: TeamAuditCollectionName,
  datasource: 'log',
  schema: TeamAuditMongoSchema,
  indexes: [
    { key: { teamId: 1, timestamp: -1, _id: -1 } },
    { key: { teamId: 1, tmbId: 1, event: 1 } },
    { key: { event: 1, _id: -1 } },
    // 过期审计日志归档任务需按全局 timestamp 范围预筛候选 teamId，不能仅靠 teamId 前缀索引覆盖。
    { key: { timestamp: 1, teamId: 1 } }
  ]
});
