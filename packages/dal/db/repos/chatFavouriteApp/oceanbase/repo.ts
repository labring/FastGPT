import { sql, type Kysely } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '../../../errors';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase
} from '../../../oceanbase/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import { getConfiguredDbRuntime, type DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  ChatFavouriteAppIdReadSchema,
  ChatFavouriteAppReadSchema,
  ReorderChatFavouriteAppItemWriteSchema,
  UpdateChatFavouriteAppTagsItemWriteSchema,
  UpsertChatFavouriteAppItemWriteSchema,
  type ChatFavouriteAppDTO,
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

  private async runWithTx<T>(
    tx: DbSession | undefined,
    boundExecutor: Kysely<ChatFavouriteAppDatabase>,
    fn: (executor: Kysely<ChatFavouriteAppDatabase>, activeTx: DbSession) => Promise<T>
  ): Promise<T> {
    if (tx !== undefined) {
      return fn(boundExecutor, tx);
    }
    this.assertRuntimeOpen(`execute OceanBase transaction on "${this.tableName}"`);
    if (getConfiguredDbRuntime('oceanbase') !== this.runtime) {
      throw new DbConfigurationError(
        `Cannot open implicit OceanBase transaction for "${this.tableName}" when repository is bound to a non-active DbRuntime`
      );
    }
    return runInTransaction((activeTx) => fn(this.db(activeTx), activeTx), {
      dialect: 'oceanbase',
      datasource: this.datasource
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

  private async fetchTagsByFavouriteAppIds(
    executor: Kysely<ChatFavouriteAppDatabase>,
    favIds: readonly string[]
  ): Promise<Map<string, string[]>> {
    const tagMap = new Map<string, string[]>();
    if (favIds.length === 0) {
      return tagMap;
    }

    for (const chunk of this.chunkBatch(favIds)) {
      const tagRows = await executor
        .selectFrom(ChatFavouriteAppTagTableName)
        .select(['favourite_app_id', 'tag_id'])
        .where('favourite_app_id', 'in', chunk)
        .orderBy('favourite_app_id', 'asc')
        .orderBy('seq', 'asc')
        .orderBy('_id', 'asc')
        .execute();

      for (const tagRow of tagRows) {
        const list = tagMap.get(tagRow.favourite_app_id);
        if (list === undefined) {
          tagMap.set(tagRow.favourite_app_id, [tagRow.tag_id]);
        } else {
          list.push(tagRow.tag_id);
        }
      }
    }

    return tagMap;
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
      .selectAll()
      .where('team_id', '=', normalizedTeamId);

    if (tag !== undefined && tag.length > 0) {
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
            .where(`${ChatFavouriteAppTagTableName}.tag_id`, '=', tag)
        )
      );
    }

    const rows = await query.execute();
    if (rows.length === 0) {
      return [];
    }

    const tagMap = await this.fetchTagsByFavouriteAppIds(
      executor,
      rows.map((row) => row._id)
    );
    return this.parseList(
      rows.map((row) => this.mapDomainRow(row, tagMap.get(row._id) ?? []))
    ).sort((a, b) => {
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
    const executor = this.db(tx);
    const parsedItems = items.map((item) => UpsertChatFavouriteAppItemWriteSchema.parse(item));
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || parsedItems.length === 0) {
      return 0;
    }

    const dedupedByAppId = new Map<string, (typeof parsedItems)[number]>();
    for (const item of parsedItems) {
      dedupedByAppId.set(item.appId, item);
    }

    return this.runWithTx(tx, executor, async (exec) => {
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
    const executor = this.db(tx);
    const parsedItems = items.map((item) => ReorderChatFavouriteAppItemWriteSchema.parse(item));
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || parsedItems.length === 0) {
      return 0;
    }

    return this.runWithTx(tx, executor, async (exec) => {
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
    const executor = this.db(tx);
    const parsedItems = items.map((item) => UpdateChatFavouriteAppTagsItemWriteSchema.parse(item));
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || parsedItems.length === 0) {
      return 0;
    }

    return this.runWithTx(tx, executor, async (exec, activeTx) => {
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
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueTagIds = dedupeNonEmptyStrings(tagIds);
    if (normalizedTeamId === null || uniqueTagIds.length === 0) {
      return 0;
    }

    return this.runWithTx(tx, executor, async (exec) => {
      const modifiedParentIds = new Set<string>();

      for (const tagChunk of this.chunkBatch(uniqueTagIds)) {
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
            .where('tag_id', 'in', tagChunk)
            .execute();
        }
        for (const parentId of parentIds) {
          modifiedParentIds.add(parentId);
        }
      }

      return modifiedParentIds.size;
    });
  }

  async deleteByIdInTeam({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return 0;
    }

    return this.runWithTx(tx, executor, async (exec) => {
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
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return 0;
    }

    return this.runWithTx(tx, executor, async (exec) => {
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

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    return this.runWithTx(tx, executor, (exec) =>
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
