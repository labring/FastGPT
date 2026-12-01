import {
  createEntityId,
  isValidEntityId,
  normalizeEntityId,
  type EntityId
} from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateOpenApiTagWriteSchema,
  OpenApiTagDomainReadSchema,
  OpenApiTagIdReadSchema,
  OpenApiTagOrderReadSchema,
  UpdateOpenApiTagWriteSchema,
  type CreateOpenApiTagWriteInput,
  type OpenApiTagDomainDTO,
  type OpenApiTagOrderDTO,
  type OpenApiTagRepository,
  type UpdateOpenApiTagWriteInput
} from '../repo.type';
import { openApiTagMongoCollection, type OpenApiTagMongoDoc } from './schema';

const OPEN_API_TAG_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  name: 1,
  normalizedName: 1,
  type: 1,
  order: 1,
  createTime: 1,
  updateTime: 1
} as const;

const OPEN_API_TAG_ORDER_PROJECTION = {
  _id: 1,
  order: 1
} as const;

const OPEN_API_TAG_ID_PROJECTION = {
  _id: 1
} as const;

const OPEN_API_TAG_DEFAULT_SORT = {
  order: 1,
  createTime: 1,
  _id: 1
} as const;

/** OpenApiTag 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoOpenApiTagRepository
  extends MongoRepositoryBase<OpenApiTagMongoDoc, typeof OpenApiTagDomainReadSchema>
  implements OpenApiTagRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: openApiTagMongoCollection,
      readSchema: OpenApiTagDomainReadSchema,
      runtime
    });
  }

  async findByIdForMember({
    id,
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<OpenApiTagDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!isValidEntityId(id) || !isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: this.oid(id),
          teamId: this.oid(teamId),
          tmbId: this.oid(tmbId)
        },
        OPEN_API_TAG_PROJECTION,
        readOpts
      )
      .lean();

    return this.parseNullable(doc);
  }

  async existsByNormalizedName({
    teamId,
    tmbId,
    normalizedName,
    excludeId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    normalizedName: string;
    excludeId?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
      return false;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: this.oid(teamId),
          tmbId: this.oid(tmbId),
          normalizedName,
          // 非法 excludeId 不可能匹配任何 ObjectId 主键，直接忽略以避免 CastError。
          ...(excludeId !== undefined && isValidEntityId(excludeId)
            ? { _id: { $ne: this.oid(excludeId) } }
            : {})
        },
        OPEN_API_TAG_ID_PROJECTION,
        readOpts
      )
      .lean();

    return doc !== null;
  }

  async findFirstOrderByMember({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<OpenApiTagOrderDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: this.oid(teamId),
          tmbId: this.oid(tmbId)
        },
        OPEN_API_TAG_ORDER_PROJECTION,
        {
          ...readOpts,
          sort: OPEN_API_TAG_DEFAULT_SORT
        }
      )
      .lean();

    return this.parseNullable(doc, OpenApiTagOrderReadSchema);
  }

  async findByMember({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<OpenApiTagDomainDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: this.oid(teamId),
          tmbId: this.oid(tmbId)
        },
        OPEN_API_TAG_PROJECTION,
        {
          ...readOpts,
          sort: OPEN_API_TAG_DEFAULT_SORT
        }
      )
      .lean();

    return this.parseList(docs);
  }

  async findByIdsForMember({
    teamId,
    tmbId,
    tagIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tagIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<OpenApiTagDomainDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
      return [];
    }

    const validIds = Array.from(new Set(tagIds.filter(isValidEntityId).map(normalizeEntityId)));
    if (validIds.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: this.oid(teamId),
          tmbId: this.oid(tmbId),
          _id: { $in: this.oids(validIds) }
        },
        OPEN_API_TAG_PROJECTION,
        {
          ...readOpts,
          sort: OPEN_API_TAG_DEFAULT_SORT
        }
      )
      .lean();

    return this.parseList(docs);
  }

  async findExistingIdsForMember({
    teamId,
    tmbId,
    tagIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tagIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EntityId[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (!isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
      return [];
    }

    const validIds = Array.from(new Set(tagIds.filter(isValidEntityId).map(normalizeEntityId)));
    if (validIds.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: this.oid(teamId),
          tmbId: this.oid(tmbId),
          _id: { $in: this.oids(validIds) }
        },
        OPEN_API_TAG_ID_PROJECTION,
        {
          ...readOpts,
          sort: { _id: 1 }
        }
      )
      .lean();

    return this.parseList(docs, OpenApiTagIdReadSchema).map((row) => row._id);
  }

  async create({
    data,
    tx
  }: {
    data: CreateOpenApiTagWriteInput;
    tx?: DbSession;
  }): Promise<OpenApiTagDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateOpenApiTagWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const now = new Date();
    const createTime = parsed.createTime ?? now;
    const updateTime = parsed.updateTime ?? now;

    try {
      const [created] = await this.model.create(
        [
          {
            _id: this.oid(id),
            teamId: this.oid(parsed.teamId),
            tmbId: this.oid(parsed.tmbId),
            name: parsed.name,
            normalizedName: parsed.normalizedName,
            type: parsed.type,
            order: parsed.order,
            createTime,
            updateTime
          }
        ],
        txOpts
      );

      return this.parseRow(created.toObject());
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
  }

  async updateByIdForMember({
    id,
    teamId,
    tmbId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    tmbId: string;
    data: UpdateOpenApiTagWriteInput;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateOpenApiTagWriteSchema.parse(data);
    if (!isValidEntityId(id) || !isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const updateFields: Record<string, unknown> = {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.normalizedName !== undefined ? { normalizedName: parsed.normalizedName } : {}),
      ...(parsed.order !== undefined ? { order: parsed.order } : {}),
      updateTime: parsed.updateTime ?? new Date()
    };

    try {
      const res = await this.model.updateOne(
        {
          _id: this.oid(id),
          teamId: this.oid(teamId),
          tmbId: this.oid(tmbId)
        },
        { $set: updateFields },
        txOpts
      );

      return {
        matchedCount: res.matchedCount ?? 0,
        modifiedCount: res.modifiedCount ?? 0
      };
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
  }

  async deleteByIdForMember({
    id,
    teamId,
    tmbId,
    tx
  }: {
    id: string;
    teamId: string;
    tmbId: string;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (!isValidEntityId(id) || !isValidEntityId(teamId) || !isValidEntityId(tmbId)) {
      return 0;
    }

    const res = await this.model.deleteOne(
      {
        _id: this.oid(id),
        teamId: this.oid(teamId),
        tmbId: this.oid(tmbId)
      },
      txOpts
    );

    return res.deletedCount ?? 0;
  }
}
