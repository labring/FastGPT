import type { FilterQuery } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import {
  ChatSubagentRunReadSchema,
  CreateChatSubagentRunWriteSchema,
  type ChatSubagentItemRepository,
  type ChatSubagentRunRead
} from '../repo.type';
import { chatSubagentItemMongoCollection, type ChatSubagentItemMongoDoc } from './schema';

const CHAT_SUBAGENT_RUN_PROJECTION = {
  _id: 1,
  teamId: 1,
  subSessionId: 1,
  targetAppId: 1,
  rootSourceType: 1,
  rootSourceId: 1,
  rootChatId: 1,
  rootChatItemDataId: 1,
  runSeq: 1,
  parentRunSeq: 1,
  status: 1,
  createdAt: 1,
  input: 1,
  steps: 1
} as const;

/** ChatSubagentItem 仓储的 MongoDB 策略实现（Phase 1A，1-run-1-doc）。 */
export class MongoChatSubagentItemRepository
  extends MongoRepositoryBase<ChatSubagentItemMongoDoc, typeof ChatSubagentRunReadSchema>
  implements ChatSubagentItemRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: chatSubagentItemMongoCollection,
      readSchema: ChatSubagentRunReadSchema,
      runtime
    });
  }

  async insertRun(params: Parameters<ChatSubagentItemRepository['insertRun']>[0]): Promise<void> {
    const txOpts = this.txOpts(params.tx);
    const parsed = CreateChatSubagentRunWriteSchema.parse(params.run);
    const doc = {
      ...parsed,
      _id: this.oid(createEntityId()),
      teamId: this.oid(parsed.teamId),
      subSessionId: this.oid(parsed.subSessionId),
      targetAppId: this.oid(parsed.targetAppId),
      rootSourceId: this.oid(parsed.rootSourceId),
      createdAt: parsed.createdAt ?? new Date()
    };
    // 显式开启 ignoreUndefined，防止 AIChatItemValueItemType 内可选 undefined 字段被序列化为 BSON null。
    await this.withUniqueConflict(() =>
      this.model.collection.insertOne(doc, { ...txOpts, ignoreUndefined: true })
    );
  }

  async findRunsBySubSession(
    params: Parameters<ChatSubagentItemRepository['findRunsBySubSession']>[0]
  ): Promise<ChatSubagentRunRead[]> {
    const { teamId, rootSourceType, rootSourceId, rootChatId, subSessionId, runSeq } = params;
    const readOpts = this.readOpts({ tx: params.tx, useReadReplica: params.useReadReplica });
    const [teamOid, rootSourceOid, subSessionOid] = [
      this.tryOid(teamId),
      this.tryOid(rootSourceId),
      this.tryOid(subSessionId)
    ];
    if (
      !teamOid ||
      !rootSourceOid ||
      !subSessionOid ||
      !rootChatId ||
      (runSeq !== undefined && (!Number.isInteger(runSeq) || runSeq < 1))
    ) {
      return [];
    }

    const filter: FilterQuery<ChatSubagentItemMongoDoc> = {
      subSessionId: subSessionOid,
      teamId: teamOid,
      rootSourceType,
      rootSourceId: rootSourceOid,
      rootChatId,
      ...(runSeq !== undefined ? { runSeq } : {})
    };
    if (runSeq !== undefined) {
      const doc = await this.model.findOne(filter, CHAT_SUBAGENT_RUN_PROJECTION, readOpts).lean();
      const parsed = this.parseNullable(doc);
      return parsed !== null ? [parsed] : [];
    }

    const docs = await this.model
      .find(filter, CHAT_SUBAGENT_RUN_PROJECTION, { ...readOpts, sort: { runSeq: 1 } })
      .lean();
    return this.parseList(docs);
  }

  async deleteBySource(
    params: Parameters<ChatSubagentItemRepository['deleteBySource']>[0]
  ): Promise<number> {
    const deleteOpts = this.txOpts(params.tx);
    const rootSourceOid = this.tryOid(params.sourceId);
    if (!rootSourceOid) return 0;

    if (params.limit !== undefined) {
      return this.deleteManyPage({
        filter: {
          rootSourceType: params.sourceType,
          rootSourceId: rootSourceOid,
          ...(params.chatIds ? { rootChatId: { $in: [...params.chatIds] } } : {})
        },
        limit: params.limit,
        txOpts: deleteOpts
      });
    }
    if (params.chatIds === undefined) {
      return this.deleteManyCount(
        { rootSourceType: params.sourceType, rootSourceId: rootSourceOid },
        deleteOpts
      );
    }

    return this.deleteManyByInChunks({
      values: Array.from(new Set(params.chatIds)),
      buildFilter: (chatIdFilter) => ({
        rootSourceType: params.sourceType,
        rootSourceId: rootSourceOid,
        rootChatId: chatIdFilter
      }),
      txOpts: deleteOpts
    });
  }

  async rebindChatId(
    params: Parameters<ChatSubagentItemRepository['rebindChatId']>[0]
  ): Promise<number> {
    const txOpts = this.txOpts(params.tx);
    const rootSourceOid = this.tryOid(params.sourceId);
    if (
      !rootSourceOid ||
      !params.oldChatId ||
      !params.newChatId ||
      params.oldChatId === params.newChatId
    ) {
      return 0;
    }

    const res = await this.model.updateMany(
      {
        rootSourceType: params.sourceType,
        rootSourceId: rootSourceOid,
        rootChatId: params.oldChatId
      },
      { $set: { rootChatId: params.newChatId } },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }
}
