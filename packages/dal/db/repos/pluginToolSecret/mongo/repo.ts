import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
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
import { pluginToolSecretMongoCollection, type PluginToolSecretMongoDoc } from './schema';

const PLUGIN_TOOL_SECRET_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  pluginId: 1,
  source: 1,
  name: 1,
  description: 1,
  secretsVal: 1,
  createTime: 1,
  updateTime: 1
} as const;

/** PluginToolSecret 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoPluginToolSecretRepository
  extends MongoRepositoryBase<PluginToolSecretMongoDoc, typeof PluginToolSecretDomainReadSchema>
  implements PluginToolSecretRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: pluginToolSecretMongoCollection,
      readSchema: PluginToolSecretDomainReadSchema,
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
  }): Promise<PluginToolSecretDomainDTO | null> {
    const opts = this.readOpts({ tx, useReadReplica });
    if (!isValidEntityId(id) || !isValidEntityId(teamId)) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: this.oid(id), teamId: this.oid(teamId) }, PLUGIN_TOOL_SECRET_PROJECTION, opts)
      .lean();

    return this.parseNullable(doc);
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
    const opts = this.readOpts({ tx, useReadReplica });
    if (!isValidEntityId(teamId) || ids.length === 0) {
      return [];
    }

    const uniqueValidIds = Array.from(new Set(ids.filter((id) => isValidEntityId(id))));
    if (uniqueValidIds.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          _id: { $in: uniqueValidIds.map((id) => this.oid(id)) },
          teamId: this.oid(teamId)
        },
        PLUGIN_TOOL_SECRET_PROJECTION,
        opts
      )
      .lean();

    return this.parseList(docs);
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
    const opts = this.readOpts({ tx, useReadReplica });
    if (
      !isValidEntityId(teamId) ||
      !isValidEntityId(tmbId) ||
      source.length === 0 ||
      pluginId.length === 0
    ) {
      return [];
    }

    const validSharedIds = Array.from(
      new Set((sharedSecretIds ?? []).filter((id) => isValidEntityId(id)))
    );

    const filter: Record<string, unknown> =
      validSharedIds.length > 0
        ? {
            teamId: this.oid(teamId),
            source,
            pluginId,
            $or: [
              { tmbId: this.oid(tmbId) },
              { _id: { $in: validSharedIds.map((id) => this.oid(id)) } }
            ]
          }
        : {
            teamId: this.oid(teamId),
            tmbId: this.oid(tmbId),
            source,
            pluginId
          };

    const docs = await this.model
      .find(filter, PLUGIN_TOOL_SECRET_PROJECTION, opts)
      .sort({ createTime: -1, _id: -1 })
      .lean();

    return this.parseList(docs);
  }

  async create({
    data,
    tx
  }: {
    data: CreatePluginToolSecretWriteInput;
    tx?: DbSession;
  }): Promise<PluginToolSecretDomainDTO> {
    const opts = this.txOpts(tx);
    const parsed = CreatePluginToolSecretWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const now = parsed.now ?? new Date();

    const docToInsert: Record<string, unknown> = {
      _id: this.oid(id),
      teamId: this.oid(parsed.teamId),
      tmbId: this.oid(parsed.tmbId),
      pluginId: parsed.pluginId,
      source: parsed.source,
      name: parsed.name,
      secretsVal: parsed.secretsVal,
      createTime: now,
      updateTime: now
    };
    if (parsed.description !== undefined && parsed.description.length > 0) {
      docToInsert.description = parsed.description;
    }

    try {
      const [created] = await this.model.create([docToInsert], opts);
      return this.parseRow(created.toObject());
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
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
    const opts = this.txOpts(tx);
    if (!isValidEntityId(id) || !isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
      return null;
    }

    const parsed = UpdatePluginToolSecretWriteSchema.parse(data);
    const now = parsed.now ?? new Date();

    const setFields: Record<string, unknown> = {
      updateTime: now
    };
    const unsetFields: Record<string, 1> = {};

    if (parsed.name !== undefined) {
      setFields.name = parsed.name;
    }
    if (parsed.secretsVal !== undefined) {
      setFields.secretsVal = parsed.secretsVal;
    }
    if (parsed.description !== undefined) {
      if (parsed.description.length > 0) {
        setFields.description = parsed.description;
      } else {
        unsetFields.description = 1;
      }
    }

    const updateDoc: Record<string, unknown> = { $set: setFields };
    if (Object.keys(unsetFields).length > 0) {
      updateDoc.$unset = unsetFields;
    }

    try {
      const doc = await this.model
        .findOneAndUpdate(
          {
            _id: this.oid(id),
            teamId: this.oid(teamId),
            tmbId: this.oid(tmbId)
          },
          updateDoc,
          {
            ...opts,
            returnDocument: 'after',
            projection: PLUGIN_TOOL_SECRET_PROJECTION
          }
        )
        .lean();

      return this.parseNullable(doc);
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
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
    const opts = this.txOpts(tx);
    if (!isValidEntityId(id) || !isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
      return false;
    }

    const res = await this.model.deleteOne(
      {
        _id: this.oid(id),
        teamId: this.oid(teamId),
        tmbId: this.oid(tmbId)
      },
      opts
    );

    return res.deletedCount > 0;
  }
}
