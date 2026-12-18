import { sql, type Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateSystemPluginToolTagWriteSchema,
  SystemPluginToolTagReadSchema,
  UpdateSystemPluginToolTagNameWriteSchema,
  UpdateSystemPluginToolTagOrdersWriteSchema,
  UpsertSystemPluginToolTagsWriteSchema,
  type CreateSystemPluginToolTagWriteInput,
  type SystemPluginToolTagDTO,
  type SystemPluginToolTagRepository,
  type UpdateSystemPluginToolTagNameWriteInput,
  type UpdateSystemPluginToolTagOrdersWriteInput,
  type UpsertSystemPluginToolTagsWriteInput
} from '../repo.type';
import {
  SystemPluginToolTagTableName,
  type SystemPluginToolTagDatabase,
  type SystemPluginToolTagTable
} from './table';

type SystemPluginToolTagRow = Selectable<SystemPluginToolTagTable>;

const mapSystemPluginToolTagRow = (row: SystemPluginToolTagRow) => ({
  _id: row._id,
  tagId: row.tag_id,
  tagName: row.tag_name,
  tagOrder: row.tag_order,
  isSystem: row.is_system === null ? null : Boolean(row.is_system)
});

/** SystemPluginToolTag 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseSystemPluginToolTagRepository
  extends OceanBaseRepositoryBase<
    SystemPluginToolTagDatabase,
    typeof SystemPluginToolTagTableName,
    typeof SystemPluginToolTagReadSchema
  >
  implements SystemPluginToolTagRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: SystemPluginToolTagTableName,
      readSchema: SystemPluginToolTagReadSchema,
      runtime
    });
  }

  async listAll({ tx, useReadReplica }: DbReadOptions = {}): Promise<SystemPluginToolTagDTO[]> {
    const db = this.readDb({ tx, useReadReplica });
    const rows = await db
      .selectFrom(SystemPluginToolTagTableName)
      .select(['_id', 'tag_id', 'tag_name', 'tag_order', 'is_system'])
      .orderBy(sql`COALESCE(\`tag_order\`, 0)`, 'asc')
      .orderBy('_id', 'asc')
      .execute();

    const parsedRows = this.parseList(rows.map(mapSystemPluginToolTagRow));
    return parsedRows.sort((a, b) => {
      if (a.tagOrder !== b.tagOrder) {
        return a.tagOrder - b.tagOrder;
      }
      if (a._id === b._id) {
        return 0;
      }
      return a._id < b._id ? -1 : 1;
    });
  }

  async findMinTagOrder({ tx, useReadReplica }: DbReadOptions = {}): Promise<number | null> {
    const db = this.readDb({ tx, useReadReplica });
    const row = await db
      .selectFrom(SystemPluginToolTagTableName)
      .select(sql<number | string | null>`MIN(COALESCE(\`tag_order\`, 0))`.as('min_tag_order'))
      .executeTakeFirst();

    if (row?.min_tag_order === null || row?.min_tag_order === undefined) {
      return null;
    }
    const minValue = Number(row.min_tag_order);
    if (!Number.isFinite(minValue)) {
      return null;
    }
    return minValue === 0 ? 0 : minValue;
  }

  async create({
    data,
    tx
  }: {
    data: CreateSystemPluginToolTagWriteInput;
  } & DbWriteOptions): Promise<SystemPluginToolTagDTO> {
    const db = this.db(tx);
    const parsed = CreateSystemPluginToolTagWriteSchema.parse(data);
    const id = createEntityId();

    await this.withUniqueConflict(
      () =>
        db
          .insertInto(SystemPluginToolTagTableName)
          .values({
            _id: id,
            tag_id: parsed.tagId,
            tag_name: JSON.stringify(parsed.tagName),
            tag_order: parsed.tagOrder,
            is_system: parsed.isSystem ? 1 : 0
          })
          .executeTakeFirst(),
      {
        table: SystemPluginToolTagTableName,
        constraint: 'fg_spt_tag_id_uniq'
      }
    );

    return this.parseRow({
      _id: id,
      tagId: parsed.tagId,
      tagName: parsed.tagName,
      tagOrder: parsed.tagOrder,
      isSystem: parsed.isSystem
    });
  }

  async updateNameByTagId({
    tagId,
    data,
    tx
  }: {
    tagId: string;
    data: UpdateSystemPluginToolTagNameWriteInput;
  } & DbWriteOptions): Promise<{ matchedCount: number; modifiedCount: number }> {
    const db = this.db(tx);
    const parsed = UpdateSystemPluginToolTagNameWriteSchema.parse(data);
    if (tagId.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const result = await db
      .updateTable(SystemPluginToolTagTableName)
      .set({
        tag_name: JSON.stringify(parsed.tagName)
      })
      .where('tag_id', '=', tagId)
      .executeTakeFirst();

    return {
      matchedCount: Number(result?.numUpdatedRows ?? 0n),
      modifiedCount: Number(result?.numChangedRows ?? 0n)
    };
  }

  async updateOrders({
    data,
    tx
  }: {
    data: UpdateSystemPluginToolTagOrdersWriteInput;
  } & DbWriteOptions): Promise<void> {
    const db = this.db(tx);
    const parsed = UpdateSystemPluginToolTagOrdersWriteSchema.parse(data);
    if (parsed.tags.length === 0) {
      return;
    }

    // 保留同 tagId 最后一次排序值并顺序分片批量 CASE 更新，保持与逐条更新完全等价。
    const dedupedByTagId = new Map<string, number>();
    for (const tag of parsed.tags) {
      dedupedByTagId.set(tag.tagId, tag.tagOrder);
    }

    const entries = Array.from(dedupedByTagId.entries());
    for (const chunk of this.chunkBatch(entries)) {
      const whenClauses = chunk.map(([tagId, tagOrder]) => sql`WHEN ${tagId} THEN ${tagOrder}`);
      const tagIds = chunk.map(([tagId]) => tagId);
      await db
        .updateTable(SystemPluginToolTagTableName)
        .set({
          tag_order: sql<number>`CASE \`tag_id\` ${sql.join(whenClauses, sql` `)} END`
        })
        .where('tag_id', 'in', tagIds)
        .execute();
    }
  }

  async upsertMany({
    data,
    tx
  }: {
    data: UpsertSystemPluginToolTagsWriteInput;
  } & DbWriteOptions): Promise<void> {
    const db = this.db(tx);
    const parsed = UpsertSystemPluginToolTagsWriteSchema.parse(data);
    if (parsed.tags.length === 0) {
      return;
    }

    const dedupedByTagId = new Map<string, (typeof parsed.tags)[number]>();
    for (const tag of parsed.tags) {
      dedupedByTagId.set(tag.tagId, tag);
    }

    const items = Array.from(dedupedByTagId.values());
    for (const chunk of this.chunkBatch(items)) {
      await this.withUniqueConflict(
        () =>
          db
            .insertInto(SystemPluginToolTagTableName)
            .values(
              chunk.map((tag) => ({
                _id: createEntityId(),
                tag_id: tag.tagId,
                tag_name: JSON.stringify(tag.tagName),
                tag_order: tag.tagOrder,
                is_system: tag.isSystem ? 1 : 0
              }))
            )
            .onDuplicateKeyUpdate({
              tag_name: sql<string>`VALUES(\`tag_name\`)`,
              tag_order: sql<number>`VALUES(\`tag_order\`)`,
              is_system: sql<number>`VALUES(\`is_system\`)`
            })
            .execute(),
        {
          table: SystemPluginToolTagTableName,
          constraint: 'fg_spt_tag_id_uniq'
        }
      );
    }
  }

  async deleteByTagId({ tagId, tx }: { tagId: string } & DbWriteOptions): Promise<number> {
    const db = this.db(tx);
    if (tagId.length === 0) {
      return 0;
    }

    const result = await db
      .deleteFrom(SystemPluginToolTagTableName)
      .where('tag_id', '=', tagId)
      .executeTakeFirst();

    return Number(result?.numDeletedRows ?? 0n);
  }
}
