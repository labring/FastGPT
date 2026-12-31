import z from 'zod';
import { createEntityId, EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { TeamPluginPolicyStatusEnum } from '@fastgpt/global/core/plugin/schema/type';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  MarkTeamInstalledPluginDeletedWriteSchema,
  TeamInstalledPluginAvailabilityReadSchema,
  TeamInstalledPluginDomainReadSchema,
  UpsertTeamInstalledPluginWriteSchema,
  type MarkTeamInstalledPluginDeletedWriteInput,
  type TeamInstalledPluginAvailabilityDTO,
  type TeamInstalledPluginDomainDTO,
  type TeamInstalledPluginPackageSourceInput,
  type TeamInstalledPluginRepository,
  type UpsertTeamInstalledPluginWriteInput
} from '../repo.type';
import { teamInstalledPluginMongoCollection, type TeamInstalledPluginMongoDoc } from './schema';

const TEAM_INSTALLED_PLUGIN_PROJECTION = {
  _id: 1,
  teamId: 1,
  pluginType: 1,
  pluginId: 1,
  version: 1,
  etag: 1,
  installSource: 1,
  status: 1,
  packageSource: 1,
  confirmedPermissions: 1,
  permissionsConfirmedAt: 1,
  installedByTmbId: 1,
  installedAt: 1,
  updatedByTmbId: 1,
  updatedAt: 1,
  deletedByTmbId: 1,
  deletedAt: 1,
  createTime: 1,
  updateTime: 1,
  installed: 1
} as const;

const TEAM_INSTALLED_PLUGIN_AVAILABILITY_PROJECTION = {
  _id: 1,
  teamId: 1,
  pluginId: 1,
  version: 1,
  etag: 1
} as const;

const ID_CURSOR_FROM_DOC_SCHEMA = z
  .object({
    _id: EntityIdSchema
  })
  .transform((row) => row._id);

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

/** TeamInstalledPlugin 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoTeamInstalledPluginRepository
  extends MongoRepositoryBase<
    TeamInstalledPluginMongoDoc,
    typeof TeamInstalledPluginDomainReadSchema
  >
  implements TeamInstalledPluginRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: teamInstalledPluginMongoCollection,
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, teamId: teamOid }, TEAM_INSTALLED_PLUGIN_PROJECTION, readOpts)
      .lean();

    return this.parseNullable(doc);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || pluginId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne({ teamId: teamOid, pluginId }, TEAM_INSTALLED_PLUGIN_PROJECTION, readOpts)
      .lean();

    return this.parseNullable(doc);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    // 沿存量唯一索引 teamId_1_pluginId_1 按 pluginId 确定性排序返回全量记录（含仅写 installed 布尔值的历史文档），避免内存 SORT。
    const docs = await this.model
      .find({ teamId: teamOid }, TEAM_INSTALLED_PLUGIN_PROJECTION, {
        ...readOpts,
        sort: { pluginId: 1 }
      })
      .lean();

    return this.parseList(docs);
  }

  async listInstalledPage({
    afterId,
    limit,
    tx,
    useReadReplica
  }: {
    afterId?: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  } = {}): Promise<{
    items: TeamInstalledPluginAvailabilityDTO[];
    nextCursor?: string;
  }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const afterOid = afterId !== undefined ? this.tryOid(afterId) : undefined;
    if (afterOid === null) {
      return { items: [] };
    }

    // 仅管理员升级检查调用：沿主键唯一索引 `_id_` 做稳定游标分页与窄投影扫描（兼容历史仅写 installed 字段）。
    const { items, nextCursor } = await this.findKeysetPage({
      filter: {
        ...(afterOid !== undefined ? { _id: { $gt: afterOid } } : {}),
        $or: [
          { status: TeamPluginPolicyStatusEnum.installed },
          { status: { $exists: false }, installed: { $ne: false } },
          { status: null, installed: { $ne: false } }
        ]
      },
      projection: TEAM_INSTALLED_PLUGIN_AVAILABILITY_PROJECTION,
      sort: { _id: 1 },
      limit,
      defaultLimit: 100,
      maxLimit: 500,
      cursorSchema: ID_CURSOR_FROM_DOC_SCHEMA,
      readSchema: TeamInstalledPluginAvailabilityReadSchema,
      readOpts
    });

    return {
      items,
      ...(nextCursor !== undefined ? { nextCursor } : {})
    };
  }

  async upsertInstalled({
    data,
    tx
  }: {
    data: UpsertTeamInstalledPluginWriteInput;
    tx?: DbSession;
  }): Promise<TeamInstalledPluginDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertTeamInstalledPluginWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const now = parsed.now ?? new Date();
    const cleanPackageSource = normalizePackageSourceInput(parsed.packageSource);

    const setFields: Record<string, unknown> = {
      pluginType: 'tool',
      installSource: parsed.installSource,
      status: TeamPluginPolicyStatusEnum.installed,
      installed: true,
      confirmedPermissions: parsed.confirmedPermissions,
      permissionsConfirmedAt: now,
      installedByTmbId: parsed.tmbId,
      installedAt: now,
      updatedByTmbId: parsed.tmbId,
      updatedAt: now,
      updateTime: now
    };
    const unsetFields: Record<string, 1> = {
      deletedByTmbId: 1,
      deletedAt: 1
    };

    if (parsed.version !== undefined) {
      setFields.version = parsed.version;
    } else {
      unsetFields.version = 1;
    }
    if (parsed.etag !== undefined) {
      setFields.etag = parsed.etag;
    } else {
      unsetFields.etag = 1;
    }
    if (cleanPackageSource !== undefined) {
      setFields.packageSource = cleanPackageSource;
    } else {
      unsetFields.packageSource = 1;
    }

    return this.upsertRow({
      uniqueKey: {
        teamId: this.oid(parsed.teamId),
        pluginId: parsed.pluginId
      },
      set: setFields,
      unset: unsetFields,
      // 仅在首次插入时写入 createTime（唯一键 teamId/pluginId 由 uniqueKey 写入，_id 由 insertId 写入），冲突更新时严禁覆写既有 _id。
      setOnInsert: {
        createTime: now
      },
      insertId: id,
      projection: TEAM_INSTALLED_PLUGIN_PROJECTION,
      txOpts
    });
  }

  async markDeleted({
    data,
    tx
  }: {
    data: MarkTeamInstalledPluginDeletedWriteInput;
    tx?: DbSession;
  }): Promise<TeamInstalledPluginDomainDTO | null> {
    const txOpts = this.txOpts(tx);
    const parsed = MarkTeamInstalledPluginDeletedWriteSchema.parse(data);
    const now = parsed.now ?? new Date();

    const doc = await this.model
      .findOneAndUpdate(
        {
          teamId: this.oid(parsed.teamId),
          pluginId: parsed.pluginId
        },
        {
          $set: {
            status: TeamPluginPolicyStatusEnum.deleted,
            installed: false,
            deletedByTmbId: parsed.deletedByTmbId,
            deletedAt: now,
            updatedByTmbId: parsed.deletedByTmbId,
            updatedAt: now,
            updateTime: now
          }
        },
        {
          ...txOpts,
          returnDocument: 'after',
          projection: TEAM_INSTALLED_PLUGIN_PROJECTION
        }
      )
      .lean();

    return this.parseNullable(doc);
  }
}
