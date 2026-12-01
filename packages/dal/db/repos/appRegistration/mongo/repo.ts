import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AppRegistrationDomainReadSchema,
  CreateAppRegistrationWriteSchema,
  type AppRegistrationDomainDTO,
  type AppRegistrationRepository,
  type CreateAppRegistrationWriteInput
} from '../repo.type';
import { appRegistrationMongoCollection, type AppRegistrationMongoDoc } from './schema';

const APP_REGISTRATION_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  appId: 1,
  createdAt: 1
} as const;

/** AppRegistration 仓储的 MongoDB 策略实现（构造期由父类自动绑定当前 DbRuntime 的 readonly model）。 */
export class MongoAppRegistrationRepository
  extends MongoRepositoryBase<AppRegistrationMongoDoc, typeof AppRegistrationDomainReadSchema>
  implements AppRegistrationRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: appRegistrationMongoCollection,
      readSchema: AppRegistrationDomainReadSchema,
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
  }): Promise<AppRegistrationDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, teamId: teamOid }, APP_REGISTRATION_PROJECTION, readOpts)
      .lean();

    return this.parseNullable(doc);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    if (teamOid === null || appOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ teamId: teamOid, appId: appOid }, APP_REGISTRATION_PROJECTION, readOpts)
      .lean();

    return this.parseNullable(doc);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model
      .find({ teamId: teamOid }, APP_REGISTRATION_PROJECTION, {
        ...readOpts,
        sort: { _id: -1 }
      })
      .lean();

    return this.parseList(docs);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.model.countDocuments({ teamId: teamOid }).setOptions(readOpts);
  }

  async create({
    data,
    tx
  }: {
    data: CreateAppRegistrationWriteInput;
    tx?: DbSession;
  }): Promise<AppRegistrationDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateAppRegistrationWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const createdAt = parsed.createdAt ?? new Date();

    const [created] = await this.withUniqueConflict(() =>
      this.model.create(
        [
          {
            _id: this.oid(id),
            teamId: this.oid(parsed.teamId),
            tmbId: this.oid(parsed.tmbId),
            appId: this.oid(parsed.appId),
            createdAt
          }
        ],
        txOpts
      )
    );

    return this.parseRow(created.toObject());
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
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    if (teamOid === null || appOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid, appId: appOid }, txOpts);
  }
}
