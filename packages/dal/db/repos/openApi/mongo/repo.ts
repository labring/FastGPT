import type { FilterQuery, Types } from 'mongoose';
import z from 'zod';
import { EntityIdStringSchema, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateOpenApiWriteSchema,
  OPEN_API_DEFAULT_MAX_USAGE_POINTS,
  OpenApiAppCleanupImpactReadSchema,
  OpenApiDomainReadSchema,
  OpenApiNameReadSchema,
  OpenApiTagKeyCountReadSchema,
  OpenApiTransferKeyReadSchema,
  UpdateOpenApiWriteSchema,
  type CreateOpenApiWriteInput,
  type OpenApiAppCleanupImpactDTO,
  type OpenApiDomainDTO,
  type OpenApiNameDTO,
  type OpenApiRepository,
  type OpenApiTagKeyCountDTO,
  type OpenApiTeamMemberPair,
  type OpenApiTransferKeyDTO,
  type UpdateOpenApiWriteInput
} from '../repo.type';
import { openApiMongoCollection, type OpenApiMongoDoc } from './schema';

const OPEN_API_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  apiKey: 1,
  type: 1,
  createTime: 1,
  lastUsedTime: 1,
  appId: 1,
  appName: 1,
  tagIds: 1,
  authProxy: 1,
  disabled: 1,
  name: 1,
  usagePoints: 1,
  limit: 1
} as const;

/**
 * 匹配个人 Key（含未迁移 `type` 字段的历史文档），
 * 同时排除显式 `type: null` / 非法枚举等损坏文档，与 `OpenApiDomainReadSchema` 读口径保持一致。
 */
const buildPersonalKeyTypeFilter = (): FilterQuery<OpenApiMongoDoc> => ({
  $or: [{ type: ApiKeyTypeEnum.personal }, { type: { $exists: false } }]
});

export class MongoOpenApiRepository
  extends MongoRepositoryBase<OpenApiMongoDoc, typeof OpenApiDomainReadSchema>
  implements OpenApiRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: openApiMongoCollection,
      readSchema: OpenApiDomainReadSchema,
      runtime
    });
  }

  private buildValidMemberPairFilters(
    pairs: readonly OpenApiTeamMemberPair[]
  ): { teamId: Types.ObjectId; tmbId: Types.ObjectId }[] {
    const seen = new Set<string>();
    const filters: { teamId: Types.ObjectId; tmbId: Types.ObjectId }[] = [];
    for (const pair of pairs) {
      const teamOid = this.tryOid(pair.teamId);
      const tmbOid = this.tryOid(pair.tmbId);
      if (!teamOid || !tmbOid) continue;
      const dedupeKey = `${teamOid.toHexString()}:${tmbOid.toHexString()}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      filters.push({ teamId: teamOid, tmbId: tmbOid });
    }
    return filters;
  }

  /**
   * 构造解除个人 Key 默认应用绑定（含未迁移 `type` 字段的历史文档；`appId` 兼容 ObjectId 与大小写字符串）
   * 的 Mongo 过滤条件，供写前计数与 `unsetDefaultAppByApps` 共用同一语义。
   */
  private buildPersonalKeysDefaultAppFilter(
    teamOid: Types.ObjectId,
    appOids: readonly Types.ObjectId[]
  ): FilterQuery<OpenApiMongoDoc> {
    const lowerHexes = appOids.map((oid) => oid.toHexString());
    // 须将 $type === 'string' 放在 $expr 的 $cond 短路内，避免查询规划器重排导致 $toLower 收到 ObjectId/null 报错。
    return {
      teamId: teamOid,
      $and: [
        buildPersonalKeyTypeFilter(),
        {
          $or: [
            { appId: buildEqOrInFilter(appOids) },
            {
              $expr: {
                $cond: {
                  if: { $eq: [{ $type: '$appId' }, 'string'] },
                  then: { $in: [{ $toLower: '$appId' }, { $literal: lowerHexes }] },
                  else: false
                }
              }
            }
          ]
        }
      ]
    };
  }

  async findByApiKey({
    apiKey,
    tx,
    useReadReplica
  }: { apiKey: string } & DbReadOptions): Promise<OpenApiDomainDTO | null> {
    const opts = this.readOpts({ tx, useReadReplica });
    if (!apiKey) return null;

    const doc = await this.model.findOne({ apiKey }, OPEN_API_PROJECTION, opts).lean();
    return this.parseNullable(doc);
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<OpenApiDomainDTO | null> {
    const opts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (!idOid) return null;

    const doc = await this.model.findOne({ _id: idOid }, OPEN_API_PROJECTION, opts).lean();
    return this.parseNullable(doc);
  }

  async findByIdInTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<OpenApiDomainDTO | null> {
    const opts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (!idOid || !teamOid) return null;

    const doc = await this.model
      .findOne({ _id: idOid, teamId: teamOid }, OPEN_API_PROJECTION, opts)
      .lean();
    return this.parseNullable(doc);
  }

  async findNamesByTeamAndIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<OpenApiNameDTO[]> {
    const opts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (!teamOid || idOids.length === 0) return [];

    return this.findManyByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({ teamId: teamOid, _id: idFilter }),
      projection: { _id: 1, name: 1 },
      readSchema: OpenApiNameReadSchema,
      readOpts: opts
    });
  }

  async listForManage({
    teamId,
    type,
    tmbId,
    appId,
    tags,
    tx,
    useReadReplica
  }: {
    teamId: string;
    type: ApiKeyTypeEnum;
    tmbId?: string;
    appId?: string;
    tags?: readonly string[];
  } & DbReadOptions): Promise<OpenApiDomainDTO[]> {
    const opts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (!teamOid) return [];

    const filter: FilterQuery<OpenApiMongoDoc> = {
      teamId: teamOid,
      ...(type === ApiKeyTypeEnum.personal ? buildPersonalKeyTypeFilter() : { type })
    };
    if (tmbId !== undefined) {
      const tmbOid = this.tryOid(tmbId);
      if (!tmbOid) return [];
      filter.tmbId = tmbOid;
    }
    if (appId !== undefined) {
      const appOid = this.tryOid(appId);
      if (!appOid) return [];
      filter.appId = appOid;
    }
    if (tags && tags.length > 0) {
      const normalizedTags = tags.map((tagId) => tagId.trim()).filter(Boolean);
      if (normalizedTags.length !== tags.length || !normalizedTags.every(isValidEntityId)) {
        return [];
      }
      filter.tagIds = { $all: this.validUniqueOids(normalizedTags) };
    }

    const docs = await this.model
      .find(filter, OPEN_API_PROJECTION, { ...opts, sort: { _id: -1 } })
      .lean();
    return this.parseList(docs);
  }

  async countForCreateQuota({
    teamId,
    type,
    appId,
    tmbId,
    excludeDisabled,
    tx,
    useReadReplica
  }: {
    teamId: string;
    type: ApiKeyTypeEnum;
    appId?: string;
    tmbId?: string;
    excludeDisabled?: boolean;
  } & DbReadOptions): Promise<number> {
    const opts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (!teamOid) return 0;

    const filter: FilterQuery<OpenApiMongoDoc> = {
      teamId: teamOid,
      ...(type === ApiKeyTypeEnum.personal ? buildPersonalKeyTypeFilter() : { type })
    };
    if (appId !== undefined) {
      const appOid = this.tryOid(appId);
      if (!appOid) return 0;
      filter.appId = appOid;
    }
    if (tmbId !== undefined) {
      const tmbOid = this.tryOid(tmbId);
      if (!tmbOid) return 0;
      filter.tmbId = tmbOid;
    }
    if (excludeDisabled) {
      filter.disabled = { $ne: true };
    }

    return this.model.countDocuments(filter, opts);
  }

  async findAppKeysForTransfer({
    teamId,
    tmbIds,
    appIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbIds: readonly string[];
    appIds?: readonly string[];
  } & DbReadOptions): Promise<OpenApiTransferKeyDTO[]> {
    const opts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const tmbOids = this.validUniqueOids(tmbIds);
    if (!teamOid || tmbOids.length === 0) return [];

    const projection = { _id: 1, name: 1, appId: 1, tmbId: 1 } as const;
    if (appIds === undefined) {
      return this.findManyByInChunks({
        values: tmbOids,
        buildFilter: (tmbFilter) => ({
          teamId: teamOid,
          type: ApiKeyTypeEnum.app,
          tmbId: tmbFilter
        }),
        projection,
        readSchema: OpenApiTransferKeyReadSchema,
        readOpts: opts
      });
    }

    const appOids = this.validUniqueOids(appIds);
    if (appOids.length === 0) return [];

    const rows: OpenApiTransferKeyDTO[] = [];
    for (const tmbChunk of this.chunkBatch(tmbOids)) {
      const tmbFilter = buildEqOrInFilter(tmbChunk);
      const chunkRows = await this.findManyByInChunks({
        values: appOids,
        buildFilter: (appFilter) => ({
          teamId: teamOid,
          type: ApiKeyTypeEnum.app,
          tmbId: tmbFilter,
          appId: appFilter
        }),
        projection,
        readSchema: OpenApiTransferKeyReadSchema,
        readOpts: opts
      });
      for (const row of chunkRows) {
        rows.push(row);
      }
    }
    return rows;
  }

  async create({
    data,
    tx
  }: { data: CreateOpenApiWriteInput } & DbWriteOptions): Promise<OpenApiDomainDTO> {
    const opts = this.txOpts(tx);
    const parsed = CreateOpenApiWriteSchema.parse(data);
    const createPayload = {
      ...(parsed._id ? { _id: this.oid(parsed._id) } : {}),
      teamId: this.oid(parsed.teamId),
      tmbId: this.oid(parsed.tmbId),
      apiKey: parsed.apiKey,
      type: parsed.type,
      ...(parsed.appId ? { appId: this.oid(parsed.appId) } : {}),
      tagIds: this.validUniqueOids(parsed.tagIds),
      authProxy: parsed.authProxy,
      disabled: parsed.disabled,
      name: parsed.name,
      usagePoints: parsed.usagePoints,
      createTime: parsed.createTime ?? new Date(),
      ...(parsed.lastUsedTime ? { lastUsedTime: parsed.lastUsedTime } : {}),
      ...(parsed.limit
        ? {
            limit: {
              ...(parsed.limit.expiredTime !== undefined
                ? { expiredTime: parsed.limit.expiredTime }
                : {}),
              maxUsagePoints: parsed.limit.maxUsagePoints ?? OPEN_API_DEFAULT_MAX_USAGE_POINTS
            }
          }
        : {})
    };

    return this.createOne({ doc: createPayload, txOpts: opts });
  }

  async updateById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    data: UpdateOpenApiWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const opts = this.txOpts(tx);
    const parsed = UpdateOpenApiWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (!idOid || !teamOid) return false;

    const $set: Partial<OpenApiMongoDoc> = {};
    if (parsed.name !== undefined) {
      $set.name = parsed.name;
    }
    if (parsed.limit !== undefined) {
      $set.limit = {
        ...(parsed.limit.expiredTime !== undefined
          ? { expiredTime: parsed.limit.expiredTime }
          : {}),
        maxUsagePoints: parsed.limit.maxUsagePoints ?? OPEN_API_DEFAULT_MAX_USAGE_POINTS
      };
    }
    if (parsed.authProxy !== undefined) {
      $set.authProxy = parsed.authProxy;
    }
    if (parsed.tagIds !== undefined) {
      $set.tagIds = this.validUniqueOids(parsed.tagIds);
    }

    const result = await this.model.updateOne({ _id: idOid, teamId: teamOid }, { $set }, opts);
    return result.matchedCount === 1;
  }

  async transferAppKeyOwner({
    id,
    teamId,
    expectedTmbId,
    expectedAppId,
    nextTmbId,
    tx
  }: {
    id: string;
    teamId: string;
    expectedTmbId: string;
    expectedAppId: string;
    nextTmbId: string;
  } & DbWriteOptions): Promise<boolean> {
    const opts = this.txOpts(tx);
    const validNextTmbId = EntityIdStringSchema.parse(nextTmbId);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const expectedTmbOid = this.tryOid(expectedTmbId);
    const expectedAppOid = this.tryOid(expectedAppId);
    if (!idOid || !teamOid || !expectedTmbOid || !expectedAppOid) return false;

    // 显式约束 type: app，避免携带历史默认 appId 的个人 Key 在直调/并发下被误转移归属。
    const result = await this.model.updateOne(
      {
        _id: idOid,
        teamId: teamOid,
        type: ApiKeyTypeEnum.app,
        tmbId: expectedTmbOid,
        appId: expectedAppOid
      },
      {
        $set: {
          tmbId: this.oid(validNextTmbId)
        }
      },
      opts
    );
    return result.matchedCount === 1;
  }

  async touchLastUsedTime({
    id,
    lastUsedTime,
    tx
  }: { id: string; lastUsedTime?: Date } & DbWriteOptions): Promise<boolean> {
    const opts = this.txOpts(tx);
    const parsedTime =
      lastUsedTime !== undefined ? PersistedDateSchema.parse(lastUsedTime) : new Date();
    const idOid = this.tryOid(id);
    if (!idOid) return false;

    const result = await this.model.updateOne(
      { _id: idOid },
      { $set: { lastUsedTime: parsedTime } },
      opts
    );
    return result.matchedCount === 1;
  }

  async incrementUsagePointsByApiKey({
    apiKey,
    delta,
    tx
  }: { apiKey: string; delta: number } & DbWriteOptions): Promise<boolean> {
    const opts = this.txOpts(tx);
    const validDelta = z.number().parse(delta);
    if (!apiKey) return false;

    // 历史存量文档可能存在 usagePoints: null 或缺省字段；单次管道更新按 0 归一后原子累加，
    // 避免 MongoDB 对 null 执行 $inc 抛错误 14 导致读契约（null -> 0）与写语义分裂。
    const result = await this.model.updateOne(
      { apiKey },
      [
        {
          $set: {
            usagePoints: {
              $add: [{ $ifNull: ['$usagePoints', 0] }, validDelta]
            }
          }
        }
      ],
      opts
    );
    return result.matchedCount === 1;
  }

  async disablePersonalKeysByMembers({
    teamId,
    tmbIds,
    tx
  }: { teamId: string; tmbIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const opts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const tmbOids = this.validUniqueOids(tmbIds);
    if (!teamOid || tmbOids.length === 0) return 0;

    // 显式排除 app 类型而非只等值匹配 personal，以兼容尚未迁移 type 字段的存量个人 Key。
    let modified = 0;
    for (const chunk of this.chunkBatch(tmbOids)) {
      const result = await this.model.updateMany(
        {
          teamId: teamOid,
          tmbId: buildEqOrInFilter(chunk),
          type: { $ne: ApiKeyTypeEnum.app },
          disabled: { $ne: true }
        },
        {
          $set: { disabled: true }
        },
        opts
      );
      modified += result.modifiedCount;
    }
    return modified;
  }

  async deleteById({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<number> {
    const opts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (!idOid || !teamOid) return 0;

    return this.deleteOneCount({ _id: idOid, teamId: teamOid }, opts);
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const opts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (!teamOid) return 0;

    return this.deleteManyCount({ teamId: teamOid }, opts);
  }

  async deleteAppKeysByApps({
    teamId,
    appIds,
    tx
  }: { teamId: string; appIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const opts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const appOids = this.validUniqueOids(appIds);
    if (!teamOid || appOids.length === 0) return 0;

    return this.deleteManyByInChunks({
      values: appOids,
      buildFilter: (appFilter) => ({
        teamId: teamOid,
        type: ApiKeyTypeEnum.app,
        appId: appFilter
      }),
      txOpts: opts
    });
  }

  async unsetDefaultAppByApps({
    teamId,
    appIds,
    tx
  }: { teamId: string; appIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const opts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const appOids = this.validUniqueOids(appIds);
    if (!teamOid || appOids.length === 0) return 0;

    let modified = 0;
    for (const chunk of this.chunkBatch(appOids)) {
      const result = await this.model.updateMany(
        this.buildPersonalKeysDefaultAppFilter(teamOid, chunk),
        {
          $unset: { appId: '', appName: '' }
        },
        opts
      );
      modified += result.modifiedCount;
    }
    return modified;
  }

  async countAppCleanupImpactByApps({
    teamId,
    appIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appIds: readonly string[];
  } & DbReadOptions): Promise<OpenApiAppCleanupImpactDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOids = this.validUniqueOids(appIds);
    if (!teamOid || appOids.length === 0) {
      return { appKeyCount: 0, appKeyTagCount: 0, personalKeyCount: 0 };
    }

    let appKeyCount = 0;
    let appKeyTagCount = 0;
    let personalKeyCount = 0;
    for (const chunk of this.chunkBatch(appOids)) {
      const appKeyRows = await this.model.aggregate<{
        appKeyCount?: unknown;
        appKeyTagCount?: unknown;
      }>(
        [
          {
            $match: {
              teamId: teamOid,
              type: ApiKeyTypeEnum.app,
              appId: buildEqOrInFilter(chunk)
            }
          },
          {
            $group: {
              _id: null,
              appKeyCount: { $sum: 1 },
              appKeyTagCount: {
                $sum: {
                  $cond: [{ $isArray: '$tagIds' }, { $size: '$tagIds' }, 0]
                }
              }
            }
          },
          { $project: { _id: 0, appKeyCount: 1, appKeyTagCount: 1 } }
        ],
        readOpts
      );
      appKeyCount += Number(appKeyRows[0]?.appKeyCount ?? 0);
      appKeyTagCount += Number(appKeyRows[0]?.appKeyTagCount ?? 0);
      personalKeyCount += await this.model.countDocuments(
        this.buildPersonalKeysDefaultAppFilter(teamOid, chunk),
        readOpts
      );
    }
    return this.parseRow(
      { appKeyCount, appKeyTagCount, personalKeyCount },
      OpenApiAppCleanupImpactReadSchema
    );
  }

  async countPersonalKeysByTagIds({
    teamId,
    tmbId,
    tagIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tagIds: readonly string[];
  } & DbReadOptions): Promise<OpenApiTagKeyCountDTO[]> {
    const opts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    const tagOids = this.validUniqueOids(tagIds);
    if (!teamOid || !tmbOid || tagOids.length === 0) return [];

    // 与 unbindTagFromPersonalKeys / OpenApiDomainReadSchema 保持一致：用 $type: 'array' 过滤非数组脏值，
    // 并按文档内 $setUnion 去重，防止历史文档重复 tagIds 导致单条 Key 被重复计数。
    const counts: OpenApiTagKeyCountDTO[] = [];
    for (const chunk of this.chunkBatch(tagOids)) {
      const rows = await this.model.aggregate<{ tagId: Types.ObjectId; count: number }>(
        [
          {
            $match: {
              teamId: teamOid,
              tmbId: tmbOid,
              ...buildPersonalKeyTypeFilter(),
              tagIds: { $type: 'array', $in: chunk }
            }
          },
          {
            $project: {
              _id: 0,
              tagIds: { $setUnion: ['$tagIds', []] }
            }
          },
          { $unwind: '$tagIds' },
          {
            $match: {
              tagIds: buildEqOrInFilter(chunk)
            }
          },
          {
            $group: {
              _id: '$tagIds',
              count: { $sum: 1 }
            }
          },
          {
            $project: {
              _id: 0,
              tagId: '$_id',
              count: 1
            }
          }
        ],
        opts
      );
      for (const item of this.parseList(rows, OpenApiTagKeyCountReadSchema)) {
        counts.push(item);
      }
    }
    return counts;
  }

  async unbindTagFromPersonalKeys({
    teamId,
    tmbId,
    tagId,
    tx
  }: { teamId: string; tmbId: string; tagId: string } & DbWriteOptions): Promise<number> {
    const opts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    const tagOid = this.tryOid(tagId);
    if (!teamOid || !tmbOid || !tagOid) return 0;

    // 历史脏数据 tagIds 可能为 null 或非数组，必须先用 $type: 'array' 过滤避免 Mongo $pull 报错 16837。
    const result = await this.model.updateMany(
      {
        teamId: teamOid,
        tmbId: tmbOid,
        ...buildPersonalKeyTypeFilter(),
        tagIds: { $type: 'array', $in: [tagOid] }
      },
      {
        $pull: { tagIds: tagOid }
      },
      opts
    );
    return result.modifiedCount;
  }

  async deleteByTeamMemberPairs({
    pairs,
    tx
  }: { pairs: readonly OpenApiTeamMemberPair[] } & DbWriteOptions): Promise<number> {
    const opts = this.txOpts(tx);
    const pairFilters = this.buildValidMemberPairFilters(pairs);
    if (pairFilters.length === 0) return 0;

    let deleted = 0;
    for (const batch of this.chunkBatch(pairFilters)) {
      deleted += await this.deleteManyCount(batch.length === 1 ? batch[0] : { $or: batch }, opts);
    }
    return deleted;
  }

  async countByTeamMemberPairs({
    pairs,
    tx,
    useReadReplica
  }: { pairs: readonly OpenApiTeamMemberPair[] } & DbReadOptions): Promise<number> {
    const opts = this.readOpts({ tx, useReadReplica });
    const pairFilters = this.buildValidMemberPairFilters(pairs);
    if (pairFilters.length === 0) return 0;

    let total = 0;
    for (const batch of this.chunkBatch(pairFilters)) {
      total += await this.model.countDocuments(
        batch.length === 1 ? batch[0] : { $or: batch },
        opts
      );
    }
    return total;
  }
}
