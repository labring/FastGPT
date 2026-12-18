import type { Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { resolveEntityIdScope } from '../../../parse';
import { getConfiguredDbRuntime, type DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
import type { DbSession } from '../../../types';
import {
  ActivateDatasetSynonymVersionWriteSchema,
  CreateDatasetSynonymWriteSchema,
  DatasetSynonymDomainReadSchema,
  DisableDatasetSynonymVersionWriteSchema,
  type ActivateDatasetSynonymVersionWriteInput,
  type CreateDatasetSynonymWriteInput,
  type DatasetSynonymDeleteScope,
  type DatasetSynonymDomainDTO,
  type DatasetSynonymRepository,
  type DisableDatasetSynonymVersionWriteInput
} from '../repo.type';
import {
  DATASET_SYNONYM_TEAM_DATASET_KEY,
  DatasetSynonymTableName,
  type DatasetSynonymDatabase,
  type DatasetSynonymOceanBaseRow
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

/** `dataset_synonyms` 领域仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseDatasetSynonymRepository
  extends OceanBaseRepositoryBase<
    DatasetSynonymDatabase,
    typeof DatasetSynonymTableName,
    typeof DatasetSynonymDomainReadSchema
  >
  implements DatasetSynonymRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DatasetSynonymTableName,
      readSchema: DatasetSynonymDomainReadSchema,
      runtime
    });
  }

  private mapRow(row: Selectable<DatasetSynonymOceanBaseRow>) {
    const size = decodeIntegerValue(row.size);
    return {
      _id: row._id,
      teamId: row.team_id,
      datasetId: row.dataset_id,
      ...(row.file_name !== null && row.file_name !== undefined ? { fileName: row.file_name } : {}),
      ...(size !== null && size !== undefined ? { size } : {}),
      ...(row.upload_time !== null && row.upload_time !== undefined
        ? { uploadTime: row.upload_time }
        : {}),
      ...(row.uploader_id !== null && row.uploader_id !== undefined
        ? { uploaderId: row.uploader_id }
        : {}),
      version: decodeIntegerValue(row.version),
      enabled: decodeTinyIntBoolean(row.enabled),
      emptyVersions: decodeJsonArrayValue(row.empty_versions),
      schemaVersion: decodeIntegerValue(row.schema_version),
      updateTime: row.update_time
    };
  }

  async findById({
    id,
    tx,
    useReadReplica = false
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymDomainDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetSynonymTableName)
      .selectAll()
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findByTeamAndDataset({
    teamId,
    datasetId,
    tx,
    useReadReplica = false
  }: {
    teamId: string;
    datasetId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<DatasetSynonymDomainDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(DatasetSynonymTableName)
      .selectAll()
      .where('team_id', '=', normalizedTeamId)
      .where('dataset_id', '=', normalizedDatasetId)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async create({
    data,
    tx
  }: {
    data: CreateDatasetSynonymWriteInput;
    tx?: DbSession;
  }): Promise<DatasetSynonymDomainDTO> {
    const executor = this.db(tx);
    const parsed = CreateDatasetSynonymWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const updateTime = parsed.updateTime ?? new Date();

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(DatasetSynonymTableName)
          .values({
            _id: id,
            team_id: parsed.teamId,
            dataset_id: parsed.datasetId,
            file_name: parsed.fileName ?? null,
            size: parsed.size ?? null,
            upload_time: parsed.uploadTime ?? null,
            uploader_id: parsed.uploaderId ?? null,
            version: parsed.version,
            enabled: parsed.enabled ? 1 : 0,
            empty_versions: JSON.stringify(parsed.emptyVersions),
            schema_version: parsed.schemaVersion,
            update_time: updateTime
          })
          .execute(),
      { constraint: DATASET_SYNONYM_TEAM_DATASET_KEY }
    );

    return this.parseRow({
      _id: id,
      teamId: parsed.teamId,
      datasetId: parsed.datasetId,
      ...(parsed.fileName !== undefined ? { fileName: parsed.fileName } : {}),
      ...(parsed.size !== undefined ? { size: parsed.size } : {}),
      ...(parsed.uploadTime !== undefined ? { uploadTime: parsed.uploadTime } : {}),
      ...(parsed.uploaderId !== undefined ? { uploaderId: parsed.uploaderId } : {}),
      version: parsed.version,
      enabled: parsed.enabled,
      emptyVersions: parsed.emptyVersions,
      schemaVersion: parsed.schemaVersion,
      updateTime
    });
  }

  async activateVersion({
    data,
    tx
  }: {
    data: ActivateDatasetSynonymVersionWriteInput;
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = ActivateDatasetSynonymVersionWriteSchema.parse(data);

    const res = await executor
      .updateTable(DatasetSynonymTableName)
      .set({
        ...(parsed.fileName !== undefined ? { file_name: parsed.fileName } : {}),
        ...(parsed.size !== undefined ? { size: parsed.size } : {}),
        ...(parsed.uploadTime !== undefined ? { upload_time: parsed.uploadTime } : {}),
        ...(parsed.uploaderId !== undefined ? { uploader_id: parsed.uploaderId } : {}),
        version: parsed.version,
        enabled: 1,
        ...(parsed.emptyVersions !== undefined
          ? { empty_versions: JSON.stringify(parsed.emptyVersions) }
          : {}),
        schema_version: parsed.schemaVersion,
        update_time: parsed.updateTime ?? new Date()
      })
      .where('_id', '=', parsed.id)
      .where('team_id', '=', parsed.teamId)
      .where('dataset_id', '=', parsed.datasetId)
      .where('version', '=', parsed.expectedVersion)
      .executeTakeFirst();

    return (res.numChangedRows ?? res.numUpdatedRows ?? 0n) === 1n;
  }

  async disableVersion({
    data,
    tx
  }: {
    data: DisableDatasetSynonymVersionWriteInput;
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = DisableDatasetSynonymVersionWriteSchema.parse(data);

    const res = await executor
      .updateTable(DatasetSynonymTableName)
      .set({
        file_name: null,
        size: null,
        upload_time: null,
        uploader_id: null,
        version: parsed.version,
        enabled: 0,
        ...(parsed.emptyVersions !== undefined
          ? { empty_versions: JSON.stringify(parsed.emptyVersions) }
          : {}),
        schema_version: parsed.schemaVersion,
        update_time: parsed.updateTime ?? new Date()
      })
      .where('_id', '=', parsed.id)
      .where('team_id', '=', parsed.teamId)
      .where('dataset_id', '=', parsed.datasetId)
      .where('version', '=', parsed.expectedVersion)
      .executeTakeFirst();

    return (res.numChangedRows ?? res.numUpdatedRows ?? 0n) === 1n;
  }

  async pullEmptyVersions({
    id,
    teamId,
    datasetId,
    expectedVersion,
    versions,
    tx
  }: {
    id: string;
    teamId: string;
    datasetId: string;
    expectedVersion: number;
    versions: readonly number[];
    tx?: DbSession;
  }): Promise<boolean> {
    const _executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (
      normalizedId === null ||
      normalizedTeamId === null ||
      normalizedDatasetId === null ||
      !Number.isInteger(expectedVersion) ||
      expectedVersion <= 0
    ) {
      return false;
    }

    const uniqueVersions = Array.from(
      new Set(versions.filter((version) => Number.isInteger(version) && version >= 0))
    );
    if (uniqueVersions.length === 0) {
      return false;
    }
    const pullSet = new Set(uniqueVersions);

    const runLockedPull = async (activeTx: DbSession): Promise<boolean> => {
      // 使用悲观行锁（skipLocked: false）序列化同词表版本的 empty_versions $pull，防止并发覆盖
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(DatasetSynonymTableName)
            .select(['_id', 'empty_versions'])
            .where('_id', '=', normalizedId)
            .where('team_id', '=', normalizedTeamId)
            .where('dataset_id', '=', normalizedDatasetId)
            .where('version', '=', expectedVersion)
      });

      const currentRow = lockedRows[0];
      if (currentRow === undefined) {
        return false;
      }

      const decoded = decodeJsonArrayValue(currentRow.empty_versions);
      // 兼容历史 empty_versions=NULL 或非数组脏数据：跳过清理并返回 false，与 Mongo `{ $type: 'array' }` 对齐
      if (!Array.isArray(decoded)) {
        return false;
      }

      const nextVersions = decoded.filter(
        (value) => !(typeof value === 'number' && pullSet.has(value))
      );
      if (nextVersions.length === decoded.length) {
        return false;
      }

      const txExecutor = this.db(activeTx);
      const res = await txExecutor
        .updateTable(DatasetSynonymTableName)
        .set({
          empty_versions: JSON.stringify(nextVersions)
        })
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('version', '=', expectedVersion)
        .executeTakeFirst();

      return (res.numChangedRows ?? res.numUpdatedRows ?? 0n) > 0n;
    };

    if (tx !== undefined) {
      return runLockedPull(tx);
    }

    if (getConfiguredDbRuntime('oceanbase') !== this.runtime) {
      throw new DbConfigurationError(
        `Cannot open implicit OceanBase transaction for "${this.tableName}" when repository is bound to a non-active DbRuntime`
      );
    }

    return runInTransaction((activeTx) => runLockedPull(activeTx), {
      dialect: 'oceanbase',
      datasource: this.datasource
    });
  }

  async deleteByDatasets({
    teamId,
    datasetId,
    datasetIds,
    tx
  }: DatasetSynonymDeleteScope & { tx?: DbSession }): Promise<number> {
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
        .deleteFrom(DatasetSynonymTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', 'in', datasetChunk)
        .executeTakeFirst();
      totalDeleted += Number(res.numDeletedRows ?? 0n);
    }

    return totalDeleted;
  }
}
