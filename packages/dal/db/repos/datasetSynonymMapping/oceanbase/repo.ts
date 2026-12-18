import { sql, type Selectable, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset, resolveEntityIdScope } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateDatasetSynonymMappingWriteSchema,
  DatasetSynonymMappingDomainReadSchema,
  DEFAULT_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT,
  MAX_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT,
  type CreateDatasetSynonymMappingWriteInput,
  type DatasetSynonymMappingDeleteScope,
  type DatasetSynonymMappingDomainDTO,
  type DatasetSynonymMappingRepository
} from '../repo.type';
import {
  DatasetSynonymMappingTableName,
  type DatasetSynonymMappingDatabase,
  type DatasetSynonymMappingOceanBaseRow
} from './table';

const decodeIntegerValue = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    return Number(raw.trim());
  }
  return raw;
};

const decodeJsonArrayValue = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
};

/** 构造 `utf8mb4_bin` 表下的大小写不敏感子串 `LIKE` 模式（转义 `!`、`%`、`_` 通配符）。 */
const buildCaseInsensitiveLikePattern = (search: string): string =>
  `%${search.toLowerCase().replaceAll('!', '!!').replaceAll('%', '!%').replaceAll('_', '!_')}%`;

/** `dataset_synonym_mappings` 领域仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseDatasetSynonymMappingRepository
  extends OceanBaseRepositoryBase<
    DatasetSynonymMappingDatabase,
    typeof DatasetSynonymMappingTableName,
    typeof DatasetSynonymMappingDomainReadSchema
  >
  implements DatasetSynonymMappingRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DatasetSynonymMappingTableName,
      readSchema: DatasetSynonymMappingDomainReadSchema,
      runtime
    });
  }

  private mapRow(row: Selectable<DatasetSynonymMappingOceanBaseRow>) {
    return {
      _id: row._id,
      logicalMappingId: row.logical_mapping_id,
      teamId: row.team_id,
      datasetId: row.dataset_id,
      synonymFileId: row.synonym_file_id,
      fileVersion: decodeIntegerValue(row.file_version),
      standardizedTerm: row.standardized_term,
      normalizedStandardizedTerm: row.normalized_standardized_term,
      synonymTerms: decodeJsonArrayValue(row.synonym_terms),
      normalizedSynonymTerms: decodeJsonArrayValue(row.normalized_synonym_terms),
      allTerms: row.all_terms,
      fingerprint: row.fingerprint,
      createTime: row.create_time,
      updateTime: row.update_time
    };
  }

  async listByVersion({
    teamId,
    datasetId,
    fileVersion,
    tx,
    useReadReplica = false
  }: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymMappingDomainDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      !Number.isInteger(fileVersion) ||
      fileVersion <= 0
    ) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetSynonymMappingTableName)
      .selectAll()
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('file_version', '=', fileVersion)
      .orderBy('normalized_standardized_term', 'asc')
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async searchPage({
    teamId,
    datasetId,
    fileVersion,
    search,
    offset,
    limit,
    tx,
    useReadReplica = false
  }: {
    teamId: string;
    datasetId: string;
    fileVersion: number;
    search?: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: DatasetSynonymMappingDomainDTO[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      !Number.isInteger(fileVersion) ||
      fileVersion <= 0
    ) {
      return { total: 0, list: [] };
    }

    const normalizedOffset = clampQueryOffset(offset);
    const normalizedLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT,
      maxLimit: MAX_DATASET_SYNONYM_MAPPING_SEARCH_PAGE_LIMIT
    });
    const likePattern = search ? buildCaseInsensitiveLikePattern(search) : undefined;

    const buildFilteredBase = () => {
      let query = executor
        .selectFrom(DatasetSynonymMappingTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('file_version', '=', fileVersion);
      if (likePattern !== undefined) {
        // 表使用 utf8mb4_bin，显式 LOWER(...) LIKE ? ESCAPE '!' 对齐 MongoDB 不区分大小写且转义正则/通配符的模糊匹配
        query = query.where(
          sql<SqlBool>`LOWER(${sql.ref('all_terms')}) LIKE ${likePattern} ESCAPE '!'`
        );
      }
      return query;
    };

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        buildFilteredBase()
          .select((eb) => eb.fn.countAll<string>().as('total'))
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        buildFilteredBase()
          .selectAll()
          .orderBy('normalized_standardized_term', 'asc')
          .limit(normalizedLimit)
          .offset(normalizedOffset)
          .execute()
    });

    return {
      total: Number(countRow.total),
      list: this.parseList(rows.map((row) => this.mapRow(row)))
    };
  }

  async count({
    teamId,
    datasetId,
    fileVersion,
    tx,
    useReadReplica = false
  }: {
    teamId: string;
    datasetId: string;
    fileVersion?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      (fileVersion !== undefined && (!Number.isInteger(fileVersion) || fileVersion <= 0))
    ) {
      return 0;
    }

    let query = executor
      .selectFrom(DatasetSynonymMappingTableName)
      .select((eb) => eb.fn.countAll<string>().as('total'))
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId);

    if (fileVersion !== undefined) {
      query = query.where('file_version', '=', fileVersion);
    }

    const row = await query.executeTakeFirstOrThrow();
    return Number(row.total);
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateDatasetSynonymMappingWriteInput[];
    tx?: DbSession;
  }): Promise<number> {
    const _executor = this.db(tx);
    if (items.length === 0) {
      return 0;
    }

    const now = new Date();
    const rows = items.map((item) => {
      const parsed = CreateDatasetSynonymMappingWriteSchema.parse(item);
      return {
        _id: parsed._id ?? createEntityId(),
        logical_mapping_id: parsed.logicalMappingId ?? createEntityId(),
        team_id: parsed.teamId,
        dataset_id: parsed.datasetId,
        synonym_file_id: parsed.synonymFileId,
        file_version: parsed.fileVersion,
        standardized_term: parsed.standardizedTerm,
        normalized_standardized_term: parsed.normalizedStandardizedTerm,
        synonym_terms: JSON.stringify(parsed.synonymTerms),
        normalized_synonym_terms: JSON.stringify(parsed.normalizedSynonymTerms),
        all_terms: parsed.allTerms,
        fingerprint: parsed.fingerprint,
        create_time: parsed.createTime ?? now,
        update_time: parsed.updateTime ?? now
      };
    });

    // 同义词上传单次可达 10,000 行，复用基类分片直写（默认 500 行/批）兼容 MEDIUMTEXT 报文包上限；
    // 不硬编码 constraint 覆盖，保留服务端 `ER_DUP_ENTRY` 区分两条唯一索引的驱动证据。
    return this.insertChunked({
      rows,
      tx
    });
  }

  async deleteBelowVersion({
    teamId,
    datasetId,
    beforeVersion,
    tx
  }: {
    teamId: string;
    datasetId: string;
    beforeVersion: number;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      !Number.isInteger(beforeVersion) ||
      beforeVersion <= 0
    ) {
      return 0;
    }

    const res = await executor
      .deleteFrom(DatasetSynonymMappingTableName)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('file_version', '<', beforeVersion)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }

  async deleteByDatasets({
    teamId,
    datasetId,
    datasetIds,
    tx
  }: DatasetSynonymMappingDeleteScope & { tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const datasetScope = resolveEntityIdScope({
      singleId: datasetId,
      multiIds: datasetIds
    });
    if (datasetScope === null || datasetScope === undefined) {
      return 0;
    }

    let totalDeleted = 0;
    for (const datasetChunk of this.chunkBatch(datasetScope)) {
      const res = await executor
        .deleteFrom(DatasetSynonymMappingTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', 'in', datasetChunk)
        .executeTakeFirst();
      totalDeleted += Number(res.numDeletedRows ?? 0n);
    }

    return totalDeleted;
  }
}
