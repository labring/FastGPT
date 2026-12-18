import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset } from '../../../parse';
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

const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

const parseJsonColumn = (raw: unknown): unknown => {
  if (typeof raw !== 'string') {
    return raw;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
};

const normalizeImportSourceColumn = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  const parsed = parseJsonColumn(raw);
  if (!isPlainRecord(parsed)) {
    return parsed;
  }
  if (!Object.hasOwn(parsed, 'importedAt')) {
    return parsed;
  }
  const rawImportedAt = parsed.importedAt;
  if (typeof rawImportedAt === 'string' && ISO_DATETIME_RE.test(rawImportedAt)) {
    const timestamp = Date.parse(rawImportedAt);
    if (!Number.isNaN(timestamp)) {
      return {
        ...parsed,
        importedAt: new Date(timestamp)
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
    return {
      _id: row._id,
      skillId: row.skill_id,
      tmbId: row.tmb_id,
      versionName: row.version_name,
      storageKey: row.storage_key,
      runtimeSkills: parseJsonColumn(row.runtime_skills_json),
      importSource: normalizeImportSourceColumn(row.import_source_json),
      createdAt: row.created_at
    };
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
            version_name: versionName,
            storage_key: parsed.storageKey,
            runtime_skills_json: JSON.stringify(runtimeSkills),
            import_source_json:
              parsed.importSource !== undefined ? JSON.stringify(parsed.importSource) : null,
            created_at: createdAt
          })
          .execute(),
      { table: AgentSkillsVersionTableName }
    );

    return this.parseRow({
      _id: id,
      skillId: parsed.skillId,
      tmbId: parsed.tmbId,
      versionName,
      storageKey: parsed.storageKey,
      runtimeSkills,
      ...(parsed.importSource !== undefined ? { importSource: parsed.importSource } : {}),
      createdAt
    });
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

    let idMode: 'all' | 'eq' | 'neq' = 'all';
    let targetVersionId: string | undefined;
    if (isCurrent === true) {
      const normalizedCurrentId =
        currentVersionId !== undefined ? this.tryNormalizeId(currentVersionId) : null;
      if (normalizedCurrentId === null) {
        return { total: 0, list: [] };
      }
      idMode = 'eq';
      targetVersionId = normalizedCurrentId;
    } else if (isCurrent === false && currentVersionId !== undefined) {
      const normalizedCurrentId = this.tryNormalizeId(currentVersionId);
      if (normalizedCurrentId !== null) {
        idMode = 'neq';
        targetVersionId = normalizedCurrentId;
      }
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_AGENT_SKILLS_VERSION_PAGE_LIMIT,
      maxLimit: MAX_AGENT_SKILLS_VERSION_PAGE_LIMIT
    });

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        executor
          .selectFrom(AgentSkillsVersionTableName)
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .where('skill_id', '=', normalizedSkillId)
          .$if(idMode === 'eq' && targetVersionId !== undefined, (qb) =>
            qb.where('_id', '=', targetVersionId as string)
          )
          .$if(idMode === 'neq' && targetVersionId !== undefined, (qb) =>
            qb.where('_id', '!=', targetVersionId as string)
          )
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        executor
          .selectFrom(AgentSkillsVersionTableName)
          .select(['_id', 'skill_id', 'tmb_id', 'version_name', 'created_at'])
          .where('skill_id', '=', normalizedSkillId)
          .$if(idMode === 'eq' && targetVersionId !== undefined, (qb) =>
            qb.where('_id', '=', targetVersionId as string)
          )
          .$if(idMode === 'neq' && targetVersionId !== undefined, (qb) =>
            qb.where('_id', '!=', targetVersionId as string)
          )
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
      .set({ version_name: validVersionName })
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
