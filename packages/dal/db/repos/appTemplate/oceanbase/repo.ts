import type { Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DbTransactionConflictError,
  isDbTransientConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { clampQueryLimit } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import { createManagedDbSession, DEFAULT_MAX_CONFLICT_RETRIES } from '../../../transaction';
import type { DbSession } from '../../../types';
import {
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

const parseJsonColumn = (value: unknown): unknown => {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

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
      promoteTags: parseJsonColumn(row.promote_tags),
      hideTags: parseJsonColumn(row.hide_tags),
      recommendText: row.recommend_text,
      experienceUrl: row.experience_url,
      userGuide: parseJsonColumn(row.user_guide),
      isQuickTemplate: toNullableBoolean(row.is_quick_template),
      order: row.sort_order,
      workflow: parseJsonColumn(row.workflow)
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

  private async runInRuntimeTx<T>(
    tx: DbSession | undefined,
    fn: (session: DbSession) => Promise<T>
  ): Promise<T> {
    if (tx !== undefined) {
      return fn(tx);
    }

    const runner = this.runtime.getTransactionRunner();
    const effectiveDatasource = this.runtime.resolveEffectiveDatasource(this.datasource);
    let retries = 0;

    while (true) {
      let managed: ReturnType<typeof createManagedDbSession> | undefined;
      try {
        const result = await runner({
          datasource: effectiveDatasource,
          timeoutMs: 60_000,
          execute: async (nativeTx) => {
            managed?.dispose('aborted');
            managed = createManagedDbSession({
              dialect: this.runtime.dialect,
              datasource: this.datasource,
              nativeTx
            });
            return fn(managed.session);
          }
        });
        await managed?.flushAfterCommit();
        return result;
      } catch (error) {
        managed?.dispose('aborted');
        if (isDbTransientConflictError(error) && retries < DEFAULT_MAX_CONFLICT_RETRIES) {
          retries += 1;
          continue;
        }
        throw error;
      }
    }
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

  private async deleteChildTagsByTemplateIds({
    templateIds,
    tx
  }: {
    templateIds: readonly string[];
    tx: DbSession;
  }): Promise<void> {
    if (templateIds.length === 0) {
      return;
    }
    const executor = this.db(tx);
    const rowIds: string[] = [];
    for (const chunk of this.chunkBatch(templateIds)) {
      if (chunk.length === 0) {
        continue;
      }
      const rows = await executor
        .selectFrom(AppTemplateTableName)
        .select('_id')
        .where('template_id', 'in', chunk)
        .execute();
      for (const row of rows) {
        rowIds.push(row._id);
      }
    }
    for (const rowIdChunk of this.chunkBatch(rowIds)) {
      if (rowIdChunk.length === 0) {
        continue;
      }
      await executor
        .deleteFrom(AppTemplateTagTableName)
        .where('template_row_id', 'in', rowIdChunk)
        .execute();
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
      for (const row of rows) {
        ids.push(row.template_id);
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
    const order = parsed.order ?? -1;
    const hasTags = parsed.tags !== undefined ? 1 : 0;

    return this.runInRuntimeTx(tx, async (activeTx) => {
      const executor = this.db(activeTx);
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
              promote_tags:
                parsed.promoteTags !== undefined ? JSON.stringify(parsed.promoteTags) : null,
              hide_tags: parsed.hideTags !== undefined ? JSON.stringify(parsed.hideTags) : null,
              recommend_text: parsed.recommendText ?? null,
              experience_url: parsed.experienceUrl ?? null,
              user_guide: parsed.userGuide !== undefined ? JSON.stringify(parsed.userGuide) : null,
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
        promoteTags: parsed.promoteTags,
        hideTags: parsed.hideTags,
        recommendText: parsed.recommendText,
        experienceUrl: parsed.experienceUrl,
        userGuide: parsed.userGuide,
        isQuickTemplate: parsed.isQuickTemplate,
        order,
        workflow: parsed.workflow
      });
    });
  }

  async upsertByTemplateId(input: UpsertAppTemplateInput): Promise<AppTemplateMetaRecord | null> {
    const _executor = this.db(input.tx);
    const { tx, ...payload } = input;
    const parsed = UpsertAppTemplateWriteSchema.parse(payload);
    const { columns: unsetColumns, unsetTags } = buildUnsetColumnPatch(parsed.unsetFields);
    const hasUnset = (field: AppTemplateUnsettableField) =>
      parsed.unsetFields?.includes(field) ?? false;

    return this.runInRuntimeTx(tx, async (activeTx) => {
      const executor = this.db(activeTx);
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(AppTemplateTableName)
            .select(['_id', 'template_id', 'name', 'avatar'])
            .where('template_id', '=', parsed.templateId)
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
      try {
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
                promote_tags:
                  parsed.promoteTags !== undefined ? JSON.stringify(parsed.promoteTags) : null,
                hide_tags: parsed.hideTags !== undefined ? JSON.stringify(parsed.hideTags) : null,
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
                sort_order: parsed.order ?? null,
                workflow:
                  !hasUnset('workflow') && parsed.workflow !== undefined
                    ? JSON.stringify(parsed.workflow)
                    : null
              })
              .execute(),
          { table: AppTemplateTableName }
        );
      } catch (error) {
        if (
          isDbUniqueConflictError(error) &&
          this.isUniqueConflictOnKey({
            error,
            table: AppTemplateTableName,
            keyNames: ['fg_app_tpl_template_id']
          })
        ) {
          throw new DbTransactionConflictError(
            error,
            'AppTemplate concurrent upsert conflict on template_id'
          );
        }
        throw error;
      }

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
    });
  }

  async updateOrders(input: UpdateAppTemplateOrdersInput): Promise<void> {
    const _executor = this.db(input.tx);
    const { tx, ...payload } = input;
    const parsed = UpdateAppTemplateOrdersWriteSchema.parse(payload);
    if (parsed.items.length === 0) {
      return;
    }

    await this.runInRuntimeTx(tx, async (activeTx) => {
      const templateIdsToClearTags: string[] = [];

      for (const chunk of this.chunkBatch(parsed.items)) {
        for (const item of chunk) {
          const { columns: unsetColumns, unsetTags } = buildUnsetColumnPatch(item.unsetFields);
          await this.upsertRow({
            values: {
              _id: createEntityId(),
              template_id: item.templateId,
              has_tags: 0,
              sort_order: item.order
            },
            update: {
              sort_order: item.order,
              ...unsetColumns
            },
            tx: activeTx
          });

          if (unsetTags) {
            templateIdsToClearTags.push(item.templateId);
          }
        }
      }

      await this.deleteChildTagsByTemplateIds({
        templateIds: templateIdsToClearTags,
        tx: activeTx
      });
    });
  }

  async updateQuickTemplateFlags(input: UpdateQuickAppTemplatesInput): Promise<void> {
    const _executor = this.db(input.tx);
    const { tx, ...payload } = input;
    const parsed = UpdateQuickAppTemplatesWriteSchema.parse(payload);
    if (parsed.updates.length === 0) {
      return;
    }

    await this.runInRuntimeTx(tx, async (activeTx) => {
      const executor = this.db(activeTx);
      const templateIdsToClearTags: string[] = [];

      for (const chunk of this.chunkBatch(parsed.updates)) {
        for (const item of chunk) {
          const { columns: unsetColumns, unsetTags } = buildUnsetColumnPatch(item.unsetFields);
          const isQuickFlag = item.isQuickTemplate ? 1 : 0;

          if (item.upsert) {
            await this.upsertRow({
              values: {
                _id: createEntityId(),
                template_id: item.templateId,
                has_tags: 0,
                is_quick_template: isQuickFlag
              },
              update: {
                is_quick_template: isQuickFlag,
                ...unsetColumns
              },
              tx: activeTx
            });
          } else {
            await executor
              .updateTable(AppTemplateTableName)
              .set({
                is_quick_template: isQuickFlag,
                ...unsetColumns
              })
              .where('template_id', '=', item.templateId)
              .executeTakeFirst();
          }

          if (unsetTags) {
            templateIdsToClearTags.push(item.templateId);
          }
        }
      }

      await this.deleteChildTagsByTemplateIds({
        templateIds: templateIdsToClearTags,
        tx: activeTx
      });
    });
  }

  async deleteByTemplateId(
    input: Parameters<AppTemplateRepository['deleteByTemplateId']>[0]
  ): Promise<AppTemplateMetaRecord | null> {
    const _executor = this.db(input.tx);
    return this.runInRuntimeTx(input.tx, async (activeTx) => {
      const executor = this.db(activeTx);
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(AppTemplateTableName)
            .select(['_id', 'template_id', 'name', 'avatar'])
            .where('template_id', '=', input.templateId)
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
    });
  }

  async deleteByTag(input: Parameters<AppTemplateRepository['deleteByTag']>[0]): Promise<number> {
    const _executor = this.db(input.tx);
    return this.runInRuntimeTx(input.tx, async (activeTx) => {
      const executor = this.db(activeTx);
      let totalDeleted = 0;

      while (true) {
        const tagRows = await executor
          .selectFrom(AppTemplateTagTableName)
          .select('template_row_id')
          .distinct()
          .where('tag', '=', input.tag)
          .limit(APP_TEMPLATE_TAG_DELETE_BATCH_SIZE)
          .execute();

        if (tagRows.length === 0) {
          break;
        }

        const rowIds = tagRows.map((row) => row.template_row_id);
        await executor
          .deleteFrom(AppTemplateTagTableName)
          .where('template_row_id', 'in', rowIds)
          .execute();

        const deleteRes = await executor
          .deleteFrom(AppTemplateTableName)
          .where('_id', 'in', rowIds)
          .executeTakeFirst();

        totalDeleted += Number(deleteRes.numDeletedRows ?? 0n);

        if (tagRows.length < APP_TEMPLATE_TAG_DELETE_BATCH_SIZE) {
          break;
        }
      }

      return totalDeleted;
    });
  }
}
