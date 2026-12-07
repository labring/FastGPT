import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import { clampQueryLimit, clampQueryOffset, PersistedDateSchema } from '../../../parse';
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
      ...(filter.startTime !== undefined
        ? { $gte: PersistedDateSchema.parse(filter.startTime) }
        : {}),
      ...(filter.endTime !== undefined ? { $lte: PersistedDateSchema.parse(filter.endTime) } : {})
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, MODERATION_RECORD_PROJECTION, readOpts)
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
    const txOpts = this.txOpts(tx);
    const parsed = CreateModerationRecordWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const createTime = parsed.createTime ?? new Date();
    const { _id: _ignoredId, ...fields } = parsed;

    const [created] = await this.withUniqueConflict(() =>
      this.model.create(
        [
          {
            ...fields,
            _id: this.oid(id),
            createTime
          }
        ],
        txOpts
      )
    );

    return this.parseRow(created.toObject());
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const normalizedOffset = clampQueryOffset(offset);
    const normalizedLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_MODERATION_RECORD_PAGE_LIMIT,
      maxLimit: MAX_MODERATION_RECORD_PAGE_LIMIT
    });

    const match = buildMatchFilter(filter);
    const [total, docs] = await this.runReadPair({
      tx,
      runFirst: () => this.model.countDocuments(match, readOpts),
      runSecond: () =>
        this.model
          .find(match, MODERATION_RECORD_PROJECTION, {
            ...readOpts,
            // 统一附带 `_id: -1` 唯一副键与托管复合索引对齐，确保同毫秒分页严格确定且无内存 SORT。
            sort: { createTime: -1, _id: -1 },
            skip: normalizedOffset,
            limit: normalizedLimit
          })
          .lean()
    });

    return {
      total,
      list: this.parseList(docs)
    };
  }
}
