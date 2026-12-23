import type { Kysely, Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  OceanBaseRepositoryBase,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin,
  sqlOceanBaseVarbinaryEq
} from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreatePluginToolSecretWriteSchema,
  PluginToolSecretDomainReadSchema,
  UpdatePluginToolSecretWriteSchema,
  type CreatePluginToolSecretWriteInput,
  type PluginToolSecretDomainDTO,
  type PluginToolSecretRepository,
  type UpdatePluginToolSecretWriteInput
} from '../repo.type';
import {
  PluginToolSecretTableName,
  type PluginToolSecretDatabase,
  type PluginToolSecretTable
} from './table';

type PluginToolSecretRow = Omit<
  Selectable<PluginToolSecretTable>,
  'plugin_id_key' | 'source_key' | 'name_key'
>;

const PLUGIN_TOOL_SECRET_COLUMNS = [
  '_id',
  'team_id',
  'tmb_id',
  'plugin_id',
  'source',
  'name',
  'description',
  'secrets_val',
  'create_time',
  'update_time'
] as const;

const mapPluginToolSecretRow = (row: PluginToolSecretRow) => ({
  _id: row._id,
  teamId: row.team_id,
  tmbId: row.tmb_id,
  pluginId: row.plugin_id,
  source: row.source,
  name: row.name,
  description: row.description,
  secretsVal: row.secrets_val,
  createTime: row.create_time,
  updateTime: row.update_time
});

/** PluginToolSecret 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBasePluginToolSecretRepository
  extends OceanBaseRepositoryBase<
    PluginToolSecretDatabase,
    typeof PluginToolSecretTableName,
    typeof PluginToolSecretDomainReadSchema
  >
  implements PluginToolSecretRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: PluginToolSecretTableName,
      readSchema: PluginToolSecretDomainReadSchema,
      runtime
    });
  }

  private async fetchOwnedRowFromExecutor(
    executor: Kysely<PluginToolSecretDatabase>,
    normalizedId: string,
    normalizedTeamId: string,
    normalizedTmbId: string
  ): Promise<PluginToolSecretRow | undefined> {
    return executor
      .selectFrom(PluginToolSecretTableName)
      .select(PLUGIN_TOOL_SECRET_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .executeTakeFirst();
  }

  async findById({
    id,
    teamId,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<PluginToolSecretDomainDTO | null> {
    const db = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (!normalizedId || !normalizedTeamId) {
      return null;
    }

    const row = await db
      .selectFrom(PluginToolSecretTableName)
      .select(PLUGIN_TOOL_SECRET_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return this.parseNullable(row ? mapPluginToolSecretRow(row) : null);
  }

  async findByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<PluginToolSecretDomainDTO[]> {
    const db = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (!normalizedTeamId || ids.length === 0) {
      return [];
    }

    const uniqueValidIds = Array.from(
      new Set(
        ids.map((id) => this.tryNormalizeId(id)).filter((value): value is string => value !== null)
      )
    );
    if (uniqueValidIds.length === 0) {
      return [];
    }

    const collected: PluginToolSecretRow[] = [];
    for (const chunk of this.chunkBatch(uniqueValidIds)) {
      const rows = await db
        .selectFrom(PluginToolSecretTableName)
        .select(PLUGIN_TOOL_SECRET_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .execute();
      collected.push(...rows);
    }

    return this.parseList(collected.map(mapPluginToolSecretRow));
  }

  async listAccessibleByTool({
    teamId,
    tmbId,
    sharedSecretIds,
    source,
    pluginId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    sharedSecretIds?: readonly string[];
    source: string;
    pluginId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<PluginToolSecretDomainDTO[]> {
    const db = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (!normalizedTeamId || !normalizedTmbId || source.length === 0 || pluginId.length === 0) {
      return [];
    }

    const validSharedIds = Array.from(
      new Set(
        (sharedSecretIds ?? [])
          .map((id) => this.tryNormalizeId(id))
          .filter((value): value is string => value !== null)
      )
    );

    if (validSharedIds.length === 0) {
      const rows = await db
        .selectFrom(PluginToolSecretTableName)
        .select(PLUGIN_TOOL_SECRET_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('tmb_id', '=', normalizedTmbId)
        .where(sqlOceanBaseVarbinaryEq('source_key', source))
        .where(sqlOceanBaseVarbinaryEq('plugin_id_key', pluginId))
        .orderBy('create_time', 'desc')
        .orderBy('_id', 'desc')
        .execute();

      return this.parseList(rows.map(mapPluginToolSecretRow));
    }

    // 当传入大量 sharedSecretIds 时按批分片避免 SQL IN 参数过长，再统一在内存合并去重排序。
    const rowById = new Map<string, PluginToolSecretRow>();
    const ownRows = await db
      .selectFrom(PluginToolSecretTableName)
      .select(PLUGIN_TOOL_SECRET_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .where(sqlOceanBaseVarbinaryEq('source_key', source))
      .where(sqlOceanBaseVarbinaryEq('plugin_id_key', pluginId))
      .execute();
    for (const row of ownRows) {
      rowById.set(row._id, row);
    }

    for (const chunk of this.chunkBatch(validSharedIds)) {
      const sharedRows = await db
        .selectFrom(PluginToolSecretTableName)
        .select(PLUGIN_TOOL_SECRET_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where(sqlOceanBaseVarbinaryEq('source_key', source))
        .where(sqlOceanBaseVarbinaryEq('plugin_id_key', pluginId))
        .where('_id', 'in', chunk)
        .execute();
      for (const row of sharedRows) {
        rowById.set(row._id, row);
      }
    }

    const parsedRows = this.parseList(Array.from(rowById.values()).map(mapPluginToolSecretRow));
    return parsedRows.sort((a, b) => {
      const timeDiff = b.createTime.getTime() - a.createTime.getTime();
      if (timeDiff !== 0) {
        return timeDiff;
      }
      if (a._id === b._id) {
        return 0;
      }
      return b._id < a._id ? -1 : 1;
    });
  }

  async create({
    data,
    tx
  }: {
    data: CreatePluginToolSecretWriteInput;
    tx?: DbSession;
  }): Promise<PluginToolSecretDomainDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreatePluginToolSecretWriteSchema.parse(data);
    const id = parsed._id ? this.normalizeId(parsed._id) : createEntityId();
    const teamId = this.normalizeId(parsed.teamId);
    const tmbId = this.normalizeId(parsed.tmbId);
    const now = parsed.now ?? new Date();
    const description =
      parsed.description !== undefined && parsed.description.length > 0 ? parsed.description : null;

    await this.withUniqueConflict(
      () =>
        writeTx.executor
          .insertInto(PluginToolSecretTableName)
          .values({
            _id: id,
            team_id: teamId,
            tmb_id: tmbId,
            plugin_id: sqlOceanBaseUtf8Bin(parsed.pluginId),
            source: sqlOceanBaseUtf8Bin(parsed.source),
            name: sqlOceanBaseUtf8Bin(parsed.name),
            description: description !== null ? sqlOceanBaseUtf8Bin(description) : null,
            secrets_val: sqlOceanBaseJson(parsed.secretsVal),
            create_time: now,
            update_time: now
          })
          .executeTakeFirst(),
      {
        table: PluginToolSecretTableName,
        constraint: 'fg_pts_owner_name_uniq'
      }
    );

    return this.parseRow({
      _id: id,
      teamId,
      tmbId,
      pluginId: parsed.pluginId,
      source: parsed.source,
      name: parsed.name,
      description,
      secretsVal: parsed.secretsVal,
      createTime: now,
      updateTime: now
    });
  }

  async updateByOwner({
    id,
    teamId,
    tmbId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    tmbId: string;
    data: UpdatePluginToolSecretWriteInput;
    tx?: DbSession;
  }): Promise<PluginToolSecretDomainDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (!normalizedId || !normalizedTeamId || !normalizedTmbId) {
      return null;
    }

    const parsed = UpdatePluginToolSecretWriteSchema.parse(data);
    const now = parsed.now ?? new Date();

    const updateValues: {
      update_time: Date;
      name?: ReturnType<typeof sqlOceanBaseUtf8Bin>;
      secrets_val?: ReturnType<typeof sqlOceanBaseJson>;
      description?: ReturnType<typeof sqlOceanBaseUtf8Bin> | null;
    } = {
      update_time: now
    };
    if (parsed.name !== undefined) {
      updateValues.name = sqlOceanBaseUtf8Bin(parsed.name);
    }
    if (parsed.secretsVal !== undefined) {
      updateValues.secrets_val = sqlOceanBaseJson(parsed.secretsVal);
    }
    if (parsed.description !== undefined) {
      updateValues.description =
        parsed.description.length > 0 ? sqlOceanBaseUtf8Bin(parsed.description) : null;
    }

    return this.withUniqueConflict(
      () =>
        writeTx.run(async (activeDb) => {
          const result = await activeDb
            .updateTable(PluginToolSecretTableName)
            .set(updateValues)
            .where('_id', '=', normalizedId)
            .where('team_id', '=', normalizedTeamId)
            .where('tmb_id', '=', normalizedTmbId)
            .executeTakeFirst();

          if (Number(result?.numUpdatedRows ?? 0n) === 0) {
            return null;
          }

          const row = await this.fetchOwnedRowFromExecutor(
            activeDb,
            normalizedId,
            normalizedTeamId,
            normalizedTmbId
          );

          return this.parseNullable(row ? mapPluginToolSecretRow(row) : null);
        }),
      {
        table: PluginToolSecretTableName,
        constraint: 'fg_pts_owner_name_uniq'
      }
    );
  }

  async deleteByOwner({
    id,
    teamId,
    tmbId,
    tx
  }: {
    id: string;
    teamId: string;
    tmbId: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (!normalizedId || !normalizedTeamId || !normalizedTmbId) {
      return false;
    }

    const result = await writeTx.executor
      .deleteFrom(PluginToolSecretTableName)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .executeTakeFirst();

    return Number(result?.numDeletedRows ?? 0n) > 0;
  }
}
