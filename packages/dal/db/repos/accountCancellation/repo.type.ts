import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { AccountCancellationStatusSchema } from '@fastgpt/global/support/user/account/cancellation/type';
import { nullishToDefault, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbSession } from '../../types';

/** AccountCancellation 读路径归一化基准 Schema（兼容历史缺省或 null `notificationStatus`）。 */
export const AccountCancellationReadSchema = z.object({
  _id: EntityIdSchema,
  userId: EntityIdSchema,
  status: AccountCancellationStatusSchema,
  requestedAt: PersistedDateSchema,
  notificationStatus: nullishToDefault(z.number().int().nonnegative(), 0)
});
export type AccountCancellationDTO = z.infer<typeof AccountCancellationReadSchema>;

/** AccountCancellation 严格写契约：要求合法 24-hex 用户 ID 与有效日期。 */
export const CreateAccountCancellationWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  userId: EntityIdStringSchema,
  status: AccountCancellationStatusSchema,
  requestedAt: PersistedDateSchema,
  notificationStatus: z.number().int().nonnegative().optional()
});
export type CreateAccountCancellationWriteInput = z.input<
  typeof CreateAccountCancellationWriteSchema
>;

export const UpdateAccountCancellationStatusWriteSchema = z.object({
  fromStatus: AccountCancellationStatusSchema,
  toStatus: AccountCancellationStatusSchema
});

export const AccountCancellationReminderBitSchema = z.number().int().positive();

export type FinalizationScanParams = DbReadOptions &
  ({ status: 'pending'; requestedBefore: Date } | { status: 'finalizing' });

export type AccountCancellationRepository = {
  findByUserId: (params: {
    userId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<AccountCancellationDTO | null>;
  findActiveByUserId: (params: {
    userId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<AccountCancellationDTO | null>;
  findActiveByUserIds: (params: {
    userIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<AccountCancellationDTO[]>;
  create: (params: {
    data: CreateAccountCancellationWriteInput;
    tx?: DbSession;
  }) => Promise<AccountCancellationDTO>;
  deletePendingByIdAndUser: (params: {
    id: string;
    userId: string;
    tx?: DbSession;
  }) => Promise<boolean>;
  claimPendingToFinalizing: (params: {
    id: string;
    userId: string;
    tx?: DbSession;
  }) => Promise<AccountCancellationDTO | null>;
  updateStatusIfMatches: (params: {
    id: string;
    userId?: string;
    fromStatus: AccountCancellationDTO['status'];
    toStatus: AccountCancellationDTO['status'];
    tx?: DbSession;
  }) => Promise<boolean>;
  findPendingInRequestedAtWindow: (params: {
    fromInclusive: Date;
    toExclusive: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<AccountCancellationDTO[]>;
  markPendingReminderBit: (params: { id: string; bit: number; tx?: DbSession }) => Promise<boolean>;
  /** 按批读取到期候选或已认领申请，逐条消费，不在应用内累积整轮结果。 */
  iterateFinalizationCandidates: (
    params: FinalizationScanParams
  ) => AsyncGenerator<AccountCancellationDTO>;
};
