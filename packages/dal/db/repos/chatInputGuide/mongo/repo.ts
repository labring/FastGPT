import type { FilterQuery, Types } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { DbTransactionConflictError, DbUniqueConflictError } from '../../../errors';
import {
  buildEqOrInFilter,
  isPureMongoDuplicateKeyBulkError,
  MongoRepositoryBase
} from '../../../mongo/base';
import { getMongoBulkWriteErrors } from '../../../mongo/errors';
import { clampQueryLimit } from '../../../parse';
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

const extractBulkInsertedCount = ({
  error,
  attemptedCount
}: {
  error: unknown;
  attemptedCount: number;
}): number => {
  if (typeof error !== 'object' || error === null) {
    return 0;
  }
  if (
    'insertedCount' in error &&
    typeof error.insertedCount === 'number' &&
    Number.isInteger(error.insertedCount) &&
    error.insertedCount >= 0
  ) {
    return error.insertedCount;
  }
  if (
    'result' in error &&
    typeof error.result === 'object' &&
    error.result !== null &&
    'insertedCount' in error.result &&
    typeof error.result.insertedCount === 'number' &&
    Number.isInteger(error.result.insertedCount) &&
    error.result.insertedCount >= 0
  ) {
    return error.result.insertedCount;
  }
  if ('insertedDocs' in error && Array.isArray(error.insertedDocs)) {
    return error.insertedDocs.length;
  }
  const writeErrors = getMongoBulkWriteErrors(error);
  return writeErrors !== undefined ? Math.max(0, attemptedCount - writeErrors.length) : 0;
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

    return this.findOffsetPage({
      filter: buildAppSearchFilter({ appOid, searchKey }),
      projection: CHAT_INPUT_GUIDE_PROJECTION,
      sort: { _id: -1 },
      offset,
      limit,
      defaultLimit: DEFAULT_CHAT_INPUT_GUIDE_PAGE_LIMIT,
      maxLimit: MAX_CHAT_INPUT_GUIDE_PAGE_LIMIT,
      tx,
      readOpts
    });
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
      for (const chunkTexts of this.chunkBatch(uniqueTexts)) {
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
      for (const chunkTexts of this.chunkBatch(textsToInsert)) {
        const chunkDocs = toInsertDocs(chunkTexts);
        try {
          const inserted = await this.model.insertMany(chunkDocs, {
            ...txOpts,
            ordered: true
          });
          insertedCount += inserted.length;
        } catch (error) {
          // 并发事务在快照后插入同 `(appId, text)` 导致服务端中止事务，按集合声明的唯一索引名精确识别后转抛可重试的 DbTransactionConflictError。
          if (this.isPureBulkUniqueConflictOnFields({ error, fields: ['appId', 'text'] })) {
            throw new DbTransactionConflictError(
              error,
              'ChatInputGuide concurrent duplicate insert conflict inside transaction'
            );
          }
          if (isPureMongoDuplicateKeyBulkError(error)) {
            throw new DbUniqueConflictError({ table: this.tableName, cause: error });
          }
          throw error;
        }
      }
      return insertedCount;
    }

    let insertedCount = 0;
    for (const chunkTexts of this.chunkBatch(uniqueTexts)) {
      const chunkDocs = toInsertDocs(chunkTexts);
      try {
        const inserted = await this.model.insertMany(chunkDocs, {
          ...txOpts,
          ordered: false,
          throwOnValidationError: true
        });
        insertedCount += inserted.length;
      } catch (error) {
        if (!isPureMongoDuplicateKeyBulkError(error)) {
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

    return this.deleteManyByInChunks({
      values: oids,
      txOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        appId: appOid
      })
    });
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
