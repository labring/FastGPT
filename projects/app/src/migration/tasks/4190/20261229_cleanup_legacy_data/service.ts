import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import { resolveRepoInstance } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import { extractMongoBsonNumber } from '@fastgpt/dal/db/mongo/query';
import { getSharedMongoConnection } from '@fastgpt/dal/db/mongo/runtime';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { get } from 'lodash-es';
import { Types } from 'mongoose';
import { z } from 'zod';

const subscriptions = () =>
  getSharedMongoConnection().connection.collection<Row>('team_subscriptions');
const fields = ['maxUploadFileSize', 'maxUploadFileCount'] as const;
const resourcePaths = ['uploadFileMaxSize', 'uploadFileMaxAmount'];
const planPaths = Object.values(StandardSubLevelEnum).flatMap((level) =>
  fields.map((field) => `subPlans.standard.${level}.${field}`)
);
type Row = { _id: Types.ObjectId | string } & Partial<Record<(typeof fields)[number], unknown>>;

export const CheckpointSchema = z.object({
  ranges: z
    .array(
      z.object({
        type: strictEnum(['string', 'objectId'], {
          reason: '断点必须按原始 BSON 类型恢复订阅主键，否则会漏扫'
        }),
        endId: z.string(),
        lastId: z.string().nullable()
      })
    )
    .max(2),
  scanned: z.int().nonnegative(),
  updated: z.int().nonnegative()
});
type Checkpoint = z.infer<typeof CheckpointSchema>;

// 只在迁移中读取原始小数。系统配置最小为 1，套餐与订阅允许 0 表示继承。
const buildPatch = ({
  source,
  paths,
  location,
  minimum = 0
}: {
  source: unknown;
  paths: readonly string[];
  location: string;
  minimum?: number;
}) => {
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
      let scanned = 0;
      let updated = 0;
      for (const domain of ['resource', 'commercial'] as const) {
        const doc = await repo.findRawByDomain({ domain, tx });
        if (!doc) continue;
        scanned++;
        const setEntries = buildPatch({
          source: doc.overrides,
          paths: domain === 'resource' ? resourcePaths : planPaths,
          location: `system_instance_configs.${domain}`,
          minimum: domain === 'resource' ? 1 : 0
        });
        if (!Object.keys(setEntries).length) continue;
        const result = await repo.compareAndSetOverridesByRevision({
          data: {
            id: doc._id,
            domain,
            expectedRevision: doc.revision,
            matchMissingRevision: doc.revision === undefined,
            setEntries
          },
          tx
        });
        if (result.matchedCount !== 1) throw new Error(`Concurrent config change: ${domain}`);
        updated++;
      }

      // Mongo 范围比较只匹配相同 BSON 类型。分别固定上界，避免相同十六进制值互相覆盖。
      const ranges: Checkpoint['ranges'] = [];
      for (const type of ['string', 'objectId'] as const) {
        const last = await subscriptions().findOne(
          { _id: { $type: type } },
          { projection: { _id: 1 }, sort: { _id: -1 }, session: unwrapMongoSession(tx) }
        );
        if (last) ranges.push({ type, endId: String(last._id), lastId: null });
      }
      const next = { ranges, scanned, updated };
      context.signal.throwIfAborted();
      await context.saveCheckpoint(next, tx);
      return next;
    },
    { dialect: 'mongo' }
  );

const buildUpdate = (row: Row) => {
  const changes = buildPatch({ source: row, paths: fields, location: String(row._id) });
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
      const [range, ...remaining] = checkpoint.ranges;
      const toId = (id: string) => (range.type === 'string' ? id : new Types.ObjectId(id));
      const rows = await subscriptions()
        .find(
          {
            _id: {
              $lte: toId(range.endId),
              ...(range.lastId !== null ? { $gt: toId(range.lastId) } : {})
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

      const lastId = rows.at(-1)?._id.toString() ?? null;
      const next = {
        ranges:
          rows.length < systemMigrationBatchSize || lastId === range.endId
            ? remaining
            : [{ ...range, lastId }, ...remaining],
        scanned: checkpoint.scanned + rows.length,
        updated: checkpoint.updated + operations.length
      };
      await context.saveCheckpoint(next, tx);
      return next;
    },
    { dialect: 'mongo' }
  );
