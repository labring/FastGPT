import type { FilterQuery, Types } from 'mongoose';
import { EntityIdStringSchema, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter, DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../mongo/query';
import type { MongoReadOpts } from '../../../mongo/session';
import { clampQueryLimit, dedupeNonEmptyStrings, resolveEntityIdScope } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateOrgWriteSchema,
  OrgAuditDisplayReadSchema,
  OrgDisplayReadSchema,
  OrgIdReadSchema,
  OrgNamePathIdReadSchema,
  OrgNameReadSchema,
  OrgPathIdReadSchema,
  OrgPathReadSchema,
  OrgReadSchema,
  OrgTreeDisplayReadSchema,
  OrgTreeNodeReadSchema,
  OrgUpdateBeforeReadSchema,
  UpdateOrgPathItemWriteSchema,
  UpdateOrgWriteSchema,
  type CreateOrgWriteInput,
  type OrgAuditDisplayDTO,
  type OrgDisplayDTO,
  type OrgDTO,
  type OrgNameDTO,
  type OrgNamePathIdDTO,
  type OrgPathDTO,
  type OrgPathIdDTO,
  type OrgRepository,
  type OrgTeamPathIdsQuery,
  type OrgTreeDisplayDTO,
  type OrgTreeNodeDTO,
  type OrgUpdateBeforeDTO,
  type UpdateOrgPathItemWriteInput,
  type UpdateOrgWriteInput
} from '../repo.type';
import { orgMongoCollection, type OrgMongoDoc } from './schema';

const ORG_PROJECTION = {
  _id: 1,
  teamId: 1,
  pathId: 1,
  path: 1,
  name: 1,
  avatar: 1,
  description: 1,
  updateTime: 1
} as const;

const ORG_ID_PROJECTION = {
  _id: 1
} as const;

const ORG_PATH_PROJECTION = {
  _id: 1,
  path: 1
} as const;

const ORG_PATH_ID_PROJECTION = {
  _id: 1,
  pathId: 1
} as const;

const ORG_NAME_PROJECTION = {
  _id: 1,
  name: 1
} as const;

const ORG_NAME_PATH_ID_PROJECTION = {
  _id: 1,
  name: 1,
  pathId: 1
} as const;

const ORG_DISPLAY_PROJECTION = {
  _id: 1,
  name: 1,
  avatar: 1
} as const;

const ORG_TREE_NODE_PROJECTION = {
  _id: 1,
  teamId: 1,
  pathId: 1,
  path: 1,
  name: 1
} as const;

const ORG_TREE_DISPLAY_PROJECTION = {
  _id: 1,
  path: 1,
  pathId: 1,
  name: 1,
  avatar: 1
} as const;

const ORG_UPDATE_BEFORE_PROJECTION = {
  _id: 1,
  name: 1,
  avatar: 1,
  description: 1
} as const;

const MAX_OR_BRANCHES_PER_QUERY = 100;

type MongoLocalReadOpts = MongoReadOpts & {
  readConcern?: { level: 'local' };
};

/** 显式启用副本读且非会话路径时附带 `readConcern: local`，对齐旧 `readFromSecondary`。 */
const withLocalReplicaReadOpts = (
  readOpts: MongoReadOpts,
  useReadReplica?: boolean
): MongoLocalReadOpts =>
  useReadReplica === true && readOpts.session === undefined
    ? { ...readOpts, readConcern: { level: 'local' } }
    : readOpts;

/** 构造区分大小写的锚定前缀正则，使 MongoDB 在 `{ teamId: 1, path: 1 }` 索引上走范围 IXSCAN。 */
const buildPathPrefixRegex = (pathPrefix: string): RegExp =>
  new RegExp(`^${replaceRegChars(pathPrefix)}`);

/** `team_orgs` 的 MongoDB 领域仓储实现（Phase 1A Mongo 先行收口）。 */
export class MongoOrgRepository
  extends MongoRepositoryBase<OrgMongoDoc, typeof OrgReadSchema>
  implements OrgRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: orgMongoCollection,
      readSchema: OrgReadSchema,
      runtime
    });
  }

  async findTreeDisplayById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<OrgTreeDisplayDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const orgOid = this.tryOid(id);
    if (orgOid === null) {
      return null;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: orgOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {})
        },
        ORG_TREE_DISPLAY_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, OrgTreeDisplayReadSchema);
  }

  async findTreeNodeById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<OrgTreeNodeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const orgOid = this.tryOid(id);
    if (orgOid === null) {
      return null;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: orgOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {})
        },
        ORG_TREE_NODE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, OrgTreeNodeReadSchema);
  }

  async findDisplayById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<OrgDisplayDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const orgOid = this.tryOid(id);
    if (orgOid === null) {
      return null;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: orgOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {})
        },
        ORG_DISPLAY_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, OrgDisplayReadSchema);
  }

  async findRootByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<OrgTreeNodeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ teamId: teamOid, path: '' }, ORG_TREE_NODE_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, OrgTreeNodeReadSchema);
  }

  async findTeamOrgIds({
    teamId,
    orgIds,
    tx,
    useReadReplica
  }: { teamId: string; orgIds: readonly string[] } & DbReadOptions): Promise<Set<string>> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    const validObjectIds = this.validUniqueOids(orgIds);
    if (teamOid === null || validObjectIds.length === 0) {
      return new Set();
    }

    const rows = await this.findManyByInChunks({
      values: validObjectIds,
      buildFilter: (idFilter) => ({ teamId: teamOid, _id: idFilter }),
      projection: ORG_ID_PROJECTION,
      readSchema: OrgIdReadSchema,
      readOpts
    });
    return new Set(rows.map((item) => item._id));
  }

  async listIdsByTeamAndPathIds({
    teamId,
    pathIds,
    tx,
    useReadReplica
  }: { teamId: string; pathIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    const uniquePathIds = dedupeNonEmptyStrings(pathIds);
    if (teamOid === null || uniquePathIds.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: uniquePathIds,
      buildFilter: (pathIdFilter) => ({ teamId: teamOid, pathId: pathIdFilter }),
      projection: ORG_ID_PROJECTION,
      readSchema: OrgIdReadSchema,
      readOpts
    });
    return rows.map((item) => item._id);
  }

  async listPathsByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<OrgPathDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const validObjectIds = this.validUniqueOids(ids);
    if (teamOid === null || validObjectIds.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: validObjectIds,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        ...(teamOid !== undefined ? { teamId: teamOid } : {})
      }),
      projection: ORG_PATH_PROJECTION,
      readSchema: OrgPathReadSchema,
      readOpts
    });
  }

  async listPathsByTeamAndPathPrefix({
    teamId,
    pathPrefix,
    tx,
    useReadReplica
  }: { teamId: string; pathPrefix: string } & DbReadOptions): Promise<OrgPathDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model
      .find(
        { teamId: teamOid, path: buildPathPrefixRegex(pathPrefix) },
        ORG_PATH_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, OrgPathReadSchema);
  }

  async listPathIdsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<OrgPathIdDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model
      .find({ teamId: teamOid }, ORG_PATH_ID_PROJECTION, readOpts)
      .lean();
    return this.parseList(docs, OrgPathIdReadSchema);
  }

  async existsByTeamAndPathPrefix({
    teamId,
    pathPrefix,
    tx,
    useReadReplica
  }: { teamId: string; pathPrefix: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne(
        { teamId: teamOid, path: buildPathPrefixRegex(pathPrefix) },
        ORG_ID_PROJECTION,
        readOpts
      )
      .lean();
    return doc !== null;
  }

  async listNamesByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<OrgNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const validObjectIds = this.validUniqueOids(ids);
    if (teamOid === null || validObjectIds.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: validObjectIds,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        ...(teamOid !== undefined ? { teamId: teamOid } : {})
      }),
      projection: ORG_NAME_PROJECTION,
      readSchema: OrgNameReadSchema,
      readOpts
    });
  }

  async listNamePathIdsByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<OrgNamePathIdDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const validObjectIds = this.validUniqueOids(ids);
    if (validObjectIds.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: validObjectIds,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: ORG_NAME_PATH_ID_PROJECTION,
      readSchema: OrgNamePathIdReadSchema,
      readOpts
    });
  }

  async listNamesByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<OrgNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model.find({ teamId: teamOid }, ORG_NAME_PROJECTION, readOpts).lean();
    return this.parseList(docs, OrgNameReadSchema);
  }

  async listDisplaysByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<OrgDisplayDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const validObjectIds = this.validUniqueOids(ids);
    if (teamOid === null || validObjectIds.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: validObjectIds,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        ...(teamOid !== undefined ? { teamId: teamOid } : {})
      }),
      projection: ORG_DISPLAY_PROJECTION,
      readSchema: OrgDisplayReadSchema,
      readOpts
    });
  }

  async listAuditDisplaysByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<OrgAuditDisplayDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    // 严格校验 teamId：审计补查依赖 Promise.allSettled 拒绝分支保留原始快照，非法 teamId 绝不能静默返回 [] 导致误标 deleted: true。
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const teamOid = this.oid(validTeamId);
    const validObjectIds = this.validUniqueOids(ids);
    if (validObjectIds.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: validObjectIds,
      buildFilter: (idFilter) => ({ teamId: teamOid, _id: idFilter }),
      projection: ORG_DISPLAY_PROJECTION,
      readSchema: OrgAuditDisplayReadSchema,
      readOpts: withLocalReplicaReadOpts(readOpts, useReadReplica)
    });
  }

  async listTreeDisplaysByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<OrgTreeDisplayDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model
      .find({ teamId: teamOid }, ORG_TREE_DISPLAY_PROJECTION, readOpts)
      .lean();
    return this.parseList(docs, OrgTreeDisplayReadSchema);
  }

  async listTreeNodesByIds({
    ids,
    teamId,
    teamIds,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    teamId?: string;
    teamIds?: readonly string[];
  } & DbReadOptions): Promise<OrgTreeNodeDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamScopeIds = resolveEntityIdScope({ singleId: teamId, multiIds: teamIds });
    const validObjectIds = this.validUniqueOids(ids);
    if (teamScopeIds === null || validObjectIds.length === 0) {
      return [];
    }

    if (teamScopeIds === undefined) {
      return this.findManyByInChunks({
        values: validObjectIds,
        buildFilter: (idFilter) => ({ _id: idFilter }),
        projection: ORG_TREE_NODE_PROJECTION,
        readSchema: OrgTreeNodeReadSchema,
        readOpts
      });
    }

    const teamOids = teamScopeIds.map((id) => this.oid(id));
    const parsedRows: OrgTreeNodeDTO[] = [];
    for (const teamChunk of this.chunkBatch(teamOids)) {
      const teamIdFilter = buildEqOrInFilter(teamChunk);
      const chunkRows = await this.findManyByInChunks({
        values: validObjectIds,
        buildFilter: (idFilter) => ({
          teamId: teamIdFilter,
          _id: idFilter
        }),
        projection: ORG_TREE_NODE_PROJECTION,
        readSchema: OrgTreeNodeReadSchema,
        readOpts
      });
      for (const row of chunkRows) {
        parsedRows.push(row);
      }
    }
    return parsedRows;
  }

  async listTreeNodesByTeamPathIds({
    queries,
    tx,
    useReadReplica
  }: { queries: readonly OrgTeamPathIdsQuery[] } & DbReadOptions): Promise<OrgTreeNodeDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });

    // 按规范化 teamId 归并去重 pathIds，避免多条记录引用同一团队相同祖先时重复拼接 $or 分支。
    const pathIdsByTeam = new Map<string, Set<string>>();
    for (const query of queries) {
      const teamOid = this.tryOid(query.teamId);
      if (teamOid === null) {
        continue;
      }
      const uniquePaths = dedupeNonEmptyStrings(query.pathIds);
      if (uniquePaths.length === 0) {
        continue;
      }
      const normalizedTeamId = normalizeEntityId(query.teamId);
      const existing = pathIdsByTeam.get(normalizedTeamId) ?? new Set<string>();
      for (const pathId of uniquePaths) {
        existing.add(pathId);
      }
      pathIdsByTeam.set(normalizedTeamId, existing);
    }

    if (pathIdsByTeam.size === 0) {
      return [];
    }

    if (pathIdsByTeam.size === 1) {
      const [[singleTeamId, pathIdSet]] = Array.from(pathIdsByTeam.entries());
      const teamOid = this.oid(singleTeamId);
      return this.findManyByInChunks({
        values: Array.from(pathIdSet),
        buildFilter: (pathIdFilter) => ({ teamId: teamOid, pathId: pathIdFilter }),
        projection: ORG_TREE_NODE_PROJECTION,
        readSchema: OrgTreeNodeReadSchema,
        readOpts
      });
    }

    const orClauses: Array<{ teamId: Types.ObjectId; pathId: string | { $in: string[] } }> = [];
    for (const [normalizedTeamId, pathIdSet] of pathIdsByTeam.entries()) {
      const teamOid = this.oid(normalizedTeamId);
      for (const pathChunk of this.chunkBatch(
        Array.from(pathIdSet),
        DEFAULT_MONGO_INSERT_CHUNK_SIZE
      )) {
        orClauses.push({
          teamId: teamOid,
          pathId: buildEqOrInFilter(pathChunk)
        });
      }
    }

    const parsedRows: OrgTreeNodeDTO[] = [];
    for (const clauseBatch of this.chunkBatch(orClauses, MAX_OR_BRANCHES_PER_QUERY)) {
      const filter: FilterQuery<OrgMongoDoc> =
        clauseBatch.length === 1 ? clauseBatch[0] : { $or: clauseBatch };
      const docs = await this.model.find(filter, ORG_TREE_NODE_PROJECTION, readOpts).lean();
      for (const row of this.parseList(docs, OrgTreeNodeReadSchema)) {
        parsedRows.push(row);
      }
    }
    return parsedRows;
  }

  async listByTeam({
    teamId,
    path,
    searchKey,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    path?: string;
    searchKey?: string;
    limit?: number;
  } & DbReadOptions): Promise<OrgDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const filter: FilterQuery<OrgMongoDoc> = {
      teamId: teamOid,
      ...(path !== undefined ? { path } : {}),
      ...(searchKey !== undefined && searchKey.length > 0
        ? { name: new RegExp(replaceRegChars(searchKey), 'i') }
        : {})
    };
    const safeLimit =
      limit !== undefined
        ? clampQueryLimit(limit, { defaultLimit: 10, maxLimit: PaginationPageSizeLimit })
        : undefined;

    const docs = await this.model
      .find(filter, ORG_PROJECTION, {
        ...withLocalReplicaReadOpts(readOpts, useReadReplica),
        ...(safeLimit !== undefined ? { limit: safeLimit } : {})
      })
      .lean();
    return this.parseList(docs);
  }

  async countByTeamAndPath({
    teamId,
    path,
    tx,
    useReadReplica
  }: { teamId: string; path: string } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.model.countDocuments({ teamId: teamOid, path }, readOpts);
  }

  async create({ data, tx }: { data: CreateOrgWriteInput } & DbWriteOptions): Promise<OrgDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateOrgWriteSchema.parse(data);
    return this.createOne({
      doc: {
        teamId: this.oid(parsed.teamId),
        name: parsed.name,
        path: parsed.path,
        ...(parsed.pathId !== undefined ? { pathId: parsed.pathId } : {}),
        ...(parsed.avatar !== undefined ? { avatar: parsed.avatar } : {}),
        ...(parsed.description !== undefined ? { description: parsed.description } : {})
      },
      txOpts
    });
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateOrgWriteInput[] } & DbWriteOptions): Promise<OrgDTO[]> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return [];
    }

    const docs = items.map((item) => {
      const parsed = CreateOrgWriteSchema.parse(item);
      return {
        teamId: this.oid(parsed.teamId),
        name: parsed.name,
        path: parsed.path,
        ...(parsed.pathId !== undefined ? { pathId: parsed.pathId } : {}),
        ...(parsed.avatar !== undefined ? { avatar: parsed.avatar } : {}),
        ...(parsed.description !== undefined ? { description: parsed.description } : {})
      };
    });
    return this.insertChunked({ docs, txOpts });
  }

  async updateNonRootById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    data: UpdateOrgWriteInput;
  } & DbWriteOptions): Promise<OrgUpdateBeforeDTO | null> {
    const txOpts = this.txOpts(tx);
    const orgOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (orgOid === null || teamOid === null) {
      return null;
    }

    const parsed = UpdateOrgWriteSchema.parse(data);
    const setFields: Partial<Pick<OrgMongoDoc, 'name' | 'avatar' | 'description'>> = {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.avatar !== undefined ? { avatar: parsed.avatar } : {}),
      ...(parsed.description !== undefined ? { description: parsed.description } : {})
    };

    const previous = await this.model
      .findOneAndUpdate(
        { _id: orgOid, teamId: teamOid, path: { $ne: '' } },
        Object.keys(setFields).length > 0 ? { $set: setFields } : {},
        {
          ...txOpts,
          returnDocument: 'before',
          projection: ORG_UPDATE_BEFORE_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(previous, OrgUpdateBeforeReadSchema);
  }

  async updatePaths({
    teamId,
    updates,
    tx
  }: {
    teamId: string;
    updates: readonly UpdateOrgPathItemWriteInput[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || updates.length === 0) {
      return 0;
    }

    const parsedUpdates = updates.map((item) => UpdateOrgPathItemWriteSchema.parse(item));
    let modifiedCount = 0;
    for (const chunk of this.chunkBatch(parsedUpdates)) {
      const res = await this.model.bulkWrite(
        chunk.map((item) => ({
          updateOne: {
            filter: { _id: this.oid(item.id), teamId: teamOid },
            update: { $set: { path: item.path } }
          }
        })),
        { ...txOpts, ordered: true }
      );
      modifiedCount += res.modifiedCount ?? 0;
    }
    return modifiedCount;
  }

  async deleteById({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const orgOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (orgOid === null || teamOid === null) {
      return false;
    }

    return (await this.deleteOneCount({ _id: orgOid, teamId: teamOid }, txOpts)) > 0;
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }
}
