import type { FilterQuery, Types } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { isDbUniqueConflictError } from '../../../errors';
import {
  buildEqOrInFilter,
  DEFAULT_MONGO_INSERT_CHUNK_SIZE,
  MongoRepositoryBase
} from '../../../mongo/base';
import { clampQueryLimit, clampQueryOffset } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  ChatInputGuideReadSchema,
  CreateChatInputGuidesWriteSchema,
  DEFAULT_CHAT_INPUT_GUIDE_PAGE_LIMIT,
  DEFAULT_CHAT_INPUT_GUIDE_QUERY_LIMIT,
  MAX_CHAT_INPUT_GUIDE_PAGE_LIMIT,
  UpdateChatInputGuideWriteSchema,
  type ChatInputGuideDTO,
  type ChatInputGuideRepository,
  type CreateChatInputGuidesWriteInput,
  type UpdateChatInputGuideWriteInput
} from '../repo.type';
import { chatInputGuideMongoCollection, type ChatInputGuideMongoDoc } from './schema';

const CHAT_INPUT_GUIDE_PROJECTION = {
  _id: 1,
  appId: 1,
  text: 1
} as const;

const buildAppSearchFilter = ({
  appOid,
  searchKey
}: {
  appOid: Types.ObjectId;
  searchKey?: string;
}): FilterQuery<ChatInputGuideMongoDoc> => ({
  appId: appOid,
  ...(searchKey !== undefined && searchKey.length > 0
    ? { text: { $regex: replaceRegChars(searchKey), $options: 'i' } }
    : {})
});

const getWriteErrorCode = (entry: unknown): unknown => {
  if (entry === null || entry === undefined || typeof entry !== 'object') {
    return undefined;
  }
  if ('code' in entry && entry.code !== undefined) {
    return entry.code;
  }
  if (
    'err' in entry &&
    entry.err !== null &&
    entry.err !== undefined &&
    typeof entry.err === 'object' &&
    'code' in entry.err
  ) {
    return entry.err.code;
  }
  return undefined;
};

const hasWriteConcernErrors = (error: unknown): boolean => {
  if (error === null || error === undefined || typeof error !== 'object') {
    return false;
  }
  if (
    'writeConcernErrors' in error &&
    Array.isArray(error.writeConcernErrors) &&
    error.writeConcernErrors.length > 0
  ) {
    return true;
  }
  if (
    'result' in error &&
    error.result !== null &&
    error.result !== undefined &&
    typeof error.result === 'object'
  ) {
    if (
      'writeConcernErrors' in error.result &&
      Array.isArray(error.result.writeConcernErrors) &&
      error.result.writeConcernErrors.length > 0
    ) {
      return true;
    }
    if (
      'getWriteConcernError' in error.result &&
      typeof error.result.getWriteConcernError === 'function'
    ) {
      const writeConcernError: unknown = error.result.getWriteConcernError();
      if (writeConcernError !== null && writeConcernError !== undefined) {
        return true;
      }
    }
  }
  return false;
};

/**
 * 仅当批量写入异常完全由唯一索引冲突（11000）引起且不含写关注或非重复键错误时返回 true，
 * 防止无意吞掉校验、超时或网络等系统性故障。
 */
const isPureDuplicateKeyBulkError = (error: unknown): boolean => {
  if (!isDbUniqueConflictError(error) || hasWriteConcernErrors(error)) {
    return false;
  }
  if (
    error !== null &&
    error !== undefined &&
    typeof error === 'object' &&
    'writeErrors' in error &&
    Array.isArray(error.writeErrors) &&
    error.writeErrors.length > 0
  ) {
    return error.writeErrors.every((entry) => getWriteErrorCode(entry) === 11000);
  }
  return true;
};

const extractBulkInsertedCount = ({
  error,
  attemptedCount
}: {
  error: unknown;
  attemptedCount: number;
}): number => {
  if (error !== null && error !== undefined && typeof error === 'object') {
    if (
      'result' in error &&
      error.result !== null &&
      error.result !== undefined &&
      typeof error.result === 'object' &&
      'insertedCount' in error.result &&
      typeof error.result.insertedCount === 'number' &&
      Number.isInteger(error.result.insertedCount) &&
      error.result.insertedCount >= 0
    ) {
      return error.result.insertedCount;
    }
    if (
      'insertedCount' in error &&
      typeof error.insertedCount === 'number' &&
      Number.isInteger(error.insertedCount) &&
      error.insertedCount >= 0
    ) {
      return error.insertedCount;
    }
    if ('insertedDocs' in error && Array.isArray(error.insertedDocs)) {
      return error.insertedDocs.length;
    }
    if (
      'writeErrors' in error &&
      Array.isArray(error.writeErrors) &&
      error.writeErrors.length > 0
    ) {
      return Math.max(0, attemptedCount - error.writeErrors.length);
    }
  }
  return 0;
};

/** ChatInputGuide 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoChatInputGuideRepository
  extends MongoRepositoryBase<ChatInputGuideMongoDoc, typeof ChatInputGuideReadSchema>
  implements ChatInputGuideRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: chatInputGuideMongoCollection,
      readSchema: ChatInputGuideReadSchema,
      runtime
    });
  }

  async countByAppId({
    appId,
    tx,
    useReadReplica
  }: {
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return 0;
    }

    return this.model.countDocuments({ appId: appOid }, readOpts);
  }

  async findPage({
    appId,
    searchKey,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    appId: string;
    searchKey?: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ list: ChatInputGuideDTO[]; total: number }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return { list: [], total: 0 };
    }

    const normalizedOffset = clampQueryOffset(offset);
    const normalizedLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_CHAT_INPUT_GUIDE_PAGE_LIMIT,
      maxLimit: MAX_CHAT_INPUT_GUIDE_PAGE_LIMIT
    });
    const filter = buildAppSearchFilter({ appOid, searchKey });

    const [total, docs] = await this.runReadPair({
      tx,
      runFirst: () => this.model.countDocuments(filter, readOpts),
      runSecond: () =>
        this.model
          .find(filter, CHAT_INPUT_GUIDE_PROJECTION, {
            ...readOpts,
            sort: { _id: -1 },
            skip: normalizedOffset,
            limit: normalizedLimit
          })
          .lean()
    });

    return {
      list: this.parseList(docs),
      total
    };
  }

  async findRecentByAppId({
    appId,
    searchKey,
    limit,
    tx,
    useReadReplica
  }: {
    appId: string;
    searchKey?: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ChatInputGuideDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return [];
    }

    const normalizedLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_CHAT_INPUT_GUIDE_QUERY_LIMIT,
      maxLimit: MAX_CHAT_INPUT_GUIDE_PAGE_LIMIT
    });
    const filter = buildAppSearchFilter({ appOid, searchKey });

    const docs = await this.model
      .find(filter, CHAT_INPUT_GUIDE_PROJECTION, {
        ...readOpts,
        sort: { _id: -1 },
        limit: normalizedLimit
      })
      .lean();

    return this.parseList(docs);
  }

  async createManyIgnoreDuplicates({
    data,
    tx
  }: {
    data: CreateChatInputGuidesWriteInput;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateChatInputGuidesWriteSchema.parse(data);
    const uniqueTexts = Array.from(new Set(parsed.textList));
    if (uniqueTexts.length === 0) {
      return 0;
    }

    const appOid = this.oid(parsed.appId);
    const toInsertDocs = (texts: readonly string[]) =>
      texts.map((text) => ({
        _id: this.oid(createEntityId()),
        appId: appOid,
        text
      }));

    if (this.isInActiveTransaction(txOpts)) {
      // 活跃事务内触发 E11000 会直接中止服务端事务，先按块排查已存在文本，再有序插入未冲突项。
      const existingTexts = new Set<string>();
      for (let offset = 0; offset < uniqueTexts.length; offset += DEFAULT_MONGO_INSERT_CHUNK_SIZE) {
        const chunkTexts = uniqueTexts.slice(offset, offset + DEFAULT_MONGO_INSERT_CHUNK_SIZE);
        const existingDocs = await this.model
          .find(
            {
              appId: appOid,
              text: buildEqOrInFilter(chunkTexts)
            },
            { _id: 0, text: 1 },
            txOpts
          )
          .lean();
        for (const doc of existingDocs) {
          if (typeof doc.text === 'string') {
            existingTexts.add(doc.text);
          }
        }
      }

      const textsToInsert = uniqueTexts.filter((text) => !existingTexts.has(text));
      let insertedCount = 0;
      for (
        let offset = 0;
        offset < textsToInsert.length;
        offset += DEFAULT_MONGO_INSERT_CHUNK_SIZE
      ) {
        const chunkDocs = toInsertDocs(
          textsToInsert.slice(offset, offset + DEFAULT_MONGO_INSERT_CHUNK_SIZE)
        );
        const inserted = await this.withUniqueConflict(() =>
          this.model.insertMany(chunkDocs, {
            ...txOpts,
            ordered: true
          })
        );
        insertedCount += inserted.length;
      }
      return insertedCount;
    }

    let insertedCount = 0;
    for (let offset = 0; offset < uniqueTexts.length; offset += DEFAULT_MONGO_INSERT_CHUNK_SIZE) {
      const chunkDocs = toInsertDocs(
        uniqueTexts.slice(offset, offset + DEFAULT_MONGO_INSERT_CHUNK_SIZE)
      );
      try {
        const inserted = await this.model.insertMany(chunkDocs, {
          ...txOpts,
          ordered: false
        });
        insertedCount += inserted.length;
      } catch (error) {
        if (!isPureDuplicateKeyBulkError(error)) {
          throw error;
        }
        insertedCount += extractBulkInsertedCount({
          error,
          attemptedCount: chunkDocs.length
        });
      }
    }

    return insertedCount;
  }

  async updateTextById({
    id,
    appId,
    data,
    tx
  }: {
    id: string;
    appId: string;
    data: UpdateChatInputGuideWriteInput;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateChatInputGuideWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    const appOid = this.tryOid(appId);
    if (idOid === null || appOid === null) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const res = await this.withUniqueConflict(() =>
      this.model.updateOne(
        {
          _id: idOid,
          appId: appOid
        },
        {
          $set: {
            text: parsed.text
          }
        },
        txOpts
      )
    );

    return {
      matchedCount: res.matchedCount ?? 0,
      modifiedCount: res.modifiedCount ?? 0
    };
  }

  async deleteByIds({
    appId,
    ids,
    tx
  }: {
    appId: string;
    ids: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const appOid = this.tryOid(appId);
    if (appOid === null || ids.length === 0) {
      return 0;
    }

    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return 0;
    }

    return this.deleteManyCount(
      {
        _id: buildEqOrInFilter(oids),
        appId: appOid
      },
      txOpts
    );
  }

  async deleteByAppId({ appId, tx }: { appId: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return 0;
    }

    return this.deleteManyCount({ appId: appOid }, txOpts);
  }
}
