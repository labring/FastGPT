import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { mongo, Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { isNil } from 'lodash-es';
import { systemMigrationBatchSize } from '@/migration/constants';
import type { SystemMigrationContext } from '@/migration/registry';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { EntityIdStringSchema as id } from '@fastgpt/global/common/string/entityId';
import {
  checkOwner,
  convertBill,
  convertItem,
  UsageMigrationError,
  type RecordDoc
} from './convert';
import { collection } from './preflight';

export const pageSize = Math.min(100, systemMigrationBatchSize);
const maxItems = 1000;
const maxBytes = 4 * 1024 * 1024;
const count = z.int().nonnegative().default(0);
const counts = z.object({
  scanned: count,
  updated: count,
  items: count,
  normalized: count,
  inserted: count,
  mixed: count,
  mixedEmbedded: count,
  mixedIndependent: count,
  restored: count,
  restoredPoints: z.number().default(0),
  platform: count,
  noMember: count,
  unclassified: count,
  unnamed: count,
  unknownCharge: count,
  missingModel: count,
  invalidMeter: count,
  cleaned: count
});
export const checkpointSchema = z.object({
  billsEnd: id.nullable(),
  itemsEnd: id.nullable(),
  stage: z.literal(['items', 'bills', 'verifyItems', 'verifyBills', 'cleanup', 'done']),
  last: id.nullable().default(null),
  part: z.object({ id, offset: z.int().positive() }).nullable().default(null),
  counts: counts.prefault({}),
  checked: count
});
type Checkpoint = z.infer<typeof checkpointSchema>;
type Totals = z.infer<typeof counts>;
type Batch = { session: ClientSession; state: Checkpoint; rows: RecordDoc[] };
const markerSchema = z.object({
  source: z.literal(['embedded', 'independent']),
  size: z.int().positive(),
  embeddedSize: z.int().positive(),
  digest: z.string(),
  independentDigest: z.string().optional()
});

// 范围比较按 BSON 类型分组，不能让非法主键静默落在游标之外。
const upper = async (name: string, session: ClientSession) => {
  const table = collection(name);
  // ObjectId 在 BSON 排序中连续，仅取索引两端，避免把全表扫描放进事务。
  const first = await table.findOne({}, { projection: { _id: 1 }, sort: { _id: 1 }, session });
  if (!first) return null;
  const last = await table.findOne({}, { projection: { _id: 1 }, sort: { _id: -1 }, session });
  if (!(first._id instanceof Types.ObjectId) || !(last?._id instanceof Types.ObjectId))
    throw new UsageMigrationError(name, 'Non-ObjectId primary key in ' + name);
  return String(last._id);
};

export const initialCheckpoint = (context: SystemMigrationContext, cleanup: boolean) =>
  runInTransaction(
    async (tx) => {
      const session = unwrapMongoSession(tx);
      if (!session) throw new Error('Missing usage migration session');
      const state = checkpointSchema.parse({
        stage: cleanup ? 'cleanup' : 'items',
        billsEnd: await upper('usages', session),
        itemsEnd: cleanup ? null : await upper('usage_items', session)
      });
      await context.saveCheckpoint(state, tx);
      return state;
    },
    { dialect: 'mongo' }
  );

const page = async (state: Checkpoint, session: ClientSession) => {
  const items = state.stage === 'items' || state.stage === 'verifyItems';
  const end = items ? state.itemsEnd : state.billsEnd;
  const rows: RecordDoc[] = [];
  if (!end) return rows;
  const cursor = collection(items ? 'usage_items' : 'usages').find(
    {
      _id: {
        $lte: new Types.ObjectId(end),
        ...(state.last ? { $gt: new Types.ObjectId(state.last) } : {})
      }
    },
    { session, sort: { _id: 1 }, limit: state.part ? 1 : items ? maxItems : pageSize }
  );
  let bytes = 0;
  for await (const row of cursor) {
    bytes += mongo.BSON.calculateObjectSize(row);
    if (rows.length && bytes > maxBytes) break;
    rows.push(row);
  }
  return rows;
};

type Update = mongo.UpdateOneModel<RecordDoc>;
const change = (row: RecordDoc, fields: Record<string, unknown>): Update | undefined => {
  const $set: Record<string, unknown> = {};
  const $unset: Record<string, ''> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (row[key] === value) continue;
    if (value === undefined) $unset[key] = '';
    else $set[key] = value;
  }
  if (!Object.keys($set).length && !Object.keys($unset).length) return;
  return { filter: { _id: row._id }, update: { $set, $unset } };
};

const write = async (
  name: string,
  { updates, session }: { updates: Update[]; session: ClientSession }
) => {
  if (!updates.length) return;
  const result = await collection(name).bulkWrite(
    updates.map((updateOne) => ({ updateOne })),
    { session }
  );
  if (result.matchedCount !== updates.length) throw new Error('Incomplete update of ' + name);
};

const countItem = (item: ReturnType<typeof convertItem>, counts: Totals) => {
  if (item.itemType === undefined) counts.unknownCharge++;
  if (!item.model && !item.modelId) counts.missingModel++;
};

const processItems = async ({ session, state, rows }: Batch) => {
  const ids = rows.map((row) => {
    if (!(row.usageId instanceof Types.ObjectId))
      throw new UsageMigrationError(row._id, 'Invalid usageId');
    return row.usageId;
  });
  const bills = await collection('usages')
    .find(
      { _id: { $in: ids } },
      {
        session,
        projection: {
          teamId: 1,
          tmbId: 1,
          usageCategory: 1,
          usageScene: 1,
          relatedObjectType: 1,
          time: 1
        }
      }
    )
    .toArray();
  const parents = new Map(bills.map((bill) => [String(bill._id), bill]));
  const updates: Update[] = [];
  for (const row of rows) {
    const bill = parents.get(String(row.usageId));
    if (
      !bill ||
      (isNil(bill.teamId)
        ? !isNil(row.teamId)
        : !(row.teamId instanceof Types.ObjectId) || !row.teamId.equals(String(bill.teamId)))
    )
      throw new UsageMigrationError(row._id, 'Missing usage or mismatched team');
    checkOwner(bill);
    const fields = convertItem(row, state.stage === 'items' ? state.counts : undefined);
    const update = change(row, fields);
    if (state.stage === 'verifyItems') {
      if (update) throw new UsageMigrationError(row._id, 'Usage item validation failed');
      state.checked++;
    } else {
      countItem(fields, state.counts);
      state.counts.items++;
      if (update) updates.push(update);
    }
    state.last = String(row._id);
  }
  await write('usage_items', { session, updates });
  state.counts.normalized += updates.length;
};

// ObjectId 的最后三字节存原下标。Mongo 单文档有 16 MiB 上限，数组元素数必小于 2^24。
const splitRow = (
  bill: RecordDoc,
  {
    entry,
    prefix,
    index,
    counts
  }: { entry: unknown; prefix: string; index: number; counts?: { invalidMeter: number } }
) => {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry))
    throw new UsageMigrationError(bill._id, 'Invalid embedded item at ' + index);
  const row = {
    _id: new Types.ObjectId(prefix + index.toString(16).padStart(6, '0')),
    usageId: bill._id,
    time: bill.time,
    ...(bill.teamId ? { teamId: bill.teamId } : {})
  };
  const fields = convertItem(
    {
      ...entry,
      ...row,
      name: 'moduleName' in entry ? entry.moduleName : undefined
    },
    counts
  );
  const target: RecordDoc = { ...row, ...fields };
  for (const key of ['relatedObjectType', 'relatedObjectId'] as const)
    if (key in entry) target[key] = Reflect.get(entry, key);
  for (const [key, value] of Object.entries(target)) if (value === undefined) delete target[key];
  return { target, fields };
};

type Split = { bill: RecordDoc; entries: unknown[]; offset: number; budget: number; bytes: number };
const split = (input: Split, counts?: Totals) => {
  const { bill, entries, offset, budget } = input;
  const prefix = createHash('sha256')
    .update('usages.list:' + bill._id)
    .digest('hex')
    .slice(0, 18);
  const targets: RecordDoc[] = [];
  let bytes = input.bytes;
  for (let i = offset; i < entries.length && targets.length < budget; i++) {
    const meters = { invalidMeter: 0 };
    const { target, fields } = splitRow(bill, {
      entry: entries[i],
      index: i,
      prefix,
      counts: meters
    });
    const size = mongo.BSON.calculateObjectSize(target);
    if (bytes && bytes + size > maxBytes) break;
    bytes += size;
    targets.push(target);
    if (counts) {
      countItem(fields, counts);
      counts.invalidMeter += meters.invalidMeter;
    }
  }
  return { targets, bytes };
};

const verifySplit = async (
  targets: RecordDoc[],
  { session, insert }: { session: ClientSession; insert: boolean }
) => {
  if (!targets.length) return 0;
  const rows = await collection('usage_items')
    .find({ _id: { $in: targets.map((row) => row._id) } }, { session })
    .toArray();
  const byId = new Map(rows.map((row) => [String(row._id), row]));
  const missing = targets.filter((row) => {
    const saved = byId.get(String(row._id));
    if (!saved && insert) return true;
    if (!isDeepStrictEqual(row, saved))
      throw new UsageMigrationError(row._id, 'Missing or conflicting split item');
    return false;
  });
  if (missing.length) {
    const result = await collection('usage_items').insertMany(missing, { session });
    if (result.insertedCount !== missing.length) throw new Error('Incomplete usage split');
  }
  return missing.length;
};

const independentCounts = async (rows: RecordDoc[], session: ClientSession) => {
  const ids = rows
    .filter((row) => Array.isArray(row.list) && row.list.length)
    .map((row) => row._id);
  const counts = new Map<string, number>();
  if (!ids.length) return counts;
  const grouped = await collection('usage_items')
    .aggregate<{
      _id: Types.ObjectId;
      size: number;
      minTeam: unknown;
      maxTeam: unknown;
    }>(
      [
        { $match: { usageId: { $in: ids } } },
        {
          $group: {
            _id: '$usageId',
            size: { $sum: 1 },
            minTeam: { $min: { $ifNull: ['$teamId', ''] } },
            maxTeam: { $max: { $ifNull: ['$teamId', ''] } }
          }
        }
      ],
      { session }
    )
    .toArray();
  const owners = new Map(rows.map((row) => [String(row._id), String(row.teamId ?? '')]));
  for (const group of grouped) {
    const team = owners.get(String(group._id));
    if (team !== String(group.minTeam) || team !== String(group.maxTeam))
      throw new UsageMigrationError(group._id, 'Conflicting independent team');
    counts.set(String(group._id), group.size);
  }
  return counts;
};

// 仅对两套明细并存的单据记录选择依据。按 ID 顺序流式校验，清理时即使行数相同也能发现更改。
const mixedDigests = async (
  rows: RecordDoc[],
  sizes: Map<string, number>,
  session: ClientSession
) => {
  const ids = rows
    .filter(
      (row) =>
        sizes.has(String(row._id)) &&
        markerSchema.safeParse(row.usageListMigration).data?.source !== 'embedded'
    )
    .map((row) => row._id);
  const hashes = new Map<string, ReturnType<typeof createHash>>();
  if (ids.length) {
    const cursor = collection('usage_items').find(
      { usageId: { $in: ids } },
      { session, sort: { _id: 1 }, batchSize: pageSize }
    );
    for await (const item of cursor) {
      const key = String(item.usageId);
      const hash = hashes.get(key) ?? createHash('sha256');
      hash.update(mongo.BSON.serialize(item));
      hashes.set(key, hash);
    }
  }
  return new Map([...hashes].map(([id, hash]) => [id, hash.digest('hex')]));
};

const countBill = (bill: RecordDoc, counts: Totals) => {
  counts.scanned++;
  if (bill.usageCategory === 'platform') counts.platform++;
  else {
    if (!bill.tmbId) counts.noMember++;
    if (bill.source === undefined || bill.appName === undefined) {
      counts.restored++;
      counts.restoredPoints += Number(bill.totalPoints);
    }
    if (!bill.usageCategory) counts.unclassified++;
    if (!bill.relatedObjectName) counts.unnamed++;
  }
};

const processBills = async ({ session, state, rows }: Batch) => {
  const { stage, counts } = state;
  const sizes = await independentCounts(rows, session);
  const digests = await mixedDigests(rows, sizes, session);
  const targets: RecordDoc[] = [];
  const updates: Update[] = [];
  let bytes = 0;
  for (const bill of rows) {
    const key = String(bill._id);
    if (state.part && state.part.id !== key)
      throw new UsageMigrationError(bill._id, 'Split source disappeared');
    if (
      stage === 'cleanup' &&
      !state.part &&
      bill.list === undefined &&
      bill.usageListMigration === undefined
    ) {
      state.last = key;
      continue;
    }
    const meters = { invalidMeter: 0 };
    const fields: Record<string, unknown> = convertBill(bill, meters);
    if (stage !== 'bills' && change(bill, fields))
      throw new UsageMigrationError(bill._id, 'Usage validation failed');
    const entries: unknown[] = Array.isArray(bill.list) ? bill.list : [];
    const offset = state.part?.offset ?? 0;
    state.part = null;
    if (entries.length) {
      const size = sizes.get(key) ?? 0;
      const digest = createHash('sha256')
        .update(mongo.BSON.serialize({ list: entries }))
        .digest('hex');
      // 仅非空内嵌单需要暂存来源，直至管理员复核后清理。接管时不能把已拆出的前半页当成独立来源。
      const previous = markerSchema.safeParse(bill.usageListMigration);
      if (
        !previous.success &&
        (bill.usageListMigration !== undefined || stage !== 'bills' || offset)
      )
        throw new UsageMigrationError(bill._id, 'Unverified embedded source');
      const marker = previous.success
        ? previous.data
        : {
            source: size ? 'independent' : 'embedded',
            size: size || entries.length,
            embeddedSize: entries.length,
            ...(size ? { independentDigest: digests.get(key) } : {}),
            digest
          };
      if (
        marker.digest !== digest ||
        marker.embeddedSize !== entries.length ||
        (marker.source === 'independent'
          ? marker.size !== size ||
            !marker.independentDigest ||
            marker.independentDigest !== digests.get(key)
          : marker.size !== entries.length ||
            size > entries.length ||
            (stage !== 'bills' && size !== entries.length))
      )
        throw new UsageMigrationError(bill._id, 'Usage source changed');
      if (!previous.success) fields.usageListMigration = marker;
      if (marker.source === 'independent') {
        if (stage === 'bills') {
          counts.mixed++;
          counts.mixedEmbedded += entries.length;
          counts.mixedIndependent += size;
        }
      } else {
        const part = split(
          { bill, entries, offset, budget: maxItems - targets.length, bytes },
          stage === 'bills' ? counts : undefined
        );
        bytes = part.bytes;
        targets.push(...part.targets);
        if (offset + part.targets.length < entries.length) {
          if (!part.targets.length) break;
          state.part = { id: key, offset: offset + part.targets.length };
        }
      }
    } else if (offset || bill.usageListMigration !== undefined) {
      throw new UsageMigrationError(bill._id, 'Missing embedded source');
    }
    if (stage === 'bills') counts.invalidMeter += meters.invalidMeter;
    if (stage === 'cleanup' && !state.part) {
      fields.list = undefined;
      fields.usageListMigration = undefined;
      counts.cleaned++;
    }
    const update = change(bill, fields);
    if (update) updates.push(update);
    if (state.part) break;
    if (stage === 'bills') countBill({ ...bill, ...fields }, counts);
    if (stage === 'verifyBills') state.checked++;
    state.last = key;
    if (targets.length >= maxItems || bytes >= maxBytes) break;
  }
  counts.inserted += await verifySplit(targets, { session, insert: stage === 'bills' });
  await write('usages', { session, updates });
  if (stage === 'bills') counts.updated += updates.length;
};

// 业务数据及断点共用快照和租约。冲突时整个批次回滚，再次执行从主库重读，不覆盖并发写入。
export const runBatch = (context: SystemMigrationContext, checkpoint: Checkpoint) =>
  runInTransaction(
    async (tx) => {
      const session = unwrapMongoSession(tx);
      if (!session) throw new Error('Missing usage migration session');
      const state = checkpointSchema.parse(checkpoint);
      const rows = await page(state, session);
      if (rows.length) {
        if (state.stage === 'items' || state.stage === 'verifyItems')
          await processItems({ session, state, rows });
        else await processBills({ session, state, rows });
      } else {
        if (state.part)
          throw new UsageMigrationError(new Types.ObjectId(state.part.id), 'Missing split source');
        state.last = null;
        switch (state.stage) {
          case 'items':
            state.stage = 'bills';
            break;
          case 'bills':
            // 拆分明细 ID 不按写入时间排列，复核必须重新固定上界。
            state.itemsEnd = await upper('usage_items', session);
            state.stage = 'verifyItems';
            break;
          case 'verifyItems':
            state.stage = 'verifyBills';
            break;
          default:
            state.stage = 'done';
        }
      }
      context.signal.throwIfAborted();
      await context.saveCheckpoint(state, tx);
      return state;
    },
    { dialect: 'mongo' }
  );
