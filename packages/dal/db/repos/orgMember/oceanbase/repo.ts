import {
  createEntityId,
  EntityIdStringSchema,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { resolveEntityIdScope } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import { unwrapNativeDbSession } from '../../../transaction';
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
import { OrgMemberTableName, type OrgMemberDatabase, type OrgMemberOceanBaseRow } from './table';

const ORG_MEMBER_COLUMNS = ['_id', 'team_id', 'org_id', 'tmb_id'] as const;

type OrgMemberSelectedRow = Pick<OrgMemberOceanBaseRow, (typeof ORG_MEMBER_COLUMNS)[number]>;

/** `team_org_members` 的 OceanBase（Kysely + mysql2）领域仓储实现。 */
export class OceanBaseOrgMemberRepository
  extends OceanBaseRepositoryBase<
    OrgMemberDatabase,
    typeof OrgMemberTableName,
    typeof OrgMemberReadSchema
  >
  implements OrgMemberRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: OrgMemberTableName,
      readSchema: OrgMemberReadSchema,
      runtime
    });
  }

  private mapRow(row: OrgMemberSelectedRow) {
    return {
      _id: row._id,
      teamId: row.team_id,
      orgId: row.org_id,
      tmbId: row.tmb_id
    };
  }

  private isInActiveTransaction(tx: DbSession | undefined): boolean {
    return (
      tx !== undefined &&
      unwrapNativeDbSession(tx, { dialect: 'oceanbase', datasource: this.datasource }) !== undefined
    );
  }

  async listOrgIdsByTeamAndTmb({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; tmbId: string } & DbReadOptions): Promise<OrgMemberOrgIdDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(OrgMemberTableName)
      .select(['_id', 'org_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(
      rows.map((row) => ({ _id: row._id, orgId: row.org_id })),
      OrgMemberOrgIdReadSchema
    );
  }

  async listTmbIdsByTeamAndOrgIds({
    teamId,
    orgIds,
    tx,
    useReadReplica
  }: { teamId: string; orgIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validOrgIds = toUniqueEntityIds(orgIds);
    if (normalizedTeamId === null || validOrgIds.length === 0) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(validOrgIds)) {
      const rows = await executor
        .selectFrom(OrgMemberTableName)
        .select(['_id', 'tmb_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('org_id', 'in', [...chunk])
        .orderBy('_id', 'asc')
        .execute();
      for (const parsed of this.parseList(
        rows.map((row) => ({ _id: row._id, tmbId: row.tmb_id })),
        OrgMemberTmbIdReadSchema
      )) {
        results.push(parsed.tmbId);
      }
    }
    return results;
  }

  async listByOrgIds({
    teamId,
    orgIds,
    tx,
    useReadReplica
  }: { teamId: string; orgIds: readonly string[] } & DbReadOptions): Promise<OrgMemberDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validOrgIds = toUniqueEntityIds(orgIds);
    if (normalizedTeamId === null || validOrgIds.length === 0) {
      return [];
    }

    const results: OrgMemberDTO[] = [];
    for (const chunk of this.chunkBatch(validOrgIds)) {
      const rows = await executor
        .selectFrom(OrgMemberTableName)
        .select(ORG_MEMBER_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('org_id', 'in', [...chunk])
        .orderBy('_id', 'asc')
        .execute();
      results.push(...this.parseList(rows.map((row) => this.mapRow(row))));
    }
    return results;
  }

  async listByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<OrgMemberDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(OrgMemberTableName)
      .select(ORG_MEMBER_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async listByTmbs({
    teamId,
    teamIds,
    tmbIds,
    tx,
    useReadReplica
  }: OrgMemberTeamScope & { tmbIds: readonly string[] } & DbReadOptions): Promise<OrgMemberDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const teamScopeIds = resolveEntityIdScope({ singleId: teamId, multiIds: teamIds });
    const validTmbIds = toUniqueEntityIds(tmbIds);
    if (teamScopeIds === null || teamScopeIds === undefined || validTmbIds.length === 0) {
      return [];
    }

    const results: OrgMemberDTO[] = [];
    for (const teamChunk of this.chunkBatch(teamScopeIds)) {
      for (const tmbChunk of this.chunkBatch(validTmbIds)) {
        const rows = await executor
          .selectFrom(OrgMemberTableName)
          .select(ORG_MEMBER_COLUMNS)
          .where('team_id', 'in', [...teamChunk])
          .where('tmb_id', 'in', [...tmbChunk])
          .orderBy('_id', 'asc')
          .execute();
        results.push(...this.parseList(rows.map((row) => this.mapRow(row))));
      }
    }
    return results;
  }

  async existsByTeamOrgAndTmb({
    teamId,
    orgId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; orgId: string; tmbId: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedOrgId = this.tryNormalizeId(orgId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedOrgId === null || normalizedTmbId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(OrgMemberTableName)
      .select(['_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('org_id', '=', normalizedOrgId)
      .where('tmb_id', '=', normalizedTmbId)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async countByTeamAndOrg({
    teamId,
    orgId,
    excludeTmbId,
    tx,
    useReadReplica
  }: { teamId: string; orgId: string; excludeTmbId?: string } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedOrgId = this.tryNormalizeId(orgId);
    if (normalizedTeamId === null || normalizedOrgId === null) {
      return 0;
    }

    const normalizedExcludeTmbId =
      excludeTmbId !== undefined ? this.tryNormalizeId(excludeTmbId) : null;

    let query = executor
      .selectFrom(OrgMemberTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('team_id', '=', normalizedTeamId)
      .where('org_id', '=', normalizedOrgId);

    if (normalizedExcludeTmbId !== null) {
      query = query.where('tmb_id', '!=', normalizedExcludeTmbId);
    }

    const row = await query.executeTakeFirstOrThrow();
    return Number(row.count);
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateOrgMemberWriteInput[] } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return 0;
    }

    const rows: OrgMemberOceanBaseRow[] = items.map((item) => {
      const parsed = CreateOrgMemberWriteSchema.parse(item);
      return {
        _id: createEntityId(),
        team_id: parsed.teamId,
        org_id: parsed.orgId,
        tmb_id: parsed.tmbId
      };
    });

    // 显式保留 executor 以满足写路径上下文校验；底层 insertChunked 复用 500 分片与 1062 唯一冲突转换。
    void executor;
    return this.insertChunked({ rows, tx });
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
    const executor = this.db(tx);
    if (!this.isInActiveTransaction(tx)) {
      throw new DbConfigurationError(
        'OrgMemberRepository.replaceByTeamAndOrg requires an active transaction'
      );
    }

    const normalizedTeamId = EntityIdStringSchema.parse(teamId);
    const normalizedOrgId = EntityIdStringSchema.parse(orgId);
    const normalizedTmbIds = tmbIds.map((tmbId) => EntityIdStringSchema.parse(tmbId));

    await executor
      .deleteFrom(OrgMemberTableName)
      .where('team_id', '=', normalizedTeamId)
      .where('org_id', '=', normalizedOrgId)
      .execute();

    if (normalizedTmbIds.length === 0) {
      return 0;
    }

    const rows: OrgMemberOceanBaseRow[] = normalizedTmbIds.map((tmbId) => ({
      _id: createEntityId(),
      team_id: normalizedTeamId,
      org_id: normalizedOrgId,
      tmb_id: tmbId
    }));
    return this.insertChunked({ rows, tx });
  }

  async deleteOne({
    teamId,
    orgId,
    tmbId,
    tx
  }: { teamId: string; orgId: string; tmbId: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedOrgId = this.tryNormalizeId(orgId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedOrgId === null || normalizedTmbId === null) {
      return false;
    }

    const res = await executor
      .deleteFrom(OrgMemberTableName)
      .where('team_id', '=', normalizedTeamId)
      .where('org_id', '=', normalizedOrgId)
      .where('tmb_id', '=', normalizedTmbId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n) > 0;
  }

  async deleteByTeamAndOrg({
    teamId,
    orgId,
    tx
  }: { teamId: string; orgId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedOrgId = this.tryNormalizeId(orgId);
    if (normalizedTeamId === null || normalizedOrgId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(OrgMemberTableName)
      .where('team_id', '=', normalizedTeamId)
      .where('org_id', '=', normalizedOrgId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }

  async deleteByTeamAndTmb({
    teamId,
    tmbId,
    tx
  }: { teamId: string; tmbId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(OrgMemberTableName)
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(OrgMemberTableName)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }
}
