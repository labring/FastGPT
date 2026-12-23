import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase
} from '../../../oceanbase/base';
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
import {
  ChatFavouriteAppTableName,
  ChatFavouriteAppTagTableName,
  type ChatFavouriteAppDatabase,
  type ChatFavouriteAppOceanBaseRow
} from './table';

const CHAT_FAVOURITE_APP_PARENT_SELECT_COLUMNS = [
  `${ChatFavouriteAppTableName}._id`,
  `${ChatFavouriteAppTableName}.team_id`,
  `${ChatFavouriteAppTableName}.app_id`,
  `${ChatFavouriteAppTableName}.order`
] as const;

const CHAT_FAVOURITE_APP_TAG_JOIN_SELECT_COLUMNS = [
  `${ChatFavouriteAppTagTableName}._id as tag_row_id`,
  `${ChatFavouriteAppTagTableName}.tag_id as tag_id`
] as const;

type ChatFavouriteAppJoinedRow = ChatFavouriteAppOceanBaseRow & {
  tag_row_id: string | null;
  tag_id: string | null;
};

const hashTagId = (tagId: string): string =>
  createHash('sha256').update(tagId, 'utf8').digest('hex');

/** ChatFavouriteApp 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseChatFavouriteAppRepository
  extends OceanBaseRepositoryBase<
    ChatFavouriteAppDatabase,
    typeof ChatFavouriteAppTableName,
    typeof ChatFavouriteAppReadSchema
  >
  implements ChatFavouriteAppRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ChatFavouriteAppTableName,
      readSchema: ChatFavouriteAppReadSchema,
      runtime
    });
  }

  private mapDomainRow(row: ChatFavouriteAppOceanBaseRow, favouriteTags: readonly string[]) {
    return {
      _id: row._id,
      teamId: row.team_id,
      appId: row.app_id,
      favouriteTags,
      order: row.order
    };
  }

  private collectJoinedRows(
    joinedRows: readonly ChatFavouriteAppJoinedRow[]
  ): Array<ReturnType<OceanBaseChatFavouriteAppRepository['mapDomainRow']>> {
    const grouped: Array<{ parent: ChatFavouriteAppOceanBaseRow; tags: string[] }> = [];
    const byId = new Map<string, { parent: ChatFavouriteAppOceanBaseRow; tags: string[] }>();

    for (const row of joinedRows) {
      let entry = byId.get(row._id);
      if (entry === undefined) {
        entry = { parent: row, tags: [] };
        byId.set(row._id, entry);
        grouped.push(entry);
      }
      if (row.tag_row_id !== null && row.tag_id !== null) {
        entry.tags.push(row.tag_id);
      }
    }

    return grouped.map(({ parent, tags }) => this.mapDomainRow(parent, tags));
  }

  private async deleteFavouriteAppsInBatches({
    executor,
    selectBatchIds
  }: {
    executor: Kysely<ChatFavouriteAppDatabase>;
    selectBatchIds: (batchSize: number) => Promise<string[]>;
  }): Promise<number> {
    let deleted = 0;
    const batchSize = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;

    while (true) {
      const favIds = await selectBatchIds(batchSize);
      if (favIds.length === 0) {
        break;
      }
      await executor
        .deleteFrom(ChatFavouriteAppTagTableName)
        .where('favourite_app_id', 'in', favIds)
        .execute();
      const res = await executor
        .deleteFrom(ChatFavouriteAppTableName)
        .where('_id', 'in', favIds)
        .executeTakeFirst();
      deleted += Number(res.numDeletedRows ?? 0n);
      if (favIds.length < batchSize) {
        break;
      }
    }

    return deleted;
  }

  async listByTeam({
    teamId,
    tag,
    tx,
    useReadReplica
  }: { teamId: string; tag?: string } & DbReadOptions): Promise<ChatFavouriteAppDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    let query = executor
      .selectFrom(ChatFavouriteAppTableName)
      .leftJoin(
        ChatFavouriteAppTagTableName,
        `${ChatFavouriteAppTagTableName}.favourite_app_id`,
        `${ChatFavouriteAppTableName}._id`
      )
      .select([
        ...CHAT_FAVOURITE_APP_PARENT_SELECT_COLUMNS,
        ...CHAT_FAVOURITE_APP_TAG_JOIN_SELECT_COLUMNS
      ])
      .where(`${ChatFavouriteAppTableName}.team_id`, '=', normalizedTeamId);

    if (tag !== undefined && tag.length > 0) {
      const tagHash = hashTagId(tag);
      query = query.where((eb) =>
        eb.exists(
          eb
            .selectFrom(ChatFavouriteAppTagTableName)
            .select('_id')
            .whereRef(
              `${ChatFavouriteAppTagTableName}.favourite_app_id`,
              '=',
              `${ChatFavouriteAppTableName}._id`
            )
            .where(`${ChatFavouriteAppTagTableName}.tag_id_hash`, '=', tagHash)
            .where(`${ChatFavouriteAppTagTableName}.tag_id`, '=', tag)
        )
      );
    }

    const joinedRows = await query
      .orderBy(`${ChatFavouriteAppTableName}._id`, 'asc')
      .orderBy(`${ChatFavouriteAppTagTableName}.seq`, 'asc')
      .orderBy(`${ChatFavouriteAppTagTableName}._id`, 'asc')
      .execute();
    if (joinedRows.length === 0) {
      return [];
    }

    return this.parseList(this.collectJoinedRows(joinedRows)).sort((a, b) => {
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(ChatFavouriteAppTableName)
      .select(['_id', 'app_id'])
      .where('team_id', '=', normalizedTeamId)
      .execute();

    return this.parseList(
      rows.map((row) => ({ _id: row._id, appId: row.app_id })),
      ChatFavouriteAppIdReadSchema
    ).map((row) => row.appId);
  }

  async upsertManyByTeamAndApp({
    teamId,
    items,
    tx
  }: {
    teamId: string;
    items: readonly UpsertChatFavouriteAppItemWriteInput[];
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const parsedItems = items.map((item) => UpsertChatFavouriteAppItemWriteSchema.parse(item));
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || parsedItems.length === 0) {
      return 0;
    }

    const dedupedByAppId = new Map<string, (typeof parsedItems)[number]>();
    for (const item of parsedItems) {
      dedupedByAppId.set(item.appId, item);
    }

    return writeTx.run(async (exec) => {
      let upsertedOrModified = 0;

      for (const chunk of this.chunkBatch(Array.from(dedupedByAppId.values()))) {
        const chunkAppIds = chunk.map((item) => item.appId);
        const existingRows = await exec
          .selectFrom(ChatFavouriteAppTableName)
          .select(['app_id', 'order'])
          .where('team_id', '=', normalizedTeamId)
          .where('app_id', 'in', chunkAppIds)
          .forUpdate()
          .execute();

        const existingOrderByAppId = new Map<string, number | null>();
        for (const row of existingRows) {
          existingOrderByAppId.set(row.app_id, row.order);
        }

        let chunkCount = 0;
        for (const item of chunk) {
          if (!existingOrderByAppId.has(item.appId)) {
            chunkCount += 1;
          } else if (existingOrderByAppId.get(item.appId) !== item.order) {
            chunkCount += 1;
          }
        }

        await this.withUniqueConflict(() =>
          exec
            .insertInto(ChatFavouriteAppTableName)
            .values(
              chunk.map((item) => ({
                _id: createEntityId(),
                team_id: normalizedTeamId,
                app_id: item.appId,
                order: item.order
              }))
            )
            .onDuplicateKeyUpdate({
              order: sql`VALUES(\`order\`)`
            })
            .execute()
        );

        upsertedOrModified += chunkCount;
      }

      return upsertedOrModified;
    });
  }

  async reorderByIdsInTeam({
    teamId,
    items,
    tx
  }: {
    teamId: string;
    items: readonly ReorderChatFavouriteAppItemWriteInput[];
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const parsedItems = items.map((item) => ReorderChatFavouriteAppItemWriteSchema.parse(item));
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || parsedItems.length === 0) {
      return 0;
    }

    return writeTx.run(async (exec) => {
      let modified = 0;
      for (const item of parsedItems) {
        const res = await exec
          .updateTable(ChatFavouriteAppTableName)
          .set({ order: item.order })
          .where('team_id', '=', normalizedTeamId)
          .where('_id', '=', item.id)
          .executeTakeFirst();
        modified += Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
      }
      return modified;
    });
  }

  async updateTagsByIdsInTeam({
    teamId,
    items,
    tx
  }: {
    teamId: string;
    items: readonly UpdateChatFavouriteAppTagsItemWriteInput[];
  } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const parsedItems = items.map((item) => UpdateChatFavouriteAppTagsItemWriteSchema.parse(item));
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || parsedItems.length === 0) {
      return 0;
    }

    return writeTx.run(async (exec, activeTx) => {
      let modified = 0;

      for (const item of parsedItems) {
        const parent = await exec
          .selectFrom(ChatFavouriteAppTableName)
          .select('_id')
          .where('team_id', '=', normalizedTeamId)
          .where('_id', '=', item.id)
          .limit(1)
          .forUpdate()
          .executeTakeFirst();
        if (parent === undefined) {
          continue;
        }

        const existingTags = await exec
          .selectFrom(ChatFavouriteAppTagTableName)
          .select('tag_id')
          .where('favourite_app_id', '=', item.id)
          .orderBy('seq', 'asc')
          .orderBy('_id', 'asc')
          .execute();

        const tagsChanged =
          existingTags.length !== item.tags.length ||
          existingTags.some((row, index) => row.tag_id !== item.tags[index]);

        if (!tagsChanged) {
          continue;
        }

        await exec
          .deleteFrom(ChatFavouriteAppTagTableName)
          .where('favourite_app_id', '=', item.id)
          .execute();

        if (item.tags.length > 0) {
          await this.insertChunked({
            table: ChatFavouriteAppTagTableName,
            rows: item.tags.map((tagId, seq) => ({
              _id: createEntityId(),
              favourite_app_id: item.id,
              tag_id: tagId,
              seq
            })),
            tx: activeTx
          });
        }

        modified += 1;
      }

      return modified;
    });
  }

  async removeTagsFromTeam({
    teamId,
    tagIds,
    tx
  }: { teamId: string; tagIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueTagIds = dedupeNonEmptyStrings(tagIds);
    if (normalizedTeamId === null || uniqueTagIds.length === 0) {
      return 0;
    }

    return writeTx.run(async (exec) => {
      // 1:1 对齐 MongoDB 按分片调用 updateMany 的 modifiedCount 累加语义
      let modified = 0;

      for (const tagChunk of this.chunkBatch(uniqueTagIds)) {
        const tagHashes = tagChunk.map(hashTagId);
        const matchedParents = await exec
          .selectFrom(ChatFavouriteAppTableName)
          .select('_id')
          .where('team_id', '=', normalizedTeamId)
          .where((eb) =>
            eb.exists(
              eb
                .selectFrom(ChatFavouriteAppTagTableName)
                .select('_id')
                .whereRef(
                  `${ChatFavouriteAppTagTableName}.favourite_app_id`,
                  '=',
                  `${ChatFavouriteAppTableName}._id`
                )
                .where(`${ChatFavouriteAppTagTableName}.tag_id_hash`, 'in', tagHashes)
                .where(`${ChatFavouriteAppTagTableName}.tag_id`, 'in', tagChunk)
            )
          )
          .forUpdate()
          .execute();

        if (matchedParents.length === 0) {
          continue;
        }

        const parentIds = matchedParents.map((row) => row._id);
        for (const parentChunk of this.chunkBatch(parentIds)) {
          await exec
            .deleteFrom(ChatFavouriteAppTagTableName)
            .where('favourite_app_id', 'in', parentChunk)
            .where('tag_id_hash', 'in', tagHashes)
            .where('tag_id', 'in', tagChunk)
            .execute();
        }
        modified += parentIds.length;
      }

      return modified;
    });
  }

  async deleteByIdInTeam({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return 0;
    }

    return writeTx.run(async (exec) => {
      const existing = await exec
        .selectFrom(ChatFavouriteAppTableName)
        .select('_id')
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return 0;
      }

      await exec
        .deleteFrom(ChatFavouriteAppTagTableName)
        .where('favourite_app_id', '=', normalizedId)
        .execute();
      const res = await exec
        .deleteFrom(ChatFavouriteAppTableName)
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    });
  }

  async deleteByTeamAndApps({
    teamId,
    appIds,
    tx
  }: { teamId: string; appIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return 0;
    }

    return writeTx.run(async (exec) => {
      let deleted = 0;
      for (const appChunk of this.chunkBatch(validAppIds)) {
        deleted += await this.deleteFavouriteAppsInBatches({
          executor: exec,
          selectBatchIds: async (batchSize) => {
            const rows = await exec
              .selectFrom(ChatFavouriteAppTableName)
              .select('_id')
              .where('team_id', '=', normalizedTeamId)
              .where('app_id', 'in', appChunk)
              .limit(batchSize)
              .forUpdate()
              .execute();
            return rows.map((row) => row._id);
          }
        });
      }
      return deleted;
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return { favouriteCount: 0, favouriteTagCount: 0 };
    }

    let favouriteCount = 0;
    let favouriteTagCount = 0;
    for (const chunk of this.chunkBatch(validAppIds)) {
      // 单条 SQL 内的父行与相关子查询共享同一语句快照；子表按父 _id 走 fg_cfat_fav_seq 范围查找，避免聚合外连接全扫子表。
      const row = await executor
        .selectFrom((eb) =>
          eb
            .selectFrom(ChatFavouriteAppTableName)
            .select([
              `${ChatFavouriteAppTableName}._id`,
              (subEb) =>
                subEb
                  .selectFrom(ChatFavouriteAppTagTableName)
                  .select((countEb) => countEb.fn.countAll<string>().as('count'))
                  .whereRef(
                    `${ChatFavouriteAppTagTableName}.favourite_app_id`,
                    '=',
                    `${ChatFavouriteAppTableName}._id`
                  )
                  .as('tag_count')
            ])
            .where(`${ChatFavouriteAppTableName}.team_id`, '=', normalizedTeamId)
            .where(`${ChatFavouriteAppTableName}.app_id`, 'in', chunk)
            .as('parent_counts')
        )
        .select((eb) => [
          eb.fn.countAll<string>().as('favourite_count'),
          eb.fn.sum<string>('tag_count').as('favourite_tag_count')
        ])
        .executeTakeFirstOrThrow();
      favouriteCount += Number(row.favourite_count);
      favouriteTagCount += Number(row.favourite_tag_count ?? 0);
    }
    return this.parseRow(
      { favouriteCount, favouriteTagCount },
      ChatFavouriteAppDeleteImpactReadSchema
    );
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    return writeTx.run((exec) =>
      this.deleteFavouriteAppsInBatches({
        executor: exec,
        selectBatchIds: async (batchSize) => {
          const rows = await exec
            .selectFrom(ChatFavouriteAppTableName)
            .select('_id')
            .where('team_id', '=', normalizedTeamId)
            .limit(batchSize)
            .forUpdate()
            .execute();
          return rows.map((row) => row._id);
        }
      })
    );
  }
}
