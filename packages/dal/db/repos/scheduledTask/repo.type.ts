import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import {
  ScheduledTaskClientItemSchema,
  ScheduledGlobalVariableSchema,
  ScheduledRuleDraftSchema,
  ScheduledTaskFileSchema
} from '@fastgpt/global/core/app/scheduledTask/type';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/** 定时任务读路径归一化 Schema。行主键 `_id` 在每次版本写入时重新生成；`id` 是客户端稳定标识。 */
export const ScheduledTaskRecordReadSchema = z
  .object({
    _id: EntityIdSchema,
    appId: EntityIdSchema,
    teamId: EntityIdSchema,
    clientId: z
      .string()
      .min(1)
      .max(64)
      .nullish()
      .transform((value) => (typeof value === 'string' && value.length > 0 ? value : undefined)),
    name: z.string(),
    enabled: z.boolean(),
    rule: ScheduledRuleDraftSchema,
    versionId: EntityIdStringSchema,
    isPublished: z.boolean().default(false),
    globalVariables: z.array(ScheduledGlobalVariableSchema).default([]),
    presetText: z.string().default(''),
    files: z.array(ScheduledTaskFileSchema).default([]),
    nextRunAt: PersistedDateSchema.nullish().transform((value) => value ?? null),
    createdAt: PersistedDateSchema,
    updatedAt: PersistedDateSchema
  })
  // 历史行没有独立客户端 ID：回退到行主键，保证读路径不丢行。
  .transform((row) => ({ ...row, clientId: row.clientId ?? row._id }));
export type ScheduledTaskRecordDTO = z.infer<typeof ScheduledTaskRecordReadSchema>;

/**
 * 到期扫描最小投影：只保留推进调度所需的字段（行主键、应用 ID、规则与下次执行时间），
 * 避免每分钟扫描把整行内容（含预设输入与附件）搬出数据库。
 */
export const ScheduledTaskDueReadSchema = z.object({
  _id: EntityIdSchema,
  appId: EntityIdSchema,
  rule: ScheduledRuleDraftSchema,
  nextRunAt: PersistedDateSchema.nullish().transform((value) => value ?? null)
});
export type ScheduledTaskDueDTO = z.infer<typeof ScheduledTaskDueReadSchema>;

/** 版本写入契约：任务内容 + 客户端稳定 ID（不含归属与调度时间，调度字段由仓储统一置空）。 */
export const ScheduledTaskVersionWriteSchema = ScheduledTaskClientItemSchema;
export type ScheduledTaskVersionWriteInput = z.input<typeof ScheduledTaskVersionWriteSchema>;

export type ScheduledTaskRepository = {
  /** 读取应用的全部任务行；传入 `versionId` 时仅返回该版本的行。 */
  listByAppId: (params: {
    appId: string;
    versionId?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<ScheduledTaskRecordDTO[]>;
  countByAppId: (params: { appId: string; tx?: DbSession }) => Promise<number>;
  getById: (params: {
    appId: string;
    id: string;
    tx?: DbSession;
  }) => Promise<ScheduledTaskRecordDTO | null>;
  /**
   * 以给定任务列表整体替换该版本的行：先删后插，每行 `nextRunAt=null`、`isPublished=false`。
   * 返回写入行数。
   */
  replaceByVersion: (params: {
    appId: string;
    teamId: string;
    versionId: string;
    tasks: ScheduledTaskVersionWriteInput[];
    tx?: DbSession;
  }) => Promise<number>;
  /** 把 `fromVersionId` 的行复制到 `toVersionId`（新行 `nextRunAt=null`、`isPublished=false`），返回复制行数。 */
  cloneVersion: (params: {
    appId: string;
    fromVersionId: string;
    toVersionId: string;
    tx?: DbSession;
  }) => Promise<number>;
  /**
   * 发布语义：该应用所有非 `versionId` 的行置为未发布并清空调度时间；`versionId` 下启用行置为已发布
   * 并按规则计算 `nextRunAt`（从 `now` 起），停用行保持未发布。
   */
  markVersionPublished: (params: {
    appId: string;
    versionId: string;
    now: Date;
    tx?: DbSession;
  }) => Promise<void>;
  /**
   * 捞取到期任务（最小投影）：仅 `isPublished=true && enabled=true`，
   * 只返回推进调度所需字段，避免扫描侧搬运整行内容。
   */
  listDueForDispatch: (params: {
    now: Date;
    limit?: number;
    tx?: DbSession;
  }) => Promise<ScheduledTaskDueDTO[]>;
  /**
   * 原子推进到期槽位：仅当 `isPublished=true && enabled=true && nextRunAt == expectedNextTime` 时更新，
   * `nextRunAt` 为 null 且 `disable=true` 时同时将 `enabled` 置为 false（该任务不再有下一次执行）。
   */
  claimDue: (params: {
    id: string;
    expectedNextTime: Date;
    nextRunAt: Date | null;
    disable?: boolean;
    tx?: DbSession;
  }) => Promise<boolean>;
  deleteByAppId: (params: { appId: string; tx?: DbSession }) => Promise<number>;
};
