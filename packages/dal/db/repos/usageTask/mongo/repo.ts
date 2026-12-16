import { createHash } from 'node:crypto';
import z from 'zod';
import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  StoredUsageSchema,
  type StoredUsage,
  PendingUsageSchema,
  type UsageTaskRepository
} from '../repo.type';
import { usageTaskMongoCollection, type UsageTaskDoc } from './schema';

const digest = (json: string) => createHash('sha256').update(json).digest('hex');
export class MongoUsageTaskRepository
  extends MongoRepositoryBase<UsageTaskDoc, typeof PendingUsageSchema>
  implements UsageTaskRepository
{
  constructor(runtime?: DbRuntime) {
    super({ collection: usageTaskMongoCollection, readSchema: PendingUsageSchema, runtime });
  }

  async register(input: StoredUsage, tx?: DbSession) {
    const txOpts = this.txOpts(tx);
    // 按契约解析后字段顺序固定，重试不受调用方对象键顺序影响。
    const payload = StoredUsageSchema.parse(input);
    const payloadHash = digest(JSON.stringify(payload));
    const row = await this.model
      .findOneAndUpdate(
        { _id: this.oid(payload.eventId) },
        {
          $setOnInsert: {
            teamId: payload.teamId,
            createdAt: new Date(),
            payloadHash,
            payload,
            status: 'pending'
          }
        },
        {
          ...txOpts,
          // Mixed 内的 undefined 默认会被写成 null，无法按严格的可选字段契约回读。
          ignoreUndefined: true,
          upsert: true,
          returnDocument: 'after',
          projection: { status: 1, payloadHash: 1 }
        }
      )
      .lean();
    if (row?.payloadHash !== payloadHash) throw new Error('Usage event ID conflict');
    return row.status === 'pending';
  }

  async hasPending(teamId: string, tx: DbSession) {
    const readOpts = this.readOpts({ tx });
    return Boolean(
      await this.model.findOne({ teamId, status: 'pending' }, { _id: 1 }, readOpts).lean()
    );
  }

  async *pendingTeams() {
    const readOpts = this.readOpts({ forcePrimary: true });
    const cursor = this.model
      .aggregate([
        { $match: { status: 'pending' } },
        { $sort: { teamId: 1 } },
        { $group: { _id: '$teamId' } }
      ])
      .option(readOpts)
      .cursor({ batchSize: 100 });
    for await (const row of this.iterateRows(cursor, z.object({ _id: EntityIdStringSchema })))
      yield row._id;
  }

  async readBatch(teamId: string, limit: number, tx: DbSession) {
    const readOpts = this.readOpts({ tx });
    const cursor = this.model
      .find(
        { teamId, status: 'pending' },
        { _id: 1, teamId: 1, payloadHash: 1, payload: 1 },
        readOpts
      )
      .sort({ createdAt: 1, _id: 1 })
      .limit(limit + 1)
      .lean()
      .cursor({ batchSize: limit + 1 });
    const events: StoredUsage[] = [];
    const invalid: string[] = [];
    let bytes = 0,
      details = 0,
      hasMore = false;
    // 一条事件原子结算。限制同批的明细数和载荷，避免热点团队挤占事务。
    for await (const row of cursor) {
      if (events.length + invalid.length >= limit) {
        hasMore = true;
        break;
      }
      const parsed = PendingUsageSchema.safeParse(row);
      // 摘要针对原始落库内容。读取契约可能剔除其他版本写入的扩展字段。
      const serialized = parsed.success ? JSON.stringify(row.payload) : '';
      if (!parsed.success || digest(serialized) !== parsed.data.payloadHash) {
        invalid.push(String(row._id));
        continue;
      }
      const event = parsed.data.payload;
      bytes += Buffer.byteLength(serialized);
      details +=
        event.detailMode === 'create' ? (event.usage.list?.length ?? 0) : event.items.length;
      if (events.length && (details > 1000 || bytes > 4 * 1024 * 1024)) {
        hasMore = true;
        break;
      }
      events.push(event);
    }
    return { events, invalid, hasMore };
  }

  async block(teamId: string, ids: string[], reason: string, tx: DbSession) {
    const txOpts = this.txOpts(tx);
    const result = await this.model.updateMany(
      { teamId, status: 'pending', _id: { $in: ids.map((id) => this.oid(id)) } },
      { $set: { status: 'blocked', blockedAt: new Date(), reason } },
      txOpts
    );
    if (result.matchedCount !== ids.length) throw new Error('Usage block count mismatch');
  }

  async settle(teamId: string, events: StoredUsage[], tx: DbSession) {
    const txOpts = this.txOpts(tx);
    const settledAt = new Date();
    const expiresAt = new Date(settledAt.getTime() + 24 * 3600_000);
    const result = await this.model.bulkWrite(
      events.map((event) => ({
        updateOne: {
          filter: { _id: this.oid(event.eventId), teamId, status: 'pending' },
          update: {
            $set: {
              status: 'settled',
              settledAt,
              expiresAt,
              usageId: event.detailMode === 'create' ? event.eventId : event.usageId
            },
            $unset: { payload: 1 }
          }
        }
      })),
      txOpts
    );
    if (result.matchedCount !== events.length) throw new Error('Usage settlement count mismatch');
  }
}
