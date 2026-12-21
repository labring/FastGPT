import { sql, type SqlBool } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlOceanBaseJsonLiteral,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset, omitUndefinedFields } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AgentSkillsVersionListItemReadSchema,
  AgentSkillsVersionNameWriteSchema,
  AgentSkillsVersionReadSchema,
  AgentSkillsVersionStorageReadSchema,
  CreateAgentSkillsVersionWriteSchema,
  DEFAULT_AGENT_SKILLS_VERSION_PAGE_LIMIT,
  MAX_AGENT_SKILLS_VERSION_PAGE_LIMIT,
  type AgentSkillsVersionDTO,
  type AgentSkillsVersionListItemDTO,
  type AgentSkillsVersionRepository,
  type AgentSkillsVersionStorageDTO,
  type CreateAgentSkillsVersionWriteInput
} from '../repo.type';
import {
  AgentSkillsVersionTableName,
  type AgentSkillsVersionDatabase,
  type AgentSkillsVersionOceanBaseRow
} from './table';

const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):?(\d{2}))$/;

/** 严格解析带时区的 ISO-8601 日期时间，拒绝 `2026-02-30` 等会被 `Date.parse` 静默溢出的非法日历日期。 */
const parseStrictIsoDateTime = (raw: string): Date | undefined => {
  const match = ISO_DATETIME_RE.exec(raw);
  if (match === null) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const tzHour = match[8] !== undefined ? Number(match[8]) : 0;
  const tzMinute = match[9] !== undefined ? Number(match[9]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    return undefined;
  }

  const calendarDate = new Date(0);
  calendarDate.setUTCFullYear(year, month - 1, day);
  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 ||
    calendarDate.getUTCDate() !== day
  ) {
    return undefined;
  }

  const timestamp = Date.parse(raw);
  return Number.isNaN(timestamp) ? undefined : new Date(timestamp);
};

const normalizeImportSourceColumn = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  const parsed = parseOceanBaseJsonColumn(raw);
  if (!isPlainRecord(parsed)) {
    return parsed;
  }
  if (!Object.hasOwn(parsed, 'importedAt')) {
    return parsed;
  }
  const rawImportedAt = parsed.importedAt;
  if (typeof rawImportedAt === 'string') {
    const strictDate = parseStrictIsoDateTime(rawImportedAt);
    if (strictDate !== undefined) {
      return {
        ...parsed,
        importedAt: strictDate
      };
    }
  }
  return parsed;
};

/** AgentSkillsVersion 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseAgentSkillsVersionRepository
  extends OceanBaseRepositoryBase<
    AgentSkillsVersionDatabase,
    typeof AgentSkillsVersionTableName,
    typeof AgentSkillsVersionReadSchema
  >
  implements AgentSkillsVersionRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AgentSkillsVersionTableName,
      readSchema: AgentSkillsVersionReadSchema,
      runtime
    });
  }

  private mapRow(row: AgentSkillsVersionOceanBaseRow) {
    return omitUndefinedFields({
      _id: row._id,
      skillId: row.skill_id,
      tmbId: row.tmb_id,
      versionName: row.version_name,
      storageKey: row.storage_key,
      runtimeSkills: parseOceanBaseJsonColumn(row.runtime_skills_json),
      importSource: normalizeImportSourceColumn(row.import_source_json),
      createdAt: row.created_at
    });
  }

  private mapListItemRow(
    row: Pick<
      AgentSkillsVersionOceanBaseRow,
      '_id' | 'skill_id' | 'tmb_id' | 'version_name' | 'created_at'
    >
  ) {
    return {
      _id: row._id,
      skillId: row.skill_id,
      tmbId: row.tmb_id,
      versionName: row.version_name,
      createdAt: row.created_at
    };
  }

  private mapStorageRow(
    row: Pick<AgentSkillsVersionOceanBaseRow, '_id' | 'skill_id' | 'storage_key'>
  ) {
    return {
      _id: row._id,
      skillId: row.skill_id,
      storageKey: row.storage_key
    };
  }

  async create({
    data,
    tx
  }: {
    data: CreateAgentSkillsVersionWriteInput;
    tx?: DbSession;
  }): Promise<AgentSkillsVersionDTO> {
    const executor = this.db(tx);
    const parsed = CreateAgentSkillsVersionWriteSchema.parse(data);
    const id = parsed.id ?? createEntityId();
    const versionName = parsed.versionName ?? '';
    const runtimeSkills = parsed.runtimeSkills ?? [];
    const createdAt = parsed.createdAt ?? new Date();

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(AgentSkillsVersionTableName)
          .values({
            _id: id,
            skill_id: parsed.skillId,
            tmb_id: parsed.tmbId,
            version_name: sqlOceanBaseUtf8Bin(versionName),
            storage_key: sqlOceanBaseUtf8Bin(parsed.storageKey),
            runtime_skills_json: sqlOceanBaseJsonLiteral(JSON.stringify(runtimeSkills)),
            import_source_json:
              parsed.importSource !== undefined
                ? sqlOceanBaseJsonLiteral(JSON.stringify(parsed.importSource))
                : null,
            created_at: createdAt
          })
          .execute(),
      { table: AgentSkillsVersionTableName }
    );

    return this.parseRow(
      omitUndefinedFields({
        _id: id,
        skillId: parsed.skillId,
        tmbId: parsed.tmbId,
        versionName,
        storageKey: parsed.storageKey,
        runtimeSkills,
        importSource: parsed.importSource,
        createdAt
      })
    );
  }

  async findByIdAndSkillId({
    id,
    skillId,
    tx,
    useReadReplica
  }: {
    id: string;
    skillId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AgentSkillsVersionDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedSkillId = this.tryNormalizeId(skillId);
    if (normalizedId === null || normalizedSkillId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AgentSkillsVersionTableName)
      .select([
        '_id',
        'skill_id',
        'tmb_id',
        'version_name',
        'storage_key',
        'runtime_skills_json',
        'import_source_json',
        'created_at'
      ])
      .where('_id', '=', normalizedId)
      .where('skill_id', '=', normalizedSkillId)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findStorageByIds({
    ids,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AgentSkillsVersionStorageDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedIds = toUniqueEntityIds(ids);
    if (normalizedIds.length === 0) {
      return [];
    }

    const results: AgentSkillsVersionStorageDTO[] = [];
    for (const chunk of this.chunkBatch(normalizedIds)) {
      const rows = await executor
        .selectFrom(AgentSkillsVersionTableName)
        .select(['_id', 'skill_id', 'storage_key'])
        .where('_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseList(
        rows.map((row) => this.mapStorageRow(row)),
        AgentSkillsVersionStorageReadSchema
      )) {
        results.push(parsed);
      }
    }
    return results;
  }

  async findPageBySkillId({
    skillId,
    currentVersionId,
    isCurrent,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    skillId: string;
    currentVersionId?: string;
    isCurrent?: boolean;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: AgentSkillsVersionListItemDTO[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedSkillId = this.tryNormalizeId(skillId);
    if (normalizedSkillId === null) {
      return { total: 0, list: [] };
    }

    let idFilter: { mode: 'all' } | { mode: 'eq'; id: string } | { mode: 'neq'; id: string } = {
      mode: 'all'
    };
    if (isCurrent === true) {
      const normalizedCurrentId =
        currentVersionId !== undefined ? this.tryNormalizeId(currentVersionId) : null;
      if (normalizedCurrentId === null) {
        return { total: 0, list: [] };
      }
      idFilter = { mode: 'eq', id: normalizedCurrentId };
    } else if (isCurrent === false && currentVersionId !== undefined) {
      const normalizedCurrentId = this.tryNormalizeId(currentVersionId);
      if (normalizedCurrentId !== null) {
        idFilter = { mode: 'neq', id: normalizedCurrentId };
      }
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_AGENT_SKILLS_VERSION_PAGE_LIMIT,
      maxLimit: MAX_AGENT_SKILLS_VERSION_PAGE_LIMIT
    });

    const buildFilteredQuery = () => {
      let query = executor
        .selectFrom(AgentSkillsVersionTableName)
        .where('skill_id', '=', normalizedSkillId);
      if (idFilter.mode === 'eq') {
        query = query.where('_id', '=', idFilter.id);
      } else if (idFilter.mode === 'neq') {
        // `_id` 为非空主键；改用语义等价的 `NOT (_id <=> ?)` 避免 SeekDB 优化器将 `_id != ?`
        // 退化为全主表双段 RANGE SCAN + TOP-N SORT 而放弃 `fg_asv_skill_ctime_id` 倒序索引。
        query = query.where(sql<SqlBool>`NOT (${sql.ref('_id')} <=> ${idFilter.id})`);
      }
      return query;
    };

    // 超出安全整数范围的 offset 必无匹配行，提前仅查总数避免 SeekDB INT64 溢出报错。
    if (safeOffset > Number.MAX_SAFE_INTEGER) {
      const countRow = await buildFilteredQuery()
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .executeTakeFirstOrThrow();
      return { total: Number(countRow.count), list: [] };
    }

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        buildFilteredQuery()
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        buildFilteredQuery()
          .select(['_id', 'skill_id', 'tmb_id', 'version_name', 'created_at'])
          .orderBy('created_at', 'desc')
          .orderBy('_id', 'desc')
          .limit(safeLimit)
          .offset(safeOffset)
          .execute()
    });

    return {
      total: Number(countRow.count),
      list: this.parseList(
        rows.map((row) => this.mapListItemRow(row)),
        AgentSkillsVersionListItemReadSchema
      )
    };
  }

  async updateVersionNameByIdAndSkillId({
    id,
    skillId,
    versionName,
    tx
  }: {
    id: string;
    skillId: string;
    versionName: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.db(tx);
    const validVersionName = AgentSkillsVersionNameWriteSchema.parse(versionName);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedSkillId = this.tryNormalizeId(skillId);
    if (normalizedId === null || normalizedSkillId === null) {
      return false;
    }

    const res = await executor
      .updateTable(AgentSkillsVersionTableName)
      .set({ version_name: sqlOceanBaseUtf8Bin(validVersionName) })
      .where('_id', '=', normalizedId)
      .where('skill_id', '=', normalizedSkillId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async deleteBySkillIds({
    skillIds,
    tx
  }: {
    skillIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedSkillIds = toUniqueEntityIds(skillIds);
    if (normalizedSkillIds.length === 0) {
      return 0;
    }

    let deleted = 0;
    for (const chunk of this.chunkBatch(normalizedSkillIds)) {
      const res = await executor
        .deleteFrom(AgentSkillsVersionTableName)
        .where('skill_id', 'in', chunk)
        .executeTakeFirst();
      deleted += Number(res.numDeletedRows ?? 0n);
    }
    return deleted;
  }
}
