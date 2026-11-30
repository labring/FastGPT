import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { TeamPluginPolicyStatusEnum } from '@fastgpt/global/core/plugin/schema/type';
import {
  DbTransactionConflictError,
  DbUniqueConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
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
import { teamInstalledPluginMongoCollection, type TeamInstalledPluginMongoDoc } from './schema';

const MAX_NON_TX_UPSERT_ATTEMPTS = 3;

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

const hasKeyPatternField = ({
  error,
  field,
  depth = 0
}: {
  error: unknown;
  field: string;
  depth?: number;
}): boolean | undefined => {
  if (depth > 3 || error === null || error === undefined || typeof error !== 'object') {
    return undefined;
  }

  if ('keyPattern' in error && typeof error.keyPattern === 'object' && error.keyPattern !== null) {
    return Object.hasOwn(error.keyPattern, field);
  }

  if (
    'errorResponse' in error &&
    typeof error.errorResponse === 'object' &&
    error.errorResponse !== null
  ) {
    const nested = hasKeyPatternField({
      error: error.errorResponse,
      field,
      depth: depth + 1
    });
    if (nested !== undefined) {
      return nested;
    }
  }

  if ('cause' in error && error.cause !== undefined && error.cause !== error) {
    return hasKeyPatternField({ error: error.cause, field, depth: depth + 1 });
  }

  return undefined;
};

/** 区分业务复合唯一键 `(teamId, pluginId)` 竞争与主键 `_id_` 冲突，避免将重复 `_id` 误判为并发重试。 */
const isTeamPluginUniqueConflict = (error: unknown): boolean => {
  if (!isDbUniqueConflictError(error)) {
    return false;
  }
  const hasTeamId = hasKeyPatternField({ error, field: 'teamId' });
  const hasPluginId = hasKeyPatternField({ error, field: 'pluginId' });
  if (hasTeamId === undefined || hasPluginId === undefined) {
    return hasTeamId !== false && hasPluginId !== false;
  }
  return hasTeamId && hasPluginId;
};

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
    if (!isValidEntityId(id) || !isValidEntityId(teamId)) {
      return null;
    }

    const doc = await this.model
      .findOne(
        { _id: this.oid(id), teamId: this.oid(teamId) },
        TEAM_INSTALLED_PLUGIN_PROJECTION,
        this.readOpts({ tx, useReadReplica })
      )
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
    if (!isValidEntityId(teamId) || pluginId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        { teamId: this.oid(teamId), pluginId },
        TEAM_INSTALLED_PLUGIN_PROJECTION,
        this.readOpts({ tx, useReadReplica })
      )
      .lean();

    return this.parseNullable(doc);
  }

  async listByTeam({
    teamId,
    status,
    tx,
    useReadReplica
  }: {
    teamId: string;
    status?: `${TeamPluginPolicyStatusEnum}` | TeamPluginPolicyStatusEnum;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<TeamInstalledPluginDomainDTO[]> {
    if (!isValidEntityId(teamId)) {
      return [];
    }

    const filter =
      status !== undefined ? { teamId: this.oid(teamId), status } : { teamId: this.oid(teamId) };
    // 按是否过滤 status 对齐两条存量索引（teamId_1_status_1_updateTime_-1 与 teamId_1_pluginId_1），避免内存 SORT。
    const sort: Record<string, 1 | -1> =
      status !== undefined ? { updateTime: -1 } : { pluginId: 1 };

    const docs = await this.model
      .find(filter, TEAM_INSTALLED_PLUGIN_PROJECTION, {
        ...this.readOpts({ tx, useReadReplica }),
        sort
      })
      .lean();

    return this.parseList(docs);
  }

  async upsertInstalled({
    data,
    tx
  }: {
    data: UpsertTeamInstalledPluginWriteInput;
    tx?: DbSession;
  }): Promise<TeamInstalledPluginDomainDTO> {
    const parsed = UpsertTeamInstalledPluginWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const now = parsed.now ?? new Date();
    const cleanPackageSource = normalizePackageSourceInput(parsed.packageSource);
    const txOpts = this.txOpts(tx);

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

    const executeUpsert = async () =>
      this.model
        .findOneAndUpdate(
          {
            teamId: this.oid(parsed.teamId),
            pluginId: parsed.pluginId
          },
          {
            $set: setFields,
            $unset: unsetFields,
            // 仅在首次插入时写入 _id、teamId、pluginId 与 createTime，冲突更新时严禁覆写既有 _id。
            $setOnInsert: {
              _id: this.oid(id),
              teamId: this.oid(parsed.teamId),
              pluginId: parsed.pluginId,
              createTime: now
            }
          },
          {
            ...txOpts,
            upsert: true,
            returnDocument: 'after',
            projection: TEAM_INSTALLED_PLUGIN_PROJECTION
          }
        )
        .lean();

    // 仅显式活跃事务（session.inTransaction() === true）不重试；普通会话仍允许在唯一键竞争时重试
    const inActiveTx = txOpts.session?.inTransaction() === true;
    const maxAttempts = inActiveTx ? 1 : MAX_NON_TX_UPSERT_ATTEMPTS;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        const doc = await executeUpsert();
        return this.parseRow(doc);
      } catch (error) {
        if (isTeamPluginUniqueConflict(error)) {
          if (inActiveTx) {
            throw new DbTransactionConflictError(
              error,
              'TeamInstalledPlugin concurrent upsert conflict inside transaction'
            );
          }
          if (attempt + 1 < maxAttempts) {
            continue;
          }
          throw new DbTransactionConflictError(
            error,
            'TeamInstalledPlugin concurrent upsert exceeded retry attempts'
          );
        }
        if (isDbUniqueConflictError(error)) {
          throw new DbUniqueConflictError({ table: this.tableName, cause: error });
        }
        throw error;
      }
    }

    throw new DbTransactionConflictError(
      undefined,
      'TeamInstalledPlugin concurrent upsert exceeded retry attempts'
    );
  }

  async markDeleted({
    data,
    tx
  }: {
    data: MarkTeamInstalledPluginDeletedWriteInput;
    tx?: DbSession;
  }): Promise<TeamInstalledPluginDomainDTO | null> {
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
          ...this.txOpts(tx),
          returnDocument: 'after',
          projection: TEAM_INSTALLED_PLUGIN_PROJECTION
        }
      )
      .lean();

    return this.parseNullable(doc);
  }

  async deleteByTeam({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    if (!isValidEntityId(teamId)) {
      return 0;
    }

    const result = await this.model.deleteMany({ teamId: this.oid(teamId) }, this.txOpts(tx));
    return result.deletedCount ?? 0;
  }
}
