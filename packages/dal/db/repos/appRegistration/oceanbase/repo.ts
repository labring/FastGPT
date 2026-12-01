import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AppRegistrationDomainReadSchema,
  CreateAppRegistrationWriteSchema,
  type AppRegistrationDomainDTO,
  type AppRegistrationRepository,
  type CreateAppRegistrationWriteInput
} from '../repo.type';
import {
  AppRegistrationTableName,
  type AppRegistrationDatabase,
  type AppRegistrationOceanBaseRow
} from './table';

/** AppRegistration 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseAppRegistrationRepository
  extends OceanBaseRepositoryBase<
    AppRegistrationDatabase,
    typeof AppRegistrationTableName,
    typeof AppRegistrationDomainReadSchema
  >
  implements AppRegistrationRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AppRegistrationTableName,
      readSchema: AppRegistrationDomainReadSchema,
      runtime
    });
  }

  private mapRow(row: AppRegistrationOceanBaseRow) {
    return {
      _id: row._id,
      teamId: row.team_id,
      tmbId: row.tmb_id,
      appId: row.app_id,
      createdAt: row.created_at
    };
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
  }): Promise<AppRegistrationDomainDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AppRegistrationTableName)
      .selectAll()
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findByTeamAndApp({
    teamId,
    appId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AppRegistrationDomainDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedTeamId === null || normalizedAppId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AppRegistrationTableName)
      .selectAll()
      .where('team_id', '=', normalizedTeamId)
      .where('app_id', '=', normalizedAppId)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async listByTeam({
    teamId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AppRegistrationDomainDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(AppRegistrationTableName)
      .selectAll()
      .where('team_id', '=', normalizedTeamId)
      .orderBy('_id', 'desc')
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async countByTeam({
    teamId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const row = await executor
      .selectFrom(AppRegistrationTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  async create({
    data,
    tx
  }: {
    data: CreateAppRegistrationWriteInput;
    tx?: DbSession;
  }): Promise<AppRegistrationDomainDTO> {
    const executor = this.db(tx);
    const parsed = CreateAppRegistrationWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const createdAt = parsed.createdAt ?? new Date();

    await this.withUniqueConflict(() =>
      executor
        .insertInto(AppRegistrationTableName)
        .values({
          _id: id,
          team_id: parsed.teamId,
          tmb_id: parsed.tmbId,
          app_id: parsed.appId,
          created_at: createdAt
        })
        .execute()
    );

    return this.parseRow({
      _id: id,
      teamId: parsed.teamId,
      tmbId: parsed.tmbId,
      appId: parsed.appId,
      createdAt
    });
  }

  async deleteByApp({
    teamId,
    appId,
    tx
  }: {
    teamId: string;
    appId: string;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedTeamId === null || normalizedAppId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(AppRegistrationTableName)
      .where('team_id', '=', normalizedTeamId)
      .where('app_id', '=', normalizedAppId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }
}
