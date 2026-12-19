import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter, isMongoDocExpiredByProjectedNow } from '../../../mongo/query';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateLLMRequestRecordWriteSchema,
  LLMRequestRecordReadSchema,
  type CreateLLMRequestRecordWriteInput,
  type LLMRequestRecordDTO,
  type LLMRequestRecordRepository
} from '../repo.type';
import { llmRequestRecordMongoCollection, type LLMRequestRecordMongoDoc } from './schema';

const MAX_LLM_REQUEST_CREATE_ATTEMPTS = 3;

const LLM_REQUEST_RECORD_PROJECTION = {
  _id: 1,
  teamId: 1,
  requestId: 1,
  body: 1,
  response: 1,
  createdAt: 1,
  expiredTime: 1
} as const;

const LLM_REQUEST_RECORD_PROJECTION_WITH_NOW = {
  ...LLM_REQUEST_RECORD_PROJECTION,
  __dbNow: '$$NOW'
} as const;

/** LLMRequestRecord 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口，路由至 `log` 数据源）。 */
export class MongoLLMRequestRecordRepository
  extends MongoRepositoryBase<LLMRequestRecordMongoDoc, typeof LLMRequestRecordReadSchema>
  implements LLMRequestRecordRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: llmRequestRecordMongoCollection,
      readSchema: LLMRequestRecordReadSchema,
      runtime
    });
  }

  async create({
    data,
    tx
  }: {
    data: CreateLLMRequestRecordWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateLLMRequestRecordWriteSchema.parse(data);
    const teamOid = this.oid(parsed.teamId);

    const deleteExpiredPlaceholder = () =>
      this.model.deleteOne(
        {
          teamId: teamOid,
          requestId: parsed.requestId,
          // 用 $expr 内的 $type 严格限定标量 BSON Date，避免缺失、null、字符串或数组脏值被误删。
          $expr: {
            $and: [
              { $eq: [{ $type: '$expiredTime' }, 'date'] },
              { $lte: ['$expiredTime', '$$NOW'] }
            ]
          }
        },
        txOpts
      );

    // 显式省略 createdAt，防止旧版 createdAt_1 TTL 索引提前删除新记录。
    const insertRecord = () =>
      this.withUniqueConflict(() =>
        this.model.create(
          [
            {
              _id: this.oid(createEntityId()),
              teamId: teamOid,
              requestId: parsed.requestId,
              body: parsed.body,
              response: parsed.response,
              expiredTime: parsed.expiredTime
            }
          ],
          txOpts
        )
      );

    // 活跃事务内触发 E11000 会被服务端立即中止，因此先按唯一键条件删除过期占位行再插入；
    // 若事务随后回滚，被删除的过期占位行会由事务原子恢复。
    if (this.isInActiveTransaction(txOpts)) {
      await deleteExpiredPlaceholder();
      await insertRecord();
      return;
    }

    // 非事务及普通非事务会话路径保持正常写入零额外往返；
    // 仅命中 (teamId, requestId) 唯一冲突且确实删掉过期占位行时有限重试。
    for (let attempt = 0; attempt < MAX_LLM_REQUEST_CREATE_ATTEMPTS; attempt += 1) {
      try {
        await insertRecord();
        return;
      } catch (error) {
        if (
          attempt + 1 < MAX_LLM_REQUEST_CREATE_ATTEMPTS &&
          this.isUniqueConflictOnFields({
            error,
            fields: ['teamId', 'requestId'],
            strict: true
          })
        ) {
          const deleteResult = await deleteExpiredPlaceholder();
          if ((deleteResult.deletedCount ?? 0) > 0) {
            continue;
          }
        }
        throw error;
      }
    }
  }

  async findByTeamAndRequestId({
    teamId,
    requestId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    requestId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<LLMRequestRecordDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || requestId.length === 0) {
      return null;
    }

    // 先执行 ReadSchema 校验再按同次查询投影 $$NOW 过滤过期，确保损坏日期仍 fail-fast 且历史无 expiredTime 文档保留。
    const doc = await this.model
      .findOne(
        {
          teamId: teamOid,
          requestId
        },
        LLM_REQUEST_RECORD_PROJECTION_WITH_NOW,
        readOpts
      )
      .lean();

    const parsed = this.parseNullable(doc);
    if (parsed !== null && isMongoDocExpiredByProjectedNow(doc, parsed.expiredTime)) {
      return null;
    }
    return parsed;
  }

  async findByTeamAndRequestIds({
    teamId,
    requestIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    requestIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<LLMRequestRecordDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const uniqueRequestIds = dedupeNonEmptyStrings(requestIds);
    if (uniqueRequestIds.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          requestId: buildEqOrInFilter(uniqueRequestIds)
        },
        LLM_REQUEST_RECORD_PROJECTION_WITH_NOW,
        {
          ...readOpts,
          // 对齐复合唯一索引 { teamId: 1, requestId: 1 }，保持批量读取顺序确定且无内存 SORT。
          sort: { requestId: 1 }
        }
      )
      .lean();

    // 逐行先过 parseList（保留 Warn & Skip 语义）再按同次投影 $$NOW 过滤过期，避免损坏记录静默跳过告警或越权返回过期行。
    const activeRecords: LLMRequestRecordDTO[] = [];
    for (const doc of docs) {
      const [parsed] = this.parseList([doc]);
      if (parsed !== undefined && !isMongoDocExpiredByProjectedNow(doc, parsed.expiredTime)) {
        activeRecords.push(parsed);
      }
    }
    return activeRecords;
  }
}
