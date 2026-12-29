import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import { resolveRepoInstance } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { extractMongoBsonNumber } from '@fastgpt/dal/db/mongo/query';
import { getSharedMongoConnection } from '@fastgpt/dal/db/mongo/runtime';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { ObjectIdSchema } from '@fastgpt/global/common/type/mongo';
import { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { get } from 'lodash-es';
import { Types } from 'mongoose';
import { z } from 'zod';

const subscriptions = () => getSharedMongoConnection().connection.collection('team_subscriptions');
const fields = ['maxUploadFileSize', 'maxUploadFileCount'] as const;
const resourcePaths = ['uploadFileMaxSize', 'uploadFileMaxAmount'];
const planPaths = Object.values(StandardSubLevelEnum).flatMap((level) =>
  fields.map((field) => `subPlans.standard.${level}.${field}`)
);
type Row = { _id: Types.ObjectId } & Partial<Record<(typeof fields)[number], unknown>>;

export const CheckpointSchema = z.object({
  endId: ObjectIdSchema.nullable(),
  lastId: ObjectIdSchema.nullable(),
  scanned: z.int().nonnegative(),
  updated: z.int().nonnegative()
});
type Checkpoint = z.infer<typeof CheckpointSchema>;

// 只在迁移中读取原始小数。系统配置最小为 1，套餐与订阅允许 0 表示继承。
const buildPatch = (source: unknown, paths: readonly string[], location: string, minimum = 0) => {
  const changes: Record<string, number> = {};
  for (const path of paths) {
    const raw: unknown = get(source, path);
    if (raw === undefined || (raw === null && minimum === 0)) continue;
    const value =
      typeof raw === 'string' && /^\d+$/.test(raw.trim())
        ? Number(raw)
        : extractMongoBsonNumber(raw);
    if (typeof value !== 'number' || value < 0 || !Number.isSafeInteger(Math.round(value))) {
      throw new Error(`Invalid ${path} at ${location}`);
    }
    const rounded = Math.max(minimum, Math.round(value));
    if (rounded !== raw) changes[path] = rounded;
  }
  return changes;
};

// 系统和套餐各只有一个配置域。只更新发生变化的叶子并递增 revision，触发各节点刷新。
export const roundUploadConfigs = async (context: SystemMigrationContext): Promise<Checkpoint> =>
  runInTransaction(
    async (tx) => {
      const repo = resolveRepoInstance(SystemInstanceConfigRepoToken, getDbRuntime('mongo'));
      const docs = await repo.findOverridesByDomains({ domains: ['resource', 'commercial'], tx });
      let updated = 0;
      for (const { _id, domain, revision, overrides } of docs) {
        const setEntries =
          domain === 'resource'
            ? buildPatch(overrides, resourcePaths, 'system_instance_configs.resource', 1)
            : buildPatch(overrides, planPaths, 'system_instance_configs.commercial');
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
  const changes = buildPatch(row, fields, String(row._id));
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
