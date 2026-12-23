import { sql, type ExpressionBuilder, type InsertObject, type SqlBool } from 'kysely';
import { createEntityId, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '../../../errors';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  parseOceanBaseUtf8Binary,
  sqlOceanBaseJson,
  sqlOceanBaseVarbinaryEq
} from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  VECTOR_TASK_BATCH_SIZE,
  VectorScopeSchema,
  VectorTaskSchema,
  type VectorScope,
  type VectorTask,
  type VectorTaskRepository
} from '../repo.type';
import {
  VectorTaskTableName,
  type VectorTaskDatabase,
  type VectorTaskSelectableRow
} from './table';

const WRITE_TIMEOUT = 30 * 60 * 1000;
const UNCONFIRMED_RECHECK_INTERVAL = 2 * 60 * 60 * 1000;
const LEASE = 5 * 60 * 1000;

const VECTOR_TASK_SELECT_COLUMNS = [
  '_id',
  'type',
  'store_key',
  'team_id',
  'dataset_id',
  'collection_id',
  'expired_time',
  'lease_token',
  'write_completed',
  'vector_ids'
] as const;

type ClaimCursor = {
  expiredTime: Date;
  id: string;
};

const mapRow = (row: VectorTaskSelectableRow): Record<string, unknown> => {
  const leaseToken =
    row.lease_token === null ? undefined : parseOceanBaseUtf8Binary(row.lease_token);
  const base: Record<string, unknown> = {
    _id: row._id,
    storeKey: parseOceanBaseUtf8Binary(row.store_key),
    teamId: row.team_id,
    datasetId: row.dataset_id,
    collectionId: row.collection_id,
    expiredTime: row.expired_time,
    ...(leaseToken !== undefined ? { leaseToken } : {})
  };
  if (row.type === 'deleting') {
    return {
      ...base,
      type: 'deleting',
      vectorIds: parseOceanBaseJsonColumn(row.vector_ids)
    };
  }
  return {
    ...base,
    type: row.type,
    ...(row.write_completed === 1 ? { writeCompleted: true } : {})
  };
};

const toInsertRow = (
  task: VectorTask
): InsertObject<VectorTaskDatabase, typeof VectorTaskTableName> => ({
  _id: task._id,
  type: task.type,
  store_key: Buffer.from(task.storeKey, 'utf8'),
  team_id: task.teamId,
  dataset_id: task.datasetId,
  collection_id: task.collectionId,
  expired_time: task.expiredTime,
  lease_token: task.leaseToken !== undefined ? Buffer.from(task.leaseToken, 'utf8') : null,
  write_completed: task.type === 'writing' && task.writeCompleted === true ? 1 : null,
  vector_ids: task.type === 'deleting' ? sqlOceanBaseJson(task.vectorIds) : null
});

/** VectorTask 仓储的 OceanBase（4.3+ / SeekDB MySQL 兼容模式）Kysely 实现。 */
export class OceanBaseVectorTaskRepository
  extends OceanBaseRepositoryBase<
    VectorTaskDatabase,
    typeof VectorTaskTableName,
    typeof VectorTaskSchema
  >
  implements VectorTaskRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: VectorTaskTableName,
      readSchema: VectorTaskSchema,
      runtime
    });
  }

  private deletionTasks(filterScope: VectorScope, vectorIds: string[], writingId?: string) {
    const chunks = this.chunkBatch([...new Set(vectorIds)], VECTOR_TASK_BATCH_SIZE);
    return chunks.map((ids, index) =>
      VectorTaskSchema.parse({
        ...filterScope,
        _id: index === 0 && writingId ? EntityIdStringSchema.parse(writingId) : createEntityId(),
        type: 'deleting',
        vectorIds: ids,
        expiredTime: new Date(0)
      })
    );
  }

  /** 在向量 I/O 前独立落库，不随业务事务回滚。 */
  async register(scope: VectorScope): Promise<string> {
    const executor = this.db(undefined);
    const parsedScope = VectorScopeSchema.parse(scope);
    const now = await this.getServerTime();
    const task = VectorTaskSchema.parse({
      ...parsedScope,
      type: 'writing',
      _id: createEntityId(),
      expiredTime: new Date(now.getTime() + WRITE_TIMEOUT)
    });
    await this.withUniqueConflict(
      () => executor.insertInto(VectorTaskTableName).values(toInsertRow(task)).executeTakeFirst(),
      { table: VectorTaskTableName }
    );
    return task._id;
  }

  /** 独立记录写入已结束。迟到的回执可以终止后续复查，但不能恢复发布权。 */
  async confirmWrite(id: string): Promise<void> {
    const executor = this.db(undefined);
    // 对齐 Mongo this.oid(id)：在 SQL 执行前严格拒绝非法 ID 与 PAD SPACE 尾空格。
    const normalizedId = EntityIdStringSchema.parse(id);
    const result = await executor
      .updateTable(VectorTaskTableName)
      .set({ write_completed: 1 })
      .where('_id', '=', normalizedId)
      .where('type', '=', 'writing')
      .executeTakeFirst();
    if (Number(result?.numUpdatedRows ?? 0n) !== 1) {
      throw new Error('Vector write registration missing');
    }
  }

  /** 按集合隔离向量 ID，但整页合并写入。 */
  async registerDeletions({
    groups,
    tx
  }: Parameters<VectorTaskRepository['registerDeletions']>[0]): Promise<string | undefined> {
    const writeTx = this.prepareWriteTx(tx);
    const tasks = groups.flatMap(({ scope, vectorIds }) =>
      this.deletionTasks(VectorScopeSchema.parse(scope), vectorIds)
    );
    if (tasks.length === 0) {
      return undefined;
    }
    const rows = tasks.map(toInsertRow);
    if (rows.length > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE && tx === undefined) {
      await writeTx.run(async (_exec, activeTx) => {
        await this.insertChunked({ rows, tx: activeTx });
      });
    } else {
      await this.insertChunked({ rows, tx });
    }
    return tasks[0]?._id;
  }

  /** 命中本次未被认领的登记才可提交。第一批复用登记 ID，空差集则直接移除。 */
  async publish({
    scope,
    writingId,
    vectorIds,
    tx
  }: Parameters<VectorTaskRepository['publish']>[0]): Promise<string[]> {
    const writeTx = this.prepareWriteTx(tx);
    const filterScope = VectorScopeSchema.parse(scope);
    const normalizedWritingId =
      writingId !== undefined && writingId !== ''
        ? EntityIdStringSchema.parse(writingId)
        : undefined;
    const tasks = this.deletionTasks(filterScope, vectorIds, normalizedWritingId);
    const executor = writeTx.executor;

    if (normalizedWritingId !== undefined) {
      const first = tasks[0];
      const whereScope = (eb: ExpressionBuilder<VectorTaskDatabase, typeof VectorTaskTableName>) =>
        eb.and([
          eb('_id', '=', normalizedWritingId),
          sqlOceanBaseVarbinaryEq('store_key', filterScope.storeKey),
          eb('team_id', '=', filterScope.teamId),
          eb('dataset_id', '=', filterScope.datasetId),
          eb('collection_id', '=', filterScope.collectionId),
          eb('type', '=', 'writing'),
          eb('write_completed', '=', 1),
          eb('lease_token', 'is', null),
          sql<SqlBool>`${sql.ref('expired_time')} > UTC_TIMESTAMP(3)`
        ]);

      const touched =
        first && first.type === 'deleting'
          ? Number(
              (
                await executor
                  .updateTable(VectorTaskTableName)
                  .set({
                    type: 'deleting',
                    vector_ids: sqlOceanBaseJson(first.vectorIds),
                    write_completed: null,
                    lease_token: null,
                    expired_time: new Date(0)
                  })
                  .where(whereScope)
                  .executeTakeFirst()
              )?.numUpdatedRows ?? 0n
            )
          : Number(
              (await executor.deleteFrom(VectorTaskTableName).where(whereScope).executeTakeFirst())
                ?.numDeletedRows ?? 0n
            );

      if (touched !== 1) {
        throw new Error('Vector write registration expired or claimed');
      }
    }

    const extra = normalizedWritingId !== undefined ? tasks.slice(1) : tasks;
    if (extra.length > 0) {
      await this.insertChunked({ rows: extra.map(toInsertRow), tx });
    }
    return tasks.map((task) => task._id);
  }

  /** 提交后按 ID 单领，定时任务在事务内使用候选窗 + 主键 SKIP LOCKED 成组领取到期写入。 */
  async claim({
    storeKey,
    id,
    tx
  }: Parameters<VectorTaskRepository['claim']>[0]): Promise<VectorTask[]> {
    // 首行绑定并校验活跃运行时/事务方言与数据源，先于参数校验与服务端时钟读取 fail-closed。
    const writeTx = this.prepareWriteTx(tx);
    if (id === undefined && tx === undefined) {
      throw new DbConfigurationError('Batch vector task claims require an active transaction');
    }

    if (id !== undefined) {
      // 对齐 Mongo this.oid(id)：拒绝尾空格与非法 ID，避免 PAD SPACE 命中真实任务行。
      const normalizedId = EntityIdStringSchema.parse(id);
      return writeTx.run(async (exec, activeTx) => {
        const now = await this.getServerTime(activeTx);
        const leaseToken = createEntityId();
        const leaseTokenBytes = Buffer.from(leaseToken, 'utf8');
        const nextExpiredTime = new Date(now.getTime() + LEASE);
        const res = await exec
          .updateTable(VectorTaskTableName)
          .set({ lease_token: leaseTokenBytes, expired_time: nextExpiredTime })
          .where('_id', '=', normalizedId)
          .where(sqlOceanBaseVarbinaryEq('store_key', storeKey))
          .where('expired_time', '<=', now)
          .executeTakeFirst();
        if (Number(res?.numUpdatedRows ?? 0n) !== 1) {
          return [];
        }
        const row = await exec
          .selectFrom(VectorTaskTableName)
          .select(VECTOR_TASK_SELECT_COLUMNS)
          .where('_id', '=', normalizedId)
          .executeTakeFirst();
        return row !== undefined ? [this.parseRow(mapRow(row))] : [];
      });
    }

    const activeOuterTx = tx!;
    const now = await this.getServerTime(activeOuterTx);
    const leaseToken = createEntityId();
    const leaseTokenBytes = Buffer.from(leaseToken, 'utf8');
    const nextExpiredTime = new Date(now.getTime() + LEASE);

    const claimed = await this.claimOneWithSkipLocked<
      ClaimCursor,
      VectorTaskSelectableRow,
      VectorTask[]
    >({
      tx: activeOuterTx,
      listCandidates: async ({ db, limit, cursor }) => {
        let query = db
          .selectFrom(VectorTaskTableName)
          .select(['_id', 'expired_time'])
          .where(sqlOceanBaseVarbinaryEq('store_key', storeKey))
          .where('expired_time', '<=', now);
        if (cursor !== undefined) {
          query = query.where((eb) =>
            eb.or([
              eb('expired_time', '>', cursor.expiredTime),
              eb.and([eb('expired_time', '=', cursor.expiredTime), eb('_id', '>', cursor.id)])
            ])
          );
        }
        const rows = await query
          .orderBy('expired_time', 'asc')
          .orderBy('_id', 'asc')
          .limit(limit)
          .execute();
        return rows.map((row) => ({ expiredTime: row.expired_time, id: row._id }));
      },
      lockCandidate: (db, candidateKey) =>
        db
          .selectFrom(VectorTaskTableName)
          .select(VECTOR_TASK_SELECT_COLUMNS)
          .where('_id', '=', candidateKey.id)
          .where(sqlOceanBaseVarbinaryEq('store_key', storeKey))
          .where('expired_time', '<=', now),
      onClaimed: async (lockedFirst, activeTx) => {
        const exec = this.db(activeTx);
        const firstUpdate = await exec
          .updateTable(VectorTaskTableName)
          .set({ lease_token: leaseTokenBytes, expired_time: nextExpiredTime })
          .where('_id', '=', lockedFirst._id)
          .where('expired_time', '<=', now)
          .executeTakeFirst();
        if (Number(firstUpdate?.numUpdatedRows ?? 0n) !== 1) {
          throw new Error('Vector task batch claim failed');
        }

        const first = this.parseRow(
          mapRow({
            ...lockedFirst,
            lease_token: leaseTokenBytes,
            expired_time: nextExpiredTime
          })
        );
        if (first.type === 'deleting') {
          return [first];
        }

        // 首条已续租，不再满足到期条件。只合并同一存储、团队、知识库和集合的写入。
        const peerCandidates = await exec
          .selectFrom(VectorTaskTableName)
          .select('_id')
          .where(sqlOceanBaseVarbinaryEq('store_key', storeKey))
          .where('team_id', '=', first.teamId)
          .where('dataset_id', '=', first.datasetId)
          .where('collection_id', '=', first.collectionId)
          .where('type', '=', 'writing')
          .where('expired_time', '<=', now)
          .where('_id', '!=', first._id)
          .orderBy('expired_time', 'asc')
          .orderBy('_id', 'asc')
          .limit(VECTOR_TASK_BATCH_SIZE - 1)
          .execute();
        if (peerCandidates.length === 0) {
          return [first];
        }

        const lockedPeers = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: true,
          buildQuery: (db) =>
            db
              .selectFrom(VectorTaskTableName)
              .select(VECTOR_TASK_SELECT_COLUMNS)
              .where(
                '_id',
                'in',
                peerCandidates.map((p) => p._id)
              )
              .where(sqlOceanBaseVarbinaryEq('store_key', storeKey))
              .where('team_id', '=', first.teamId)
              .where('dataset_id', '=', first.datasetId)
              .where('collection_id', '=', first.collectionId)
              .where('type', '=', 'writing')
              .where('expired_time', '<=', now)
              .orderBy('_id', 'asc')
        });
        if (lockedPeers.length === 0) {
          return [first];
        }

        const peerIds = lockedPeers.map((peer) => peer._id);
        const peerUpdate = await exec
          .updateTable(VectorTaskTableName)
          .set({ lease_token: leaseTokenBytes, expired_time: nextExpiredTime })
          .where('_id', 'in', peerIds)
          .where('expired_time', '<=', now)
          .executeTakeFirst();
        if (Number(peerUpdate?.numUpdatedRows ?? 0n) !== peerIds.length) {
          throw new Error('Vector task batch claim failed');
        }

        return [
          first,
          ...lockedPeers.map((peer) =>
            this.parseRow(
              mapRow({
                ...peer,
                lease_token: leaseTokenBytes,
                expired_time: nextExpiredTime
              })
            )
          )
        ];
      }
    });

    return claimed ?? [];
  }

  async hasPublisher(scope: VectorScope): Promise<boolean> {
    const executor = this.readDb({ useReadReplica: false });
    const parsedScope = VectorScopeSchema.parse(scope);
    const row = await executor
      .selectFrom(VectorTaskTableName)
      .select('_id')
      .where(sqlOceanBaseVarbinaryEq('store_key', parsedScope.storeKey))
      .where('team_id', '=', parsedScope.teamId)
      .where('dataset_id', '=', parsedScope.datasetId)
      .where('collection_id', '=', parsedScope.collectionId)
      .where('type', '=', 'writing')
      .where('lease_token', 'is', null)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  private assertOwnedBatch(tasks: VectorTask[]) {
    const first = tasks[0]!;
    if (!first.leaseToken) {
      throw new Error('Vector task was not claimed');
    }
    return {
      ids: tasks.map((task) => EntityIdStringSchema.parse(task._id)),
      type: first.type,
      leaseToken: first.leaseToken,
      storeKey: first.storeKey
    };
  }

  async renew(tasks: VectorTask[], deferUnconfirmed = false): Promise<void> {
    const writeTx = this.prepareWriteTx(undefined);
    if (tasks.length === 0) return;
    const owned = this.assertOwnedBatch(tasks);
    const executeRenew = async (exec: typeof writeTx.executor, activeTx?: DbSession) => {
      const now = await this.getServerTime(activeTx);
      const nextExpiredTime = new Date(
        now.getTime() + (deferUnconfirmed ? UNCONFIRMED_RECHECK_INTERVAL : LEASE)
      );
      let matchedTotal = 0;
      for (const idChunk of this.chunkBatch(owned.ids, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const res = await exec
          .updateTable(VectorTaskTableName)
          .set({ expired_time: nextExpiredTime })
          .where('_id', 'in', idChunk)
          .where('type', '=', owned.type)
          .where(sqlOceanBaseVarbinaryEq('lease_token', owned.leaseToken))
          .where(sqlOceanBaseVarbinaryEq('store_key', owned.storeKey))
          .where(sql<SqlBool>`${sql.ref('expired_time')} > UTC_TIMESTAMP(3)`)
          .executeTakeFirst();
        matchedTotal += Number(res?.numUpdatedRows ?? 0n);
      }
      if (matchedTotal !== tasks.length) {
        throw new Error('Vector task lease lost');
      }
    };

    if (owned.ids.length > 1) {
      await writeTx.run((exec, activeTx) => executeRenew(exec, activeTx));
    } else {
      await executeRenew(writeTx.executor);
    }
  }

  async complete(tasks: VectorTask[]): Promise<void> {
    const writeTx = this.prepareWriteTx(undefined);
    if (tasks.length === 0) return;
    const owned = this.assertOwnedBatch(tasks);
    const executeComplete = async (exec: typeof writeTx.executor) => {
      let deletedTotal = 0;
      for (const idChunk of this.chunkBatch(owned.ids, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const res = await exec
          .deleteFrom(VectorTaskTableName)
          .where('_id', 'in', idChunk)
          .where('type', '=', owned.type)
          .where(sqlOceanBaseVarbinaryEq('lease_token', owned.leaseToken))
          .where(sqlOceanBaseVarbinaryEq('store_key', owned.storeKey))
          .where(sql<SqlBool>`${sql.ref('expired_time')} > UTC_TIMESTAMP(3)`)
          .executeTakeFirst();
        deletedTotal += Number(res?.numDeletedRows ?? 0n);
      }
      if (deletedTotal !== tasks.length) {
        throw new Error('Vector task lease lost');
      }
    };

    if (owned.ids.length > 1) {
      await writeTx.run((exec) => executeComplete(exec));
    } else {
      await executeComplete(writeTx.executor);
    }
  }
}
