import type { FilterQuery, Types } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateMcpKeyWriteSchema,
  MAX_MCP_KEY_DELETE_IMPACT_APP_IDS,
  McpKeyDeleteImpactReadSchema,
  McpKeyNameReadSchema,
  McpKeyReadSchema,
  UpdateMcpKeyWriteSchema,
  type CreateMcpKeyWriteInput,
  type McpKeyAppWriteInput,
  type McpKeyDTO,
  type McpKeyDeleteImpactDTO,
  type McpKeyNameDTO,
  type McpKeyRepository,
  type UpdateMcpKeyWriteInput
} from '../repo.type';
import { mcpKeyMongoCollection, type McpKeyAppMongoDoc, type McpKeyMongoDoc } from './schema';

const MCP_KEY_PROJECTION = {
  _id: 1,
  name: 1,
  key: 1,
  teamId: 1,
  tmbId: 1,
  authProxy: 1,
  apps: 1
} as const;

const MCP_KEY_NAME_PROJECTION = {
  _id: 1,
  name: 1
} as const;

/** McpKey 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoMcpKeyRepository
  extends MongoRepositoryBase<McpKeyMongoDoc, typeof McpKeyReadSchema>
  implements McpKeyRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: mcpKeyMongoCollection,
      readSchema: McpKeyReadSchema,
      runtime
    });
  }

  private toMongoApp(app: McpKeyAppWriteInput): McpKeyAppMongoDoc {
    return {
      appId: this.oid(app.appId),
      ...(app.appName !== undefined ? { appName: app.appName } : {}),
      toolName: app.toolName,
      description: app.description
    };
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<McpKeyDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, MCP_KEY_PROJECTION, readOpts).lean();
    return this.parseNullable(doc);
  }

  async findByKey({
    key,
    tx,
    useReadReplica
  }: {
    key: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<McpKeyDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (key.length === 0) {
      return null;
    }

    const doc = await this.model.findOne({ key }, MCP_KEY_PROJECTION, readOpts).lean();
    return this.parseNullable(doc);
  }

  async listByScope({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<McpKeyDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const filter: FilterQuery<McpKeyMongoDoc> = { teamId: teamOid };
    if (tmbId !== undefined) {
      const tmbOid = this.tryOid(tmbId);
      if (tmbOid === null) {
        return [];
      }
      filter.tmbId = tmbOid;
    }

    const docs = await this.model
      .find(filter, MCP_KEY_PROJECTION, {
        ...readOpts,
        sort: { _id: -1 }
      })
      .lean();

    return this.parseList(docs);
  }

  async findNamesByTeamAppAndIds({
    teamId,
    appId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
    ids: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<McpKeyNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    if (teamOid === null || appOid === null || ids.length === 0) {
      return [];
    }

    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter,
        'apps.appId': appOid
      }),
      projection: MCP_KEY_NAME_PROJECTION,
      readSchema: McpKeyNameReadSchema,
      readOpts
    });
  }

  async countByMember({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return 0;
    }

    return this.model.countDocuments({ teamId: teamOid, tmbId: tmbOid }, readOpts);
  }

  async create({ data, tx }: { data: CreateMcpKeyWriteInput; tx?: DbSession }): Promise<McpKeyDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateMcpKeyWriteSchema.parse(data);
    const id = createEntityId();
    const key = parsed.key ?? getNanoid(24);

    return this.createOne({
      doc: {
        _id: this.oid(id),
        name: parsed.name,
        key,
        teamId: this.oid(parsed.teamId),
        tmbId: this.oid(parsed.tmbId),
        authProxy: parsed.authProxy,
        apps: parsed.apps.map((app) => this.toMongoApp(app))
      },
      txOpts
    });
  }

  async updateById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId?: string;
    data: UpdateMcpKeyWriteInput;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateMcpKeyWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const filter: FilterQuery<McpKeyMongoDoc> = { _id: idOid };
    if (teamId !== undefined) {
      const teamOid = this.tryOid(teamId);
      if (teamOid === null) {
        return { matchedCount: 0, modifiedCount: 0 };
      }
      filter.teamId = teamOid;
    }

    const updateFields: Record<string, unknown> = {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.authProxy !== undefined ? { authProxy: parsed.authProxy } : {}),
      ...(parsed.apps !== undefined ? { apps: parsed.apps.map((app) => this.toMongoApp(app)) } : {})
    };
    if (Object.keys(updateFields).length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const res = await this.model.updateOne(filter, { $set: updateFields }, txOpts);
    return {
      matchedCount: res.matchedCount ?? 0,
      modifiedCount: res.modifiedCount ?? 0
    };
  }

  async deleteById({
    id,
    teamId,
    tx
  }: {
    id: string;
    teamId?: string;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return 0;
    }

    const filter: FilterQuery<McpKeyMongoDoc> = { _id: idOid };
    if (teamId !== undefined) {
      const teamOid = this.tryOid(teamId);
      if (teamOid === null) {
        return 0;
      }
      filter.teamId = teamOid;
    }

    return this.deleteOneCount(filter, txOpts);
  }

  async deleteByMember({
    teamId,
    tmbId,
    tx
  }: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid, tmbId: tmbOid }, txOpts);
  }

  async removeAppsFromTeam({
    teamId,
    appIds,
    tx
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || appIds.length === 0) {
      return 0;
    }

    const appOids: Types.ObjectId[] = this.validUniqueOids(appIds);
    if (appOids.length === 0) {
      return 0;
    }

    const res = await this.model.updateMany(
      {
        teamId: teamOid,
        apps: { $type: 'array' },
        'apps.appId': buildEqOrInFilter(appOids)
      },
      {
        $pull: {
          apps: {
            appId: { $in: appOids }
          }
        }
      },
      txOpts
    );

    return res.modifiedCount ?? 0;
  }

  async countByTeamAndApps({
    teamId,
    appIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<McpKeyDeleteImpactDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOids = this.validUniqueOids(appIds);
    if (appOids.length > MAX_MCP_KEY_DELETE_IMPACT_APP_IDS) {
      throw new RangeError(
        `countByTeamAndApps appIds length ${appOids.length} exceeds limit ${MAX_MCP_KEY_DELETE_IMPACT_APP_IDS}`
      );
    }
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || appOids.length === 0) {
      return { keyCount: 0, appRefCount: 0 };
    }

    // 整组输入在单次聚合内汇总父 Key 与匹配绑定数：返回单行计数，不向应用层逐 Key 回传。
    const rows = await this.model.aggregate<{ keyCount?: unknown; appRefCount?: unknown }>(
      [
        {
          $match: {
            teamId: teamOid,
            apps: { $type: 'array' },
            'apps.appId': buildEqOrInFilter(appOids)
          }
        },
        {
          $group: {
            _id: null,
            keyCount: { $sum: 1 },
            appRefCount: {
              $sum: {
                $size: {
                  $filter: {
                    input: '$apps',
                    as: 'app',
                    cond: { $in: ['$$app.appId', appOids] }
                  }
                }
              }
            }
          }
        }
      ],
      readOpts
    );
    const row = rows[0];
    return this.parseRow(
      {
        keyCount: row?.keyCount ?? 0,
        appRefCount: row?.appRefCount ?? 0
      },
      McpKeyDeleteImpactReadSchema
    );
  }

  async deleteByTeam({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }
}
