import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { SubmitUsageSchema } from '@fastgpt/global/support/wallet/usage/task';
import type { DbSession } from '../../types';

export const StoredUsageSchema = SubmitUsageSchema;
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
