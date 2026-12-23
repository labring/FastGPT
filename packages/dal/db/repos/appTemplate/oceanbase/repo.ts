import { sql, type Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { DbBoundedDeleteBudgetError } from '../../../errors';
import {
  compareOceanBaseUtf8,
  minimizeOceanBasePlainObjectForCreate,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  sqlBinaryEq,
  sqlOceanBaseJson,
  sqlOceanBaseNullableJson,
  sqlOceanBaseNullableUtf8Bin,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AppTemplateDeleteImpactReadSchema,
  AppTemplateIdReadSchema,
  AppTemplateMetaReadSchema,
  AppTemplateReadSchema,
  CreateAppTemplateWriteSchema,
  MAX_APP_TEMPLATE_LIST_LIMIT,
  UpdateAppTemplateOrdersWriteSchema,
  UpdateQuickAppTemplatesWriteSchema,
  UpsertAppTemplateWriteSchema,
  type AppTemplateDeleteImpactDTO,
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

const APP_TEMPLATE_DERIVED_COLUMNS = [
  'p._id',
  'p.template_id',
  'p.name',
  'p.intro',
  'p.avatar',
  'p.author',
  'p.has_tags',
  'p.type',
  'p.is_active',
  'p.is_promoted',
  'p.promote_tags',
  'p.hide_tags',
  'p.recommend_text',
  'p.experience_url',
  'p.user_guide',
  'p.is_quick_template',
  'p.sort_order',
  'p.workflow'
] as const;

type AppTemplateParentRow = Omit<Selectable<AppTemplateOceanBaseRow>, 'template_id_hash'>;
type AppTemplateJoinedRow = AppTemplateParentRow & { tag: string | null };

const APP_TEMPLATE_TAG_DELETE_BATCH_SIZE = 500;
const DEFAULT_APP_TEMPLATE_ORDER = -1;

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

  private mapRow(row: AppTemplateParentRow, tags: string[]) {
    return {
      _id: row._id,
      templateId: row.template_id,
      name: row.name,
      intro: row.intro,
      avatar: row.avatar,
      author: row.author,
      tags: Boolean(row.has_tags) ? tags : undefined,
      type: row.type,
      isActive: parseOceanBaseTinyIntBoolean(row.is_active),
      isPromoted: parseOceanBaseTinyIntBoolean(row.is_promoted),
      promoteTags: parseOceanBaseJsonColumn(row.promote_tags),
      hideTags: parseOceanBaseJsonColumn(row.hide_tags),
      recommendText: row.recommend_text,
      experienceUrl: row.experience_url,
      userGuide: parseOceanBaseJsonColumn(row.user_guide),
      isQuickTemplate: parseOceanBaseTinyIntBoolean(row.is_quick_template),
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

  /** 将单条 LEFT JOIN 快照返回行按父 `_id` 折叠，保留 `has_tags`（缺失 vs `[]`）与 `tag_order` 顺序。 */
  private foldJoinedRows(joinedRows: readonly AppTemplateJoinedRow[]): Array<{
    parent: AppTemplateParentRow;
    tags: string[];
  }> {
    const grouped: Array<{ parent: AppTemplateParentRow; tags: string[] }> = [];
    const byId = new Map<string, { parent: AppTemplateParentRow; tags: string[] }>();

    for (const row of joinedRows) {
      let entry = byId.get(row._id);
      if (entry === undefined) {
        entry = { parent: row, tags: [] };
        byId.set(row._id, entry);
        grouped.push(entry);
      }
      if (row.tag !== null) {
        entry.tags.push(row.tag);
      }
    }

    return grouped;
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
          tag: sqlOceanBaseUtf8Bin(tag)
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
    // 统一携带 `_id > ''` 游标条件，避免首页退化为全表扫描，同时完整覆盖全零到全 f 的 24-hex 主键。
    let lastId = '';

    while (true) {
      // 先在子查询按父表主键限量分批，再在同一 SQL 快照 LEFT JOIN 子表标签，避免跨版本撕裂或截断尾行标签。
      const joinedRows = await executor
        .selectFrom((eb) =>
          eb
            .selectFrom(AppTemplateTableName)
            .select(APP_TEMPLATE_FULL_COLUMNS)
            .where('_id', '>', lastId)
            .orderBy('_id', 'asc')
            .limit(batchSize)
            .as('p')
        )
        .leftJoin(AppTemplateTagTableName, `${AppTemplateTagTableName}.template_row_id`, 'p._id')
        .select([...APP_TEMPLATE_DERIVED_COLUMNS, `${AppTemplateTagTableName}.tag`])
        .orderBy('p._id', 'asc')
        .orderBy(`${AppTemplateTagTableName}.tag_order`, 'asc')
        .execute();

      if (joinedRows.length === 0) {
        break;
      }

      const grouped = this.foldJoinedRows(joinedRows);
      lastId = grouped[grouped.length - 1]!.parent._id;

      collected.push(
        ...this.parseList(grouped.map(({ parent, tags }) => this.mapRow(parent, tags)))
      );

      if (grouped.length < batchSize) {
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
    // 统一携带 `_id > ''` 游标条件，避免首页退化为全表扫描，同时完整覆盖全零到全 f 的 24-hex 主键。
    let lastId = '';

    while (true) {
      const rows = await executor
        .selectFrom(AppTemplateTableName)
        .select(['_id', 'template_id'])
        .where('_id', '>', lastId)
        .orderBy('_id', 'asc')
        .limit(batchSize)
        .execute();
      if (rows.length === 0) {
        break;
      }

      lastId = rows[rows.length - 1]!._id;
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

  async countByTag(input: { tag: string; tx?: DbSession }): Promise<AppTemplateDeleteImpactDTO> {
    const executor = this.readDb({ tx: input.tx });
    const tagHash = hashStr(input.tag);

    // 单条 SQL 在同一语句快照内按 tag_hash 定位命中模板去重集，并汇总各模板展开的全部标签子行数，避免父子计数撕裂。
    const row = await executor
      .selectFrom((eb) =>
        eb
          .selectFrom(AppTemplateTagTableName)
          .select('template_row_id')
          .distinct()
          .where('tag_hash', '=', tagHash)
          .where(sqlBinaryEq('tag', input.tag))
          .as('matched')
      )
      .select((eb) => [
        eb.fn.countAll<string>().as('template_count'),
        sql<string>`COALESCE(SUM(${eb
          .selectFrom(AppTemplateTagTableName)
          .select((countEb) => countEb.fn.countAll<string>().as('count'))
          .whereRef(
            `${AppTemplateTagTableName}.template_row_id`,
            '=',
            'matched.template_row_id'
          )}), 0)`.as('tag_count')
      ])
      .executeTakeFirstOrThrow();

    return this.parseRow(
      {
        templateCount: Number(row.template_count),
        tagCount: Number(row.tag_count ?? 0)
      },
      AppTemplateDeleteImpactReadSchema
    );
  }

  async findByTemplateId(
    input: Parameters<AppTemplateRepository['findByTemplateId']>[0]
  ): Promise<AppTemplateRecord | null> {
    const executor = this.readDb({
      tx: input.tx,
      useReadReplica: input.useReadReplica
    });
    const templateIdHash = hashStr(input.templateId);
    // 先在子查询定位单条父行，再在同一 SQL 快照 LEFT JOIN 标签，杜绝改名换标并发导致的旧名+新标撕裂读。
    const joinedRows = await executor
      .selectFrom((eb) =>
        eb
          .selectFrom(AppTemplateTableName)
          .select(APP_TEMPLATE_FULL_COLUMNS)
          .where('template_id_hash', '=', templateIdHash)
          .where(sqlBinaryEq('template_id', input.templateId))
          .limit(1)
          .as('p')
      )
      .leftJoin(AppTemplateTagTableName, `${AppTemplateTagTableName}.template_row_id`, 'p._id')
      .select([...APP_TEMPLATE_DERIVED_COLUMNS, `${AppTemplateTagTableName}.tag`])
      .orderBy('p._id', 'asc')
      .orderBy(`${AppTemplateTagTableName}.tag_order`, 'asc')
      .execute();

    const first = this.foldJoinedRows(joinedRows)[0];
    if (first === undefined) {
      return null;
    }

    return this.parseNullable(this.mapRow(first.parent, first.tags));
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
      .where('template_id_hash', '=', hashStr(input.templateId))
      .where(sqlBinaryEq('template_id', input.templateId))
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? this.mapMetaRow(row) : undefined,
      AppTemplateMetaReadSchema
    );
  }

  async create(input: CreateAppTemplateInput): Promise<AppTemplateRecord> {
    const writeTx = this.prepareWriteTx(input.tx);
    const { tx: _tx, ...payload } = input;
    const parsed = CreateAppTemplateWriteSchema.parse(payload);
    const id = createEntityId();
    const order = parsed.order ?? DEFAULT_APP_TEMPLATE_ORDER;
    const promoteTags = parsed.promoteTags ?? [];
    const hideTags = parsed.hideTags ?? [];
    const hasTags = parsed.tags !== undefined ? 1 : 0;
    // 与 Mongoose Schema 默认 minimize: true 创建语义对齐，仅在 create 路径剔除空纯对象（全空时落库 NULL、读出 undefined）
    const normalizedWorkflow = minimizeOceanBasePlainObjectForCreate(parsed.workflow);

    return writeTx.run(async (executor, activeTx) => {
      await this.withUniqueConflict(
        () =>
          executor
            .insertInto(AppTemplateTableName)
            .values({
              _id: id,
              template_id: sqlOceanBaseUtf8Bin(parsed.templateId),
              name: sqlOceanBaseUtf8Bin(parsed.name),
              intro: sqlOceanBaseNullableUtf8Bin(parsed.intro),
              avatar: sqlOceanBaseNullableUtf8Bin(parsed.avatar),
              author: sqlOceanBaseNullableUtf8Bin(parsed.author),
              has_tags: hasTags,
              type: sqlOceanBaseUtf8Bin(parsed.type),
              is_active: parsed.isActive !== undefined ? (parsed.isActive ? 1 : 0) : null,
              is_promoted: parsed.isPromoted !== undefined ? (parsed.isPromoted ? 1 : 0) : null,
              promote_tags: sqlOceanBaseJson(promoteTags),
              hide_tags: sqlOceanBaseJson(hideTags),
              recommend_text: sqlOceanBaseNullableUtf8Bin(parsed.recommendText),
              experience_url: sqlOceanBaseNullableUtf8Bin(parsed.experienceUrl),
              user_guide: sqlOceanBaseNullableJson(parsed.userGuide),
              is_quick_template:
                parsed.isQuickTemplate !== undefined ? (parsed.isQuickTemplate ? 1 : 0) : null,
              sort_order: order,
              workflow: sqlOceanBaseNullableJson(normalizedWorkflow)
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
            tag: sqlOceanBaseUtf8Bin(tag)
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
        workflow: normalizedWorkflow
      });
    });
  }

  async upsertByTemplateId(input: UpsertAppTemplateInput): Promise<AppTemplateMetaRecord | null> {
    const writeTx = this.prepareWriteTx(input.tx);
    const { tx: _tx, ...payload } = input;
    const parsed = UpsertAppTemplateWriteSchema.parse(payload);
    const { columns: unsetColumns, unsetTags } = buildUnsetColumnPatch(parsed.unsetFields);
    const hasUnset = (field: AppTemplateUnsettableField) =>
      parsed.unsetFields?.includes(field) ?? false;

    return writeTx.run(async (executor, activeTx) => {
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(AppTemplateTableName)
            .select(['_id', 'template_id', 'name', 'avatar'])
            .where('template_id_hash', '=', hashStr(parsed.templateId))
            .where(sqlBinaryEq('template_id', parsed.templateId))
            .orderBy('_id', 'asc')
            .limit(1)
      });
      const existing = lockedRows[0];

      if (existing !== undefined) {
        const updateSet: Record<string, unknown> = { ...unsetColumns };
        if (!hasUnset('name') && parsed.name !== undefined) {
          updateSet.name = sqlOceanBaseUtf8Bin(parsed.name);
        }
        if (!hasUnset('intro') && parsed.intro !== undefined) {
          updateSet.intro = sqlOceanBaseNullableUtf8Bin(parsed.intro);
        }
        if (!hasUnset('avatar') && parsed.avatar !== undefined) {
          updateSet.avatar = sqlOceanBaseNullableUtf8Bin(parsed.avatar);
        }
        if (!hasUnset('author') && parsed.author !== undefined) {
          updateSet.author = sqlOceanBaseUtf8Bin(parsed.author);
        }
        if (!hasUnset('type') && parsed.type !== undefined) {
          updateSet.type = sqlOceanBaseUtf8Bin(parsed.type);
        }
        if (parsed.isActive !== undefined) updateSet.is_active = parsed.isActive ? 1 : 0;
        if (parsed.isPromoted !== undefined) updateSet.is_promoted = parsed.isPromoted ? 1 : 0;
        if (parsed.promoteTags !== undefined) {
          updateSet.promote_tags = sqlOceanBaseJson(parsed.promoteTags);
        }
        if (parsed.hideTags !== undefined) {
          updateSet.hide_tags = sqlOceanBaseJson(parsed.hideTags);
        }
        if (parsed.recommendText !== undefined) {
          updateSet.recommend_text = sqlOceanBaseUtf8Bin(parsed.recommendText);
        }
        if (parsed.experienceUrl !== undefined) {
          updateSet.experience_url = sqlOceanBaseUtf8Bin(parsed.experienceUrl);
        }
        if (!hasUnset('userGuide')) {
          if (parsed.userGuide === null) {
            updateSet.user_guide = null;
          } else if (parsed.userGuide !== undefined) {
            updateSet.user_guide = sqlOceanBaseJson(parsed.userGuide);
          }
        }
        if (parsed.isQuickTemplate !== undefined) {
          updateSet.is_quick_template = parsed.isQuickTemplate ? 1 : 0;
        }
        if (parsed.order !== undefined) updateSet.sort_order = parsed.order;
        if (!hasUnset('workflow') && parsed.workflow !== undefined) {
          updateSet.workflow = sqlOceanBaseJson(parsed.workflow);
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
              template_id: sqlOceanBaseUtf8Bin(parsed.templateId),
              name: !hasUnset('name') ? sqlOceanBaseNullableUtf8Bin(parsed.name) : null,
              intro: !hasUnset('intro') ? sqlOceanBaseNullableUtf8Bin(parsed.intro) : null,
              avatar: !hasUnset('avatar') ? sqlOceanBaseNullableUtf8Bin(parsed.avatar) : null,
              author: !hasUnset('author') ? sqlOceanBaseNullableUtf8Bin(parsed.author) : null,
              has_tags: shouldInsertTags ? 1 : 0,
              type: !hasUnset('type') ? sqlOceanBaseNullableUtf8Bin(parsed.type) : null,
              is_active: parsed.isActive !== undefined ? (parsed.isActive ? 1 : 0) : null,
              is_promoted: parsed.isPromoted !== undefined ? (parsed.isPromoted ? 1 : 0) : null,
              promote_tags: sqlOceanBaseJson(parsed.promoteTags ?? []),
              hide_tags: sqlOceanBaseJson(parsed.hideTags ?? []),
              recommend_text: sqlOceanBaseNullableUtf8Bin(parsed.recommendText),
              experience_url: sqlOceanBaseNullableUtf8Bin(parsed.experienceUrl),
              user_guide: !hasUnset('userGuide')
                ? sqlOceanBaseNullableJson(parsed.userGuide)
                : null,
              is_quick_template:
                parsed.isQuickTemplate !== undefined ? (parsed.isQuickTemplate ? 1 : 0) : null,
              sort_order: parsed.order ?? DEFAULT_APP_TEMPLATE_ORDER,
              workflow: !hasUnset('workflow') ? sqlOceanBaseNullableJson(parsed.workflow) : null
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
            tag: sqlOceanBaseUtf8Bin(tag)
          })),
          tx: activeTx
        });
      }

      return null;
    });
  }

  async updateOrders(input: UpdateAppTemplateOrdersInput): Promise<void> {
    const writeTx = this.prepareWriteTx(input.tx);
    const { tx: _tx, ...payload } = input;
    const parsed = UpdateAppTemplateOrdersWriteSchema.parse(payload);
    if (parsed.items.length === 0) {
      return;
    }

    await writeTx.run(async (executor, activeTx) => {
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
                .where('template_id_hash', '=', hashStr(item.templateId))
                .where(sqlBinaryEq('template_id', item.templateId))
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
                    template_id: sqlOceanBaseUtf8Bin(item.templateId),
                    has_tags: 0,
                    promote_tags: sqlOceanBaseJson([]),
                    hide_tags: sqlOceanBaseJson([]),
                    sort_order: item.order
                  })
                  .execute(),
              { table: AppTemplateTableName }
            );
          }
        }
      }
    });
  }

  async updateQuickTemplateFlags(input: UpdateQuickAppTemplatesInput): Promise<void> {
    const writeTx = this.prepareWriteTx(input.tx);
    const { tx: _tx, ...payload } = input;
    const parsed = UpdateQuickAppTemplatesWriteSchema.parse(payload);
    if (parsed.updates.length === 0) {
      return;
    }

    await writeTx.run(async (executor, activeTx) => {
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
                .where('template_id_hash', '=', hashStr(item.templateId))
                .where(sqlBinaryEq('template_id', item.templateId))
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
                    template_id: sqlOceanBaseUtf8Bin(item.templateId),
                    has_tags: 0,
                    promote_tags: sqlOceanBaseJson([]),
                    hide_tags: sqlOceanBaseJson([]),
                    sort_order: DEFAULT_APP_TEMPLATE_ORDER,
                    is_quick_template: isQuickFlag
                  })
                  .execute(),
              { table: AppTemplateTableName }
            );
          }
        }
      }
    });
  }

  async deleteByTemplateId(
    input: Parameters<AppTemplateRepository['deleteByTemplateId']>[0]
  ): Promise<AppTemplateMetaRecord | null> {
    const writeTx = this.prepareWriteTx(input.tx);
    return writeTx.run(async (executor, activeTx) => {
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(AppTemplateTableName)
            .select(['_id', 'template_id', 'name', 'avatar'])
            .where('template_id_hash', '=', hashStr(input.templateId))
            .where(sqlBinaryEq('template_id', input.templateId))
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
    });
  }

  async deleteByTag(input: Parameters<AppTemplateRepository['deleteByTag']>[0]): Promise<number> {
    const writeTx = this.prepareWriteTx(input.tx);
    if (input.maxRows !== undefined) {
      if (!this.isInActiveTransaction(input.tx)) {
        throw new RangeError('deleteByTag maxRows requires an active transaction (tx)');
      }
      if (!Number.isSafeInteger(input.maxRows) || input.maxRows < 1) {
        throw new RangeError(
          `deleteByTag maxRows must be a positive safe integer, got ${input.maxRows}`
        );
      }
    }
    const maxRows = input.maxRows;
    const tagHash = hashStr(input.tag);
    // 仅在带限额的事务删除下累计实际父子行数，保留无限额分批清理的原有 SQL 形态与性能。
    let totalAffectedRows = 0;

    const runBatch = async (
      executor: ReturnType<OceanBaseAppTemplateRepository['db']>,
      activeTx: DbSession,
      lastCandidateRowId?: string
    ): Promise<{ deleted: number; hasMore: boolean; nextCursor?: string }> => {
      let candidateQuery = executor
        .selectFrom(AppTemplateTagTableName)
        .select('template_row_id')
        .distinct()
        .where('tag_hash', '=', tagHash)
        .where(sqlBinaryEq('tag', input.tag))
        .orderBy('template_row_id', 'asc')
        .limit(APP_TEMPLATE_TAG_DELETE_BATCH_SIZE);

      if (lastCandidateRowId !== undefined) {
        candidateQuery = candidateQuery.where('template_row_id', '>', lastCandidateRowId);
      }

      const tagRows = await candidateQuery.execute();
      if (tagRows.length === 0) {
        return { deleted: 0, hasMore: false };
      }

      const candidateRowIds = tagRows.map((row) => row.template_row_id);
      const nextCursor = candidateRowIds[candidateRowIds.length - 1]!;
      // 防御异常游标不前进导致的死循环。
      if (
        lastCandidateRowId !== undefined &&
        compareOceanBaseUtf8(nextCursor, lastCandidateRowId) <= 0
      ) {
        return { deleted: 0, hasMore: false };
      }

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

      let deleted = 0;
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
              .where('tag_hash', '=', tagHash)
              .where(sqlBinaryEq('tag', input.tag))
        });
        const verifiedIds = verifiedTagRows.map((row) => row.template_row_id);

        if (verifiedIds.length > 0) {
          if (maxRows !== undefined) {
            // 父行已持有排他锁，并发标签写入口需先锁父行，此处按待删父行及其全部标签行复核剩余额度；
            // 跨页累计超限时立即抛错，让外层事务整体回滚且不触发提交后缓存刷新。
            const tagCountRow = await executor
              .selectFrom(AppTemplateTagTableName)
              .select((eb) => eb.fn.countAll<string>().as('tag_count'))
              .where('template_row_id', 'in', verifiedIds)
              .executeTakeFirstOrThrow();
            const batchAffectedRows = verifiedIds.length + Number(tagCountRow.tag_count ?? 0);
            const nextAffectedRows = totalAffectedRows + batchAffectedRows;
            if (nextAffectedRows > maxRows) {
              throw new DbBoundedDeleteBudgetError({
                table: this.tableName,
                maxRows,
                actualRows: nextAffectedRows
              });
            }
            totalAffectedRows = nextAffectedRows;
          }

          await executor
            .deleteFrom(AppTemplateTagTableName)
            .where('template_row_id', 'in', verifiedIds)
            .execute();

          const deleteRes = await executor
            .deleteFrom(AppTemplateTableName)
            .where('_id', 'in', verifiedIds)
            .executeTakeFirst();

          deleted = Number(deleteRes.numDeletedRows ?? 0n);
        }
      }

      return {
        deleted,
        hasMore: tagRows.length === APP_TEMPLATE_TAG_DELETE_BATCH_SIZE,
        nextCursor
      };
    };

    // prepareWriteTx.run 在传入外部 tx 时复用同一事务，未传 tx 时每批独立开启短事务提交。
    let totalDeleted = 0;
    let lastCandidateRowId: string | undefined;

    while (true) {
      const batch = await writeTx.run((executor, activeTx) =>
        runBatch(executor, activeTx, lastCandidateRowId)
      );
      totalDeleted += batch.deleted;
      if (!batch.hasMore || batch.nextCursor === undefined) {
        break;
      }
      lastCandidateRowId = batch.nextCursor;
    }

    return totalDeleted;
  }
}
