import type { Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { TeamPluginPolicyStatusEnum } from '@fastgpt/global/core/plugin/schema/type';
import { DbTransactionConflictError, isDbUniqueConflictError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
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

type TeamInstalledPluginRow = Selectable<TeamInstalledPluginTable>;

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

const MAX_UPSERT_ATTEMPTS = 3;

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
      .where('plugin_id', '=', pluginId)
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
      .orderBy('plugin_id', 'asc')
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
    const db = this.db(tx);
    const parsed = UpsertTeamInstalledPluginWriteSchema.parse(data);
    const id = parsed._id ? this.normalizeId(parsed._id) : createEntityId();
    const teamId = this.normalizeId(parsed.teamId);
    const now = parsed.now ?? new Date();
    const cleanPackageSource = normalizePackageSourceInput(parsed.packageSource);

    const updateFields = {
      plugin_type: 'tool',
      version: parsed.version ?? null,
      etag: parsed.etag ?? null,
      install_source: parsed.installSource,
      status: TeamPluginPolicyStatusEnum.installed,
      package_source: cleanPackageSource !== undefined ? JSON.stringify(cleanPackageSource) : null,
      confirmed_permissions: JSON.stringify(parsed.confirmedPermissions),
      permissions_confirmed_at: now,
      installed_by_tmb_id: parsed.tmbId,
      installed_at: now,
      updated_by_tmb_id: parsed.tmbId,
      updated_at: now,
      deleted_by_tmb_id: null,
      deleted_at: null,
      update_time: now,
      installed: 1
    };

    for (let attempt = 0; attempt < MAX_UPSERT_ATTEMPTS; attempt += 1) {
      // 先按业务唯一键 `(team_id, plugin_id)` 原地更新以保留既有 `_id` 与 `create_time`，
      // 避免 `ON DUPLICATE KEY UPDATE` 在新 `plugin_id` 携带冲突 `_id` 时误匹配 `PRIMARY KEY` 并覆盖他行。
      const updateResult = await db
        .updateTable(TeamInstalledPluginTableName)
        .set(updateFields)
        .where('team_id', '=', teamId)
        .where('plugin_id', '=', parsed.pluginId)
        .executeTakeFirst();

      if (Number(updateResult?.numUpdatedRows ?? 0n) > 0) {
        const existingRow = await db
          .selectFrom(TeamInstalledPluginTableName)
          .select(TEAM_INSTALLED_PLUGIN_COLUMNS)
          .where('team_id', '=', teamId)
          .where('plugin_id', '=', parsed.pluginId)
          .executeTakeFirst();

        if (existingRow) {
          return this.parseRow(mapTeamInstalledPluginRow(existingRow));
        }
      }

      try {
        await db
          .insertInto(TeamInstalledPluginTableName)
          .values({
            _id: id,
            team_id: teamId,
            plugin_id: parsed.pluginId,
            create_time: now,
            ...updateFields
          })
          .executeTakeFirst();

        return this.parseRow({
          _id: id,
          teamId,
          pluginType: 'tool',
          pluginId: parsed.pluginId,
          version: parsed.version,
          etag: parsed.etag,
          installSource: parsed.installSource,
          status: TeamPluginPolicyStatusEnum.installed,
          packageSource: cleanPackageSource,
          confirmedPermissions: parsed.confirmedPermissions,
          permissionsConfirmedAt: now,
          installedByTmbId: parsed.tmbId,
          installedAt: now,
          updatedByTmbId: parsed.tmbId,
          updatedAt: now,
          deletedByTmbId: undefined,
          deletedAt: undefined,
          createTime: now,
          updateTime: now,
          installed: true
        });
      } catch (error) {
        if (
          this.isUniqueConflictOnKey({
            error,
            keyNames: ['fg_tip_team_plugin_uniq']
          })
        ) {
          if (tx !== undefined) {
            throw new DbTransactionConflictError(
              error,
              `${TeamInstalledPluginTableName} concurrent upsertInstalled conflict inside transaction`
            );
          }
          if (attempt + 1 < MAX_UPSERT_ATTEMPTS) {
            continue;
          }
          throw new DbTransactionConflictError(
            error,
            `${TeamInstalledPluginTableName} concurrent upsertInstalled exceeded retry attempts`
          );
        }

        if (isDbUniqueConflictError(error)) {
          return this.withUniqueConflict(() => Promise.reject(error), {
            table: TeamInstalledPluginTableName
          });
        }

        throw error;
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      `${TeamInstalledPluginTableName} concurrent upsertInstalled exceeded retry attempts`
    );
  }

  async markDeleted({
    data,
    tx
  }: {
    data: MarkTeamInstalledPluginDeletedWriteInput;
    tx?: DbSession;
  }): Promise<TeamInstalledPluginDomainDTO | null> {
    const db = this.db(tx);
    const parsed = MarkTeamInstalledPluginDeletedWriteSchema.parse(data);
    const teamId = this.normalizeId(parsed.teamId);
    const now = parsed.now ?? new Date();

    const result = await db
      .updateTable(TeamInstalledPluginTableName)
      .set({
        status: TeamPluginPolicyStatusEnum.deleted,
        installed: 0,
        deleted_by_tmb_id: parsed.deletedByTmbId,
        deleted_at: now,
        updated_by_tmb_id: parsed.deletedByTmbId,
        updated_at: now,
        update_time: now
      })
      .where('team_id', '=', teamId)
      .where('plugin_id', '=', parsed.pluginId)
      .executeTakeFirst();

    if (Number(result?.numUpdatedRows ?? 0n) === 0) {
      return null;
    }

    const row = await db
      .selectFrom(TeamInstalledPluginTableName)
      .select(TEAM_INSTALLED_PLUGIN_COLUMNS)
      .where('team_id', '=', teamId)
      .where('plugin_id', '=', parsed.pluginId)
      .executeTakeFirst();

    return this.parseNullable(row ? mapTeamInstalledPluginRow(row) : null);
  }
}
