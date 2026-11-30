import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateModerationRecordWriteSchema,
  DEFAULT_MODERATION_RECORD_PAGE_LIMIT,
  MAX_MODERATION_RECORD_PAGE_LIMIT,
  ModerationRecordDomainReadSchema,
  type CreateModerationRecordWriteInput,
  type FindModerationRecordsPageFilter,
  type ModerationRecordDomainDTO,
  type ModerationRecordRepository
} from '../repo.type';
import { moderationRecordMongoCollection, type ModerationRecordMongoDoc } from './schema';

const MODERATION_RECORD_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  appId: 1,
  chatId: 1,
  responseChatItemId: 1,
  requestId: 1,
  stage: 1,
  nodeId: 1,
  nodeName: 1,
  targetField: 1,
  content: 1,
  pluginId: 1,
  provider: 1,
  verdict: 1,
  keywords: 1,
  hits: 1,
  errorMessage: 1,
  actionTaken: 1,
  duration: 1,
  createTime: 1
} as const;

const buildMatchFilter = (filter?: FindModerationRecordsPageFilter): Record<string, unknown> => {
  const match: Record<string, unknown> = {};
  if (filter === undefined) {
    return match;
  }

  if (filter.teamId !== undefined && filter.teamId !== '') {
    match.teamId = filter.teamId;
  }
  if (filter.appId !== undefined && filter.appId !== '') {
    match.appId = filter.appId;
  }
  if (filter.stage !== undefined) {
    match.stage = filter.stage;
  }
  if (filter.verdict !== undefined) {
    match.verdict = filter.verdict;
  }
  if (filter.actionTaken !== undefined) {
    match.actionTaken = filter.actionTaken;
  }
  if (filter.startTime !== undefined || filter.endTime !== undefined) {
    match.createTime = {
      ...(filter.startTime !== undefined ? { $gte: filter.startTime } : {}),
      ...(filter.endTime !== undefined ? { $lte: filter.endTime } : {})
    };
  }

  return match;
};

/** ModerationRecord 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoModerationRecordRepository
  extends MongoRepositoryBase<ModerationRecordMongoDoc, typeof ModerationRecordDomainReadSchema>
  implements ModerationRecordRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: moderationRecordMongoCollection,
      readSchema: ModerationRecordDomainReadSchema,
      runtime
    });
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ModerationRecordDomainDTO | null> {
    if (!isValidEntityId(id)) {
      return null;
    }

    const doc = await this.model
      .findOne(
        { _id: this.oid(id) },
        MODERATION_RECORD_PROJECTION,
        this.readOpts({ tx, useReadReplica })
      )
      .lean();

    return this.parseNullable(doc);
  }

  async create({
    data,
    tx
  }: {
    data: CreateModerationRecordWriteInput;
    tx?: DbSession;
  }): Promise<ModerationRecordDomainDTO> {
    const parsed = CreateModerationRecordWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const createTime = parsed.createTime ?? new Date();
    const { _id: _ignoredId, ...fields } = parsed;

    try {
      const [created] = await this.model.create(
        [
          {
            ...fields,
            _id: this.oid(id),
            createTime
          }
        ],
        this.txOpts(tx)
      );

      return this.parseRow(created.toObject());
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
  }

  async findPage({
    filter,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    filter?: FindModerationRecordsPageFilter;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: ModerationRecordDomainDTO[] }> {
    const normalizedOffset =
      typeof offset === 'number' && Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
    const rawLimit =
      typeof limit === 'number' && Number.isFinite(limit)
        ? Math.trunc(limit)
        : DEFAULT_MODERATION_RECORD_PAGE_LIMIT;
    const normalizedLimit = Math.min(MAX_MODERATION_RECORD_PAGE_LIMIT, Math.max(1, rawLimit));

    const match = buildMatchFilter(filter);
    const readOpts = this.readOpts({ tx, useReadReplica });
    const runCount = () => this.model.countDocuments(match, readOpts);
    const runFind = () =>
      this.model
        .find(match, MODERATION_RECORD_PROJECTION, {
          ...readOpts,
          // 统一附带 `_id: -1` 唯一副键与托管复合索引对齐，确保同毫秒分页严格确定且无内存 SORT。
          sort: { createTime: -1, _id: -1 },
          skip: normalizedOffset,
          limit: normalizedLimit
        })
        .lean();

    // MongoDB 驱动禁止在同一 ClientSession 上并发执行多个操作，活跃事务内必须顺序执行；
    // 非事务读路径并发执行计数与分页查询以降低接口延迟。
    const [total, docs] =
      readOpts.session !== undefined
        ? [await runCount(), await runFind()]
        : await Promise.all([runCount(), runFind()]);

    return {
      total,
      list: this.parseList(docs)
    };
  }
}
