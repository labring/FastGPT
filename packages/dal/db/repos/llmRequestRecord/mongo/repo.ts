import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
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

    try {
      // 显式省略 createdAt，防止旧版 createdAt_1 TTL 索引提前删除新记录。
      await this.model.create(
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
      );
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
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
    if (!isValidEntityId(teamId) || requestId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: this.oid(teamId),
          requestId
        },
        LLM_REQUEST_RECORD_PROJECTION,
        readOpts
      )
      .lean();

    return this.parseNullable(doc);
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
    if (!isValidEntityId(teamId)) {
      return [];
    }

    const uniqueRequestIds = Array.from(new Set(requestIds.filter((id) => id.length > 0)));
    if (uniqueRequestIds.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: this.oid(teamId),
          requestId: { $in: uniqueRequestIds }
        },
        LLM_REQUEST_RECORD_PROJECTION,
        {
          ...readOpts,
          // 对齐复合唯一索引 { teamId: 1, requestId: 1 }，保持批量读取顺序确定且无内存 SORT。
          sort: { requestId: 1 }
        }
      )
      .lean();

    return this.parseList(docs);
  }
}
