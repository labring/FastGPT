import z from 'zod';
import { PersistedDateSchema } from '../../parse';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import type { DbSession, DbWriteOptions } from '../../types';

export const VECTOR_TASK_BATCH_SIZE = 500;
export const VectorScopeSchema = z.strictObject({
  storeKey: z.string().min(1),
  teamId: EntityIdStringSchema,
  datasetId: EntityIdStringSchema,
  collectionId: EntityIdStringSchema
});
export type VectorScope = z.infer<typeof VectorScopeSchema>;

export const VectorIdsSchema = z
  .array(z.string().regex(/^\S+$/))
  .min(1)
  .max(VECTOR_TASK_BATCH_SIZE)
  .refine((ids) => ids.length === new Set(ids).size, 'Duplicate vector IDs');

const fields = {
  ...VectorScopeSchema.shape,
  _id: EntityIdSchema,
  expiredTime: PersistedDateSchema,
  leaseToken: EntityIdStringSchema.optional()
};

/** writing 只登记目标范围。没有 ID 的任务永远不能直接派发物理删除。 */
export const VectorTaskSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...fields,
    type: z.literal('writing'),
    writeCompleted: z.literal(true).optional()
  }),
  z.strictObject({ ...fields, type: z.literal('deleting'), vectorIds: VectorIdsSchema })
]);
export type VectorTask = z.infer<typeof VectorTaskSchema>;
export type VectorTaskRepository = {
  register: (scope: VectorScope) => Promise<string>;
  confirmWrite: (id: string) => Promise<void>;
  registerDeletions: (
    params: {
      groups: { scope: VectorScope; vectorIds: string[] }[];
    } & DbWriteOptions
  ) => Promise<string | undefined>;
  publish: (params: {
    scope: VectorScope;
    writingId?: string;
    vectorIds: string[];
    tx: DbSession;
  }) => Promise<string[]>;
  /** 提交后按 ID 单领，定时任务在事务内成组领取同一集合的到期写入。 */
  claim: (
    params: { storeKey: string } & ({ id: string; tx?: never } | { tx: DbSession; id?: never })
  ) => Promise<VectorTask[]>;
  hasPublisher: (scope: VectorScope) => Promise<boolean>;
  renew: (tasks: VectorTask[], deferUnconfirmed?: boolean) => Promise<void>;
  complete: (tasks: VectorTask[]) => Promise<void>;
};
