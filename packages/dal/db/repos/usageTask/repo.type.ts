import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import {
  SubmitUsageSchema,
  TrainingUsageTypeSchema,
  usageEvent,
  usageMetrics
} from '@fastgpt/global/support/wallet/usage/task';
import type { DbSession } from '../../types';

// 只允许内部旧协议适配器登记无模型训练用量，严格匹配原有明细，不能按当前模型补建。
export const StoredUsageSchema = z.union([
  SubmitUsageSchema,
  z.object({
    ...usageEvent,
    usage: z.never().optional(),
    usageId: EntityIdStringSchema,
    detailMode: z.literal('aggregate'),
    items: z.tuple([
      z.object({
        ...usageMetrics,
        legacy: z.literal(true),
        modelId: z.never().optional(),
        itemType: TrainingUsageTypeSchema
      })
    ])
  })
]);
export type StoredUsage = z.infer<typeof StoredUsageSchema>;
export const PendingUsageSchema = z
  .object({
    _id: EntityIdSchema,
    teamId: EntityIdSchema,
    payloadHash: z.string(),
    payload: StoredUsageSchema
  })
  .refine((row) => row.payload.eventId === row._id && row.payload.teamId === row.teamId);

export type UsageTaskRepository = {
  register: (input: StoredUsage, tx?: DbSession) => Promise<boolean>;
  hasPending: (teamId: string, tx: DbSession) => Promise<boolean>;
  pendingTeams: () => AsyncIterable<string>;
  readBatch: (
    teamId: string,
    limit: number,
    tx: DbSession
  ) => Promise<{ events: StoredUsage[]; invalid: string[]; hasMore: boolean }>;
  settle: (teamId: string, events: StoredUsage[], tx: DbSession) => Promise<void>;
  block: (teamId: string, ids: string[], reason: string, tx: DbSession) => Promise<void>;
};
