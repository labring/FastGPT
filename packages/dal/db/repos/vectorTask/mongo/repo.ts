import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '../../../errors';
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

  private deletionTasks(filterScope: VectorScope, vectorIds: string[], writingId?: string) {
    const chunks = this.chunkBatch([...new Set(vectorIds)], VECTOR_TASK_BATCH_SIZE);
    return chunks.map((ids, i) =>
      VectorTaskSchema.parse({
        ...filterScope,
        _id: i === 0 && writingId ? writingId : createEntityId(),
        type: 'deleting',
        vectorIds: ids,
        expiredTime: new Date(0)
      })
    );
  }

  /** 按集合隔离向量 ID，但整页合并写入，避免每个小文档单独一次 Mongo 往返。 */
  async registerDeletions({
    groups,
    tx
  }: Parameters<VectorTaskRepository['registerDeletions']>[0]) {
    const docs = groups.flatMap(({ scope, vectorIds }) => this.deletionTasks(scope, vectorIds));
    if (docs.length) await this.insertChunked({ docs, txOpts: this.txOpts(tx) });
    return docs[0]?._id;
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
    const tasks = this.deletionTasks(filterScope, vectorIds, writingId);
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

  /** 定时领取在同一短事务中完成，防止并发消费者拆开同一组登记重复扫描。 */
  async claim({ storeKey, id, tx }: Parameters<VectorTaskRepository['claim']>[0]) {
    const opts = this.txOpts(tx);
    if (id === undefined && !this.isInActiveTransaction(opts)) {
      throw new DbConfigurationError('Batch vector task claims require an active transaction');
    }
    const now = await this.getServerTime();
    const due = { storeKey, expiredTime: { $lte: now } };
    const lease = { leaseToken: createEntityId(), expiredTime: new Date(now.getTime() + LEASE) };
    const row = await this.model
      .findOneAndUpdate(
        { ...due, ...(id !== undefined ? { _id: this.oid(id) } : {}) },
        { $set: lease },
        { ...opts, sort: { expiredTime: 1, _id: 1 }, returnDocument: 'after' }
      )
      .lean();
    if (!row) return [];
    const first = this.parseRow(row);
    if (id !== undefined || first.type === 'deleting') return [first];

    // 首条已续租，不再满足到期条件。只合并同一存储、团队、知识库和集合的写入。
    const { teamId, datasetId, collectionId } = first;
    const scope = { storeKey, teamId, datasetId, collectionId, type: first.type };
    const filter = { ...scope, expiredTime: due.expiredTime };
    const others = await this.model
      .find(filter, { _id: 1, writeCompleted: 1 }, this.readOpts({ tx }))
      .limit(VECTOR_TASK_BATCH_SIZE - 1)
      .lean();
    if (!others.length) return [first];
    const result = await this.model.updateMany(
      { ...filter, _id: { $in: others.map((task) => task._id) } },
      { $set: lease },
      opts
    );
    if (result.matchedCount !== others.length) throw new Error('Vector task batch claim failed');
    return [first, ...others.map((task) => this.parseRow({ ...scope, ...task, ...lease }))];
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

  private owned(tasks: VectorTask[]) {
    const [task] = tasks;
    if (!task.leaseToken) throw new Error('Vector task was not claimed');
    return {
      _id: { $in: tasks.map(({ _id }) => this.oid(_id)) },
      type: task.type,
      leaseToken: task.leaseToken,
      storeKey: task.storeKey,
      $expr: { $gt: ['$expiredTime', '$$NOW'] }
    };
  }

  async renew(tasks: VectorTask[], deferUnconfirmed = false) {
    if (!tasks.length) return;
    const now = await this.getServerTime();
    const result = await this.model.updateMany(this.owned(tasks), {
      $set: {
        expiredTime: new Date(
          now.getTime() + (deferUnconfirmed ? UNCONFIRMED_RECHECK_INTERVAL : LEASE)
        )
      }
    });
    if (result.matchedCount !== tasks.length) throw new Error('Vector task lease lost');
  }

  async complete(tasks: VectorTask[]) {
    if (!tasks.length) return;
    const result = await this.model.deleteMany(this.owned(tasks));
    if (result.deletedCount !== tasks.length) throw new Error('Vector task lease lost');
  }
}
