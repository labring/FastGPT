import type { Kysely, Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { TeamPluginPolicyStatusEnum } from '@fastgpt/global/core/plugin/schema/type';
import { DbRecordCorruptedError, DbTransactionConflictError } from '../../../errors';
import {
  OceanBaseRepositoryBase,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin,
  sqlOceanBaseVarbinaryEq
} from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  MarkTeamInstalledPluginDeletedWriteSchema,
  TeamInstalledPluginDomainReadSchema,
  UpsertTeamInstalledPluginWriteSchema,
  type MarkTeamInstalledPluginDeletedWriteInput,
  type TeamInstalledPluginDomainDTO,
  type TeamInstalledPluginPackageSourceInput,
  type TeamInstalledPluginRepository,
  type UpsertTeamInstalledPluginWriteInput
} from '../repo.type';
import {
  TeamInstalledPluginTableName,
  type TeamInstalledPluginDatabase,
  type TeamInstalledPluginTable
} from './table';

type TeamInstalledPluginRow = Omit<Selectable<TeamInstalledPluginTable>, 'plugin_id_key'>;

const TEAM_INSTALLED_PLUGIN_COLUMNS = [
  '_id',
  'team_id',
  'plugin_type',
  'plugin_id',
  'version',
  'etag',
  'install_source',
  'status',
  'package_source',
  'confirmed_permissions',
  'permissions_confirmed_at',
  'installed_by_tmb_id',
  'installed_at',
  'updated_by_tmb_id',
  'updated_at',
  'deleted_by_tmb_id',
  'deleted_at',
  'create_time',
  'update_time',
  'installed'
] as const;

/** 清洗安装来源输入：仅保留已显式提交的字段，空对象归一为 `undefined`。 */
const normalizePackageSourceInput = (
  packageSource?: TeamInstalledPluginPackageSourceInput
): TeamInstalledPluginPackageSourceInput | undefined => {
  if (packageSource === undefined) {
    return undefined;
  }

  const cleaned: TeamInstalledPluginPackageSourceInput = {};
  if (packageSource.marketplaceToolId !== undefined) {
    cleaned.marketplaceToolId = packageSource.marketplaceToolId;
  }
  if (packageSource.marketplaceSource !== undefined) {
    cleaned.marketplaceSource = packageSource.marketplaceSource;
  }
  if (packageSource.downloadUrlHash !== undefined) {
    cleaned.downloadUrlHash = packageSource.downloadUrlHash;
  }
  if (packageSource.uploadedFileName !== undefined) {
    cleaned.uploadedFileName = packageSource.uploadedFileName;
  }

  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
};

const mapTeamInstalledPluginRow = (row: TeamInstalledPluginRow) => ({
  _id: row._id,
  teamId: row.team_id,
  pluginType: row.plugin_type,
  pluginId: row.plugin_id,
  version: row.version,
  etag: row.etag,
  installSource: row.install_source,
  status: row.status,
  packageSource: row.package_source,
  confirmedPermissions: row.confirmed_permissions,
  permissionsConfirmedAt: row.permissions_confirmed_at,
  installedByTmbId: row.installed_by_tmb_id,
  installedAt: row.installed_at,
  updatedByTmbId: row.updated_by_tmb_id,
  updatedAt: row.updated_at,
  deletedByTmbId: row.deleted_by_tmb_id,
  deletedAt: row.deleted_at,
  createTime: row.create_time,
  updateTime: row.update_time,
  installed: row.installed === null ? null : Boolean(row.installed)
});

/** TeamInstalledPlugin 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseTeamInstalledPluginRepository
  extends OceanBaseRepositoryBase<
    TeamInstalledPluginDatabase,
    typeof TeamInstalledPluginTableName,
    typeof TeamInstalledPluginDomainReadSchema
  >
  implements TeamInstalledPluginRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TeamInstalledPluginTableName,
      readSchema: TeamInstalledPluginDomainReadSchema,
      runtime
    });
  }

  private async fetchRowByIdFromExecutor(
    executor: Kysely<TeamInstalledPluginDatabase>,
    id: string
  ): Promise<TeamInstalledPluginRow | undefined> {
    return executor
      .selectFrom(TeamInstalledPluginTableName)
      .select(TEAM_INSTALLED_PLUGIN_COLUMNS)
      .where('_id', '=', id)
      .executeTakeFirst();
  }

  private async fetchRowByTeamAndPluginFromExecutor(
    executor: Kysely<TeamInstalledPluginDatabase>,
    teamId: string,
    pluginId: string
  ): Promise<TeamInstalledPluginRow | undefined> {
    return executor
      .selectFrom(TeamInstalledPluginTableName)
      .select(TEAM_INSTALLED_PLUGIN_COLUMNS)
      .where('team_id', '=', teamId)
      .where(sqlOceanBaseVarbinaryEq('plugin_id_key', pluginId))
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
  }): Promise<TeamInstalledPluginDomainDTO | null> {
    const db = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await db
      .selectFrom(TeamInstalledPluginTableName)
      .select(TEAM_INSTALLED_PLUGIN_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return this.parseNullable(row ? mapTeamInstalledPluginRow(row) : null);
  }

  async findByTeamAndPlugin({
    teamId,
    pluginId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    pluginId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<TeamInstalledPluginDomainDTO | null> {
    const db = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || pluginId.length === 0) {
      return null;
    }

    const row = await db
      .selectFrom(TeamInstalledPluginTableName)
      .select(TEAM_INSTALLED_PLUGIN_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where(sqlOceanBaseVarbinaryEq('plugin_id_key', pluginId))
      .executeTakeFirst();

    return this.parseNullable(row ? mapTeamInstalledPluginRow(row) : null);
  }

  async listByTeam({
    teamId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<TeamInstalledPluginDomainDTO[]> {
    const db = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await db
      .selectFrom(TeamInstalledPluginTableName)
      .select(TEAM_INSTALLED_PLUGIN_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .orderBy('plugin_id_key', 'asc')
      .execute();

    return this.parseList(rows.map(mapTeamInstalledPluginRow));
  }

  async listAllInstalled({
    tx,
    useReadReplica
  }: {
    tx?: DbSession;
    useReadReplica?: boolean;
  } = {}): Promise<TeamInstalledPluginDomainDTO[]> {
    const db = this.readDb({ tx, useReadReplica });

    const rows = await db
      .selectFrom(TeamInstalledPluginTableName)
      .select(TEAM_INSTALLED_PLUGIN_COLUMNS)
      .where((eb) =>
        eb.or([
          eb('status', '=', sqlOceanBaseUtf8Bin(TeamPluginPolicyStatusEnum.installed)),
          eb.and([
            eb('status', 'is', null),
            eb.or([eb('installed', 'is', null), eb('installed', '!=', 0)])
          ])
        ])
      )
      .orderBy('team_id', 'asc')
      .orderBy('plugin_id_key', 'asc')
      .execute();

    return this.parseList(rows.map(mapTeamInstalledPluginRow));
  }

  async upsertInstalled({
    data,
    tx
  }: {
    data: UpsertTeamInstalledPluginWriteInput;
    tx?: DbSession;
  }): Promise<TeamInstalledPluginDomainDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpsertTeamInstalledPluginWriteSchema.parse(data);
    const candidateId = parsed._id ? this.normalizeId(parsed._id) : createEntityId();
    const teamId = this.normalizeId(parsed.teamId);
    const pluginId = sqlOceanBaseUtf8Bin(parsed.pluginId);
    const now = parsed.now ?? new Date();
    const cleanPackageSource = normalizePackageSourceInput(parsed.packageSource);

    const updateFields = {
      plugin_type: 'tool',
      version: parsed.version !== undefined ? sqlOceanBaseUtf8Bin(parsed.version) : null,
      etag: parsed.etag !== undefined ? sqlOceanBaseUtf8Bin(parsed.etag) : null,
      install_source: sqlOceanBaseUtf8Bin(parsed.installSource),
      status: sqlOceanBaseUtf8Bin(TeamPluginPolicyStatusEnum.installed),
      package_source:
        cleanPackageSource !== undefined ? sqlOceanBaseJson(cleanPackageSource) : null,
      confirmed_permissions: sqlOceanBaseJson(parsed.confirmedPermissions),
      permissions_confirmed_at: now,
      installed_by_tmb_id: sqlOceanBaseUtf8Bin(parsed.tmbId),
      installed_at: now,
      updated_by_tmb_id: sqlOceanBaseUtf8Bin(parsed.tmbId),
      updated_at: now,
      deleted_by_tmb_id: null,
      deleted_at: null,
      update_time: now,
      installed: 1
    };

    return writeTx.run(async (activeDb, activeTx) => {
      // 业务唯一键 `(team_id, plugin_id)` 在悲观锁内判定更新/插入，写后在本事务内回读同一行，
      // 避免无 tx 时的分离回读被并发写入覆盖，并保留既有 `_id` 与 `create_time`。
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (txDb) =>
          txDb
            .selectFrom(TeamInstalledPluginTableName)
            .select(['_id'])
            .where('team_id', '=', teamId)
            .where(sqlOceanBaseVarbinaryEq('plugin_id_key', parsed.pluginId))
      });

      const targetId = lockedRows[0]?._id;
      if (targetId !== undefined) {
        await activeDb
          .updateTable(TeamInstalledPluginTableName)
          .set(updateFields)
          .where('_id', '=', targetId)
          .executeTakeFirst();
      } else {
        try {
          await activeDb
            .insertInto(TeamInstalledPluginTableName)
            .values({
              _id: candidateId,
              team_id: teamId,
              plugin_id: pluginId,
              create_time: now,
              ...updateFields
            })
            .executeTakeFirst();
        } catch (error) {
          if (
            this.isUniqueConflictOnKey({
              error,
              keyNames: ['fg_tip_team_plugin_uniq']
            })
          ) {
            throw new DbTransactionConflictError(
              error,
              `${TeamInstalledPluginTableName} concurrent upsertInstalled conflict`
            );
          }
          return this.withUniqueConflict(() => Promise.reject(error), {
            table: TeamInstalledPluginTableName
          });
        }
      }

      const readId = targetId ?? candidateId;
      const row = await this.fetchRowByIdFromExecutor(activeDb, readId);
      if (row === undefined) {
        throw new DbRecordCorruptedError({
          table: TeamInstalledPluginTableName,
          recordId: readId,
          issues: [{ path: '_id', message: 'Row missing after upsertInstalled write' }]
        });
      }
      return this.parseRow(mapTeamInstalledPluginRow(row));
    });
  }

  async markDeleted({
    data,
    tx
  }: {
    data: MarkTeamInstalledPluginDeletedWriteInput;
    tx?: DbSession;
  }): Promise<TeamInstalledPluginDomainDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = MarkTeamInstalledPluginDeletedWriteSchema.parse(data);
    const teamId = this.normalizeId(parsed.teamId);
    const deletedByTmbId = sqlOceanBaseUtf8Bin(parsed.deletedByTmbId);
    const now = parsed.now ?? new Date();

    return writeTx.run(async (activeDb) => {
      const result = await activeDb
        .updateTable(TeamInstalledPluginTableName)
        .set({
          status: sqlOceanBaseUtf8Bin(TeamPluginPolicyStatusEnum.deleted),
          installed: 0,
          deleted_by_tmb_id: deletedByTmbId,
          deleted_at: now,
          updated_by_tmb_id: deletedByTmbId,
          updated_at: now,
          update_time: now
        })
        .where('team_id', '=', teamId)
        .where(sqlOceanBaseVarbinaryEq('plugin_id_key', parsed.pluginId))
        .executeTakeFirst();

      if (Number(result?.numUpdatedRows ?? 0n) === 0) {
        return null;
      }

      const row = await this.fetchRowByTeamAndPluginFromExecutor(activeDb, teamId, parsed.pluginId);

      return this.parseNullable(row ? mapTeamInstalledPluginRow(row) : null);
    });
  }
}
