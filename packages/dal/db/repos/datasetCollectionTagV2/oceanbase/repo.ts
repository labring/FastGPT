import type { Selectable } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { DatasetCollectionTagTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DbConfigurationError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import { getConfiguredDbRuntime, type DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
import type { DbSession } from '../../../types';
import {
  DatasetCollectionTagV2AddOptionsSchema,
  DatasetCollectionTagV2CreateManySchema,
  DatasetCollectionTagV2CreateSchema,
  DatasetCollectionTagV2FilterReadSchema,
  DatasetCollectionTagV2NameReadSchema,
  DatasetCollectionTagV2ReadSchema,
  DatasetCollectionTagV2TypeReadSchema,
  DatasetCollectionTagV2UpdateSchema,
  type AddDatasetCollectionTagV2OptionsInput,
  type CreateDatasetCollectionTagV2Input,
  type CreateManyDatasetCollectionTagsV2Input,
  type DatasetCollectionTagV2FilterRecord,
  type DatasetCollectionTagV2NameRecord,
  type DatasetCollectionTagV2Record,
  type DatasetCollectionTagV2Repository,
  type DatasetCollectionTagV2TypeRecord,
  type DeleteDatasetCollectionTagV2ByIdInput,
  type DeleteDatasetCollectionTagsV2ByDatasetsInput,
  type DeleteDatasetCollectionTagsV2ByIdsInput,
  type FindDatasetCollectionTagV2ByIdInput,
  type FindDatasetCollectionTagV2ByNameInput,
  type FindDatasetCollectionTagV2MigrationCarrierInput,
  type FindDatasetCollectionTagV2NamesByDatasetAndIdsInput,
  type FindDatasetCollectionTagsV2ByIdsInput,
  type FindDatasetCollectionTagsV2ByNamesInput,
  type FindDatasetCollectionTagsV2ForFilterInput,
  type ListDatasetCollectionTagsV2ByDatasetInput,
  type UpdateDatasetCollectionTagV2Input
} from '../repo.type';
import {
  DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY,
  DatasetCollectionTagV2TableName,
  type DatasetCollectionTagV2Database,
  type DatasetCollectionTagV2OceanBaseRow
} from './table';

const decodeTinyIntBoolean = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (raw === 0) {
    return false;
  }
  if (raw === 1) {
    return true;
  }
  return raw;
};

/**
 * 兼容 OceanBase `mysql2` 驱动（`JSON` 列自动解析为 JS 值）与单测 Mock 驱动（可能返回原始 JSON 字符串），
 * 同时保留历史单字符串脏值交由 `DatasetCollectionTagV2ReadSchema` 归一化为单元素数组。
 */
const decodeTagOptionsValue = (raw: unknown): unknown => {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    return raw;
  }
  const trimmed = raw.trim();
  if (
    trimmed.startsWith('[') ||
    trimmed.startsWith('{') ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
};

/** `dataset_collection_tags_v2` 领域仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseDatasetCollectionTagV2Repository
  extends OceanBaseRepositoryBase<
    DatasetCollectionTagV2Database,
    typeof DatasetCollectionTagV2TableName,
    typeof DatasetCollectionTagV2ReadSchema
  >
  implements DatasetCollectionTagV2Repository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DatasetCollectionTagV2TableName,
      readSchema: DatasetCollectionTagV2ReadSchema,
      runtime
    });
  }

  private mapRow(row: Selectable<DatasetCollectionTagV2OceanBaseRow>) {
    const options = decodeTagOptionsValue(row.options);
    return {
      _id: row._id,
      teamId: row.team_id,
      datasetId: row.dataset_id,
      tag: row.tag,
      tagType: row.tag_type,
      ...(options !== undefined && options !== null ? { options } : {}),
      fromMigration: decodeTinyIntBoolean(row.from_migration)
    };
  }

  private resolveByIdsScope({
    teamId,
    datasetId,
    ids
  }: Pick<FindDatasetCollectionTagsV2ByIdsInput, 'teamId' | 'datasetId' | 'ids'>) {
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return null;
    }
    return {
      teamId: normalizedTeamId,
      datasetId: normalizedDatasetId,
      validIds
    };
  }

  async findById({
    id,
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagV2ByIdInput): Promise<DatasetCollectionTagV2Record | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedId === null || normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetCollectionTagV2TableName)
      .selectAll()
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findByName({
    teamId,
    datasetId,
    tag,
    excludeId,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagV2ByNameInput): Promise<DatasetCollectionTagV2Record | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null || !tag) {
      return null;
    }

    const normalizedExcludeId = excludeId !== undefined ? this.tryNormalizeId(excludeId) : null;
    let query = executor
      .selectFrom(DatasetCollectionTagV2TableName)
      .selectAll()
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('tag', '=', tag);

    if (normalizedExcludeId !== null) {
      query = query.where('_id', '!=', normalizedExcludeId);
    }

    const row = await query.limit(1).executeTakeFirst();
    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findMigrationCarrier({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagV2MigrationCarrierInput): Promise<DatasetCollectionTagV2Record | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetCollectionTagV2TableName)
      .selectAll()
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .where('from_migration', '=', 1)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async listByDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: ListDatasetCollectionTagsV2ByDatasetInput): Promise<DatasetCollectionTagV2Record[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(DatasetCollectionTagV2TableName)
      .selectAll()
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async findByNames({
    teamId,
    datasetId,
    tags,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ByNamesInput): Promise<DatasetCollectionTagV2Record[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const uniqueTags = dedupeNonEmptyStrings(tags);
    if (normalizedTeamId === null || normalizedDatasetId === null || uniqueTags.length === 0) {
      return [];
    }

    const rows: Selectable<DatasetCollectionTagV2OceanBaseRow>[] = [];
    for (const tagChunk of this.chunkBatch(uniqueTags)) {
      const chunkRows = await executor
        .selectFrom(DatasetCollectionTagV2TableName)
        .selectAll()
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('tag', 'in', tagChunk)
        .execute();
      rows.push(...chunkRows);
    }

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async findByIds({
    teamId,
    datasetId,
    ids,
    tagType,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ByIdsInput): Promise<DatasetCollectionTagV2Record[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const scope = this.resolveByIdsScope({ teamId, datasetId, ids });
    if (scope === null) {
      return [];
    }

    const rows: Selectable<DatasetCollectionTagV2OceanBaseRow>[] = [];
    for (const idChunk of this.chunkBatch(scope.validIds)) {
      let query = executor
        .selectFrom(DatasetCollectionTagV2TableName)
        .selectAll()
        .where('_id', 'in', idChunk)
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId);

      if (tagType) {
        query = query.where('tag_type', '=', tagType);
      }

      rows.push(...(await query.execute()));
    }

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async findTypesByIds({
    teamId,
    datasetId,
    ids,
    tagType,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ByIdsInput): Promise<DatasetCollectionTagV2TypeRecord[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const scope = this.resolveByIdsScope({ teamId, datasetId, ids });
    if (scope === null) {
      return [];
    }

    const mappedRows: Array<{ _id: string; tagType: string | null }> = [];
    for (const idChunk of this.chunkBatch(scope.validIds)) {
      let query = executor
        .selectFrom(DatasetCollectionTagV2TableName)
        .select(['_id', 'tag_type'])
        .where('_id', 'in', idChunk)
        .where('team_id', '=', scope.teamId)
        .where('dataset_id', '=', scope.datasetId);

      if (tagType) {
        query = query.where('tag_type', '=', tagType);
      }

      const chunkRows = await query.execute();
      for (const row of chunkRows) {
        mappedRows.push({
          _id: row._id,
          tagType: row.tag_type
        });
      }
    }

    return this.parseList(mappedRows, DatasetCollectionTagV2TypeReadSchema);
  }

  async findNamesByDatasetAndIds({
    teamId,
    datasetId,
    ids,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagV2NamesByDatasetAndIdsInput): Promise<
    DatasetCollectionTagV2NameRecord[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (
      (teamId !== undefined && normalizedTeamId === null) ||
      normalizedDatasetId === null ||
      validIds.length === 0
    ) {
      return [];
    }

    const mappedRows: Array<{ _id: string; tag: string }> = [];
    for (const idChunk of this.chunkBatch(validIds)) {
      let query = executor
        .selectFrom(DatasetCollectionTagV2TableName)
        .select(['_id', 'tag'])
        .where('_id', 'in', idChunk)
        .where('dataset_id', '=', normalizedDatasetId);

      if (normalizedTeamId !== undefined && normalizedTeamId !== null) {
        query = query.where('team_id', '=', normalizedTeamId);
      }

      const chunkRows = await query.execute();
      for (const row of chunkRows) {
        mappedRows.push({
          _id: row._id,
          tag: row.tag
        });
      }
    }

    return this.parseList(mappedRows, DatasetCollectionTagV2NameReadSchema);
  }

  async findForCollectionFilter({
    teamId,
    datasetIds,
    tags,
    includeMigrationCarrier = false,
    tx,
    useReadReplica
  }: FindDatasetCollectionTagsV2ForFilterInput): Promise<DatasetCollectionTagV2FilterRecord[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    const uniqueTags = dedupeNonEmptyStrings(tags);
    if (
      normalizedTeamId === null ||
      validDatasetIds.length === 0 ||
      (uniqueTags.length === 0 && !includeMigrationCarrier)
    ) {
      return [];
    }

    const tagChunks = uniqueTags.length > 0 ? this.chunkBatch(uniqueTags) : [];
    const collectedRows: Array<
      Pick<
        DatasetCollectionTagV2OceanBaseRow,
        '_id' | 'dataset_id' | 'tag' | 'tag_type' | 'from_migration'
      >
    > = [];
    const seenIds = new Set<string>();

    const collect = (
      rows: ReadonlyArray<
        Pick<
          DatasetCollectionTagV2OceanBaseRow,
          '_id' | 'dataset_id' | 'tag' | 'tag_type' | 'from_migration'
        >
      >
    ) => {
      for (const row of rows) {
        if (!seenIds.has(row._id)) {
          seenIds.add(row._id);
          collectedRows.push(row);
        }
      }
    };

    for (const datasetChunk of this.chunkBatch(validDatasetIds)) {
      if (tagChunks.length === 0) {
        const rows = await executor
          .selectFrom(DatasetCollectionTagV2TableName)
          .select(['_id', 'dataset_id', 'tag', 'tag_type', 'from_migration'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', datasetChunk)
          .where('from_migration', '=', 1)
          .execute();
        collect(rows);
        continue;
      }

      if (includeMigrationCarrier && tagChunks.length === 1) {
        const onlyTagChunk = tagChunks[0]!;
        const rows = await executor
          .selectFrom(DatasetCollectionTagV2TableName)
          .select(['_id', 'dataset_id', 'tag', 'tag_type', 'from_migration'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', datasetChunk)
          .where((eb) => eb.or([eb('tag', 'in', onlyTagChunk), eb('from_migration', '=', 1)]))
          .execute();
        collect(rows);
        continue;
      }

      for (const tagChunk of tagChunks) {
        const rows = await executor
          .selectFrom(DatasetCollectionTagV2TableName)
          .select(['_id', 'dataset_id', 'tag', 'tag_type', 'from_migration'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', datasetChunk)
          .where('tag', 'in', tagChunk)
          .execute();
        collect(rows);
      }

      if (includeMigrationCarrier) {
        const carrierRows = await executor
          .selectFrom(DatasetCollectionTagV2TableName)
          .select(['_id', 'dataset_id', 'tag', 'tag_type', 'from_migration'])
          .where('team_id', '=', normalizedTeamId)
          .where('dataset_id', 'in', datasetChunk)
          .where('from_migration', '=', 1)
          .execute();
        collect(carrierRows);
      }
    }

    return this.parseList(
      collectedRows.map((row) => ({
        _id: row._id,
        datasetId: row.dataset_id,
        tag: row.tag,
        tagType: row.tag_type,
        fromMigration: decodeTinyIntBoolean(row.from_migration)
      })),
      DatasetCollectionTagV2FilterReadSchema
    );
  }

  async create(input: CreateDatasetCollectionTagV2Input): Promise<DatasetCollectionTagV2Record> {
    const executor = this.db(input.tx);
    const parsed = DatasetCollectionTagV2CreateSchema.parse(input);
    const id = createEntityId();
    const tagType = parsed.tagType ?? DatasetCollectionTagTypeEnum.string;
    const options = parsed.options ?? [];
    const fromMigration = parsed.fromMigration ?? false;

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(DatasetCollectionTagV2TableName)
          .values({
            _id: id,
            team_id: parsed.teamId,
            dataset_id: parsed.datasetId,
            tag: parsed.tag,
            tag_type: tagType,
            options: JSON.stringify(options),
            from_migration: fromMigration ? 1 : 0
          })
          .execute(),
      { constraint: DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY }
    );

    return this.parseRow({
      _id: id,
      teamId: parsed.teamId,
      datasetId: parsed.datasetId,
      tag: parsed.tag,
      tagType,
      options,
      fromMigration
    });
  }

  async createMany(input: CreateManyDatasetCollectionTagsV2Input): Promise<number> {
    const _executor = this.db(input.tx);
    const parsed = DatasetCollectionTagV2CreateManySchema.parse({ items: input.items });
    if (parsed.items.length === 0) {
      return 0;
    }

    const rows = parsed.items.map((item) => ({
      _id: createEntityId(),
      team_id: item.teamId,
      dataset_id: item.datasetId,
      tag: item.tag,
      tag_type: item.tagType ?? DatasetCollectionTagTypeEnum.string,
      options: JSON.stringify(item.options ?? []),
      from_migration: item.fromMigration ? 1 : 0
    }));

    return this.insertChunked({
      rows,
      constraint: DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY,
      tx: input.tx
    });
  }

  async updateById(input: UpdateDatasetCollectionTagV2Input): Promise<boolean> {
    const executor = this.db(input.tx);
    const parsed = DatasetCollectionTagV2UpdateSchema.parse(input);

    const res = await this.withUniqueConflict(
      () =>
        executor
          .updateTable(DatasetCollectionTagV2TableName)
          .set({
            tag: parsed.tag,
            ...(parsed.options !== undefined ? { options: JSON.stringify(parsed.options) } : {})
          })
          .where('_id', '=', parsed.id)
          .where('team_id', '=', parsed.teamId)
          .where('dataset_id', '=', parsed.datasetId)
          .executeTakeFirst(),
      { constraint: DATASET_COLLECTION_TAG_V2_TEAM_DATASET_TAG_KEY }
    );

    // 匹配行（含值未变化时 numUpdatedRows=1, numChangedRows=0）均视为命中，与 Mongo matchedCount > 0 一致
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async addOptions(input: AddDatasetCollectionTagV2OptionsInput): Promise<boolean> {
    const _executor = this.db(input.tx);
    const parsed = DatasetCollectionTagV2AddOptionsSchema.parse(input);
    const cleanOptions = dedupeNonEmptyStrings(parsed.options.map((value) => value.trim()));
    if (cleanOptions.length === 0) {
      return false;
    }

    const runLockedUpdate = async (activeTx: DbSession): Promise<boolean> => {
      // 使用悲观行锁（skipLocked: false）序列化同标签并发追加，避免 `$addToSet` 语义下丢更新
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(DatasetCollectionTagV2TableName)
            .select(['_id', 'options'])
            .where('_id', '=', parsed.id)
            .where('team_id', '=', parsed.teamId)
            .where('dataset_id', '=', parsed.datasetId)
      });

      const currentRow = lockedRows[0];
      if (currentRow === undefined) {
        return false;
      }

      const existingOptions = decodeTagOptionsValue(currentRow.options);
      let nextOptions: unknown[];

      if (Array.isArray(existingOptions)) {
        const existingSet = new Set<unknown>(existingOptions);
        const missing = cleanOptions.filter((option) => !existingSet.has(option));
        if (missing.length === 0) {
          return true;
        }
        nextOptions = [...existingOptions, ...missing];
      } else if (typeof existingOptions === 'string') {
        const trimmed = existingOptions.trim();
        const preserved = trimmed !== '' ? [trimmed] : [];
        const preservedSet = new Set<string>(preserved);
        nextOptions = [...preserved, ...cleanOptions.filter((option) => !preservedSet.has(option))];
      } else {
        // 兼容历史 options=null 或非数组/非字符串脏值：安全重置后写入去重选项
        nextOptions = [...cleanOptions];
      }

      const txExecutor = this.db(activeTx);
      await txExecutor
        .updateTable(DatasetCollectionTagV2TableName)
        .set({
          options: JSON.stringify(nextOptions)
        })
        .where('_id', '=', parsed.id)
        .where('team_id', '=', parsed.teamId)
        .where('dataset_id', '=', parsed.datasetId)
        .executeTakeFirst();

      return true;
    };

    if (input.tx !== undefined) {
      return runLockedUpdate(input.tx);
    }

    if (getConfiguredDbRuntime('oceanbase') !== this.runtime) {
      throw new DbConfigurationError(
        `Cannot open implicit OceanBase transaction for "${this.tableName}" when repository is bound to a non-active DbRuntime`
      );
    }

    return runInTransaction((activeTx) => runLockedUpdate(activeTx), {
      dialect: 'oceanbase',
      datasource: this.datasource
    });
  }

  async deleteById({
    id,
    teamId,
    datasetId,
    tx
  }: DeleteDatasetCollectionTagV2ByIdInput): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedId === null || normalizedTeamId === null || normalizedDatasetId === null) {
      return false;
    }

    const res = await executor
      .deleteFrom(DatasetCollectionTagV2TableName)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n) > 0;
  }

  async deleteByIds({
    teamId,
    datasetId,
    ids,
    tx
  }: DeleteDatasetCollectionTagsV2ByIdsInput): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || normalizedDatasetId === null || validIds.length === 0) {
      return 0;
    }

    let totalDeleted = 0;
    for (const idChunk of this.chunkBatch(validIds)) {
      const res = await executor
        .deleteFrom(DatasetCollectionTagV2TableName)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('_id', 'in', idChunk)
        .executeTakeFirst();
      totalDeleted += Number(res.numDeletedRows ?? 0n);
    }

    return totalDeleted;
  }

  async deleteByDatasets({
    teamId,
    datasetIds,
    tx
  }: DeleteDatasetCollectionTagsV2ByDatasetsInput): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validDatasetIds = toUniqueEntityIds(datasetIds);
    if (normalizedTeamId === null || validDatasetIds.length === 0) {
      return 0;
    }

    let totalDeleted = 0;
    for (const datasetChunk of this.chunkBatch(validDatasetIds)) {
      const res = await executor
        .deleteFrom(DatasetCollectionTagV2TableName)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', 'in', datasetChunk)
        .executeTakeFirst();
      totalDeleted += Number(res.numDeletedRows ?? 0n);
    }

    return totalDeleted;
  }
}
