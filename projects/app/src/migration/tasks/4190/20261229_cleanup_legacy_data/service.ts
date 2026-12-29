import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import { resolveRepoInstance } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { getStoredUploadLimitPatch } from '@fastgpt/service/common/system/systemInstanceConfig/uploadLimits';
import { extractMongoBsonNumber } from '@fastgpt/dal/db/mongo/query';
import { getSharedMongoConnection } from '@fastgpt/dal/db/mongo/runtime';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { SubscriptionUploadLimitReadSchema } from '@fastgpt/dal/db/repos/teamSubscription/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { Types } from 'mongoose';
import { z } from 'zod';

const subscriptions = () => getSharedMongoConnection().connection.collection('team_subscriptions');
const fields = ['maxUploadFileSize', 'maxUploadFileCount'] as const;
type Row = { _id: Types.ObjectId } & Partial<Record<(typeof fields)[number], unknown>>;

export const CheckpointSchema = z.object({
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  scanned: z.int().nonnegative(),
  updated: z.int().nonnegative()
});
type Checkpoint = z.infer<typeof CheckpointSchema>;

// 系统和套餐各只有一个配置域。只更新发生变化的叶子并递增 revision，触发各节点刷新。
export const roundUploadConfigs = async (context: SystemMigrationContext): Promise<Checkpoint> =>
  runInTransaction(
    async (tx) => {
      const repo = resolveRepoInstance(SystemInstanceConfigRepoToken, getDbRuntime('mongo'));
      const docs = await repo.findOverridesByDomains({ domains: ['resource', 'commercial'], tx });
      let updated = 0;
      for (const { _id, domain, revision, overrides } of docs) {
        const setEntries = getStoredUploadLimitPatch({ domain, overrides, strict: true });
        if (!Object.keys(setEntries).length) continue;
        const result = await repo.compareAndSetOverridesByRevision({
          data: { id: _id, domain, expectedRevision: revision, setEntries },
          tx
        });
        if (result.matchedCount !== 1) throw new Error(`Concurrent config change: ${domain}`);
        updated++;
      }
      const last = await subscriptions().findOne(
        {},
        {
          projection: { _id: 1 },
          sort: { _id: -1 },
          session: unwrapMongoSession(tx)
        }
      );
      const next = {
        endId: last ? String(last._id) : null,
        lastId: null,
        scanned: docs.length,
        updated
      };
      context.signal.throwIfAborted();
      await context.saveCheckpoint(next, tx);
      return next;
    },
    { dialect: 'mongo' }
  );

const buildUpdate = (row: Row) => {
  const changes: Partial<Record<(typeof fields)[number], number>> = {};
  for (const field of fields) {
    const value = extractMongoBsonNumber(row[field]);
    if (value === undefined || value === null) continue;
    const parsed = SubscriptionUploadLimitReadSchema.safeParse(value);
    if (!parsed.success) {
      throw new Error(`Invalid team_subscriptions.${field} at ${row._id}`);
    }
    if (parsed.data !== value) changes[field] = parsed.data;
  }
  return Object.keys(changes).length
    ? [{ updateOne: { filter: { _id: row._id }, update: { $set: changes } } }]
    : [];
};

/** 同一快照内读取、验证和修改，管理员并发编辑触发事务冲突后重新读，不用旧值覆盖新值。 */
export const roundUploadLimitBatch = async (
  context: SystemMigrationContext,
  checkpoint: Checkpoint
): Promise<Checkpoint> =>
  runInTransaction(
    async (tx) => {
      const session = unwrapMongoSession(tx);
      const rows = await subscriptions()
        .find<Row>(
          {
            _id: {
              $lte: new Types.ObjectId(checkpoint.endId!),
              ...(checkpoint.lastId ? { $gt: new Types.ObjectId(checkpoint.lastId) } : {})
            }
          },
          { projection: { _id: 1, maxUploadFileSize: 1, maxUploadFileCount: 1 }, session }
        )
        .sort({ _id: 1 })
        .limit(systemMigrationBatchSize)
        .toArray();

      const operations = rows.flatMap(buildUpdate);
      context.signal.throwIfAborted();
      if (operations.length) {
        const result = await subscriptions().bulkWrite(operations, { session });
        if (result.modifiedCount !== operations.length) {
          throw new Error('Incomplete team subscription upload limit update');
        }
      }

      const next = {
        ...checkpoint,
        lastId:
          rows.length < systemMigrationBatchSize ? checkpoint.endId : String(rows.at(-1)!._id),
        scanned: checkpoint.scanned + rows.length,
        updated: checkpoint.updated + operations.length
      };
      await context.saveCheckpoint(next, tx);
      return next;
    },
    { dialect: 'mongo' }
  );
