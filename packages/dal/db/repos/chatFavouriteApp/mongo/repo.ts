import type { AnyBulkWriteOperation, FilterQuery } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  ChatFavouriteAppDeleteImpactReadSchema,
  ChatFavouriteAppIdReadSchema,
  ChatFavouriteAppReadSchema,
  ReorderChatFavouriteAppItemWriteSchema,
  UpdateChatFavouriteAppTagsItemWriteSchema,
  UpsertChatFavouriteAppItemWriteSchema,
  type ChatFavouriteAppDTO,
  type ChatFavouriteAppDeleteImpactDTO,
  type ChatFavouriteAppRepository,
  type ReorderChatFavouriteAppItemWriteInput,
  type UpdateChatFavouriteAppTagsItemWriteInput,
  type UpsertChatFavouriteAppItemWriteInput
} from '../repo.type';
import { chatFavouriteAppMongoCollection, type ChatFavouriteAppMongoDoc } from './schema';

const CHAT_FAVOURITE_APP_PROJECTION = {
  _id: 1,
  teamId: 1,
  appId: 1,
  favouriteTags: 1,
  order: 1
} as const;

const CHAT_FAVOURITE_APP_ID_PROJECTION = {
  _id: 1,
  appId: 1
} as const;

/** ChatFavouriteApp 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoChatFavouriteAppRepository
  extends MongoRepositoryBase<ChatFavouriteAppMongoDoc, typeof ChatFavouriteAppReadSchema>
  implements ChatFavouriteAppRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: chatFavouriteAppMongoCollection,
      readSchema: ChatFavouriteAppReadSchema,
      runtime
    });
  }

  async listByTeam({
    teamId,
    tag,
    tx,
    useReadReplica
  }: { teamId: string; tag?: string } & DbReadOptions): Promise<ChatFavouriteAppDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const filter: FilterQuery<ChatFavouriteAppMongoDoc> = {
      teamId: teamOid,
      ...(tag !== undefined && tag.length > 0 ? { favouriteTags: tag } : {})
    };
    const docs = await this.model.find(filter, CHAT_FAVOURITE_APP_PROJECTION, readOpts).lean();
    // 历史 upsert 可能遗漏 order 或写入 null，必须在 ReadSchema 归约之后再按 order + _id 排序，避免 BSON null < number 导致排序反转
    return this.parseList(docs).sort((a, b) => {
      if (a.order !== b.order) {
        return a.order - b.order;
      }
      if (a._id === b._id) {
        return 0;
      }
      return a._id < b._id ? -1 : 1;
    });
  }

  async listAppIdsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model
      .find({ teamId: teamOid }, CHAT_FAVOURITE_APP_ID_PROJECTION, readOpts)
      .lean();
    return this.parseList(docs, ChatFavouriteAppIdReadSchema).map((row) => row.appId);
  }

  async upsertManyByTeamAndApp({
    teamId,
    items,
    tx
  }: {
    teamId: string;
    items: readonly UpsertChatFavouriteAppItemWriteInput[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsedItems = items.map((item) => UpsertChatFavouriteAppItemWriteSchema.parse(item));
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || parsedItems.length === 0) {
      return 0;
    }

    const dedupedByAppId = new Map<string, (typeof parsedItems)[number]>();
    for (const item of parsedItems) {
      dedupedByAppId.set(item.appId, item);
    }

    let upsertedOrModified = 0;
    for (const chunk of this.chunkBatch(Array.from(dedupedByAppId.values()))) {
      const operations: AnyBulkWriteOperation<ChatFavouriteAppMongoDoc>[] = chunk.map((item) => ({
        updateOne: {
          filter: {
            teamId: teamOid,
            appId: this.oid(item.appId)
          },
          update: {
            $set: {
              order: item.order
            },
            $setOnInsert: {
              _id: this.oid(createEntityId()),
              favouriteTags: []
            }
          },
          upsert: true
        }
      }));
      const res = await this.withUniqueConflict(() =>
        this.model.bulkWrite(operations, { ...txOpts, ordered: true })
      );
      upsertedOrModified += (res.upsertedCount ?? 0) + (res.modifiedCount ?? 0);
    }
    return upsertedOrModified;
  }

  async reorderByIdsInTeam({
    teamId,
    items,
    tx
  }: {
    teamId: string;
    items: readonly ReorderChatFavouriteAppItemWriteInput[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsedItems = items.map((item) => ReorderChatFavouriteAppItemWriteSchema.parse(item));
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || parsedItems.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(parsedItems)) {
      const operations: AnyBulkWriteOperation<ChatFavouriteAppMongoDoc>[] = chunk.map((item) => ({
        updateOne: {
          filter: {
            teamId: teamOid,
            _id: this.oid(item.id)
          },
          update: {
            $set: {
              order: item.order
            }
          }
        }
      }));
      const res = await this.model.bulkWrite(operations, { ...txOpts, ordered: true });
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }

  async updateTagsByIdsInTeam({
    teamId,
    items,
    tx
  }: {
    teamId: string;
    items: readonly UpdateChatFavouriteAppTagsItemWriteInput[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsedItems = items.map((item) => UpdateChatFavouriteAppTagsItemWriteSchema.parse(item));
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || parsedItems.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(parsedItems)) {
      const operations: AnyBulkWriteOperation<ChatFavouriteAppMongoDoc>[] = chunk.map((item) => ({
        updateOne: {
          filter: {
            teamId: teamOid,
            _id: this.oid(item.id)
          },
          update: {
            $set: {
              favouriteTags: item.tags
            }
          }
        }
      }));
      const res = await this.model.bulkWrite(operations, { ...txOpts, ordered: true });
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }

  async removeTagsFromTeam({
    teamId,
    tagIds,
    tx
  }: { teamId: string; tagIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const uniqueTagIds = dedupeNonEmptyStrings(tagIds);
    if (teamOid === null || uniqueTagIds.length === 0) {
      return 0;
    }

    // 历史脏行 favouriteTags 可能缺失或为 null；用 $type: 'array' 过滤避免 Mongo $pull 报错 16837。
    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueTagIds)) {
      const res = await this.model.updateMany(
        {
          teamId: teamOid,
          $and: [{ favouriteTags: { $type: 'array' } }, { favouriteTags: buildEqOrInFilter(chunk) }]
        },
        {
          $pull: {
            favouriteTags: { $in: chunk }
          }
        },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }

  async deleteByIdInTeam({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return 0;
    }

    return this.deleteOneCount({ _id: idOid, teamId: teamOid }, txOpts);
  }

  async deleteByTeamAndApps({
    teamId,
    appIds,
    tx
  }: { teamId: string; appIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const appOids = this.validUniqueOids(appIds);
    if (teamOid === null || appOids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: appOids,
      buildFilter: (appFilter) => ({
        teamId: teamOid,
        appId: appFilter
      }),
      txOpts
    });
  }

  async countByTeamAndApps({
    teamId,
    appIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appIds: readonly string[];
  } & DbReadOptions): Promise<ChatFavouriteAppDeleteImpactDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOids = this.validUniqueOids(appIds);
    if (teamOid === null || appOids.length === 0) {
      return { favouriteCount: 0, favouriteTagCount: 0 };
    }

    let favouriteCount = 0;
    let favouriteTagCount = 0;
    for (const chunk of this.chunkBatch(appOids)) {
      const rows = await this.model.aggregate<{
        favouriteCount?: unknown;
        favouriteTagCount?: unknown;
      }>(
        [
          {
            $match: {
              teamId: teamOid,
              appId: buildEqOrInFilter(chunk)
            }
          },
          {
            $group: {
              _id: null,
              favouriteCount: { $sum: 1 },
              favouriteTagCount: {
                $sum: {
                  $cond: [{ $isArray: '$favouriteTags' }, { $size: '$favouriteTags' }, 0]
                }
              }
            }
          },
          { $project: { _id: 0, favouriteCount: 1, favouriteTagCount: 1 } }
        ],
        readOpts
      );
      favouriteCount += Number(rows[0]?.favouriteCount ?? 0);
      favouriteTagCount += Number(rows[0]?.favouriteTagCount ?? 0);
    }
    return this.parseRow(
      { favouriteCount, favouriteTagCount },
      ChatFavouriteAppDeleteImpactReadSchema
    );
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }
}
