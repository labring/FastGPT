import { Schema } from 'mongoose';
import { defineMongoCollection } from '../../../mongo/collection';

export const ScheduledTaskCollectionName = 'app_scheduled_tasks';

export type ScheduledTaskMongoDoc = {
  appId: unknown;
  teamId: unknown;
  clientId: string;
  name: string;
  enabled: boolean;
  rule: unknown;
  versionId: string;
  isPublished: boolean;
  globalVariables?: unknown[];
  presetText?: string;
  files?: unknown[];
  nextRunAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

const ScheduledTaskMongoSchema = new Schema(
  {
    appId: { type: Schema.Types.ObjectId, required: true },
    teamId: { type: Schema.Types.ObjectId, required: true },
    // 客户端稳定标识（编辑器工作副本跨保存保持不变）；历史行可缺失，读路径回退 `_id`。
    clientId: { type: String, required: false, default: null },
    name: { type: String, required: true },
    enabled: { type: Boolean, required: true, default: false },
    rule: { type: Schema.Types.Mixed, required: true },
    versionId: { type: String, required: false, default: null },
    isPublished: { type: Boolean, required: true, default: false },
    globalVariables: { type: Array, required: true, default: [] },
    // required 不能用于 String 的空串默认值：Mongoose required 校验对 '' 直接失败。
    presetText: { type: String, required: false, default: '' },
    files: { type: Array, required: true, default: [] },
    nextRunAt: { type: Date, required: false, default: null },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true }
  },
  { versionKey: false }
);

/** ScheduledTask MongoDB 声明式集合定义（索引按上游规范 fg_ 命名）。 */
export const scheduledTaskMongoCollection = defineMongoCollection<ScheduledTaskMongoDoc>({
  name: ScheduledTaskCollectionName,
  datasource: 'main',
  schema: ScheduledTaskMongoSchema,
  indexes: [
    { key: { appId: 1, createdAt: -1, _id: -1 }, options: { name: 'fg_sched_task_app' } },
    { key: { appId: 1, versionId: 1 }, options: { name: 'fg_sched_task_app_version' } },
    {
      // 等值前缀（isPublished / enabled）+ 与扫描排序一致的 nextRunAt / _id 升序，
      // 让到期扫描直接走索引顺序，避免额外排序。
      key: { isPublished: 1, enabled: 1, nextRunAt: 1, _id: 1 },
      options: { name: 'fg_sched_task_published_due' }
    }
  ]
});
