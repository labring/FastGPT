import z from 'zod';
import { PersistedDateSchema } from '../../parse';
import { UserDashboardGranularitySchema } from '../user/repo.type';

/** `aggregateRegistrationBuckets` 入参校验 Schema（Mongo 与 OceanBase 双端复用）。 */
export const AggregateRegistrationArgsSchema = z.object({
  startTime: PersistedDateSchema,
  timezone: z.string().trim().min(1),
  granularity: UserDashboardGranularitySchema
});
