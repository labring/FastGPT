import type { PipelineStage } from 'mongoose';
import { createEntityId, type EntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateOpenApiTagWriteSchema,
  DEFAULT_OPEN_API_TAG_ORDER,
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

/**
 * 统一构造带 `order` 默认值归一的有序查询聚合管道。
 *
 * 历史记录可能缺省 `order` 或存为 `null`：若直接按原值排序，MongoDB 会将 `null`/缺失排在所有数字前，
 * 与 ReadSchema 归一成 `DEFAULT_OPEN_API_TAG_ORDER(100)` 冲突；统一在 `$sort` 前用 `$ifNull` 归一化，
 * 保证 `findFirstOrderByMember`、`findByMember` 与 `findByIdsForMember` 排序口径完全一致。
 */
const buildNormalizedOrderPipeline = ({
  match,
  projection,
  limit
}: {
  match: Record<string, unknown>;
  projection: Record<string, 1>;
  limit?: number;
}): PipelineStage[] => [
  { $match: match },
  {
    $project: {
      ...projection,
      createTime: 1,
      order: { $ifNull: ['$order', DEFAULT_OPEN_API_TAG_ORDER] }
    }
  },
  { $sort: OPEN_API_TAG_DEFAULT_SORT },
  ...(limit !== undefined ? [{ $limit: limit }] : []),
  ...(Object.hasOwn(projection, 'createTime') ? [] : [{ $project: projection }])
];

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
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (idOid === null || teamOid === null || tmbOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: idOid,
          teamId: teamOid,
          tmbId: tmbOid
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
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return false;
    }

    const excludeOid = excludeId !== undefined ? this.tryOid(excludeId) : null;
    const doc = await this.model
      .findOne(
        {
          teamId: teamOid,
          tmbId: tmbOid,
          normalizedName,
          // 非法 excludeId 不可能匹配任何 ObjectId 主键，直接忽略以避免 CastError。
          ...(excludeOid !== null ? { _id: { $ne: excludeOid } } : {})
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
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return null;
    }

    const [doc] = await this.model.aggregate(
      buildNormalizedOrderPipeline({
        match: {
          teamId: teamOid,
          tmbId: tmbOid
        },
        projection: OPEN_API_TAG_ORDER_PROJECTION,
        limit: 1
      }),
      readOpts
    );

    return this.parseNullable(doc ?? null, OpenApiTagOrderReadSchema);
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
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return [];
    }

    const docs = await this.model.aggregate(
      buildNormalizedOrderPipeline({
        match: {
          teamId: teamOid,
          tmbId: tmbOid
        },
        projection: OPEN_API_TAG_PROJECTION
      }),
      readOpts
    );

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
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return [];
    }

    const validOids = this.validUniqueOids(tagIds);
    if (validOids.length === 0) {
      return [];
    }

    const docs = await this.model.aggregate(
      buildNormalizedOrderPipeline({
        match: {
          teamId: teamOid,
          tmbId: tmbOid,
          _id: buildEqOrInFilter(validOids)
        },
        projection: OPEN_API_TAG_PROJECTION
      }),
      readOpts
    );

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
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return [];
    }

    const validOids = this.validUniqueOids(tagIds);
    if (validOids.length === 0) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          tmbId: tmbOid,
          _id: buildEqOrInFilter(validOids)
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

    return this.createOne({
      doc: {
        _id: this.oid(id),
        teamId: this.oid(parsed.teamId),
        tmbId: this.oid(parsed.tmbId),
        name: parsed.name,
        normalizedName: parsed.normalizedName,
        type: parsed.type,
        order: parsed.order,
        createTime,
        updateTime
      },
      txOpts
    });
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
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (idOid === null || teamOid === null || tmbOid === null) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const updateFields: Record<string, unknown> = {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.normalizedName !== undefined ? { normalizedName: parsed.normalizedName } : {}),
      ...(parsed.order !== undefined ? { order: parsed.order } : {}),
      updateTime: parsed.updateTime ?? new Date()
    };

    const res = await this.withUniqueConflict(() =>
      this.model.updateOne(
        {
          _id: idOid,
          teamId: teamOid,
          tmbId: tmbOid
        },
        { $set: updateFields },
        txOpts
      )
    );

    return {
      matchedCount: res.matchedCount ?? 0,
      modifiedCount: res.modifiedCount ?? 0
    };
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
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (idOid === null || teamOid === null || tmbOid === null) {
      return 0;
    }

    return this.deleteOneCount({ _id: idOid, teamId: teamOid, tmbId: tmbOid }, txOpts);
  }
}
