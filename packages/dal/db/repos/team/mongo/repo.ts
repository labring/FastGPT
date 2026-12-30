import type { FilterQuery } from 'mongoose';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { DbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter, normalizeMongoNumericFields } from '../../../mongo/query';
import { withLocalReplicaReadOpts, type MongoReadOpts } from '../../../mongo/session';
import {
  clampQueryLimit,
  clampQueryOffset,
  omitUndefinedFields,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  CreateTeamWriteSchema,
  PointNoticeSchema,
  TeamPointNoticeReadSchema,
  type PointNotice,
  DEFAULT_TEAM_PAGE_LIMIT,
  MAX_TEAM_PAGE_LIMIT,
  TeamAdminPageItemReadSchema,
  TeamAuditDisplayReadSchema,
  TeamAvatarReadSchema,
  TeamBasicDisplayReadSchema,
  TeamClaimedBalanceReadSchema,
  TeamExternalProviderReadSchema,
  TeamIdReadSchema,
  TeamInformTargetReadSchema,
  TeamNameReadSchema,
  TeamOwnerNameReadSchema,
  TeamOwnerReadSchema,
  TeamReadSchema,
  TeamSelectorItemReadSchema,
  UpdateTeamProfileWriteSchema,
  UpdateTeamSettingsWriteSchema,
  type CreateTeamWriteInput,
  type TeamAdminPageItemDTO,
  type TeamAuditDisplayDTO,
  type TeamBasicDisplayDTO,
  type TeamDTO,
  type TeamExternalProviderDTO,
  type TeamInformTargetDTO,
  type TeamNameDTO,
  type TeamOwnerDTO,
  type TeamOwnerNameDTO,
  type TeamRepository,
  type TeamSelectorItemDTO,
  type UpdateTeamProfileWriteInput,
  type UpdateTeamSettingsWriteInput
} from '../repo.type';
import { NonNegativeIntDeltaSchema, PositiveIntDeltaSchema } from '../../_shared/team';
import { teamMongoCollection, type TeamMongoDoc } from './schema';

const TEAM_ID_PROJECTION = { _id: 1 } as const;
const TEAM_NAME_PROJECTION = { _id: 1, name: 1 } as const;
const TEAM_AVATAR_PROJECTION = { _id: 1, avatar: 1 } as const;
const TEAM_AUDIT_DISPLAY_PROJECTION = { _id: 1, name: 1, avatar: 1 } as const;
const TEAM_BASIC_DISPLAY_PROJECTION = { _id: 1, name: 1, avatar: 1, ownerId: 1 } as const;
const TEAM_BALANCE_PROJECTION = { _id: 0, balance: 1 } as const;
const TEAM_OWNER_PROJECTION = { _id: 1, ownerId: 1 } as const;
const TEAM_OWNER_NAME_PROJECTION = { _id: 1, name: 1, ownerId: 1 } as const;
const TEAM_EXTERNAL_PROVIDER_PROJECTION = {
  _id: 1,
  name: 1,
  openaiAccount: 1,
  externalWorkflowVariables: 1
} as const;
const TEAM_INFORM_TARGET_PROJECTION = {
  _id: 1,
  ownerId: 1,
  name: 1,
  notificationAccount: 1
} as const;
const TEAM_ADMIN_PAGE_PROJECTION = {
  _id: 1,
  name: 1,
  balance: 1,
  createTime: 1,
  ownerId: 1
} as const;

const TEAM_ID_CURSOR_LIMIT_MAX = 2000;

const ACTIVE_TEAM_FILTER: FilterQuery<TeamMongoDoc> = {
  $or: [{ deleteTime: { $exists: false } }, { deleteTime: null }]
};

const TEAM_WECOM_NUMERIC_FIELDS = ['licenseCapacity', 'licensePendingCapacity'] as const;

const normalizeTeamDoc = (doc: unknown): unknown => {
  const topNormalized = normalizeMongoNumericFields(doc, ['balance']);
  if (!isPlainRecord(topNormalized) || !isPlainRecord(topNormalized.meta)) {
    return topNormalized;
  }
  const rawWecom = topNormalized.meta.wecom;
  if (!isPlainRecord(rawWecom)) {
    return topNormalized;
  }
  const normalizedWecom = normalizeMongoNumericFields(rawWecom, TEAM_WECOM_NUMERIC_FIELDS);
  if (normalizedWecom === rawWecom) {
    return topNormalized;
  }
  return {
    ...topNormalized,
    meta: {
      ...topNormalized.meta,
      wecom: normalizedWecom
    }
  };
};

/** `teams` 领域仓储的 MongoDB 实现（Phase 1A Mongo 先行收口）。 */
export class MongoTeamRepository
  extends MongoRepositoryBase<TeamMongoDoc, typeof TeamReadSchema>
  implements TeamRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: teamMongoCollection,
      readSchema: TeamReadSchema,
      runtime
    });
  }

  async *iterateMarkedDeletionIds() {
    const cursor = this.model
      .find(
        { deleteTime: { $type: 'date' } },
        TEAM_ID_PROJECTION,
        this.readOpts({ forcePrimary: true })
      )
      .lean()
      .cursor({ batchSize: 100 });
    for await (const row of this.iterateRows(cursor, TeamIdReadSchema)) yield row._id;
  }

  protected override readOpts({
    tx,
    useReadReplica,
    forcePrimary = useReadReplica === false
  }: {
    tx?: DbSession;
    useReadReplica?: boolean;
    forcePrimary?: boolean;
  } = {}): MongoReadOpts {
    return withLocalReplicaReadOpts(
      super.readOpts({
        tx,
        useReadReplica,
        forcePrimary
      }),
      useReadReplica
    );
  }

  private mapWecomCorpIdConflict(error: unknown): never {
    if (this.isUniqueConflictOnFields({ error, fields: ['meta.wecom.corpId'], strict: true })) {
      throw new DbUniqueConflictError({
        table: this.tableName,
        constraint: 'meta.wecom.corpId',
        cause: error instanceof DbUniqueConflictError ? error.cause : error
      });
    }
    throw error;
  }

  async create({ data, tx }: { data: CreateTeamWriteInput } & DbWriteOptions): Promise<TeamDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateTeamWriteSchema.parse(data);
    const insertDoc = omitUndefinedFields({
      _id: parsed._id !== undefined ? this.oid(parsed._id) : undefined,
      name: parsed.name,
      ownerId: parsed.ownerId !== undefined ? this.oid(parsed.ownerId) : undefined,
      avatar: parsed.avatar,
      createTime: parsed.createTime,
      balance: parsed.balance,
      openaiAccount:
        parsed.openaiAccount !== undefined ? omitUndefinedFields(parsed.openaiAccount) : undefined,
      externalWorkflowVariables: parsed.externalWorkflowVariables,
      notificationAccount: parsed.notificationAccount,
      meta: parsed.meta,
      deleteTime: parsed.deleteTime
    });

    try {
      return await this.createOne({
        doc: insertDoc,
        txOpts,
        transformRaw: normalizeTeamDoc
      });
    } catch (error) {
      this.mapWecomCorpIdConflict(error);
    }
  }

  async existsById({ id, tx, useReadReplica }: { id: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const doc = await this.model.findOne({ _id: idOid }, TEAM_ID_PROJECTION, readOpts).lean();
    return doc !== null;
  }

  async existsActiveById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne({ _id: idOid, deleteTime: null }, TEAM_ID_PROJECTION, readOpts)
      .lean();
    return doc !== null;
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, undefined, readOpts).lean();
    return this.parseNullable(doc !== null ? normalizeTeamDoc(doc) : null, TeamReadSchema);
  }

  async findByIdAndOwner({
    id,
    ownerId,
    tx,
    useReadReplica
  }: { id: string; ownerId: string } & DbReadOptions): Promise<TeamOwnerNameDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const ownerOid = this.tryOid(ownerId);
    if (idOid === null || ownerOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, ownerId: ownerOid }, TEAM_OWNER_NAME_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, TeamOwnerNameReadSchema);
  }

  async findByWecomCorpId({
    corpId,
    tx,
    useReadReplica
  }: { corpId: string } & DbReadOptions): Promise<TeamDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (corpId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne({ 'meta.wecom.corpId': corpId }, undefined, readOpts)
      .lean();
    return this.parseNullable(doc !== null ? normalizeTeamDoc(doc) : null, TeamReadSchema);
  }

  async findNameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamNameDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, TEAM_NAME_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, TeamNameReadSchema);
  }

  async findActiveNameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamNameDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, deleteTime: null }, TEAM_NAME_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, TeamNameReadSchema);
  }

  async findOwnerById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamOwnerDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, TEAM_OWNER_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, TeamOwnerReadSchema);
  }

  async findOwnerNameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamOwnerNameDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, TEAM_OWNER_NAME_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, TeamOwnerNameReadSchema);
  }

  async findBasicDisplayById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamBasicDisplayDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, TEAM_BASIC_DISPLAY_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, TeamBasicDisplayReadSchema);
  }

  async findAuditDisplayById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamAuditDisplayDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, TEAM_AUDIT_DISPLAY_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, TeamAuditDisplayReadSchema);
  }

  async findActiveBasicDisplayById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamBasicDisplayDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: idOid,
          ...ACTIVE_TEAM_FILTER
        },
        TEAM_BASIC_DISPLAY_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, TeamBasicDisplayReadSchema);
  }

  async findActiveSelectorByIdExcludingOwner({
    id,
    excludeOwnerId,
    searchKey,
    tx,
    useReadReplica
  }: {
    id: string;
    excludeOwnerId: string;
    searchKey?: string;
  } & DbReadOptions): Promise<TeamSelectorItemDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const excludeOwnerOid = this.tryOid(excludeOwnerId);
    if (idOid === null || excludeOwnerOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          $and: [
            ACTIVE_TEAM_FILTER,
            ...(searchKey !== undefined && searchKey.length > 0
              ? [{ name: { $regex: new RegExp(replaceRegChars(searchKey), 'i') } }]
              : []),
            { _id: idOid, ownerId: { $ne: excludeOwnerOid } }
          ]
        },
        TEAM_AUDIT_DISPLAY_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, TeamSelectorItemReadSchema);
  }

  async findExternalProviderById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamExternalProviderDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, TEAM_EXTERNAL_PROVIDER_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, TeamExternalProviderReadSchema);
  }

  async findPointNoticeById({ id, tx, useReadReplica }: { id: string } & DbReadOptions) {
    const opts = this.readOpts({ tx, useReadReplica, forcePrimary: true });
    const oid = this.tryOid(id);
    if (!oid) return null;
    const doc = await this.model
      .findOne({ _id: oid, deleteTime: null }, { _id: 0, pointReminder: 1, pointNotice: 1 }, opts)
      .lean();
    return this.parseNullable(doc, TeamPointNoticeReadSchema);
  }

  async savePointNotice({
    id,
    notice,
    expectedRevision,
    tx
  }: {
    id: string;
    notice: PointNotice;
    expectedRevision?: string | null;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const oid = this.tryOid(id);
    if (!oid) return false;
    const result = await this.model.updateOne(
      {
        _id: oid,
        deleteTime: null,
        ...(expectedRevision !== undefined ? { 'pointNotice.revision': expectedRevision } : {})
      },
      { $set: { pointNotice: PointNoticeSchema.parse(notice) } },
      txOpts
    );
    return result.matchedCount > 0;
  }

  async findInformTargetById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamInformTargetDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, TEAM_INFORM_TARGET_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, TeamInformTargetReadSchema);
  }

  async findActiveInformTargetById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamInformTargetDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, deleteTime: null }, TEAM_INFORM_TARGET_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, TeamInformTargetReadSchema);
  }

  async findOldestActiveIdByOwner({
    ownerId,
    excludeTeamId,
    sortBy = 'createTime',
    tx,
    useReadReplica
  }: {
    ownerId: string;
    excludeTeamId?: string;
    sortBy?: 'createTime' | '_id';
  } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const ownerOid = this.tryOid(ownerId);
    if (ownerOid === null) {
      return null;
    }
    const excludeOid = excludeTeamId !== undefined ? this.tryOid(excludeTeamId) : null;
    if (excludeTeamId !== undefined && excludeOid === null) {
      return null;
    }

    const sortSpec = sortBy === '_id' ? { _id: 1 as const } : { createTime: 1 as const };
    const doc = await this.model
      .findOne(
        {
          ownerId: ownerOid,
          ...(excludeOid !== null ? { _id: { $ne: excludeOid } } : {}),
          ...ACTIVE_TEAM_FILTER
        },
        TEAM_ID_PROJECTION,
        {
          ...readOpts,
          sort: sortSpec
        }
      )
      .lean();
    return this.parseNullable(doc, TeamIdReadSchema)?._id ?? null;
  }

  async findOldestByOwner({
    ownerId,
    tx,
    useReadReplica
  }: { ownerId: string } & DbReadOptions): Promise<TeamDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const ownerOid = this.tryOid(ownerId);
    if (ownerOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ ownerId: ownerOid }, undefined, {
        ...readOpts,
        sort: { createTime: 1, _id: 1 }
      })
      .lean();
    return this.parseNullable(doc !== null ? normalizeTeamDoc(doc) : null, TeamReadSchema);
  }

  async findLatestActiveId(params: DbReadOptions = {}): Promise<string | null> {
    const readOpts = this.readOpts(params);
    const doc = await this.model
      .findOne({ deleteTime: null }, TEAM_ID_PROJECTION, {
        ...readOpts,
        sort: { _id: -1 }
      })
      .lean();
    return this.parseNullable(doc, TeamIdReadSchema)?._id ?? null;
  }

  async listActiveInformTargetsByIdRange({
    cursorTeamId,
    upperTeamId,
    limit,
    tx,
    useReadReplica
  }: {
    cursorTeamId: string | null;
    upperTeamId: string;
    limit: number;
  } & DbReadOptions): Promise<{ items: TeamInformTargetDTO[]; nextCursor: string | null }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const upperOid = this.tryOid(upperTeamId);
    if (upperOid === null) {
      return { items: [], nextCursor: null };
    }
    const cursorOid = cursorTeamId !== null ? this.tryOid(cursorTeamId) : null;
    if (cursorTeamId !== null && cursorOid === null) {
      return { items: [], nextCursor: null };
    }
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 100,
      maxLimit: TEAM_ID_CURSOR_LIMIT_MAX
    });

    const docs = await this.model
      .find(
        {
          deleteTime: null,
          _id: {
            ...(cursorOid !== null ? { $gt: cursorOid } : {}),
            $lte: upperOid
          }
        },
        TEAM_INFORM_TARGET_PROJECTION,
        {
          ...readOpts,
          sort: { _id: 1 },
          limit: safeLimit
        }
      )
      .lean();

    // 基于 MongoDB 查询返回的原始页尾文档推进游标，避免极端脏行被 parseList 过滤后截断扫描。
    const tailDoc = docs.length > 0 ? docs[docs.length - 1] : undefined;
    const nextCursor = tailDoc !== undefined ? this.parseRow(tailDoc, TeamIdReadSchema)._id : null;

    return {
      items: this.parseList(docs, TeamInformTargetReadSchema),
      nextCursor
    };
  }

  async countActive({
    searchKey,
    tx,
    useReadReplica
  }: { searchKey?: string } & DbReadOptions = {}): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter: FilterQuery<TeamMongoDoc> = {
      ...ACTIVE_TEAM_FILTER,
      ...(searchKey !== undefined && searchKey.length > 0
        ? { name: { $regex: new RegExp(replaceRegChars(searchKey), 'i') } }
        : {})
    };
    return this.model.countDocuments(filter, readOpts);
  }

  async countActiveByOwner({
    ownerId,
    tx,
    useReadReplica
  }: { ownerId: string } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const ownerOid = this.tryOid(ownerId);
    if (ownerOid === null) {
      return 0;
    }

    return this.model.countDocuments(
      {
        ownerId: ownerOid,
        ...ACTIVE_TEAM_FILTER
      },
      readOpts
    );
  }

  async listIdsByOwner({
    ownerId,
    tx,
    useReadReplica
  }: { ownerId: string } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const ownerOid = this.tryOid(ownerId);
    if (ownerOid === null) {
      return [];
    }

    const docs = await this.model.find({ ownerId: ownerOid }, TEAM_ID_PROJECTION, readOpts).lean();
    return this.parseList(docs, TeamIdReadSchema).map((row) => row._id);
  }

  async listActiveNamesByOwner({
    ownerId,
    tx,
    useReadReplica
  }: { ownerId: string } & DbReadOptions): Promise<TeamNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const ownerOid = this.tryOid(ownerId);
    if (ownerOid === null) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          ownerId: ownerOid,
          ...ACTIVE_TEAM_FILTER
        },
        TEAM_NAME_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, TeamNameReadSchema);
  }

  async listByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    const parsed: TeamDTO[] = [];
    for (const chunk of this.chunkBatch(oids)) {
      const docs = await this.model
        .find({ _id: buildEqOrInFilter(chunk) }, undefined, readOpts)
        .lean();
      for (const row of this.parseList(docs.map(normalizeTeamDoc), TeamReadSchema)) {
        parsed.push(row);
      }
    }
    return parsed;
  }

  async listNamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: TEAM_NAME_PROJECTION,
      readSchema: TeamNameReadSchema,
      readOpts
    });
  }

  async listActiveNamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({ _id: idFilter, deleteTime: null }),
      projection: TEAM_NAME_PROJECTION,
      readSchema: TeamNameReadSchema,
      readOpts
    });
  }

  async listActiveIdsByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        ...ACTIVE_TEAM_FILTER
      }),
      projection: TEAM_ID_PROJECTION,
      readSchema: TeamIdReadSchema,
      readOpts
    });
    return rows.map((row) => row._id);
  }

  async listAuditDisplaysByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamAuditDisplayDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: TEAM_AUDIT_DISPLAY_PROJECTION,
      readSchema: TeamAuditDisplayReadSchema,
      readOpts
    });
  }

  async listOwnersByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamOwnerDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: TEAM_OWNER_PROJECTION,
      readSchema: TeamOwnerReadSchema,
      readOpts
    });
  }

  async listOwnerNamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamOwnerNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: TEAM_OWNER_NAME_PROJECTION,
      readSchema: TeamOwnerNameReadSchema,
      readOpts
    });
  }

  async findAdminPage({
    teamId,
    teamName,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId?: string;
    teamName?: string;
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<{ list: TeamAdminPageItemDTO[]; total: number }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const hasTeamId = teamId !== undefined && teamId.length > 0;
    const teamOid = hasTeamId ? this.tryOid(teamId) : null;
    if (hasTeamId && teamOid === null) {
      return { list: [], total: 0 };
    }

    const filter: FilterQuery<TeamMongoDoc> = {
      ...(teamOid !== null ? { _id: teamOid } : {}),
      ...(teamName !== undefined && teamName.length > 0
        ? { name: new RegExp(replaceRegChars(teamName), 'i') }
        : {})
    };

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TEAM_PAGE_LIMIT,
      maxLimit: MAX_TEAM_PAGE_LIMIT
    });

    const [total, docs] = await this.runMongoReadPair({
      readOpts,
      runFirst: () => this.model.countDocuments(filter, readOpts),
      runSecond: () =>
        this.model
          .find(filter, TEAM_ADMIN_PAGE_PROJECTION, {
            ...readOpts,
            sort: { createTime: -1, _id: -1 },
            skip: safeOffset,
            limit: safeLimit
          })
          .lean()
    });

    return {
      total,
      list: this.parseList(docs.map(normalizeTeamDoc), TeamAdminPageItemReadSchema)
    };
  }

  async updateProfileById({
    id,
    data,
    tx
  }: { id: string; data: UpdateTeamProfileWriteInput } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateTeamProfileWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const setFields = omitUndefinedFields({
      name: parsed.name,
      avatar: parsed.avatar
    });
    if (Object.keys(setFields).length === 0) {
      return true;
    }

    const res = await this.model.updateOne({ _id: idOid }, { $set: setFields }, txOpts);
    return res.matchedCount > 0;
  }

  async updateSettingsAndReturnPreviousAvatarById({
    id,
    data,
    tx
  }: { id: string; data: UpdateTeamSettingsWriteInput } & DbWriteOptions): Promise<{
    previousAvatar?: string;
  } | null> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateTeamSettingsWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const setFields: Record<string, unknown> = {};
    const unsetFields: Record<string, 1> = {};

    if (parsed.name !== undefined && parsed.name.length > 0) {
      setFields.name = parsed.name;
    }
    if (parsed.avatar !== undefined && parsed.avatar.length > 0) {
      setFields.avatar = parsed.avatar;
    }

    if (parsed.pointReminder !== undefined) {
      setFields.pointReminder = parsed.pointReminder;
    }
    if (parsed.openaiAccount === null) {
      unsetFields.openaiAccount = 1;
    } else if (parsed.openaiAccount !== undefined) {
      const baseUrl = parsed.openaiAccount.baseUrl ?? '';
      if (parsed.openaiAccount.key === '') {
        unsetFields.openaiAccount = 1;
      } else if (parsed.openaiAccount.key.length > 0 && baseUrl.length > 0) {
        setFields.openaiAccount = {
          key: parsed.openaiAccount.key,
          baseUrl
        };
      }
    }

    if (parsed.externalWorkflowVariable !== undefined) {
      const { key, value } = parsed.externalWorkflowVariable;
      if (value === null || value === '') {
        unsetFields[`externalWorkflowVariables.${key}`] = 1;
      } else {
        setFields[`externalWorkflowVariables.${key}`] = value;
      }
    }

    const updateQuery: Record<string, unknown> = {
      ...(Object.keys(setFields).length > 0 ? { $set: setFields } : {}),
      ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {})
    };

    if (Object.keys(updateQuery).length === 0) {
      const existing = await this.model
        .findOne({ _id: idOid }, TEAM_AVATAR_PROJECTION, txOpts)
        .lean();
      if (existing === null) {
        return null;
      }
      const parsedDoc = this.parseRow(existing, TeamAvatarReadSchema);
      return omitUndefinedFields({ previousAvatar: parsedDoc.avatar });
    }

    const previousDoc = await this.model
      .findOneAndUpdate({ _id: idOid }, updateQuery, {
        ...txOpts,
        returnDocument: 'before',
        projection: TEAM_AVATAR_PROJECTION
      })
      .lean();
    if (previousDoc === null) {
      return null;
    }
    const parsedDoc = this.parseRow(previousDoc, TeamAvatarReadSchema);
    return omitUndefinedFields({ previousAvatar: parsedDoc.avatar });
  }

  async updateNotificationAccountById({
    id,
    notificationAccount,
    tx
  }: { id: string; notificationAccount: string } & DbWriteOptions): Promise<TeamOwnerDTO | null> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOneAndUpdate(
        { _id: idOid },
        { $set: { notificationAccount } },
        {
          ...txOpts,
          returnDocument: 'before',
          projection: TEAM_OWNER_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(doc, TeamOwnerReadSchema);
  }

  async setNotificationAccountIfEmptyByOwner({
    ownerId,
    notificationAccount,
    tx
  }: { ownerId: string; notificationAccount: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const ownerOid = this.tryOid(ownerId);
    if (ownerOid === null) {
      return false;
    }

    // 沿用首个自有团队的选择规则，只补填未设置的账号。空串表示团队已主动解绑。
    const team = await this.model
      .findOne({ ownerId: ownerOid }, { _id: 1, notificationAccount: 1 }, txOpts)
      .lean();
    if (
      team === null ||
      (team.notificationAccount !== undefined && team.notificationAccount !== null)
    ) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: team._id, ownerId: ownerOid, notificationAccount: null },
      { $set: { notificationAccount } },
      txOpts
    );
    return res.modifiedCount > 0;
  }

  async updateOwnerByIdAndOwner({
    id,
    oldOwnerId,
    newOwnerId,
    tx
  }: { id: string; oldOwnerId: string; newOwnerId: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const oldOwnerOid = this.tryOid(oldOwnerId);
    const newOwnerOid = this.tryOid(newOwnerId);
    if (idOid === null || oldOwnerOid === null || newOwnerOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid, ownerId: oldOwnerOid },
      { $set: { ownerId: newOwnerOid } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async markDeletedById({
    id,
    deleteTime = new Date(),
    tx
  }: { id: string; deleteTime?: Date } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validDeleteTime = PersistedDateSchema.parse(deleteTime);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid },
      { $set: { deleteTime: validDeleteTime } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async clearSensitiveFieldsById({ id, tx }: { id: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid },
      {
        $set: { notificationAccount: '' },
        $unset: {
          openaiAccount: 1,
          externalWorkflowVariables: 1,
          meta: 1
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async deleteById({ id, tx }: { id: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const deletedCount = await this.deleteOneCount({ _id: idOid }, txOpts);
    return deletedCount > 0;
  }

  async setBalanceById({
    id,
    balance,
    tx
  }: { id: string; balance: number } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne({ _id: idOid }, { $set: { balance } }, txOpts);
    return res.matchedCount > 0;
  }

  async claimPositiveBalanceToZero({
    id,
    tx
  }: { id: string } & DbWriteOptions): Promise<number | null> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const before = await this.model
      .findOneAndUpdate(
        { _id: idOid, balance: { $gt: 0 } },
        { $set: { balance: 0 } },
        {
          ...txOpts,
          projection: TEAM_BALANCE_PROJECTION,
          returnDocument: 'before'
        }
      )
      .lean();
    if (!before) {
      return null;
    }
    // 复用 normalizeTeamDoc 归一化存量 Decimal128/Long/Int32；命中但无法解析为有限正数时抛错回滚事务，避免误清零。
    return this.parseRow(normalizeTeamDoc(before), TeamClaimedBalanceReadSchema).balance;
  }

  async incrementBalanceById({
    id,
    amount,
    tx
  }: { id: string; amount: number } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne({ _id: idOid }, { $inc: { balance: amount } }, txOpts);
    return res.matchedCount > 0;
  }

  async updateWecomPermanentCodeById({
    id,
    permanentCode,
    tx
  }: { id: string; permanentCode: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid },
      { $set: { 'meta.wecom.permanentCode': permanentCode } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async reserveWecomLicensePendingCapacityById({
    id,
    delta,
    tx
  }: { id: string; delta: number } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validDelta = PositiveIntDeltaSchema.parse(delta);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid },
      { $inc: { 'meta.wecom.licensePendingCapacity': validDelta } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async releaseWecomLicensePendingCapacityById({
    id,
    delta,
    tx
  }: { id: string; delta: number } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validDelta = PositiveIntDeltaSchema.parse(delta);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid },
      [
        {
          $set: {
            'meta.wecom.licensePendingCapacity': {
              $max: [
                0,
                {
                  $subtract: [{ $ifNull: ['$meta.wecom.licensePendingCapacity', 0] }, validDelta]
                }
              ]
            }
          }
        }
      ],
      txOpts
    );
    return res.matchedCount > 0;
  }

  async incrementWecomLicenseCapacityById({
    id,
    delta,
    releasePendingDelta = 0,
    tx
  }: {
    id: string;
    delta: number;
    releasePendingDelta?: number;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validReleaseDelta = NonNegativeIntDeltaSchema.parse(releasePendingDelta);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    if (validReleaseDelta === 0) {
      const res = await this.model.updateOne(
        { _id: idOid },
        { $inc: { 'meta.wecom.licenseCapacity': delta } },
        txOpts
      );
      return res.matchedCount > 0;
    }

    // 同一原子写操作内完成“已入账席位增加 + 在途席位下限归零扣减”，避免历史未预占记录或手工修正导致负数。
    const res = await this.model.updateOne(
      { _id: idOid },
      [
        {
          $set: {
            'meta.wecom.licenseCapacity': {
              $add: [{ $ifNull: ['$meta.wecom.licenseCapacity', 0] }, delta]
            },
            'meta.wecom.licensePendingCapacity': {
              $max: [
                0,
                {
                  $subtract: [
                    { $ifNull: ['$meta.wecom.licensePendingCapacity', 0] },
                    validReleaseDelta
                  ]
                }
              ]
            }
          }
        }
      ],
      txOpts
    );
    return res.matchedCount > 0;
  }

  async touchExportDatasetLimitById({
    id,
    now = new Date(),
    tx
  }: { id: string; now?: Date } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validNow = PersistedDateSchema.parse(now);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid },
      { $set: { 'limit.lastExportDatasetTime': validNow } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async isExportDatasetLimitAllowed({
    id,
    cutoff,
    tx,
    useReadReplica
  }: { id: string; cutoff: Date } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validCutoff = PersistedDateSchema.parse(cutoff);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne(
        {
          _id: idOid,
          $or: [
            { 'limit.lastExportDatasetTime': { $exists: false } },
            { 'limit.lastExportDatasetTime': { $lte: validCutoff } }
          ]
        },
        TEAM_ID_PROJECTION,
        readOpts
      )
      .lean();
    return doc !== null;
  }

  async touchWebSyncLimitById({
    id,
    now = new Date(),
    tx
  }: { id: string; now?: Date } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validNow = PersistedDateSchema.parse(now);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid },
      { $set: { 'limit.lastWebsiteSyncTime': validNow } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async clearWebSyncLimitById({ id, tx }: { id: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid },
      { $unset: { 'limit.lastWebsiteSyncTime': 1 } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async isWebSyncLimitAllowed({
    id,
    cutoff,
    tx,
    useReadReplica
  }: { id: string; cutoff: Date } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validCutoff = PersistedDateSchema.parse(cutoff);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne(
        {
          _id: idOid,
          $or: [
            { 'limit.lastWebsiteSyncTime': { $exists: false } },
            { 'limit.lastWebsiteSyncTime': { $lte: validCutoff } }
          ]
        },
        TEAM_ID_PROJECTION,
        readOpts
      )
      .lean();
    return doc !== null;
  }
}
