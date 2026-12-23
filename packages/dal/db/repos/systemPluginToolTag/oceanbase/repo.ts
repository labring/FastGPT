import { sql, type Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  OceanBaseRepositoryBase,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin,
  sqlOceanBaseVarbinaryEq,
  sqlOceanBaseVarbinaryIn
} from '../../../oceanbase/base';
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

type SystemPluginToolTagRow = Omit<Selectable<SystemPluginToolTagTable>, 'tag_id_key'>;

const TAG_LIST_BATCH_SIZE = 500;
const TAG_WRITE_CHUNK_SIZE = 200;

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
    // 按原始物理行主键 `_id` 游标分批扫描（与 Mongo findAllByIdCursor 对齐），解析后再按 (tagOrder, _id) 排序，
    // 避免历史 null/缺省 tagOrder 与 SQL 排序错位以及单条 SQL 无界拉取。
    const rows: SystemPluginToolTagRow[] = [];
    let cursor: string | undefined;
    for (;;) {
      const query = db
        .selectFrom(SystemPluginToolTagTableName)
        .select(['_id', 'tag_id', 'tag_name', 'tag_order', 'is_system'])
        .where('_id', '>', cursor ?? '')
        .orderBy('_id', 'asc')
        .limit(TAG_LIST_BATCH_SIZE);
      const batch = await query.execute();
      if (batch.length === 0) {
        break;
      }
      rows.push(...batch);
      if (batch.length < TAG_LIST_BATCH_SIZE) {
        break;
      }
      const lastId = batch[batch.length - 1]!._id;
      if (lastId === cursor) {
        break;
      }
      cursor = lastId;
    }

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
    // 与 Mongo findMinTagOrder 对齐：分别定位有限最小排序与缺省/null 排序行，
    // 非空最小排序用 `>= -Number.MAX_VALUE` 与 Mongo 对称并命中 `fg_spt_tag_order` 范围扫描，
    // 避免 `IS NOT NULL` 或 MIN(COALESCE(...)) 在 SeekDB 退化为 TABLE FULL SCAN；事务内顺序读取。
    const minRow = await db
      .selectFrom(SystemPluginToolTagTableName)
      .select('tag_order')
      .where('tag_order', '>=', -Number.MAX_VALUE)
      .orderBy('tag_order', 'asc')
      .limit(1)
      .executeTakeFirst();
    const nullRow = await db
      .selectFrom(SystemPluginToolTagTableName)
      .select('_id')
      .where('tag_order', 'is', null)
      .limit(1)
      .executeTakeFirst();

    const minValue = minRow?.tag_order;
    const minNumeric =
      typeof minValue === 'number' && Number.isFinite(minValue)
        ? minValue === 0
          ? 0
          : minValue
        : null;
    const hasDefaultZero = nullRow !== undefined;

    if (minNumeric === null && !hasDefaultZero) {
      return null;
    }
    if (minNumeric === null) {
      return 0;
    }
    return hasDefaultZero ? Math.min(minNumeric, 0) : minNumeric;
  }

  async create({
    data,
    tx
  }: {
    data: CreateSystemPluginToolTagWriteInput;
  } & DbWriteOptions): Promise<SystemPluginToolTagDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreateSystemPluginToolTagWriteSchema.parse(data);
    const id = createEntityId();

    await this.withUniqueConflict(
      () =>
        writeTx.executor
          .insertInto(SystemPluginToolTagTableName)
          .values({
            _id: id,
            tag_id: sqlOceanBaseUtf8Bin(parsed.tagId),
            tag_name: sqlOceanBaseJson(parsed.tagName),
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
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateSystemPluginToolTagNameWriteSchema.parse(data);
    if (tagId.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const result = await writeTx.executor
      .updateTable(SystemPluginToolTagTableName)
      .set({
        tag_name: sqlOceanBaseJson(parsed.tagName)
      })
      .where(sqlOceanBaseVarbinaryEq('tag_id_key', tagId))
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
    const writeTx = this.prepareWriteTx(tx);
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
    for (const chunk of this.chunkBatch(entries, TAG_WRITE_CHUNK_SIZE)) {
      const whenClauses = chunk.map(
        ([tagId, tagOrder]) =>
          sql`WHEN ${sqlOceanBaseVarbinaryEq('tag_id_key', tagId)} THEN ${tagOrder}`
      );
      await writeTx.executor
        .updateTable(SystemPluginToolTagTableName)
        .set({
          tag_order: sql<number>`CASE ${sql.join(whenClauses, sql` `)} END`
        })
        .where(
          sqlOceanBaseVarbinaryIn(
            'tag_id_key',
            chunk.map(([tagId]) => tagId)
          )
        )
        .execute();
    }
  }

  async upsertMany({
    data,
    tx
  }: {
    data: UpsertSystemPluginToolTagsWriteInput;
  } & DbWriteOptions): Promise<void> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpsertSystemPluginToolTagsWriteSchema.parse(data);
    if (parsed.tags.length === 0) {
      return;
    }

    const dedupedByTagId = new Map<string, (typeof parsed.tags)[number]>();
    for (const tag of parsed.tags) {
      dedupedByTagId.set(tag.tagId, tag);
    }

    const items = Array.from(dedupedByTagId.values());
    for (const chunk of this.chunkBatch(items, TAG_WRITE_CHUNK_SIZE)) {
      await this.withUniqueConflict(
        () =>
          writeTx.executor
            .insertInto(SystemPluginToolTagTableName)
            .values(
              chunk.map((tag) => ({
                _id: createEntityId(),
                tag_id: sqlOceanBaseUtf8Bin(tag.tagId),
                tag_name: sqlOceanBaseJson(tag.tagName),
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
    const writeTx = this.prepareWriteTx(tx);
    if (tagId.length === 0) {
      return 0;
    }

    const result = await writeTx.executor
      .deleteFrom(SystemPluginToolTagTableName)
      .where(sqlOceanBaseVarbinaryEq('tag_id_key', tagId))
      .executeTakeFirst();

    return Number(result?.numDeletedRows ?? 0n);
  }
}
