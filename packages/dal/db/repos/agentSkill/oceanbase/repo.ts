import { sql, type Kysely, type SelectQueryBuilder } from 'kysely';
import z from 'zod';
import { defaultSubtreeMaxDepth } from '@fastgpt/global/common/parentFolder/subtree';
import {
  createEntityId,
  EntityIdSchema,
  EntityIdStringSchema,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { getAppListSortSpec } from '@fastgpt/global/core/app/constants';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn
} from '../../../oceanbase/base';
import { omitUndefinedFields, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  assertValidAgentSkillDeleteBatchSize,
  assertValidAgentSkillSubtreeMaxDepth,
  collectOrderedSubtreeNodes,
  DEFAULT_AGENT_SKILL_DELETE_BATCH_SIZE,
  normalizeAgentSkillPageLimit,
  normalizeAgentSkillPageOffset
} from '../../_shared/agentSkill';
import {
  AgentSkillAvatarSnapshotReadSchema,
  AgentSkillFieldNames,
  AgentSkillFolderListItemReadSchema,
  AgentSkillFolderPathNodeReadSchema,
  AgentSkillListItemReadSchema,
  AgentSkillNameStatusReadSchema,
  AgentSkillNodeReadSchema,
  AgentSkillReadSchema,
  AgentSkillScopeReadSchema,
  AgentSkillSummaryReadSchema,
  AgentSkillTransferItemReadSchema,
  AgentSkillTreeLinkReadSchema,
  BindAgentSkillCurrentVersionWriteSchema,
  CreateAgentSkillWriteSchema,
  UpdateAgentSkillMetadataWriteSchema,
  type AgentSkillAvatarSnapshotDTO,
  type AgentSkillDTO,
  type AgentSkillField,
  type AgentSkillFolderListItemDTO,
  type AgentSkillFolderPathNodeDTO,
  type AgentSkillListItemDTO,
  type AgentSkillNameStatusDTO,
  type AgentSkillNodeDTO,
  type AgentSkillRepository,
  type AgentSkillScopeDTO,
  type AgentSkillSummaryDTO,
  type AgentSkillTransferItemDTO,
  type AgentSkillTreeLinkDTO,
  type BindAgentSkillCurrentVersionWriteInput,
  type CreateAgentSkillWriteInput,
  type ListActiveAgentSkillsQuery,
  type UpdateAgentSkillMetadataWriteInput
} from '../repo.type';
import {
  AgentSkillCategoryTableName,
  AgentSkillTableName,
  type AgentSkillDatabase,
  type AgentSkillOceanBaseRow
} from './table';

const AgentSkillIdReadSchema = z.object({
  _id: EntityIdSchema
});

const AgentSkillTeamDeletionRootReadSchema = AgentSkillReadSchema.pick({
  _id: true,
  teamId: true,
  parentId: true
});

const AgentSkillTeamScopeOnlyReadSchema = AgentSkillReadSchema.pick({
  _id: true,
  teamId: true
});

const AGENT_SKILL_BASE_COLUMNS = [
  '_id',
  'parent_id',
  'type',
  'inherit_permission',
  'source',
  'name',
  'description',
  'avatar',
  'team_id',
  'tmb_id',
  'create_time',
  'update_time',
  'delete_time',
  'current_version_id',
  'creation_status',
  'creation_error'
] as const;

const AGENT_SKILL_FULL_COLUMNS = [
  ...AGENT_SKILL_BASE_COLUMNS,
  'current_runtime_skills_json'
] as const;

const AGENT_SKILL_BASE_QUALIFIED_COLUMNS = [
  'agent_skills._id',
  'agent_skills.parent_id',
  'agent_skills.type',
  'agent_skills.inherit_permission',
  'agent_skills.source',
  'agent_skills.name',
  'agent_skills.description',
  'agent_skills.avatar',
  'agent_skills.team_id',
  'agent_skills.tmb_id',
  'agent_skills.create_time',
  'agent_skills.update_time',
  'agent_skills.delete_time',
  'agent_skills.current_version_id',
  'agent_skills.creation_status',
  'agent_skills.creation_error'
] as const;

const AGENT_SKILL_FULL_QUALIFIED_COLUMNS = [
  ...AGENT_SKILL_BASE_QUALIFIED_COLUMNS,
  'agent_skills.current_runtime_skills_json'
] as const;

const AGENT_SKILL_BASE_DERIVED_COLUMNS = [
  's._id',
  's.parent_id',
  's.type',
  's.inherit_permission',
  's.source',
  's.name',
  's.description',
  's.avatar',
  's.team_id',
  's.tmb_id',
  's.create_time',
  's.update_time',
  's.delete_time',
  's.current_version_id',
  's.creation_status',
  's.creation_error'
] as const;

const AGENT_SKILL_FULL_DERIVED_COLUMNS = [
  ...AGENT_SKILL_BASE_DERIVED_COLUMNS,
  's.current_runtime_skills_json'
] as const;

const foldJoinedSkillRows = <TRow extends { _id: string; category: string | null }>(
  joinedRows: readonly TRow[]
): Array<{ row: Omit<TRow, 'category'>; categories: string[] }> => {
  const byId = new Map<string, { row: Omit<TRow, 'category'>; categories: string[] }>();
  for (const joined of joinedRows) {
    const existing = byId.get(joined._id);
    if (existing !== undefined) {
      if (joined.category !== null && joined.category !== undefined) {
        existing.categories.push(joined.category);
      }
      continue;
    }
    const { category, ...row } = joined;
    byId.set(joined._id, {
      row,
      categories: category !== null && category !== undefined ? [category] : []
    });
  }
  return Array.from(byId.values());
};

type AgentSkillBaseRow = Pick<AgentSkillOceanBaseRow, (typeof AGENT_SKILL_BASE_COLUMNS)[number]>;
type AgentSkillFullRow = Pick<AgentSkillOceanBaseRow, (typeof AGENT_SKILL_FULL_COLUMNS)[number]>;

const AGENT_SKILL_FIELD_TO_OB_COLUMN: Record<
  Exclude<AgentSkillField, '_id' | 'category'>,
  keyof AgentSkillOceanBaseRow
> = {
  parentId: 'parent_id',
  type: 'type',
  inheritPermission: 'inherit_permission',
  source: 'source',
  name: 'name',
  description: 'description',
  avatar: 'avatar',
  teamId: 'team_id',
  tmbId: 'tmb_id',
  createTime: 'create_time',
  updateTime: 'update_time',
  deleteTime: 'delete_time',
  currentVersionId: 'current_version_id',
  currentRuntimeSkills: 'current_runtime_skills_json',
  creationStatus: 'creation_status',
  creationError: 'creation_error'
};

const STREAM_BATCH_SIZE = 100;
const LIST_ACTIVE_PARAM_BUDGET = 900;

const compareUtf8Bytes = (a: string, b: string): number =>
  Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

const compareNullableDate = (a: Date | null, b: Date | null, dir: 1 | -1): number => {
  const aMs = a instanceof Date ? a.getTime() : null;
  const bMs = b instanceof Date ? b.getTime() : null;
  if (aMs === bMs) {
    return 0;
  }
  if (aMs === null) {
    return dir === 1 ? -1 : 1;
  }
  if (bMs === null) {
    return dir === 1 ? 1 : -1;
  }
  return dir === 1 ? aMs - bMs : bMs - aMs;
};

const mapTinyIntBoolean = (raw: number | null | undefined): boolean | number | null | undefined => {
  if (raw === 1) {
    return true;
  }
  if (raw === 0) {
    return false;
  }
  return raw;
};

const dedupeStrings = (values: readonly string[]): string[] => Array.from(new Set(values));

const escapeSqlLike = (pattern: string): string => pattern.replace(/[!%_]/g, (ch) => `!${ch}`);

const pickObFieldValue = (
  field: Exclude<AgentSkillField, '_id' | 'category'>,
  row: Partial<AgentSkillOceanBaseRow>
): unknown => {
  switch (field) {
    case 'parentId':
      return row.parent_id;
    case 'type':
      return row.type;
    case 'inheritPermission':
      return mapTinyIntBoolean(row.inherit_permission);
    case 'source':
      return row.source;
    case 'name':
      return row.name;
    case 'description':
      return row.description;
    case 'avatar':
      return row.avatar ?? undefined;
    case 'teamId':
      return row.team_id ?? undefined;
    case 'tmbId':
      return row.tmb_id ?? undefined;
    case 'createTime':
      return row.create_time;
    case 'updateTime':
      return row.update_time;
    case 'deleteTime':
      return row.delete_time;
    case 'currentVersionId':
      return row.current_version_id ?? undefined;
    case 'currentRuntimeSkills':
      return parseOceanBaseJsonColumn(row.current_runtime_skills_json);
    case 'creationStatus':
      return row.creation_status;
    case 'creationError':
      return row.creation_error ?? undefined;
  }
};

/** AgentSkill 仓储的 OceanBase（Kysely + mysql2）策略实现（含 `agent_skill_categories` 强关系子表同步）。 */
export class OceanBaseAgentSkillRepository
  extends OceanBaseRepositoryBase<
    AgentSkillDatabase,
    typeof AgentSkillTableName,
    typeof AgentSkillReadSchema
  >
  implements AgentSkillRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AgentSkillTableName,
      readSchema: AgentSkillReadSchema,
      runtime
    });
  }

  private mapBaseRow(
    row: AgentSkillBaseRow,
    categories: readonly string[],
    runtimeSkills?: unknown
  ) {
    return omitUndefinedFields({
      _id: row._id,
      parentId: row.parent_id,
      type: row.type,
      inheritPermission: mapTinyIntBoolean(row.inherit_permission),
      source: row.source,
      name: row.name,
      description: row.description,
      avatar: row.avatar ?? undefined,
      teamId: row.team_id ?? undefined,
      tmbId: row.tmb_id ?? undefined,
      category: categories,
      createTime: row.create_time,
      updateTime: row.update_time,
      deleteTime: row.delete_time,
      currentVersionId: row.current_version_id ?? undefined,
      currentRuntimeSkills: runtimeSkills,
      creationStatus: row.creation_status,
      creationError: row.creation_error ?? undefined
    });
  }

  private mapFullRow(row: AgentSkillFullRow, categories: readonly string[]) {
    return this.mapBaseRow(
      row,
      categories,
      parseOceanBaseJsonColumn(row.current_runtime_skills_json)
    );
  }

  private async loadCategoryMap({
    executor,
    skillIds
  }: {
    executor: Kysely<AgentSkillDatabase>;
    skillIds: readonly string[];
  }): Promise<Map<string, string[]>> {
    const uniqueIds = dedupeStrings(skillIds);
    const map = new Map<string, string[]>();
    if (uniqueIds.length === 0) {
      return map;
    }

    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(AgentSkillCategoryTableName)
        .select(['skill_id', 'category'])
        .where('skill_id', 'in', chunk)
        .orderBy('skill_id', 'asc')
        .orderBy('position', 'asc')
        .execute();

      for (const row of rows) {
        const list = map.get(row.skill_id);
        if (list !== undefined) {
          list.push(row.category);
        } else {
          map.set(row.skill_id, [row.category]);
        }
      }
    }

    return map;
  }

  private async replaceCategories({
    skillId,
    categories,
    tx,
    executor
  }: {
    skillId: string;
    categories: readonly string[];
    tx: DbSession;
    executor: Kysely<AgentSkillDatabase>;
  }): Promise<void> {
    await executor
      .deleteFrom(AgentSkillCategoryTableName)
      .where('skill_id', '=', skillId)
      .execute();

    if (categories.length === 0) {
      return;
    }

    await this.insertChunked({
      table: AgentSkillCategoryTableName,
      rows: categories.map((category, position) => ({
        skill_id: skillId,
        category,
        position
      })),
      tx
    });
  }

  private resolveTeamOrSystemScope({
    teamId,
    allowSystem = false
  }: {
    teamId?: string;
    allowSystem?: boolean;
  }): { hasFilter: false } | { hasFilter: true; teamId: string; allowSystem: boolean } | null {
    if (teamId === undefined) {
      return { hasFilter: false };
    }
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }
    return {
      hasFilter: true,
      teamId: normalizedTeamId,
      allowSystem
    };
  }

  private resolveSubtreeSpec(fields?: readonly AgentSkillField[]): {
    needsCategory: boolean;
    requestedNonCategoryFields: Exclude<AgentSkillField, '_id' | 'category'>[];
    selectColumns: (keyof AgentSkillOceanBaseRow)[];
    nonCategorySchema: z.ZodType<Partial<AgentSkillDTO> & { _id: string }>;
    finalSchema: z.ZodType<Partial<AgentSkillDTO> & { _id: string }>;
  } {
    const useAllFields = fields === undefined || fields.length === 0;
    if (useAllFields) {
      return {
        needsCategory: true,
        requestedNonCategoryFields: AgentSkillFieldNames.filter(
          (field): field is Exclude<AgentSkillField, '_id' | 'category'> =>
            field !== '_id' && field !== 'category'
        ),
        selectColumns: [...AGENT_SKILL_FULL_COLUMNS],
        nonCategorySchema: AgentSkillReadSchema.omit({ category: true }),
        finalSchema: AgentSkillReadSchema
      };
    }

    let needsCategory = false;
    const seenCols = new Set<keyof AgentSkillOceanBaseRow>(['_id']);
    const selectColumns: (keyof AgentSkillOceanBaseRow)[] = ['_id'];
    const requestedNonCategoryFields: Exclude<AgentSkillField, '_id' | 'category'>[] = [];
    const nonCategoryPickMask: { _id: true } & { [K in AgentSkillField]?: true } = { _id: true };
    const finalPickMask: { _id: true } & { [K in AgentSkillField]?: true } = { _id: true };

    for (const field of fields) {
      if (!Object.hasOwn(AgentSkillReadSchema.shape, field)) {
        continue;
      }
      finalPickMask[field] = true;
      if (field === '_id') {
        continue;
      }
      if (field === 'category') {
        needsCategory = true;
        continue;
      }
      nonCategoryPickMask[field] = true;
      if (!requestedNonCategoryFields.includes(field)) {
        requestedNonCategoryFields.push(field);
      }
      const obCol = AGENT_SKILL_FIELD_TO_OB_COLUMN[field];
      if (!seenCols.has(obCol)) {
        seenCols.add(obCol);
        selectColumns.push(obCol);
      }
    }

    return {
      needsCategory,
      requestedNonCategoryFields,
      selectColumns,
      nonCategorySchema: AgentSkillReadSchema.pick(nonCategoryPickMask),
      finalSchema: AgentSkillReadSchema.pick(finalPickMask)
    };
  }

  async *iterateDeletionRoots(params?: { teamId?: string }) {
    const executor = this.readDb();
    const hasTeamScope = params?.teamId !== undefined;
    const normalizedTeamId =
      params?.teamId !== undefined ? this.tryNormalizeId(params.teamId) : undefined;
    if (normalizedTeamId === null) {
      return;
    }

    let lastId: string | undefined;
    for (;;) {
      let query = executor
        .selectFrom(`${AgentSkillTableName} as r`)
        .select(['r._id', 'r.team_id', 'r.parent_id'])
        .where('r.delete_time', 'is not', null);
      if (hasTeamScope && normalizedTeamId !== undefined) {
        query = query.where('r.team_id', '=', normalizedTeamId);
      } else {
        query = query
          .where('r.team_id', 'is not', null)
          .where('r.source', '=', AgentSkillSourceEnum.personal);
      }
      query = query.where((eb) => {
        let existsQuery = eb
          .selectFrom(`${AgentSkillTableName} as p`)
          .select('p._id')
          .whereRef('p._id', '=', 'r.parent_id')
          .whereRef('p.team_id', '=', 'r.team_id')
          .where('p.delete_time', 'is not', null);
        if (hasTeamScope && normalizedTeamId !== undefined) {
          existsQuery = existsQuery.where('p.team_id', '=', normalizedTeamId);
        } else {
          existsQuery = existsQuery.where('p.source', '=', AgentSkillSourceEnum.personal);
        }
        return eb.not(eb.exists(existsQuery));
      });

      if (lastId !== undefined) {
        query = query.where('r._id', '>', lastId);
      }

      const rawRows = await query.orderBy('r._id', 'asc').limit(STREAM_BATCH_SIZE).execute();
      if (rawRows.length === 0) {
        return;
      }

      const lastRow = rawRows[rawRows.length - 1];
      if (lastRow !== undefined) {
        lastId = lastRow._id;
      }

      if (hasTeamScope) {
        for (const row of rawRows) {
          const parsed = this.parseRow(
            {
              _id: row._id,
              teamId: row.team_id,
              parentId: row.parent_id
            },
            AgentSkillTeamDeletionRootReadSchema
          );
          if (parsed.teamId) {
            yield { _id: parsed._id, teamId: parsed.teamId };
          }
        }
      } else {
        const parsedRows = this.parseList(
          rawRows.map((row) => ({
            _id: row._id,
            teamId: row.team_id
          })),
          AgentSkillTeamScopeOnlyReadSchema
        );
        for (const parsed of parsedRows) {
          if (parsed.teamId) {
            yield { _id: parsed._id, teamId: parsed.teamId };
          }
        }
      }

      if (rawRows.length < STREAM_BATCH_SIZE) {
        return;
      }
    }
  }

  async create({
    data,
    tx
  }: {
    data: CreateAgentSkillWriteInput;
  } & DbWriteOptions): Promise<AgentSkillDTO> {
    const executor = this.db(tx);
    const parsed = CreateAgentSkillWriteSchema.parse(data);
    const now = new Date();
    const id = parsed.id ?? createEntityId();
    const parentId = parsed.parentId ?? null;
    const type = parsed.type ?? AgentSkillTypeEnum.skill;
    const inheritPermission = parsed.inheritPermission ?? true;
    const description = parsed.description ?? '';
    const categories = [...(parsed.category ?? [])];
    const createTime = parsed.createTime ?? now;
    const updateTime = parsed.updateTime ?? now;
    const currentRuntimeSkills = parsed.currentRuntimeSkills ?? [];
    const creationStatus = parsed.creationStatus ?? AgentSkillCreationStatusEnum.ready;

    const mainRow = {
      _id: id,
      parent_id: parentId,
      type,
      inherit_permission: inheritPermission ? 1 : 0,
      source: parsed.source,
      name: parsed.name,
      description,
      avatar: parsed.avatar ?? null,
      team_id: parsed.teamId ?? null,
      tmb_id: parsed.tmbId ?? null,
      create_time: createTime,
      update_time: updateTime,
      delete_time: null,
      current_version_id: parsed.currentVersionId ?? null,
      current_runtime_skills_json: JSON.stringify(currentRuntimeSkills),
      creation_status: creationStatus,
      creation_error: parsed.creationError ?? null
    };

    if (categories.length === 0) {
      await this.withUniqueConflict(
        () => executor.insertInto(AgentSkillTableName).values(mainRow).execute(),
        { table: AgentSkillTableName }
      );
    } else {
      await this.runWithTx({
        tx,
        fn: async (txExecutor, activeTx) => {
          await this.withUniqueConflict(
            () => txExecutor.insertInto(AgentSkillTableName).values(mainRow).execute(),
            { table: AgentSkillTableName }
          );
          await this.insertChunked({
            table: AgentSkillCategoryTableName,
            rows: categories.map((category, position) => ({
              skill_id: id,
              category,
              position
            })),
            tx: activeTx
          });
        }
      });
    }

    return this.parseRow(
      omitUndefinedFields({
        _id: id,
        parentId,
        type,
        inheritPermission,
        source: parsed.source,
        name: parsed.name,
        description,
        avatar: parsed.avatar,
        teamId: parsed.teamId,
        tmbId: parsed.tmbId,
        category: categories,
        createTime,
        updateTime,
        deleteTime: null,
        currentVersionId: parsed.currentVersionId,
        currentRuntimeSkills,
        creationStatus,
        creationError: parsed.creationError
      })
    );
  }

  async findActiveById({
    id,
    teamId,
    allowSystem = false,
    includeRuntimeSkills = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId?: string;
    allowSystem?: boolean;
    includeRuntimeSkills?: boolean;
  } & DbReadOptions): Promise<AgentSkillListItemDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const teamScope = this.resolveTeamOrSystemScope({ teamId, allowSystem });
    if (teamScope === null) {
      return null;
    }

    let baseQuery = executor
      .selectFrom(AgentSkillTableName)
      .leftJoin(
        AgentSkillCategoryTableName,
        `${AgentSkillCategoryTableName}.skill_id`,
        `${AgentSkillTableName}._id`
      )
      .where(`${AgentSkillTableName}._id`, '=', normalizedId)
      .where(`${AgentSkillTableName}.delete_time`, 'is', null);

    if (teamScope.hasFilter) {
      baseQuery = teamScope.allowSystem
        ? baseQuery.where((eb) =>
            eb.or([
              eb(`${AgentSkillTableName}.team_id`, '=', teamScope.teamId),
              eb(`${AgentSkillTableName}.source`, '=', AgentSkillSourceEnum.system)
            ])
          )
        : baseQuery.where(`${AgentSkillTableName}.team_id`, '=', teamScope.teamId);
    }

    // 单条 LEFT JOIN 读取主表与分类子表，避免并发 updateMetadataById（改名 + 换分类）造成跨版本撕裂。
    if (includeRuntimeSkills) {
      const joinedRows = await baseQuery
        .select([...AGENT_SKILL_FULL_QUALIFIED_COLUMNS, `${AgentSkillCategoryTableName}.category`])
        .orderBy(`${AgentSkillCategoryTableName}.position`, 'asc')
        .execute();
      const first = foldJoinedSkillRows(joinedRows)[0];
      if (first === undefined) {
        return null;
      }
      return this.parseNullable(this.mapFullRow(first.row, first.categories), AgentSkillReadSchema);
    }

    const joinedRows = await baseQuery
      .select([...AGENT_SKILL_BASE_QUALIFIED_COLUMNS, `${AgentSkillCategoryTableName}.category`])
      .orderBy(`${AgentSkillCategoryTableName}.position`, 'asc')
      .execute();
    const first = foldJoinedSkillRows(joinedRows)[0];
    if (first === undefined) {
      return null;
    }
    return this.parseNullable(
      this.mapBaseRow(first.row, first.categories),
      AgentSkillListItemReadSchema
    );
  }

  async findActiveTeamScopeById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
  } & DbReadOptions): Promise<AgentSkillScopeDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AgentSkillTableName)
      .select(['_id', 'team_id'])
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? omitUndefinedFields({ _id: row._id, teamId: row.team_id ?? undefined })
        : undefined,
      AgentSkillScopeReadSchema
    );
  }

  async findNodeById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
  } & DbReadOptions): Promise<AgentSkillNodeDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AgentSkillTableName)
      .select([
        '_id',
        'team_id',
        'tmb_id',
        'parent_id',
        'type',
        'source',
        'name',
        'avatar',
        'inherit_permission',
        'delete_time'
      ])
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? omitUndefinedFields({
            _id: row._id,
            teamId: row.team_id ?? undefined,
            tmbId: row.tmb_id ?? undefined,
            parentId: row.parent_id,
            type: row.type,
            source: row.source,
            name: row.name,
            avatar: row.avatar ?? undefined,
            inheritPermission: mapTinyIntBoolean(row.inherit_permission),
            deleteTime: row.delete_time
          })
        : undefined,
      AgentSkillNodeReadSchema
    );
  }

  async findFolderPathNodeById({
    id,
    teamId,
    type,
    source,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    type?: AgentSkillTypeEnum;
    source?: AgentSkillSourceEnum;
  } & DbReadOptions): Promise<AgentSkillFolderPathNodeDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    let query = executor
      .selectFrom(AgentSkillTableName)
      .select(['_id', 'parent_id', 'name'])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('delete_time', 'is', null);
    if (type !== undefined) {
      query = query.where('type', '=', type);
    }
    if (source !== undefined) {
      query = query.where('source', '=', source);
    }
    const row = await query.executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            parentId: row.parent_id,
            name: row.name
          }
        : undefined,
      AgentSkillFolderPathNodeReadSchema
    );
  }

  async findTreeLinkById({
    id,
    teamId,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId?: string;
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<AgentSkillTreeLinkDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return null;
    }

    let query = executor
      .selectFrom(AgentSkillTableName)
      .select(['_id', 'parent_id', 'type', 'inherit_permission'])
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    if (!includeDeleted) {
      query = query.where('delete_time', 'is', null);
    }
    const row = await query.executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            parentId: row.parent_id,
            type: row.type,
            inheritPermission: mapTinyIntBoolean(row.inherit_permission)
          }
        : undefined,
      AgentSkillTreeLinkReadSchema
    );
  }

  async findSummariesByIds({
    ids,
    teamId,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    teamId?: string;
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<AgentSkillSummaryDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return [];
    }

    const results: AgentSkillSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      let query = executor
        .selectFrom(AgentSkillTableName)
        .select(['_id', 'name', 'avatar', 'type', 'delete_time'])
        .where('_id', 'in', chunk);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      if (!includeDeleted) {
        query = query.where('delete_time', 'is', null);
      }
      const rows = await query.execute();

      for (const row of rows) {
        results.push(
          this.parseRow(
            omitUndefinedFields({
              _id: row._id,
              name: row.name,
              avatar: row.avatar ?? undefined,
              type: row.type,
              deleteTime: row.delete_time
            }),
            AgentSkillSummaryReadSchema
          )
        );
      }
    }

    return results;
  }

  async findNameStatusesByIds({
    ids,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<AgentSkillNameStatusDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: AgentSkillNameStatusDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(AgentSkillTableName)
        .select(['_id', 'name', 'delete_time'])
        .where('_id', 'in', chunk)
        .$if(!includeDeleted, (qb) => qb.where('delete_time', 'is', null))
        .execute();

      for (const row of rows) {
        results.push(
          this.parseRow(
            omitUndefinedFields({
              _id: row._id,
              name: row.name ?? undefined,
              deleteTime: row.delete_time
            }),
            AgentSkillNameStatusReadSchema
          )
        );
      }
    }

    return results;
  }

  async findActiveIdsByIds({
    ids,
    teamId,
    allowSystem = false,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    teamId?: string;
    allowSystem?: boolean;
  } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const teamScope = this.resolveTeamOrSystemScope({ teamId, allowSystem });
    if (teamScope === null) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      let query = executor
        .selectFrom(AgentSkillTableName)
        .select(['_id'])
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null);

      if (teamScope.hasFilter) {
        query = teamScope.allowSystem
          ? query.where((eb) =>
              eb.or([
                eb('team_id', '=', teamScope.teamId),
                eb('source', '=', AgentSkillSourceEnum.system)
              ])
            )
          : query.where('team_id', '=', teamScope.teamId);
      }

      const rows = await query.execute();
      for (const row of rows) {
        results.push(this.parseRow({ _id: row._id }, AgentSkillIdReadSchema)._id);
      }
    }

    return results;
  }

  async findDeletedIdsByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    teamId?: string;
  } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      let query = executor
        .selectFrom(AgentSkillTableName)
        .select(['_id'])
        .where('_id', 'in', chunk)
        .where('delete_time', 'is not', null);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const rows = await query.execute();

      for (const row of rows) {
        results.push(this.parseRow({ _id: row._id }, AgentSkillIdReadSchema)._id);
      }
    }

    return results;
  }

  async findChildrenLinksByParentIds({
    teamId,
    parentIds,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    parentIds: readonly string[];
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<AgentSkillTreeLinkDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueParentIds = toUniqueEntityIds(parentIds);
    if (normalizedTeamId === null || uniqueParentIds.length === 0) {
      return [];
    }

    const results: AgentSkillTreeLinkDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueParentIds)) {
      const rows = await executor
        .selectFrom(AgentSkillTableName)
        .select(['_id', 'parent_id', 'type', 'inherit_permission'])
        .where('team_id', '=', normalizedTeamId)
        .where('parent_id', 'in', chunk)
        .$if(!includeDeleted, (qb) => qb.where('delete_time', 'is', null))
        .execute();

      for (const row of rows) {
        results.push(
          this.parseRow(
            {
              _id: row._id,
              parentId: row.parent_id,
              type: row.type,
              inheritPermission: mapTinyIntBoolean(row.inherit_permission)
            },
            AgentSkillTreeLinkReadSchema
          )
        );
      }
    }

    return results;
  }

  findSubtree<TField extends AgentSkillField>(
    params: {
      teamId: string;
      skillId: string;
      fields: readonly [TField, ...TField[]];
      includeDeleted?: boolean;
      maxDepth?: number | null;
    } & DbReadOptions
  ): Promise<Array<Pick<AgentSkillDTO, '_id' | TField>>>;
  findSubtree(
    params: {
      teamId: string;
      skillId: string;
      fields?: undefined;
      includeDeleted?: boolean;
      maxDepth?: number | null;
    } & DbReadOptions
  ): Promise<AgentSkillDTO[]>;
  findSubtree(
    params: {
      teamId: string;
      skillId: string;
      fields?: readonly AgentSkillField[];
      includeDeleted?: boolean;
      maxDepth?: number | null;
    } & DbReadOptions
  ): Promise<Array<Partial<AgentSkillDTO> & { _id: string }>>;
  async findSubtree({
    teamId,
    skillId,
    fields,
    includeDeleted = false,
    maxDepth = defaultSubtreeMaxDepth,
    tx,
    useReadReplica
  }: {
    teamId: string;
    skillId: string;
    fields?: readonly AgentSkillField[];
    includeDeleted?: boolean;
    maxDepth?: number | null;
  } & DbReadOptions): Promise<Array<Partial<AgentSkillDTO> & { _id: string }>> {
    const executor = this.readDb({ tx, useReadReplica });
    assertValidAgentSkillSubtreeMaxDepth(maxDepth);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedRootId = this.tryNormalizeId(skillId);
    if (normalizedTeamId === null || normalizedRootId === null) {
      return [];
    }

    const {
      needsCategory,
      requestedNonCategoryFields,
      selectColumns,
      nonCategorySchema,
      finalSchema
    } = this.resolveSubtreeSpec(fields);

    const mapNodePayload = (row: Partial<AgentSkillOceanBaseRow>) => {
      const mapped: { [key: string]: unknown; _id: unknown } = {
        _id: row._id
      };
      for (const field of requestedNonCategoryFields) {
        mapped[field] = pickObFieldValue(field, row);
      }
      return omitUndefinedFields(mapped);
    };

    const queryColumns: (keyof AgentSkillOceanBaseRow)[] = selectColumns.includes('parent_id')
      ? selectColumns
      : [...selectColumns, 'parent_id'];

    const rootRow = await executor
      .selectFrom(AgentSkillTableName)
      .select(selectColumns)
      .where('_id', '=', normalizedRootId)
      .where('team_id', '=', normalizedTeamId)
      .$if(!includeDeleted, (qb) => qb.where('delete_time', 'is', null))
      .executeTakeFirst();

    if (rootRow === undefined) {
      return [];
    }

    const parsedRoot = this.parseRow(mapNodePayload(rootRow), nonCategorySchema);
    const visited = new Set<string>([parsedRoot._id]);
    const childrenByParent = new Map<string, Array<Partial<AgentSkillDTO> & { _id: string }>>();

    // 按层分批 IN 查询子节点并限制深度，避免 O(N) 串行查询或超深/损坏树拖垮请求。
    let frontier: string[] = [parsedRoot._id];
    let depth = 0;
    while (frontier.length > 0) {
      depth += 1;
      const nextFrontier: string[] = [];
      for (const chunk of this.chunkBatch(frontier)) {
        let query = executor
          .selectFrom(AgentSkillTableName)
          .select(queryColumns)
          .where('team_id', '=', normalizedTeamId)
          .where('parent_id', 'in', chunk);
        if (!includeDeleted) {
          query = query.where('delete_time', 'is', null);
        }
        const childRows = await query.orderBy('_id', 'asc').execute();

        for (const childRow of childRows) {
          const parentId = childRow.parent_id;
          if (parentId === null || visited.has(childRow._id)) {
            continue;
          }
          if (maxDepth !== null && depth > maxDepth) {
            throw new Error(`Agent skill subtree exceeded maximum depth (${maxDepth})`);
          }
          const parsedChild = this.parseRow(mapNodePayload(childRow), nonCategorySchema);
          visited.add(parsedChild._id);
          const siblings = childrenByParent.get(parentId);
          if (siblings !== undefined) {
            siblings.push(parsedChild);
          } else {
            childrenByParent.set(parentId, [parsedChild]);
          }
          nextFrontier.push(parsedChild._id);
        }
      }
      frontier = nextFrontier;
    }

    const collectedNodes = collectOrderedSubtreeNodes({ root: parsedRoot, childrenByParent });

    if (!needsCategory) {
      return collectedNodes;
    }

    const categoryMap = await this.loadCategoryMap({
      executor,
      skillIds: collectedNodes.map((node) => node._id)
    });

    return collectedNodes.map((node) =>
      this.parseRow(
        {
          ...node,
          category: categoryMap.get(node._id) ?? []
        },
        finalSchema
      )
    );
  }

  async listActivePersonalFolders({
    teamId,
    tx,
    useReadReplica
  }: {
    teamId: string;
  } & DbReadOptions): Promise<AgentSkillFolderListItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(AgentSkillTableName)
      .select(['_id', 'parent_id', 'name', 'avatar'])
      .where('team_id', '=', normalizedTeamId)
      .where('source', '=', AgentSkillSourceEnum.personal)
      .where('type', '=', AgentSkillTypeEnum.folder)
      .where('delete_time', 'is', null)
      .execute();

    return this.parseList(
      rows.map((row) =>
        omitUndefinedFields({
          _id: row._id,
          parentId: row.parent_id,
          name: row.name,
          avatar: row.avatar ?? undefined
        })
      ),
      AgentSkillFolderListItemReadSchema
    );
  }

  async listTeamTransferItems({
    teamId,
    tmbId,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId?: string;
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<AgentSkillTransferItemDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const normalizedTmbId = tmbId !== undefined ? this.tryNormalizeId(tmbId) : undefined;
    if (normalizedTmbId === null) {
      return [];
    }

    let query = executor
      .selectFrom(AgentSkillTableName)
      .select(['_id', 'name', 'type', 'delete_time'])
      .where('team_id', '=', normalizedTeamId);
    if (normalizedTmbId !== undefined) {
      query = query.where('tmb_id', '=', normalizedTmbId);
    }
    if (!includeDeleted) {
      query = query.where('delete_time', 'is', null);
    }
    const rows = await query.execute();

    return rows.map((row) =>
      this.parseRow(
        {
          _id: row._id,
          name: row.name,
          type: row.type,
          deleteTime: row.delete_time
        },
        AgentSkillTransferItemReadSchema
      )
    );
  }

  async listTeamIds({
    teamId,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(AgentSkillTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId)
      .$if(!includeDeleted, (qb) => qb.where('delete_time', 'is', null))
      .execute();

    return rows.map((row) => this.parseRow({ _id: row._id }, AgentSkillIdReadSchema)._id);
  }

  async countByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const row = await executor
      .selectFrom(AgentSkillTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  async *iteratePendingCreationSkills(
    params: DbReadOptions = {}
  ): AsyncGenerator<AgentSkillScopeDTO> {
    const executor = this.readDb({ tx: params.tx, useReadReplica: false });

    let lastId: string | undefined;
    for (;;) {
      let query = executor
        .selectFrom(AgentSkillTableName)
        .select(['_id', 'team_id', 'tmb_id'])
        .where('source', '=', AgentSkillSourceEnum.personal)
        .where((eb) => eb.or([eb('type', '=', AgentSkillTypeEnum.skill), eb('type', 'is', null)]))
        .where('creation_status', '=', AgentSkillCreationStatusEnum.creating)
        .where('current_version_id', 'is', null)
        .where('delete_time', 'is', null);

      if (lastId !== undefined) {
        query = query.where('_id', '>', lastId);
      }

      const rawRows = await query.orderBy('_id', 'asc').limit(STREAM_BATCH_SIZE).execute();
      if (rawRows.length === 0) {
        return;
      }

      const lastRow = rawRows[rawRows.length - 1];
      if (lastRow !== undefined) {
        lastId = lastRow._id;
      }

      const parsedRows = this.parseList(
        rawRows.map((row) =>
          omitUndefinedFields({
            _id: row._id,
            teamId: row.team_id ?? undefined,
            tmbId: row.tmb_id ?? undefined
          })
        ),
        AgentSkillScopeReadSchema
      );
      for (const parsed of parsedRows) {
        yield parsed;
      }

      if (rawRows.length < STREAM_BATCH_SIZE) {
        return;
      }
    }
  }

  async existsActivePersonalSkillInFolders({
    teamId,
    skillIds,
    parentIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    skillIds: readonly string[];
    parentIds: readonly string[];
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueSkillIds = toUniqueEntityIds(skillIds);
    const uniqueParentIds = toUniqueEntityIds(parentIds);
    if (normalizedTeamId === null || uniqueSkillIds.length === 0 || uniqueParentIds.length === 0) {
      return false;
    }

    for (const parentChunk of this.chunkBatch(uniqueParentIds)) {
      for (const skillChunk of this.chunkBatch(uniqueSkillIds)) {
        const hit = await executor
          .selectFrom(AgentSkillTableName)
          .select(['_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('source', '=', AgentSkillSourceEnum.personal)
          .where('delete_time', 'is', null)
          .where('_id', 'in', skillChunk)
          .where('parent_id', 'in', parentChunk)
          .limit(1)
          .executeTakeFirst();

        if (hit !== undefined) {
          return true;
        }
      }
    }

    return false;
  }

  async listActive({
    teamId,
    allowSystem = false,
    source,
    ids,
    allowedIds,
    category,
    type,
    tmbIds,
    creationStatus,
    searchKey,
    parentScope,
    sort,
    offset,
    limit,
    paged = false,
    includeTotal = true,
    includeRuntimeSkills = false,
    tx,
    useReadReplica
  }: ListActiveAgentSkillsQuery): Promise<{ list: AgentSkillListItemDTO[]; total: number }> {
    const executor = this.readDb({ tx, useReadReplica });

    let resolvedSources: readonly string[] | undefined;
    if (source !== undefined) {
      resolvedSources = typeof source === 'string' ? [source] : dedupeStrings(source);
      if (resolvedSources.length === 0) {
        return { list: [], total: 0 };
      }
    }

    const teamScope = this.resolveTeamOrSystemScope({ teamId, allowSystem });
    if (teamScope === null) {
      return { list: [], total: 0 };
    }

    let effectiveIds: readonly string[] | undefined;
    if (ids !== undefined || allowedIds !== undefined) {
      const validIds = ids !== undefined ? toUniqueEntityIds(ids) : undefined;
      const validAllowedIds = allowedIds !== undefined ? toUniqueEntityIds(allowedIds) : undefined;

      if (
        (validIds !== undefined && validIds.length === 0) ||
        (validAllowedIds !== undefined && validAllowedIds.length === 0)
      ) {
        return { list: [], total: 0 };
      }

      if (validIds !== undefined && validAllowedIds !== undefined) {
        const allowedSet = new Set(validAllowedIds);
        effectiveIds = validIds.filter((id) => allowedSet.has(id));
      } else {
        effectiveIds = validIds ?? validAllowedIds ?? [];
      }

      if (effectiveIds.length === 0) {
        return { list: [], total: 0 };
      }
    }

    let validTmbIds: readonly string[] | undefined;
    if (tmbIds !== undefined) {
      validTmbIds = toUniqueEntityIds(tmbIds);
      if (validTmbIds.length === 0) {
        return { list: [], total: 0 };
      }
    }

    let parentScopeMode:
      | { kind: 'null' }
      | { kind: 'eq'; id: string }
      | { kind: 'in'; ids: readonly string[]; includeRoot: boolean }
      | undefined;
    if (parentScope !== undefined) {
      if (parentScope.mode === 'exact') {
        if (parentScope.parentId === null) {
          parentScopeMode = { kind: 'null' };
        } else {
          const normalizedParentId = this.tryNormalizeId(parentScope.parentId);
          if (normalizedParentId === null) {
            return { list: [], total: 0 };
          }
          parentScopeMode = { kind: 'eq', id: normalizedParentId };
        }
      } else {
        const validParentIds = toUniqueEntityIds(parentScope.parentIds);
        if (parentScope.includeRoot === true) {
          parentScopeMode =
            validParentIds.length === 0
              ? { kind: 'null' }
              : { kind: 'in', ids: validParentIds, includeRoot: true };
        } else {
          if (validParentIds.length === 0) {
            return { list: [], total: 0 };
          }
          parentScopeMode = { kind: 'in', ids: validParentIds, includeRoot: false };
        }
      }
    }

    const likePattern =
      searchKey !== undefined && searchKey.length > 0 ? `%${escapeSqlLike(searchKey)}%` : undefined;
    // 以 UTF-8 Buffer 配合 CONVERT(? USING utf8mb4) 传递 LIKE 模式，避免 mysql2 文本协议在
    // NO_BACKSLASH_ESCAPES 会话下将反斜杠翻倍导致单反斜杠原值漏匹配。
    const likePatternBytes =
      likePattern !== undefined ? Buffer.from(likePattern, 'utf8') : undefined;

    const buildFilteredQuery = (overrides?: {
      ids?: readonly string[];
      tmbIds?: readonly string[];
      parentScope?: typeof parentScopeMode;
    }) => {
      const targetIds = overrides !== undefined ? overrides.ids : effectiveIds;
      const targetTmbIds = overrides !== undefined ? overrides.tmbIds : validTmbIds;
      const targetParentScope = overrides !== undefined ? overrides.parentScope : parentScopeMode;

      let query = executor.selectFrom(AgentSkillTableName).where('delete_time', 'is', null);

      if (resolvedSources !== undefined) {
        query =
          resolvedSources.length === 1
            ? query.where('source', '=', resolvedSources[0])
            : query.where('source', 'in', resolvedSources);
      }

      if (teamScope.hasFilter) {
        query = teamScope.allowSystem
          ? query.where((eb) =>
              eb.or([
                eb('team_id', '=', teamScope.teamId),
                eb('source', '=', AgentSkillSourceEnum.system)
              ])
            )
          : query.where('team_id', '=', teamScope.teamId);
      }

      if (targetIds !== undefined) {
        query =
          targetIds.length === 1
            ? query.where('_id', '=', targetIds[0])
            : query.where('_id', 'in', targetIds);
      }

      if (category !== undefined) {
        query = query.where((eb) =>
          eb.exists(
            eb
              .selectFrom(AgentSkillCategoryTableName)
              .select('skill_id')
              .whereRef('skill_id', '=', `${AgentSkillTableName}._id`)
              .where('category', '=', category)
          )
        );
      }

      if (type !== undefined) {
        query = query.where('type', '=', type);
      }

      if (targetTmbIds !== undefined) {
        query =
          targetTmbIds.length === 1
            ? query.where('tmb_id', '=', targetTmbIds[0])
            : query.where('tmb_id', 'in', targetTmbIds);
      }

      if (creationStatus !== undefined) {
        query = query.where('creation_status', '=', creationStatus);
      }

      if (targetParentScope !== undefined) {
        if (targetParentScope.kind === 'null') {
          query = query.where('parent_id', 'is', null);
        } else if (targetParentScope.kind === 'eq') {
          query = query.where('parent_id', '=', targetParentScope.id);
        } else if (targetParentScope.includeRoot) {
          const parentIdsForOr = targetParentScope.ids;
          query = query.where((eb) =>
            eb.or([
              eb('parent_id', 'is', null),
              parentIdsForOr.length === 1
                ? eb('parent_id', '=', parentIdsForOr[0])
                : eb('parent_id', 'in', parentIdsForOr)
            ])
          );
        } else {
          query =
            targetParentScope.ids.length === 1
              ? query.where('parent_id', '=', targetParentScope.ids[0])
              : query.where('parent_id', 'in', targetParentScope.ids);
        }
      }

      if (likePatternBytes !== undefined) {
        query = query.where((eb) =>
          eb.or([
            sql<boolean>`LOWER(${sql.ref('name')}) LIKE LOWER(CONVERT(${likePatternBytes} USING utf8mb4) COLLATE utf8mb4_bin) ESCAPE '!'`,
            sql<boolean>`LOWER(${sql.ref('description')}) LIKE LOWER(CONVERT(${likePatternBytes} USING utf8mb4) COLLATE utf8mb4_bin) ESCAPE '!'`
          ])
        );
      }

      return query;
    };

    const [sortField, sortDir] = getAppListSortSpec(sort);
    const sortColumn = sortField === 'createTime' ? 'create_time' : 'update_time';
    const sortDirection = sortDir === 1 ? ('asc' as const) : ('desc' as const);

    const applyRowsPagination = <TRow>(
      qb: SelectQueryBuilder<AgentSkillDatabase, typeof AgentSkillTableName, TRow>,
      { safeOffset, safeLimit }: { safeOffset?: number; safeLimit?: number }
    ): SelectQueryBuilder<AgentSkillDatabase, typeof AgentSkillTableName, TRow> =>
      qb
        .orderBy(sortColumn, sortDirection)
        .orderBy('_id', 'desc')
        .$if(safeLimit !== undefined, (inner) =>
          safeLimit !== undefined ? inner.limit(safeLimit).offset(safeOffset ?? 0) : inner
        )
        .$if(safeLimit === undefined && safeOffset !== undefined && safeOffset > 0, (inner) =>
          safeOffset !== undefined
            ? inner.limit(sql<number>`18446744073709551615`).offset(safeOffset)
            : inner
        );

    const hydrateEntries = async (
      entries: readonly { row: AgentSkillBaseRow | AgentSkillFullRow; categories: string[] }[]
    ): Promise<AgentSkillListItemDTO[]> => {
      if (entries.length === 0) {
        return [];
      }
      if (includeRuntimeSkills) {
        const mapped = entries.map(({ row, categories }) =>
          this.mapFullRow(row as AgentSkillFullRow, categories)
        );
        return this.parseList(mapped, AgentSkillListItemReadSchema);
      }
      const mapped = entries.map(({ row, categories }) => this.mapBaseRow(row, categories));
      return this.parseList(mapped, AgentSkillListItemReadSchema);
    };

    const executeJoinedDerivedRows = async ({
      safeOffset,
      safeLimit
    }: {
      safeOffset?: number;
      safeLimit?: number;
    }): Promise<Array<{ row: AgentSkillBaseRow | AgentSkillFullRow; categories: string[] }>> => {
      if (includeRuntimeSkills) {
        const joinedRows = await executor
          .selectFrom(
            applyRowsPagination(buildFilteredQuery().select(AGENT_SKILL_FULL_COLUMNS), {
              safeOffset,
              safeLimit
            }).as('s')
          )
          .leftJoin(AgentSkillCategoryTableName, `${AgentSkillCategoryTableName}.skill_id`, 's._id')
          .select([...AGENT_SKILL_FULL_DERIVED_COLUMNS, `${AgentSkillCategoryTableName}.category`])
          .orderBy(sql.ref(`s.${sortColumn}`), sortDirection)
          .orderBy('s._id', 'desc')
          .orderBy(`${AgentSkillCategoryTableName}.position`, 'asc')
          .execute();
        return foldJoinedSkillRows(joinedRows);
      }
      const joinedRows = await executor
        .selectFrom(
          applyRowsPagination(buildFilteredQuery().select(AGENT_SKILL_BASE_COLUMNS), {
            safeOffset,
            safeLimit
          }).as('s')
        )
        .leftJoin(AgentSkillCategoryTableName, `${AgentSkillCategoryTableName}.skill_id`, 's._id')
        .select([...AGENT_SKILL_BASE_DERIVED_COLUMNS, `${AgentSkillCategoryTableName}.category`])
        .orderBy(sql.ref(`s.${sortColumn}`), sortDirection)
        .orderBy('s._id', 'desc')
        .orderBy(`${AgentSkillCategoryTableName}.position`, 'asc')
        .execute();
      return foldJoinedSkillRows(joinedRows);
    };

    const safeOffset = paged ? normalizeAgentSkillPageOffset(offset) : 0;
    const safeLimit = paged ? normalizeAgentSkillPageLimit(limit) : undefined;

    const effectiveIdsLen = effectiveIds?.length ?? 0;
    const validTmbIdsLen = validTmbIds?.length ?? 0;
    const parentInLen = parentScopeMode?.kind === 'in' ? parentScopeMode.ids.length : 0;
    const totalListParams = effectiveIdsLen + validTmbIdsLen + parentInLen;
    const requiresBatching =
      effectiveIdsLen > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE ||
      validTmbIdsLen > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE ||
      parentInLen > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE ||
      totalListParams > LIST_ACTIVE_PARAM_BUDGET;

    if (requiresBatching) {
      // 按单条 SQL 累计绑定参数预算切分大 IN 维度，避免多维组合突破占位符上限或触发租户 OOM。
      const activeDimCount = [effectiveIdsLen, validTmbIdsLen, parentInLen].filter(
        (len) => len > 0
      ).length;
      const maxDimChunk = Math.min(
        DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
        Math.max(1, Math.floor(LIST_ACTIVE_PARAM_BUDGET / Math.max(1, activeDimCount)))
      );

      const idChunks: Array<readonly string[] | undefined> =
        effectiveIds !== undefined ? this.chunkBatch(effectiveIds, maxDimChunk) : [undefined];
      const tmbChunks: Array<readonly string[] | undefined> =
        validTmbIds !== undefined ? this.chunkBatch(validTmbIds, maxDimChunk) : [undefined];
      const parentChunks: Array<typeof parentScopeMode> =
        parentScopeMode?.kind === 'in'
          ? this.chunkBatch(parentScopeMode.ids, maxDimChunk).map((chunkIds, index) => ({
              kind: 'in' as const,
              ids: chunkIds,
              // includeRoot 仅并入首片，保证分片集合互不重叠且 total 口径精确。
              includeRoot: parentScopeMode.includeRoot && index === 0
            }))
          : [parentScopeMode];

      const fetchLimit =
        paged && safeLimit !== undefined && Number.isSafeInteger(safeOffset + safeLimit)
          ? safeOffset + safeLimit
          : undefined;
      const mergedById = new Map<string, { _id: string; sortValue: Date | null }>();
      let exactCount = 0;

      for (const chunkIds of idChunks) {
        for (const chunkTmbIds of tmbChunks) {
          for (const chunkParentScope of parentChunks) {
            const overrides = {
              ids: chunkIds,
              tmbIds: chunkTmbIds,
              parentScope: chunkParentScope
            };
            if (paged && includeTotal && fetchLimit !== undefined) {
              const countRow = await buildFilteredQuery(overrides)
                .select((eb) => eb.fn.countAll<string>().as('count'))
                .executeTakeFirstOrThrow();
              exactCount += Number(countRow.count);
            }

            if (sortField === 'createTime') {
              const chunkRows = await buildFilteredQuery(overrides)
                .select(['_id', 'create_time'])
                .orderBy('create_time', sortDirection)
                .orderBy('_id', 'desc')
                .$if(fetchLimit !== undefined, (qb) =>
                  fetchLimit !== undefined ? qb.limit(fetchLimit) : qb
                )
                .execute();
              for (const row of chunkRows) {
                mergedById.set(row._id, { _id: row._id, sortValue: row.create_time });
              }
            } else {
              const chunkRows = await buildFilteredQuery(overrides)
                .select(['_id', 'update_time'])
                .orderBy('update_time', sortDirection)
                .orderBy('_id', 'desc')
                .$if(fetchLimit !== undefined, (qb) =>
                  fetchLimit !== undefined ? qb.limit(fetchLimit) : qb
                )
                .execute();
              for (const row of chunkRows) {
                mergedById.set(row._id, { _id: row._id, sortValue: row.update_time });
              }
            }
          }
        }
      }

      const sortedEntries = Array.from(mergedById.values()).sort((a, b) => {
        const dateCmp = compareNullableDate(a.sortValue, b.sortValue, sortDir);
        if (dateCmp !== 0) {
          return dateCmp;
        }
        return compareUtf8Bytes(b._id, a._id);
      });

      const pageEntries = paged
        ? sortedEntries.slice(
            safeOffset,
            safeLimit === undefined ? undefined : safeOffset + safeLimit
          )
        : sortedEntries;
      const pageIds = pageEntries.map((entry) => entry._id);
      if (pageIds.length === 0) {
        return {
          list: [],
          total:
            paged && includeTotal ? (fetchLimit !== undefined ? exactCount : mergedById.size) : 0
        };
      }

      const entryById = new Map<
        string,
        { row: AgentSkillBaseRow | AgentSkillFullRow; categories: string[] }
      >();
      for (const chunk of this.chunkBatch(pageIds)) {
        const folded = includeRuntimeSkills
          ? foldJoinedSkillRows(
              await executor
                .selectFrom(AgentSkillTableName)
                .leftJoin(
                  AgentSkillCategoryTableName,
                  `${AgentSkillCategoryTableName}.skill_id`,
                  `${AgentSkillTableName}._id`
                )
                .select([
                  ...AGENT_SKILL_FULL_QUALIFIED_COLUMNS,
                  `${AgentSkillCategoryTableName}.category`
                ])
                .where(`${AgentSkillTableName}._id`, 'in', chunk)
                .where(`${AgentSkillTableName}.delete_time`, 'is', null)
                .orderBy(`${AgentSkillTableName}._id`, 'asc')
                .orderBy(`${AgentSkillCategoryTableName}.position`, 'asc')
                .execute()
            )
          : foldJoinedSkillRows(
              await executor
                .selectFrom(AgentSkillTableName)
                .leftJoin(
                  AgentSkillCategoryTableName,
                  `${AgentSkillCategoryTableName}.skill_id`,
                  `${AgentSkillTableName}._id`
                )
                .select([
                  ...AGENT_SKILL_BASE_QUALIFIED_COLUMNS,
                  `${AgentSkillCategoryTableName}.category`
                ])
                .where(`${AgentSkillTableName}._id`, 'in', chunk)
                .where(`${AgentSkillTableName}.delete_time`, 'is', null)
                .orderBy(`${AgentSkillTableName}._id`, 'asc')
                .orderBy(`${AgentSkillCategoryTableName}.position`, 'asc')
                .execute()
            );
        for (const entry of folded) {
          entryById.set(entry.row._id, entry);
        }
      }
      const orderedEntries: Array<{
        row: AgentSkillBaseRow | AgentSkillFullRow;
        categories: string[];
      }> = [];
      for (const id of pageIds) {
        const entry = entryById.get(id);
        if (entry !== undefined) {
          orderedEntries.push(entry);
        }
      }
      const list = await hydrateEntries(orderedEntries);
      return {
        list,
        total:
          paged && includeTotal
            ? fetchLimit !== undefined
              ? exactCount
              : mergedById.size
            : list.length
      };
    }

    if (paged) {
      if (!includeTotal) {
        const entries = await executeJoinedDerivedRows({ safeOffset, safeLimit });
        const list = await hydrateEntries(entries);
        return { list, total: list.length };
      }

      const [countRow, entries] = await this.runReadPair({
        tx,
        runFirst: () =>
          buildFilteredQuery()
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .executeTakeFirstOrThrow(),
        runSecond: () => executeJoinedDerivedRows({ safeOffset, safeLimit })
      });

      const list = await hydrateEntries(entries);
      return {
        list,
        total: Number(countRow.count)
      };
    }

    const entries = await executeJoinedDerivedRows({});
    const list = await hydrateEntries(entries);
    return { list, total: list.length };
  }

  async updateMetadataById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId?: string;
    data: UpdateAgentSkillMetadataWriteInput;
  } & DbWriteOptions): Promise<AgentSkillAvatarSnapshotDTO | null> {
    const executor = this.db(tx);
    const parsed = UpdateAgentSkillMetadataWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return null;
    }

    const patch: {
      update_time: Date;
      name?: string;
      description?: string;
      avatar?: string;
    } = {
      update_time: parsed.updateTime ?? new Date()
    };
    if (parsed.name !== undefined) {
      patch.name = parsed.name;
    }
    if (parsed.description !== undefined) {
      patch.description = parsed.description;
    }
    if (parsed.avatar !== undefined) {
      patch.avatar = parsed.avatar;
    }

    return this.runWithTx({
      tx,
      executor,
      fn: async (txExecutor, activeTx) => {
        const snapshotRows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (db) => {
            let query = db
              .selectFrom(AgentSkillTableName)
              .select(['_id', 'avatar'])
              .where('_id', '=', normalizedId);
            if (normalizedTeamId !== undefined) {
              query = query.where('team_id', '=', normalizedTeamId);
            }
            return query.where('delete_time', 'is', null);
          }
        });

        const snapshot = snapshotRows[0];
        if (snapshot === undefined) {
          return null;
        }

        let updateQuery = txExecutor
          .updateTable(AgentSkillTableName)
          .set(patch)
          .where('_id', '=', normalizedId);
        if (normalizedTeamId !== undefined) {
          updateQuery = updateQuery.where('team_id', '=', normalizedTeamId);
        }
        await updateQuery.where('delete_time', 'is', null).executeTakeFirst();

        if (parsed.category !== undefined) {
          await this.replaceCategories({
            skillId: normalizedId,
            categories: parsed.category,
            tx: activeTx,
            executor: txExecutor
          });
        }

        return this.parseNullable(
          omitUndefinedFields({
            _id: snapshot._id,
            avatar: snapshot.avatar ?? undefined
          }),
          AgentSkillAvatarSnapshotReadSchema
        );
      }
    });
  }

  async bindCurrentVersion({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId?: string;
    data: BindAgentSkillCurrentVersionWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = BindAgentSkillCurrentVersionWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return false;
    }

    const patch: {
      current_version_id: string;
      current_runtime_skills_json: string;
      update_time: Date;
      creation_status?: string;
      creation_error?: null;
    } = {
      current_version_id: this.normalizeId(parsed.currentVersionId),
      current_runtime_skills_json: JSON.stringify(parsed.runtimeSkills),
      update_time: parsed.updateTime ?? new Date(),
      ...(parsed.markReady === true
        ? {
            creation_status: AgentSkillCreationStatusEnum.ready,
            creation_error: null
          }
        : {})
    };

    let query = executor
      .updateTable(AgentSkillTableName)
      .set(patch)
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    query = query
      .where('delete_time', 'is', null)
      .where('source', '=', AgentSkillSourceEnum.personal)
      .where((eb) => eb.or([eb('type', '=', AgentSkillTypeEnum.skill), eb('type', 'is', null)]));

    if (parsed.onlyInitialCreation === true) {
      query = query
        .where('creation_status', 'in', [
          AgentSkillCreationStatusEnum.creating,
          AgentSkillCreationStatusEnum.failed
        ])
        .where('current_version_id', 'is', null);
    } else {
      query = query.where((eb) =>
        eb.or([
          eb('creation_status', 'in', [
            AgentSkillCreationStatusEnum.ready,
            AgentSkillCreationStatusEnum.creating,
            AgentSkillCreationStatusEnum.failed
          ]),
          eb('creation_status', 'is', null)
        ])
      );
    }

    const res = await query.executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async markCreationFailed({
    id,
    teamId,
    error,
    updateTime,
    tx
  }: {
    id: string;
    teamId?: string;
    error: string;
    updateTime?: Date;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const resolvedUpdateTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : new Date();
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return false;
    }

    let query = executor
      .updateTable(AgentSkillTableName)
      .set({
        creation_status: AgentSkillCreationStatusEnum.failed,
        creation_error: error,
        update_time: resolvedUpdateTime
      })
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    const res = await query
      .where('delete_time', 'is', null)
      .where('source', '=', AgentSkillSourceEnum.personal)
      .where((eb) => eb.or([eb('type', '=', AgentSkillTypeEnum.skill), eb('type', 'is', null)]))
      .where('creation_status', '=', AgentSkillCreationStatusEnum.creating)
      .where('current_version_id', 'is', null)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async moveById({
    id,
    teamId,
    parentId,
    inheritPermission,
    expectedParentId,
    expectedInheritPermission,
    updateTime,
    tx
  }: {
    id: string;
    teamId?: string;
    parentId: string | null;
    inheritPermission?: boolean;
    expectedParentId?: string | null;
    expectedInheritPermission?: boolean;
    updateTime?: Date;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const resolvedUpdateTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : new Date();
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return false;
    }

    const normalizedExpectedParentId =
      expectedParentId === undefined
        ? undefined
        : expectedParentId === null
          ? null
          : this.tryNormalizeId(expectedParentId);
    if (normalizedExpectedParentId === null && expectedParentId !== null) {
      return false;
    }

    const normalizedParentId =
      parentId !== null ? this.normalizeId(EntityIdStringSchema.parse(parentId)) : null;

    let query = executor
      .updateTable(AgentSkillTableName)
      .set({
        parent_id: normalizedParentId,
        ...(inheritPermission !== undefined
          ? { inherit_permission: inheritPermission ? 1 : 0 }
          : {}),
        update_time: resolvedUpdateTime
      })
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    if (normalizedExpectedParentId === null) {
      query = query.where('parent_id', 'is', null);
    } else if (normalizedExpectedParentId !== undefined) {
      query = query.where('parent_id', '=', normalizedExpectedParentId);
    }
    if (expectedInheritPermission === true) {
      query = query.where((eb) =>
        eb.or([eb('inherit_permission', '=', 1), eb('inherit_permission', 'is', null)])
      );
    } else if (expectedInheritPermission === false) {
      query = query.where('inherit_permission', '=', 0);
    }
    const res = await query.executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async setInheritPermission({
    id,
    teamId,
    inheritPermission,
    tx
  }: {
    id: string;
    teamId?: string;
    inheritPermission: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return false;
    }

    let query = executor
      .updateTable(AgentSkillTableName)
      .set({ inherit_permission: inheritPermission ? 1 : 0 })
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    const res = await query.executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async touchUpdateTimeById({
    id,
    teamId,
    updateTime,
    tx
  }: {
    id: string;
    teamId?: string;
    updateTime?: Date;
  } & DbWriteOptions): Promise<AgentSkillScopeDTO | null> {
    const executor = this.db(tx);
    const resolvedUpdateTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : new Date();
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return null;
    }

    return this.runWithTx({
      tx,
      executor,
      fn: async (txExecutor, activeTx) => {
        const snapshotRows = await this.selectForUpdate({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (db) => {
            let query = db
              .selectFrom(AgentSkillTableName)
              .select(['_id', 'parent_id'])
              .where('_id', '=', normalizedId);
            if (normalizedTeamId !== undefined) {
              query = query.where('team_id', '=', normalizedTeamId);
            }
            return query;
          }
        });

        const snapshot = snapshotRows[0];
        if (snapshot === undefined) {
          return null;
        }

        let updateQuery = txExecutor
          .updateTable(AgentSkillTableName)
          .set({ update_time: resolvedUpdateTime })
          .where('_id', '=', normalizedId);
        if (normalizedTeamId !== undefined) {
          updateQuery = updateQuery.where('team_id', '=', normalizedTeamId);
        }
        await updateQuery.executeTakeFirst();

        return this.parseNullable(
          {
            _id: snapshot._id,
            parentId: snapshot.parent_id
          },
          AgentSkillScopeReadSchema
        );
      }
    });
  }

  async updateOwnerAndInheritPermission({
    id,
    teamId,
    fromTmbId,
    tmbId,
    inheritPermission,
    tx
  }: {
    id: string;
    teamId?: string;
    fromTmbId?: string | null;
    tmbId: string;
    inheritPermission: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const normalizedFromTmbId =
      typeof fromTmbId === 'string' ? this.tryNormalizeId(fromTmbId) : undefined;
    if (normalizedTeamId === null || normalizedFromTmbId === null) {
      return false;
    }

    const normalizedTmbId = this.normalizeId(EntityIdStringSchema.parse(tmbId));

    let query = executor
      .updateTable(AgentSkillTableName)
      .set({
        tmb_id: normalizedTmbId,
        inherit_permission: inheritPermission ? 1 : 0
      })
      .where('_id', '=', normalizedId);
    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }
    if (fromTmbId === null) {
      query = query.where('tmb_id', 'is', null);
    } else if (normalizedFromTmbId !== undefined) {
      query = query.where('tmb_id', '=', normalizedFromTmbId);
    }
    const res = await query.executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async reassignOwnerByIds({
    teamId,
    ids,
    fromTmbId,
    toTmbId,
    tx
  }: {
    teamId: string;
    ids: readonly string[];
    fromTmbId: string;
    toTmbId: string;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedFromTmbId = this.tryNormalizeId(fromTmbId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedFromTmbId === null || uniqueIds.length === 0) {
      return 0;
    }

    const normalizedToTmbId = this.normalizeId(EntityIdStringSchema.parse(toTmbId));
    // 对齐 MongoDB modifiedCount 语义：mysql2 启用 FOUND_ROWS，当源目标负责人相同时实际变更数为 0。
    if (normalizedFromTmbId === normalizedToTmbId) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const res = await executor
        .updateTable(AgentSkillTableName)
        .set({ tmb_id: normalizedToTmbId })
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .where('tmb_id', '=', normalizedFromTmbId)
        .executeTakeFirst();
      modified += Number(res.numUpdatedRows ?? 0n);
    }

    return modified;
  }

  async markDeletedByIds({
    ids,
    teamId,
    deleteTime,
    tx
  }: {
    ids: readonly string[];
    teamId?: string;
    deleteTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const resolvedDeleteTime =
      deleteTime !== undefined ? PersistedDateSchema.parse(deleteTime) : new Date();
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return 0;
    }

    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueIds)) {
      let query = executor
        .updateTable(AgentSkillTableName)
        .set({ delete_time: resolvedDeleteTime })
        .where('_id', 'in', chunk);
      if (normalizedTeamId !== undefined) {
        query = query.where('team_id', '=', normalizedTeamId);
      }
      const res = await query.where('delete_time', 'is', null).executeTakeFirst();
      modified += Number(res.numUpdatedRows ?? 0n);
    }

    return modified;
  }

  async markDeletedByTeam({
    teamId,
    deleteTime,
    batchSize = DEFAULT_AGENT_SKILL_DELETE_BATCH_SIZE,
    tx
  }: {
    teamId: string;
    deleteTime?: Date;
    batchSize?: number;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    assertValidAgentSkillDeleteBatchSize(batchSize);
    const resolvedDeleteTime =
      deleteTime !== undefined ? PersistedDateSchema.parse(deleteTime) : new Date();
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    let modified = 0;
    let lastId: string | undefined;
    for (;;) {
      let selectQuery = executor
        .selectFrom(AgentSkillTableName)
        .select(['_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null);
      if (lastId !== undefined) {
        selectQuery = selectQuery.where('_id', '>', lastId);
      }
      const rows = await selectQuery.orderBy('_id', 'asc').limit(batchSize).execute();

      if (rows.length === 0) {
        break;
      }

      const ids = rows.map((row) => this.parseRow({ _id: row._id }, AgentSkillIdReadSchema)._id);
      // 推进有界游标，防止首批候选被并发抢先软删导致零命中时误判队列已空。
      lastId = rows[rows.length - 1]._id;
      const res = await executor
        .updateTable(AgentSkillTableName)
        .set({ delete_time: resolvedDeleteTime })
        .where('_id', 'in', ids)
        .where('team_id', '=', normalizedTeamId)
        .where('delete_time', 'is', null)
        .executeTakeFirst();

      modified += Number(res.numUpdatedRows ?? 0n);

      if (rows.length < batchSize) {
        break;
      }
    }

    return modified;
  }

  async deleteByIds({
    ids,
    teamId,
    tx
  }: {
    ids: readonly string[];
    teamId: string;
  } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || uniqueIds.length === 0) {
      return 0;
    }

    return this.runWithTx({
      tx,
      executor,
      fn: async (txExecutor, activeTx) => {
        let deleted = 0;
        for (const chunk of this.chunkBatch(uniqueIds)) {
          const matchedRows = await this.selectForUpdate({
            tx: activeTx,
            skipLocked: false,
            buildQuery: (db) =>
              db
                .selectFrom(AgentSkillTableName)
                .select(['_id'])
                .where('_id', 'in', chunk)
                .where('team_id', '=', normalizedTeamId)
          });
          if (matchedRows.length === 0) {
            continue;
          }

          const matchedIds = matchedRows.map((row) => row._id);
          await txExecutor
            .deleteFrom(AgentSkillCategoryTableName)
            .where('skill_id', 'in', matchedIds)
            .execute();

          const res = await txExecutor
            .deleteFrom(AgentSkillTableName)
            .where('_id', 'in', matchedIds)
            .where('team_id', '=', normalizedTeamId)
            .executeTakeFirst();
          deleted += Number(res.numDeletedRows ?? 0n);
        }
        return deleted;
      }
    });
  }
}
