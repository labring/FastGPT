import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import {
  VECTOR_TASK_BATCH_SIZE,
  VectorScopeSchema,
  VectorTaskSchema,
  type VectorScope,
  type VectorTask,
  type VectorTaskRepository
} from '../repo.type';
import { vectorTaskMongoCollection, type VectorTaskMongoDoc } from './schema';

const WRITE_TIMEOUT = 30 * 60 * 1000;
const UNCONFIRMED_RECHECK_INTERVAL = 2 * 60 * 60 * 1000;
const LEASE = 5 * 60 * 1000;

export class MongoVectorTaskRepository
  extends MongoRepositoryBase<VectorTaskMongoDoc, typeof VectorTaskSchema>
  implements VectorTaskRepository
{
  constructor(runtime?: DbRuntime) {
    super({ collection: vectorTaskMongoCollection, readSchema: VectorTaskSchema, runtime });
  }

  /** 在向量 I/O 前独立落库，不随业务事务回滚。 */
  async register(scope: VectorScope) {
    const txOpts = this.txOpts(undefined);
    const now = await this.getServerTime();
    const task = VectorTaskSchema.parse({
      ...VectorScopeSchema.parse(scope),
      type: 'writing',
      _id: createEntityId(),
      expiredTime: new Date(now.getTime() + WRITE_TIMEOUT)
    });
    const created = await this.createOne({ doc: task, txOpts });
    return created._id;
  }

  /** 独立记录写入已结束。迟到的回执可以终止后续复查，但不能恢复发布权。 */
  async confirmWrite(id: string) {
    const result = await this.model.updateOne(
      { _id: this.oid(id), type: 'writing' },
      { $set: { writeCompleted: true } }
    );
    if (result.matchedCount !== 1) throw new Error('Vector write registration missing');
  }

  /** 命中本次未被认领的登记才可提交。第一批复用登记 ID，空差集则直接移除。 */
  async publish({
    scope,
    writingId,
    vectorIds,
    tx
  }: Parameters<VectorTaskRepository['publish']>[0]) {
    const opts = this.txOpts(tx);
    const filterScope = VectorScopeSchema.parse(scope);
    const chunks = this.chunkBatch([...new Set(vectorIds)], VECTOR_TASK_BATCH_SIZE);
    const tasks = chunks.map((ids, i) =>
      VectorTaskSchema.parse({
        ...filterScope,
        _id: i === 0 && writingId ? writingId : createEntityId(),
        type: 'deleting',
        vectorIds: ids,
        expiredTime: new Date(0)
      })
    );
    if (writingId) {
      const filter = {
        ...filterScope,
        _id: this.oid(writingId),
        type: 'writing',
        writeCompleted: true,
        leaseToken: { $exists: false },
        $expr: { $gt: ['$expiredTime', '$$NOW'] }
      };
      const first = tasks[0];
      const touched = first
        ? (await this.model.replaceOne(filter, first, opts)).matchedCount
        : (await this.model.deleteOne(filter, opts)).deletedCount;
      if (touched !== 1) throw new Error('Vector write registration expired or claimed');
    }
    const extra = writingId ? tasks.slice(1) : tasks;
    if (extra.length) await this.insertChunked({ docs: extra, txOpts: opts });
    return tasks.map((t) => t._id);
  }

  /** 先改写同一条记录抢占发布权。过期重领也不能清空令牌、复活旧请求。 */
  async claim({ storeKey, id }: Parameters<VectorTaskRepository['claim']>[0]) {
    const now = await this.getServerTime();
    const task = await this.model
      .findOneAndUpdate(
        { storeKey, ...(id ? { _id: this.oid(id) } : {}), expiredTime: { $lte: now } },
        { $set: { leaseToken: createEntityId(), expiredTime: new Date(now.getTime() + LEASE) } },
        { sort: { expiredTime: 1, _id: 1 }, returnDocument: 'after' }
      )
      .lean();
    return task ? this.parseRow(task) : null;
  }

  async hasPublisher(scope: VectorScope) {
    const readOpts = this.readOpts({ forcePrimary: true });
    return !!(await this.model
      .findOne(
        { ...VectorScopeSchema.parse(scope), type: 'writing', leaseToken: { $exists: false } },
        { _id: 1 },
        readOpts
      )
      .lean());
  }

  private owned(task: VectorTask) {
    if (!task.leaseToken) throw new Error('Vector task was not claimed');
    return {
      _id: this.oid(task._id),
      type: task.type,
      leaseToken: task.leaseToken,
      storeKey: task.storeKey,
      $expr: { $gt: ['$expiredTime', '$$NOW'] }
    };
  }

  async renew(task: VectorTask, deferUnconfirmed = false) {
    const now = await this.getServerTime();
    const result = await this.model.updateOne(this.owned(task), {
      $set: {
        expiredTime: new Date(
          now.getTime() + (deferUnconfirmed ? UNCONFIRMED_RECHECK_INTERVAL : LEASE)
        )
      }
    });
    if (result.matchedCount !== 1) throw new Error('Vector task lease lost');
  }

  async complete(task: VectorTask) {
    const result = await this.model.deleteOne(this.owned(task));
    if (result.deletedCount !== 1) throw new Error('Vector task lease lost');
  }
}
