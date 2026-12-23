import z from 'zod';
import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import {
  normalizeEntityId,
  EntityIdSchema,
  EntityIdStringSchema
} from '@fastgpt/global/common/string/entityId';
import {
  SubmitUsageSchema,
  TrainingUsageTypeSchema,
  usageEvent,
  usageMetrics
} from '@fastgpt/global/support/wallet/usage/task';
import type { DbSession } from '../../types';

// 旧训练任务允许同时携带多种增量。结算时依据主单分类二次校验，不能向新单写入旧格式。
const historicalTraining = z.object({
  ...usageMetrics,
  totalTokens: z.never().optional(),
  modelId: z.string().trim().min(1).transform(normalizeEntityId),
  itemType: TrainingUsageTypeSchema.refine((type) => type <= UsageItemTypeEnum.training_imageParse)
});
export const StoredUsageSchema = z.union([
  SubmitUsageSchema,
  z.object({
    ...usageEvent,
    usage: z.never().optional(),
    usageId: EntityIdStringSchema,
    detailMode: z.literal('aggregate'),
    items: z.union([
      z.tuple([historicalTraining], historicalTraining),
      z.tuple([
        z.object({
          ...usageMetrics,
          legacy: z.literal(true),
          modelId: z.never().optional(),
          itemType: TrainingUsageTypeSchema
        })
      ])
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
