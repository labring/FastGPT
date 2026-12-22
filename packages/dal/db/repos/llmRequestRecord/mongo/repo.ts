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

    // 显式省略 createdAt，防止旧版 createdAt_1 TTL 索引提前删除新记录。
    await this.withUniqueConflict(() =>
      this.model.create(
        [
          {
            _id: this.oid(createEntityId()),
            teamId: this.oid(parsed.teamId),
            requestId: parsed.requestId,
            body: parsed.body,
            response: parsed.response,
            expiredTime: parsed.expiredTime
          }
        ],
        txOpts
      )
    );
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
