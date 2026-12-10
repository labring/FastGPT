import { createEntityId, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter } from '../../../mongo/query';
import type { MongoReadOpts } from '../../../mongo/session';
import { resolveEntityIdScope } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  CreateOrgMemberWriteSchema,
  OrgMemberOrgIdReadSchema,
  OrgMemberReadSchema,
  OrgMemberTmbIdReadSchema,
  type CreateOrgMemberWriteInput,
  type OrgMemberDTO,
  type OrgMemberOrgIdDTO,
  type OrgMemberRepository,
  type OrgMemberTeamScope
} from '../repo.type';
import { orgMemberMongoCollection, type OrgMemberMongoDoc } from './schema';

const ORG_MEMBER_PROJECTION = {
  _id: 1,
  teamId: 1,
  orgId: 1,
  tmbId: 1
} as const;

const ORG_MEMBER_ID_PROJECTION = {
  _id: 1
} as const;

const ORG_MEMBER_ORG_ID_PROJECTION = {
  _id: 1,
  orgId: 1
} as const;

const ORG_MEMBER_TMB_ID_PROJECTION = {
  _id: 1,
  tmbId: 1
} as const;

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

/** `team_org_members` 的 MongoDB 领域仓储实现（Phase 1A Mongo 先行收口）。 */
export class MongoOrgMemberRepository
  extends MongoRepositoryBase<OrgMemberMongoDoc, typeof OrgMemberReadSchema>
  implements OrgMemberRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: orgMemberMongoCollection,
      readSchema: OrgMemberReadSchema,
      runtime
    });
  }

  async listOrgIdsByTeamAndTmb({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; tmbId: string } & DbReadOptions): Promise<OrgMemberOrgIdDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return [];
    }

    const docs = await this.model
      .find({ teamId: teamOid, tmbId: tmbOid }, ORG_MEMBER_ORG_ID_PROJECTION, readOpts)
      .lean();
    return this.parseList(docs, OrgMemberOrgIdReadSchema);
  }

  async listTmbIdsByTeamAndOrgIds({
    teamId,
    orgIds,
    tx,
    useReadReplica
  }: { teamId: string; orgIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    const orgOids = this.validUniqueOids(orgIds);
    if (teamOid === null || orgOids.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: orgOids,
      buildFilter: (orgIdFilter) => ({ teamId: teamOid, orgId: orgIdFilter }),
      projection: ORG_MEMBER_TMB_ID_PROJECTION,
      readSchema: OrgMemberTmbIdReadSchema,
      readOpts
    });
    return rows.map((item) => item.tmbId);
  }

  async listByOrgIds({
    teamId,
    orgIds,
    tx,
    useReadReplica
  }: { teamId: string; orgIds: readonly string[] } & DbReadOptions): Promise<OrgMemberDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    const orgOids = this.validUniqueOids(orgIds);
    if (teamOid === null || orgOids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: orgOids,
      buildFilter: (orgIdFilter) => ({
        teamId: teamOid,
        orgId: orgIdFilter
      }),
      projection: ORG_MEMBER_PROJECTION,
      readOpts: withLocalReplicaReadOpts(readOpts, useReadReplica)
    });
  }

  async listByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<OrgMemberDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model.find({ teamId: teamOid }, ORG_MEMBER_PROJECTION, readOpts).lean();
    return this.parseList(docs);
  }

  async listByTmbs({
    teamId,
    teamIds,
    tmbIds,
    tx,
    useReadReplica
  }: OrgMemberTeamScope & { tmbIds: readonly string[] } & DbReadOptions): Promise<OrgMemberDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamScopeIds = resolveEntityIdScope({ singleId: teamId, multiIds: teamIds });
    const tmbOids = this.validUniqueOids(tmbIds);
    if (teamScopeIds === null || teamScopeIds === undefined || tmbOids.length === 0) {
      return [];
    }

    const teamOids = teamScopeIds.map((id) => this.oid(id));
    const parsedRows: OrgMemberDTO[] = [];
    for (const teamChunk of this.chunkBatch(teamOids)) {
      const teamIdFilter = buildEqOrInFilter(teamChunk);
      const chunkRows = await this.findManyByInChunks({
        values: tmbOids,
        buildFilter: (tmbIdFilter) => ({
          teamId: teamIdFilter,
          tmbId: tmbIdFilter
        }),
        projection: ORG_MEMBER_PROJECTION,
        readOpts
      });
      for (const row of chunkRows) {
        parsedRows.push(row);
      }
    }
    return parsedRows;
  }

  async existsByTeamOrgAndTmb({
    teamId,
    orgId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; orgId: string; tmbId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    const orgOid = this.tryOid(orgId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || orgOid === null || tmbOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne(
        { teamId: teamOid, orgId: orgOid, tmbId: tmbOid },
        ORG_MEMBER_ID_PROJECTION,
        readOpts
      )
      .lean();
    return doc !== null;
  }

  async countByTeamAndOrg({
    teamId,
    orgId,
    excludeTmbId,
    tx,
    useReadReplica
  }: { teamId: string; orgId: string; excludeTmbId?: string } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const teamOid = this.tryOid(teamId);
    const orgOid = this.tryOid(orgId);
    if (teamOid === null || orgOid === null) {
      return 0;
    }

    const excludeOid = excludeTmbId !== undefined ? this.tryOid(excludeTmbId) : null;
    return this.model.countDocuments(
      {
        teamId: teamOid,
        orgId: orgOid,
        ...(excludeOid !== null ? { tmbId: { $ne: excludeOid } } : {})
      },
      readOpts
    );
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateOrgMemberWriteInput[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return 0;
    }

    const docs = items.map((item) => {
      const parsed = CreateOrgMemberWriteSchema.parse(item);
      return {
        _id: this.oid(createEntityId()),
        teamId: this.oid(parsed.teamId),
        orgId: this.oid(parsed.orgId),
        tmbId: this.oid(parsed.tmbId)
      };
    });
    return this.insertChunkedCount({ docs, txOpts });
  }

  async replaceByTeamAndOrg({
    teamId,
    orgId,
    tmbIds,
    tx
  }: {
    teamId: string;
    orgId: string;
    tmbIds: readonly string[];
    tx: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    // 先删旧成员再按分片有序写入，必须在活跃事务内执行，防止中途失败丢失部门成员关系。
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'OrgMemberRepository.replaceByTeamAndOrg requires an active transaction'
      );
    }

    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const normalizedOrgId = EntityIdStringSchema.parse(orgId);
    const normalizedTmbIds = tmbIds.map((tmbId) => EntityIdStringSchema.parse(tmbId));
    const teamOid = this.oid(normalizedTeamId);
    const orgOid = this.oid(normalizedOrgId);

    await this.deleteManyCount({ teamId: teamOid, orgId: orgOid }, txOpts);
    if (normalizedTmbIds.length === 0) {
      return 0;
    }

    const docs = normalizedTmbIds.map((tmbId) => ({
      _id: this.oid(createEntityId()),
      teamId: teamOid,
      orgId: orgOid,
      tmbId: this.oid(tmbId)
    }));
    return this.insertChunkedCount({ docs, txOpts });
  }

  async deleteOne({
    teamId,
    orgId,
    tmbId,
    tx
  }: { teamId: string; orgId: string; tmbId: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const orgOid = this.tryOid(orgId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || orgOid === null || tmbOid === null) {
      return false;
    }

    return (
      (await this.deleteOneCount({ teamId: teamOid, orgId: orgOid, tmbId: tmbOid }, txOpts)) > 0
    );
  }

  async deleteByTeamAndOrg({
    teamId,
    orgId,
    tx
  }: { teamId: string; orgId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const orgOid = this.tryOid(orgId);
    if (teamOid === null || orgOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid, orgId: orgOid }, txOpts);
  }

  async deleteByTeamAndTmb({
    teamId,
    tmbId,
    tx
  }: { teamId: string; tmbId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid, tmbId: tmbOid }, txOpts);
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
