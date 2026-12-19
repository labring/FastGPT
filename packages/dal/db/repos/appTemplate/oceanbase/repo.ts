import { sql, type Selectable, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase, parseOceanBaseJsonColumn } from '../../../oceanbase/base';
import { clampQueryLimit } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AppTemplateIdReadSchema,
  AppTemplateMetaReadSchema,
  AppTemplateReadSchema,
  CreateAppTemplateWriteSchema,
  MAX_APP_TEMPLATE_LIST_LIMIT,
  UpdateAppTemplateOrdersWriteSchema,
  UpdateQuickAppTemplatesWriteSchema,
  UpsertAppTemplateWriteSchema,
  type AppTemplateMetaRecord,
  type AppTemplateRecord,
  type AppTemplateRepository,
  type AppTemplateUnsettableField,
  type CreateAppTemplateInput,
  type UpdateAppTemplateOrdersInput,
  type UpdateQuickAppTemplatesInput,
  type UpsertAppTemplateInput
} from '../repo.type';
import {
  AppTemplateTableName,
  AppTemplateTagTableName,
  type AppTemplateDatabase,
  type AppTemplateOceanBaseRow
} from './table';

const APP_TEMPLATE_FULL_COLUMNS = [
  '_id',
  'template_id',
  'name',
  'intro',
  'avatar',
  'author',
  'has_tags',
  'type',
  'is_active',
  'is_promoted',
  'promote_tags',
  'hide_tags',
  'recommend_text',
  'experience_url',
  'user_guide',
  'is_quick_template',
  'sort_order',
  'workflow'
] as const;

const APP_TEMPLATE_TAG_DELETE_BATCH_SIZE = 500;
const DEFAULT_APP_TEMPLATE_ORDER = -1;
const EMPTY_JSON_ARRAY = '[]';

// utf8mb4_bin 仍遵循 PAD SPACE 忽略尾随空格，配合索引列等值筛选后叠加字节级精确比较。
const exactBinaryEquals = (column: 'template_id' | 'tag', value: string) =>
  sql<SqlBool>`CAST(${sql.ref(column)} AS BINARY) = CAST(${value} AS BINARY)`;

const toNullableBoolean = (value: number | boolean | null): boolean | null =>
  value === null ? null : Boolean(value);

const buildUnsetColumnPatch = (
  unsetFields?: readonly AppTemplateUnsettableField[]
): {
  columns: Partial<{
    name: null;
    intro: null;
    avatar: null;
    author: null;
    has_tags: number;
    type: null;
    user_guide: null;
    workflow: null;
  }>;
  unsetTags: boolean;
} => {
  const columns: Partial<{
    name: null;
    intro: null;
    avatar: null;
    author: null;
    has_tags: number;
    type: null;
    user_guide: null;
    workflow: null;
  }> = {};
  let unsetTags = false;

  for (const field of unsetFields ?? []) {
    if (field === 'tags') {
      columns.has_tags = 0;
      unsetTags = true;
    } else if (field === 'userGuide') {
      columns.user_guide = null;
    } else {
      columns[field] = null;
    }
  }

  return { columns, unsetTags };
};

/** AppTemplate 仓储的 OceanBase（Kysely + mysql2）策略实现（含 `app_template_tags` 关系子表）。 */
export class OceanBaseAppTemplateRepository
  extends OceanBaseRepositoryBase<
    AppTemplateDatabase,
    typeof AppTemplateTableName,
    typeof AppTemplateReadSchema
  >
  implements AppTemplateRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AppTemplateTableName,
      readSchema: AppTemplateReadSchema,
      runtime
    });
  }

  private mapRow(
    row: Selectable<AppTemplateOceanBaseRow>,
    tagsByRowId: ReadonlyMap<string, string[]>
  ) {
    return {
      _id: row._id,
      templateId: row.template_id,
      name: row.name,
      intro: row.intro,
      avatar: row.avatar,
      author: row.author,
      tags: Boolean(row.has_tags) ? (tagsByRowId.get(row._id) ?? []) : undefined,
      type: row.type,
      isActive: toNullableBoolean(row.is_active),
      isPromoted: toNullableBoolean(row.is_promoted),
      promoteTags: parseOceanBaseJsonColumn(row.promote_tags),
      hideTags: parseOceanBaseJsonColumn(row.hide_tags),
      recommendText: row.recommend_text,
      experienceUrl: row.experience_url,
      userGuide: parseOceanBaseJsonColumn(row.user_guide),
      isQuickTemplate: toNullableBoolean(row.is_quick_template),
      order: row.sort_order,
      workflow: parseOceanBaseJsonColumn(row.workflow)
    };
  }

  private mapMetaRow(
    row: Pick<AppTemplateOceanBaseRow, '_id' | 'template_id' | 'name' | 'avatar'>
  ) {
    return {
      _id: row._id,
      templateId: row.template_id,
      name: row.name,
      avatar: row.avatar
    };
  }

  private async loadTagsMap({
    executor,
    rowIds
  }: {
    executor: ReturnType<OceanBaseAppTemplateRepository['readDb']>;
    rowIds: readonly string[];
  }): Promise<Map<string, string[]>> {
    const tagsByRowId = new Map<string, string[]>();
    if (rowIds.length === 0) {
      return tagsByRowId;
    }

    for (const chunk of this.chunkBatch(rowIds)) {
      if (chunk.length === 0) {
        continue;
      }
      const tagRows = await executor
        .selectFrom(AppTemplateTagTableName)
        .select(['template_row_id', 'tag'])
        .where('template_row_id', 'in', chunk)
        .orderBy('template_row_id', 'asc')
        .orderBy('tag_order', 'asc')
        .execute();

      for (const tagRow of tagRows) {
        const list = tagsByRowId.get(tagRow.template_row_id);
        if (list === undefined) {
          tagsByRowId.set(tagRow.template_row_id, [tagRow.tag]);
        } else {
          list.push(tagRow.tag);
        }
      }
    }

    return tagsByRowId;
  }

  private async replaceChildTags({
    templateRowId,
    tags,
    tx
  }: {
    templateRowId: string;
    tags?: readonly string[];
    tx: DbSession;
  }): Promise<void> {
    const executor = this.db(tx);
    await executor
      .deleteFrom(AppTemplateTagTableName)
      .where('template_row_id', '=', templateRowId)
      .execute();

    if (tags !== undefined && tags.length > 0) {
      await this.insertChunked({
        table: AppTemplateTagTableName,
        rows: tags.map((tag, index) => ({
          template_row_id: templateRowId,
          tag_order: index,
          tag
        })),
        tx
      });
    }
  }

  async listAll(
    input?: Parameters<AppTemplateRepository['listAll']>[0]
  ): Promise<AppTemplateRecord[]> {
    const executor = this.readDb({
      tx: input?.tx,
      useReadReplica: input?.useReadReplica
    });
    const batchSize = clampQueryLimit(input?.batchSize, {
      defaultLimit: MAX_APP_TEMPLATE_LIST_LIMIT,
      maxLimit: MAX_APP_TEMPLATE_LIST_LIMIT
    });

    const collected: AppTemplateRecord[] = [];
    let lastId: string | undefined;

    while (true) {
      let query = executor
        .selectFrom(AppTemplateTableName)
        .select(APP_TEMPLATE_FULL_COLUMNS)
        .orderBy('_id', 'asc')
        .limit(batchSize);

      if (lastId !== undefined) {
        query = query.where('_id', '>', lastId);
      }

      const rows = await query.execute();
      if (rows.length === 0) {
        break;
      }

      lastId = rows[rows.length - 1]?._id;
      const taggedRowIds = rows.filter((row) => Boolean(row.has_tags)).map((row) => row._id);
      const tagsByRowId = await this.loadTagsMap({ executor, rowIds: taggedRowIds });

      collected.push(...this.parseList(rows.map((row) => this.mapRow(row, tagsByRowId))));

      if (rows.length < batchSize) {
        break;
      }
    }

    collected.sort((a, b) => {
      const aOrder =
        typeof a.order === 'number' && Number.isFinite(a.order)
          ? a.order
          : Number.NEGATIVE_INFINITY;
      const bOrder =
        typeof b.order === 'number' && Number.isFinite(b.order)
          ? b.order
          : Number.NEGATIVE_INFINITY;
      if (aOrder !== bOrder) {
        return aOrder - bOrder;
      }
      return a._id.localeCompare(b._id);
    });

    return collected;
  }

  async listTemplateIds(
    input?: Parameters<AppTemplateRepository['listTemplateIds']>[0]
  ): Promise<string[]> {
    const executor = this.readDb({
      tx: input?.tx,
      useReadReplica: input?.useReadReplica
    });
    const batchSize = clampQueryLimit(input?.batchSize, {
      defaultLimit: MAX_APP_TEMPLATE_LIST_LIMIT,
      maxLimit: MAX_APP_TEMPLATE_LIST_LIMIT
    });

    const ids: string[] = [];
    let lastId: string | undefined;

    while (true) {
      let query = executor
        .selectFrom(AppTemplateTableName)
        .select(['_id', 'template_id'])
        .orderBy('_id', 'asc')
        .limit(batchSize);

      if (lastId !== undefined) {
        query = query.where('_id', '>', lastId);
      }

      const rows = await query.execute();
      if (rows.length === 0) {
        break;
      }

      lastId = rows[rows.length - 1]?._id;
      const parsedIds = this.parseList(
        rows.map((row) => ({ templateId: row.template_id })),
        AppTemplateIdReadSchema
      );
      for (const item of parsedIds) {
        ids.push(item.templateId);
      }

      if (rows.length < batchSize) {
        break;
      }
    }

    return ids;
  }

  async findByTemplateId(
    input: Parameters<AppTemplateRepository['findByTemplateId']>[0]
  ): Promise<AppTemplateRecord | null> {
    const executor = this.readDb({
      tx: input.tx,
      useReadReplica: input.useReadReplica
    });
    const row = await executor
      .selectFrom(AppTemplateTableName)
      .select(APP_TEMPLATE_FULL_COLUMNS)
      .where('template_id', '=', input.templateId)
      .where(exactBinaryEquals('template_id', input.templateId))
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    const tagsByRowId = Boolean(row.has_tags)
      ? await this.loadTagsMap({ executor, rowIds: [row._id] })
      : new Map<string, string[]>();

    return this.parseNullable(this.mapRow(row, tagsByRowId));
  }

  async findMetaByTemplateId(
    input: Parameters<AppTemplateRepository['findMetaByTemplateId']>[0]
  ): Promise<AppTemplateMetaRecord | null> {
    const executor = this.readDb({
      tx: input.tx,
      useReadReplica: input.useReadReplica
    });
    const row = await executor
      .selectFrom(AppTemplateTableName)
      .select(['_id', 'template_id', 'name', 'avatar'])
      .where('template_id', '=', input.templateId)
      .where(exactBinaryEquals('template_id', input.templateId))
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? this.mapMetaRow(row) : undefined,
      AppTemplateMetaReadSchema
    );
  }

  async create(input: CreateAppTemplateInput): Promise<AppTemplateRecord> {
    const _executor = this.db(input.tx);
    const { tx, ...payload } = input;
    const parsed = CreateAppTemplateWriteSchema.parse(payload);
    const id = createEntityId();
    const order = parsed.order ?? DEFAULT_APP_TEMPLATE_ORDER;
    const promoteTags = parsed.promoteTags ?? [];
    const hideTags = parsed.hideTags ?? [];
    const hasTags = parsed.tags !== undefined ? 1 : 0;

    return this.runWithTx({
      tx,
      fn: async (executor, activeTx) => {
        await this.withUniqueConflict(
          () =>
            executor
              .insertInto(AppTemplateTableName)
              .values({
                _id: id,
                template_id: parsed.templateId,
                name: parsed.name,
                intro: parsed.intro ?? null,
                avatar: parsed.avatar ?? null,
                author: parsed.author ?? null,
                has_tags: hasTags,
                type: parsed.type,
                is_active: parsed.isActive !== undefined ? (parsed.isActive ? 1 : 0) : null,
                is_promoted: parsed.isPromoted !== undefined ? (parsed.isPromoted ? 1 : 0) : null,
                promote_tags: JSON.stringify(promoteTags),
                hide_tags: JSON.stringify(hideTags),
                recommend_text: parsed.recommendText ?? null,
                experience_url: parsed.experienceUrl ?? null,
                user_guide:
                  parsed.userGuide !== undefined ? JSON.stringify(parsed.userGuide) : null,
                is_quick_template:
                  parsed.isQuickTemplate !== undefined ? (parsed.isQuickTemplate ? 1 : 0) : null,
                sort_order: order,
                workflow: JSON.stringify(parsed.workflow)
              })
              .execute(),
          { table: AppTemplateTableName }
        );

        if (parsed.tags !== undefined && parsed.tags.length > 0) {
          await this.insertChunked({
            table: AppTemplateTagTableName,
            rows: parsed.tags.map((tag, index) => ({
              template_row_id: id,
              tag_order: index,
              tag
            })),
            tx: activeTx
          });
        }

        return this.parseRow({
          _id: id,
          templateId: parsed.templateId,
          name: parsed.name,
          intro: parsed.intro,
          avatar: parsed.avatar,
          tags: parsed.tags,
          type: parsed.type,
          author: parsed.author,
          isActive: parsed.isActive,
          isPromoted: parsed.isPromoted,
          promoteTags,
          hideTags,
          recommendText: parsed.recommendText,
          experienceUrl: parsed.experienceUrl,
          userGuide: parsed.userGuide,
          isQuickTemplate: parsed.isQuickTemplate,
          order,
          workflow: parsed.workflow
        });
      }
    });
  }

  async upsertByTemplateId(input: UpsertAppTemplateInput): Promise<AppTemplateMetaRecord | null> {
    const _executor = this.db(input.tx);
    const { tx, ...payload } = input;
    const parsed = UpsertAppTemplateWriteSchema.parse(payload);
    const { columns: unsetColumns, unsetTags } = buildUnsetColumnPatch(parsed.unsetFields);
    const hasUnset = (field: AppTemplateUnsettableField) =>
      parsed.unsetFields?.includes(field) ?? false;

    return this.runWithTx({
      tx,
      fn: async (executor, activeTx) => {
        const lockedRows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (db) =>
            db
              .selectFrom(AppTemplateTableName)
              .select(['_id', 'template_id', 'name', 'avatar'])
              .where('template_id', '=', parsed.templateId)
              .where(exactBinaryEquals('template_id', parsed.templateId))
              .orderBy('_id', 'asc')
              .limit(1)
        });
        const existing = lockedRows[0];

        if (existing !== undefined) {
          const updateSet: Record<string, unknown> = { ...unsetColumns };
          if (!hasUnset('name') && parsed.name !== undefined) updateSet.name = parsed.name;
          if (!hasUnset('intro') && parsed.intro !== undefined) updateSet.intro = parsed.intro;
          if (!hasUnset('avatar') && parsed.avatar !== undefined) updateSet.avatar = parsed.avatar;
          if (!hasUnset('author') && parsed.author !== undefined) updateSet.author = parsed.author;
          if (!hasUnset('type') && parsed.type !== undefined) updateSet.type = parsed.type;
          if (parsed.isActive !== undefined) updateSet.is_active = parsed.isActive ? 1 : 0;
          if (parsed.isPromoted !== undefined) updateSet.is_promoted = parsed.isPromoted ? 1 : 0;
          if (parsed.promoteTags !== undefined) {
            updateSet.promote_tags = JSON.stringify(parsed.promoteTags);
          }
          if (parsed.hideTags !== undefined) {
            updateSet.hide_tags = JSON.stringify(parsed.hideTags);
          }
          if (parsed.recommendText !== undefined) updateSet.recommend_text = parsed.recommendText;
          if (parsed.experienceUrl !== undefined) updateSet.experience_url = parsed.experienceUrl;
          if (!hasUnset('userGuide')) {
            if (parsed.userGuide === null) {
              updateSet.user_guide = null;
            } else if (parsed.userGuide !== undefined) {
              updateSet.user_guide = JSON.stringify(parsed.userGuide);
            }
          }
          if (parsed.isQuickTemplate !== undefined) {
            updateSet.is_quick_template = parsed.isQuickTemplate ? 1 : 0;
          }
          if (parsed.order !== undefined) updateSet.sort_order = parsed.order;
          if (!hasUnset('workflow') && parsed.workflow !== undefined) {
            updateSet.workflow = JSON.stringify(parsed.workflow);
          }

          const shouldUpdateTags = !unsetTags && parsed.tags !== undefined;
          if (shouldUpdateTags) {
            updateSet.has_tags = 1;
          }

          if (Object.keys(updateSet).length > 0) {
            await executor
              .updateTable(AppTemplateTableName)
              .set(updateSet)
              .where('_id', '=', existing._id)
              .executeTakeFirst();
          }

          if (unsetTags) {
            await this.replaceChildTags({ templateRowId: existing._id, tx: activeTx });
          } else if (shouldUpdateTags) {
            await this.replaceChildTags({
              templateRowId: existing._id,
              tags: parsed.tags,
              tx: activeTx
            });
          }

          return this.parseRow(this.mapMetaRow(existing), AppTemplateMetaReadSchema);
        }

        const newId = createEntityId();
        const shouldInsertTags = !unsetTags && parsed.tags !== undefined;
        // 与 Mongoose Schema 默认值保持一致：首次插入默认 promoteTags=[]、hideTags=[]、order=-1。
        await this.withUniqueConflict(
          () =>
            executor
              .insertInto(AppTemplateTableName)
              .values({
                _id: newId,
                template_id: parsed.templateId,
                name: !hasUnset('name') ? (parsed.name ?? null) : null,
                intro: !hasUnset('intro') ? (parsed.intro ?? null) : null,
                avatar: !hasUnset('avatar') ? (parsed.avatar ?? null) : null,
                author: !hasUnset('author') ? (parsed.author ?? null) : null,
                has_tags: shouldInsertTags ? 1 : 0,
                type: !hasUnset('type') ? (parsed.type ?? null) : null,
                is_active: parsed.isActive !== undefined ? (parsed.isActive ? 1 : 0) : null,
                is_promoted: parsed.isPromoted !== undefined ? (parsed.isPromoted ? 1 : 0) : null,
                promote_tags: JSON.stringify(parsed.promoteTags ?? []),
                hide_tags: JSON.stringify(parsed.hideTags ?? []),
                recommend_text: parsed.recommendText ?? null,
                experience_url: parsed.experienceUrl ?? null,
                user_guide:
                  !hasUnset('userGuide') &&
                  parsed.userGuide !== undefined &&
                  parsed.userGuide !== null
                    ? JSON.stringify(parsed.userGuide)
                    : null,
                is_quick_template:
                  parsed.isQuickTemplate !== undefined ? (parsed.isQuickTemplate ? 1 : 0) : null,
                sort_order: parsed.order ?? DEFAULT_APP_TEMPLATE_ORDER,
                workflow:
                  !hasUnset('workflow') && parsed.workflow !== undefined
                    ? JSON.stringify(parsed.workflow)
                    : null
              })
              .execute(),
          { table: AppTemplateTableName }
        );

        if (shouldInsertTags && parsed.tags !== undefined && parsed.tags.length > 0) {
          await this.insertChunked({
            table: AppTemplateTagTableName,
            rows: parsed.tags.map((tag, index) => ({
              template_row_id: newId,
              tag_order: index,
              tag
            })),
            tx: activeTx
          });
        }

        return null;
      }
    });
  }

  async updateOrders(input: UpdateAppTemplateOrdersInput): Promise<void> {
    const _executor = this.db(input.tx);
    const { tx, ...payload } = input;
    const parsed = UpdateAppTemplateOrdersWriteSchema.parse(payload);
    if (parsed.items.length === 0) {
      return;
    }

    await this.runWithTx({
      tx,
      fn: async (executor, activeTx) => {
        for (const chunk of this.chunkBatch(parsed.items)) {
          for (const item of chunk) {
            const { columns: unsetColumns, unsetTags } = buildUnsetColumnPatch(item.unsetFields);
            // template_id 对齐 Mongo 普通非唯一索引，不能依赖 ON DUPLICATE KEY UPDATE。
            const lockedRows = await this.selectForUpdate({
              tx: activeTx,
              skipLocked: false,
              buildQuery: (db) =>
                db
                  .selectFrom(AppTemplateTableName)
                  .select('_id')
                  .where('template_id', '=', item.templateId)
                  .where(exactBinaryEquals('template_id', item.templateId))
                  .orderBy('_id', 'asc')
                  .limit(1)
            });
            const existing = lockedRows[0];

            if (existing !== undefined) {
              await executor
                .updateTable(AppTemplateTableName)
                .set({
                  sort_order: item.order,
                  ...unsetColumns
                })
                .where('_id', '=', existing._id)
                .executeTakeFirst();
              if (unsetTags) {
                await this.replaceChildTags({ templateRowId: existing._id, tx: activeTx });
              }
            } else {
              await this.withUniqueConflict(
                () =>
                  executor
                    .insertInto(AppTemplateTableName)
                    .values({
                      _id: createEntityId(),
                      template_id: item.templateId,
                      has_tags: 0,
                      promote_tags: EMPTY_JSON_ARRAY,
                      hide_tags: EMPTY_JSON_ARRAY,
                      sort_order: item.order
                    })
                    .execute(),
                { table: AppTemplateTableName }
              );
            }
          }
        }
      }
    });
  }

  async updateQuickTemplateFlags(input: UpdateQuickAppTemplatesInput): Promise<void> {
    const _executor = this.db(input.tx);
    const { tx, ...payload } = input;
    const parsed = UpdateQuickAppTemplatesWriteSchema.parse(payload);
    if (parsed.updates.length === 0) {
      return;
    }

    await this.runWithTx({
      tx,
      fn: async (executor, activeTx) => {
        for (const chunk of this.chunkBatch(parsed.updates)) {
          for (const item of chunk) {
            const { columns: unsetColumns, unsetTags } = buildUnsetColumnPatch(item.unsetFields);
            const isQuickFlag = item.isQuickTemplate ? 1 : 0;
            const lockedRows = await this.selectForUpdate({
              tx: activeTx,
              skipLocked: false,
              buildQuery: (db) =>
                db
                  .selectFrom(AppTemplateTableName)
                  .select('_id')
                  .where('template_id', '=', item.templateId)
                  .where(exactBinaryEquals('template_id', item.templateId))
                  .orderBy('_id', 'asc')
                  .limit(1)
            });
            const existing = lockedRows[0];

            if (existing !== undefined) {
              await executor
                .updateTable(AppTemplateTableName)
                .set({
                  is_quick_template: isQuickFlag,
                  ...unsetColumns
                })
                .where('_id', '=', existing._id)
                .executeTakeFirst();
              if (unsetTags) {
                await this.replaceChildTags({ templateRowId: existing._id, tx: activeTx });
              }
            } else if (item.upsert) {
              await this.withUniqueConflict(
                () =>
                  executor
                    .insertInto(AppTemplateTableName)
                    .values({
                      _id: createEntityId(),
                      template_id: item.templateId,
                      has_tags: 0,
                      promote_tags: EMPTY_JSON_ARRAY,
                      hide_tags: EMPTY_JSON_ARRAY,
                      sort_order: DEFAULT_APP_TEMPLATE_ORDER,
                      is_quick_template: isQuickFlag
                    })
                    .execute(),
                { table: AppTemplateTableName }
              );
            }
          }
        }
      }
    });
  }

  async deleteByTemplateId(
    input: Parameters<AppTemplateRepository['deleteByTemplateId']>[0]
  ): Promise<AppTemplateMetaRecord | null> {
    const _executor = this.db(input.tx);
    return this.runWithTx({
      tx: input.tx,
      fn: async (executor, activeTx) => {
        const lockedRows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (db) =>
            db
              .selectFrom(AppTemplateTableName)
              .select(['_id', 'template_id', 'name', 'avatar'])
              .where('template_id', '=', input.templateId)
              .where(exactBinaryEquals('template_id', input.templateId))
              .orderBy('_id', 'asc')
              .limit(1)
        });
        const existing = lockedRows[0];
        if (existing === undefined) {
          return null;
        }

        await executor
          .deleteFrom(AppTemplateTagTableName)
          .where('template_row_id', '=', existing._id)
          .execute();
        await executor.deleteFrom(AppTemplateTableName).where('_id', '=', existing._id).execute();

        return this.parseRow(this.mapMetaRow(existing), AppTemplateMetaReadSchema);
      }
    });
  }

  async deleteByTag(input: Parameters<AppTemplateRepository['deleteByTag']>[0]): Promise<number> {
    const _executor = this.db(input.tx);
    return this.runWithTx({
      tx: input.tx,
      fn: async (executor, activeTx) => {
        let totalDeleted = 0;
        let lastCandidateRowId: string | undefined;

        while (true) {
          let candidateQuery = executor
            .selectFrom(AppTemplateTagTableName)
            .select('template_row_id')
            .distinct()
            .where('tag', '=', input.tag)
            .where(exactBinaryEquals('tag', input.tag))
            .orderBy('template_row_id', 'asc')
            .limit(APP_TEMPLATE_TAG_DELETE_BATCH_SIZE);

          if (lastCandidateRowId !== undefined) {
            candidateQuery = candidateQuery.where('template_row_id', '>', lastCandidateRowId);
          }

          const tagRows = await candidateQuery.execute();
          if (tagRows.length === 0) {
            break;
          }

          const candidateRowIds = tagRows.map((row) => row.template_row_id);
          lastCandidateRowId = candidateRowIds[candidateRowIds.length - 1];

          // 与编辑/删除路径保持一致锁序：先锁主表行，再在锁内复核子表仍命中目标标签，避免并发移出分类的模板被误删。
          const lockedParents = await this.selectForUpdate({
            tx: activeTx,
            skipLocked: false,
            buildQuery: (db) =>
              db
                .selectFrom(AppTemplateTableName)
                .select(['_id', 'has_tags'])
                .where('_id', 'in', candidateRowIds)
                .orderBy('_id', 'asc')
          });
          const lockedParentIds = lockedParents
            .filter((row) => Boolean(row.has_tags))
            .map((row) => row._id);

          if (lockedParentIds.length > 0) {
            const verifiedTagRows = await this.selectForUpdate({
              tx: activeTx,
              skipLocked: false,
              buildQuery: (db) =>
                db
                  .selectFrom(AppTemplateTagTableName)
                  .select('template_row_id')
                  .distinct()
                  .where('template_row_id', 'in', lockedParentIds)
                  .where('tag', '=', input.tag)
                  .where(exactBinaryEquals('tag', input.tag))
            });
            const verifiedIds = verifiedTagRows.map((row) => row.template_row_id);

            if (verifiedIds.length > 0) {
              await executor
                .deleteFrom(AppTemplateTagTableName)
                .where('template_row_id', 'in', verifiedIds)
                .execute();

              const deleteRes = await executor
                .deleteFrom(AppTemplateTableName)
                .where('_id', 'in', verifiedIds)
                .executeTakeFirst();

              totalDeleted += Number(deleteRes.numDeletedRows ?? 0n);
            }
          }

          if (tagRows.length < APP_TEMPLATE_TAG_DELETE_BATCH_SIZE) {
            break;
          }
        }

        return totalDeleted;
      }
    });
  }
}
