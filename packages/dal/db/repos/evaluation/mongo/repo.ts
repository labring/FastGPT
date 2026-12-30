import type { FilterQuery, Types } from 'mongoose';
import {
  createEntityId,
  toUniqueEntityIds,
  type EntityId
} from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { MongoRepositoryBase } from '../../../mongo/base';
import { applyKeysetCursor } from '../../../mongo/query';
import { clampQueryLimit } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession } from '../../../types';
import {
  CompleteEvaluationWriteSchema,
  CreateEvaluationWriteSchema,
  DEFAULT_EVALUATION_BATCH_LIMIT,
  DEFAULT_EVALUATION_PAGE_LIMIT,
  EvaluationAuthReadSchema,
  EvaluationIdReadSchema,
  EvaluationListItemReadSchema,
  EvaluationNameReadSchema,
  EvaluationReadSchema,
  MAX_EVALUATION_BATCH_LIMIT,
  MAX_EVALUATION_PAGE_LIMIT,
  SetEvaluationErrorWriteSchema,
  type CompleteEvaluationWriteInput,
  type CreateEvaluationWriteInput,
  type EvaluationAuthDTO,
  type EvaluationDTO,
  type EvaluationListItemDTO,
  type EvaluationNameDTO,
  type EvaluationRepository,
  type SetEvaluationErrorWriteInput
} from '../repo.type';
import { evaluationMongoCollection, type EvaluationMongoDoc } from './schema';

const EVALUATION_ID_CURSOR_FROM_DOC_SCHEMA = EvaluationIdReadSchema.transform((doc) => doc._id);

const EVALUATION_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  appId: 1,
  usageId: 1,
  evalModelId: 1,
  evalModel: 1,
  name: 1,
  createTime: 1,
  finishTime: 1,
  score: 1,
  errorMessage: 1,
  dispatchPending: 1,
  dispatchDigest: 1
} as const;

const EVALUATION_AUTH_PROJECTION = {
  _id: 1,
  tmbId: 1,
  appId: 1,
  name: 1
} as const;

const EVALUATION_LIST_PROJECTION = {
  _id: 1,
  tmbId: 1,
  appId: 1,
  name: 1,
  createTime: 1,
  finishTime: 1,
  evalModelId: 1,
  evalModel: 1,
  errorMessage: 1,
  score: 1
} as const;

const EVALUATION_ID_PROJECTION = {
  _id: 1
} as const;

/** Evaluation 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoEvaluationRepository
  extends MongoRepositoryBase<EvaluationMongoDoc, typeof EvaluationReadSchema>
  implements EvaluationRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: evaluationMongoCollection,
      readSchema: EvaluationReadSchema,
      runtime
    });
  }

  async create({
    tx,
    ...input
  }: CreateEvaluationWriteInput & { tx?: DbSession }): Promise<EvaluationDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateEvaluationWriteSchema.parse(input);

    return this.createOne({
      doc: {
        _id: this.oid(parsed._id ?? createEntityId()),
        teamId: this.oid(parsed.teamId),
        tmbId: this.oid(parsed.tmbId),
        appId: this.oid(parsed.appId),
        usageId: this.oid(parsed.usageId),
        ...(parsed.evalModelId !== undefined ? { evalModelId: parsed.evalModelId } : {}),
        ...(parsed.evalModel !== undefined ? { evalModel: parsed.evalModel } : {}),
        name: parsed.name,
        createTime: parsed.createTime ?? new Date(),
        ...(parsed.dispatchPending === true ? { dispatchPending: true } : {}),
        ...(parsed.dispatchDigest !== undefined ? { dispatchDigest: parsed.dispatchDigest } : {})
      },
      txOpts
    });
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EvaluationDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, EVALUATION_PROJECTION, readOpts).lean();
    return this.parseNullable(doc);
  }

  async listNamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<EvaluationNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      projection: { _id: 1, name: 1 },
      readSchema: EvaluationNameReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({ _id: idFilter })
    });
  }

  async findAuthByIdAndTeamId({
    id,
    teamId,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EvaluationAuthDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, teamId: teamOid }, EVALUATION_AUTH_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, EvaluationAuthReadSchema);
  }

  async findPage({
    teamId,
    tmbId,
    searchKey,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId?: string;
    searchKey?: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: EvaluationListItemDTO[] }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return { total: 0, list: [] };
    }

    let tmbOid: Types.ObjectId | undefined;
    if (tmbId !== undefined) {
      const parsedTmb = this.tryOid(tmbId);
      if (parsedTmb === null) {
        return { total: 0, list: [] };
      }
      tmbOid = parsedTmb;
    }

    const filter: FilterQuery<EvaluationMongoDoc> = {
      teamId: teamOid,
      ...(tmbOid !== undefined ? { tmbId: tmbOid } : {}),
      ...(searchKey !== undefined && searchKey.length > 0
        ? { name: { $regex: new RegExp(replaceRegChars(searchKey), 'i') } }
        : {})
    };

    return this.findOffsetPage({
      filter,
      projection: EVALUATION_LIST_PROJECTION,
      sort: { createTime: -1, _id: -1 },
      offset,
      limit,
      defaultLimit: DEFAULT_EVALUATION_PAGE_LIMIT,
      maxLimit: MAX_EVALUATION_PAGE_LIMIT,
      readSchema: EvaluationListItemReadSchema,
      readOpts
    });
  }

  async hasRunningByTeamId({
    teamId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: teamOid,
          $or: [{ finishTime: { $exists: false } }, { finishTime: null }]
        },
        EVALUATION_ID_PROJECTION,
        readOpts
      )
      .lean();
    return doc !== null;
  }

  async findPendingDispatchByTeamId({
    teamId,
    tx
  }: {
    teamId: string;
    tx?: DbSession;
  }): Promise<EvaluationDTO | null> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: teamOid,
          dispatchPending: true,
          $or: [{ finishTime: { $exists: false } }, { finishTime: null }]
        },
        EVALUATION_PROJECTION,
        {
          ...readOpts,
          sort: { _id: -1 }
        }
      )
      .lean();
    return this.parseNullable(doc);
  }

  async markDispatched({ id, tx }: { id: string; tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid, dispatchPending: true },
      { $unset: { dispatchPending: '', dispatchDigest: '' } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async findPausedIdsByTeamId({
    teamId,
    errorMessage,
    limit,
    tx
  }: {
    teamId: string;
    errorMessage: string;
    limit?: number;
    tx?: DbSession;
  }): Promise<EntityId[]> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || errorMessage.length === 0) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_EVALUATION_BATCH_LIMIT,
      maxLimit: MAX_EVALUATION_BATCH_LIMIT
    });
    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          errorMessage,
          $or: [{ finishTime: { $exists: false } }, { finishTime: null }]
        },
        EVALUATION_ID_PROJECTION,
        {
          ...readOpts,
          sort: { _id: 1 },
          limit: safeLimit
        }
      )
      .lean();

    return this.parseList(docs, EvaluationIdReadSchema).map((row) => row._id);
  }

  async findIdsByTeamAndAppIds({
    teamId,
    appIds,
    tx
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }): Promise<EntityId[]> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    const appOids = this.validUniqueOids(appIds);
    if (teamOid === null || appOids.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: appOids,
      buildFilter: (appIdFilter) => ({
        teamId: teamOid,
        appId: appIdFilter
      }),
      projection: EVALUATION_ID_PROJECTION,
      readSchema: EvaluationIdReadSchema,
      readOpts
    });

    return toUniqueEntityIds(rows.map((row) => row._id));
  }

  async findIdsBatchByTeamId({
    teamId,
    afterId,
    limit,
    tx
  }: {
    teamId: string;
    afterId?: string;
    limit?: number;
    tx?: DbSession;
  }): Promise<{ ids: EntityId[]; nextCursor?: EntityId }> {
    const readOpts = this.readOpts({ tx });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return { ids: [] };
    }

    const filter = applyKeysetCursor({
      filter: { teamId: teamOid },
      cursor: afterId !== undefined ? { id: afterId } : undefined,
      direction: 'asc'
    });

    const page = await this.findKeysetPage({
      filter,
      projection: EVALUATION_ID_PROJECTION,
      sort: { _id: 1 },
      limit,
      defaultLimit: DEFAULT_EVALUATION_BATCH_LIMIT,
      maxLimit: MAX_EVALUATION_BATCH_LIMIT,
      cursorSchema: EVALUATION_ID_CURSOR_FROM_DOC_SCHEMA,
      readSchema: EvaluationIdReadSchema,
      readOpts
    });

    return {
      ids: page.items.map((row) => row._id),
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {})
    };
  }

  async setErrorMessage({
    tx,
    ...input
  }: SetEvaluationErrorWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = SetEvaluationErrorWriteSchema.parse(input);

    const res = await this.model.updateOne(
      { _id: this.oid(parsed.id) },
      { $set: { errorMessage: parsed.errorMessage } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async clearErrorMessage({
    id,
    expectedErrorMessage,
    tx
  }: Parameters<EvaluationRepository['clearErrorMessage']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: idOid,
        ...(expectedErrorMessage !== undefined ? { errorMessage: expectedErrorMessage } : {})
      },
      { $unset: { errorMessage: '' } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async complete({
    tx,
    ...input
  }: CompleteEvaluationWriteInput & { tx?: DbSession }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = CompleteEvaluationWriteSchema.parse(input);

    const res = await this.model.updateOne(
      { _id: this.oid(parsed.id) },
      {
        $set: {
          finishTime: parsed.finishTime ?? new Date(),
          score: parsed.score
        },
        $unset: {
          dispatchPending: '',
          dispatchDigest: ''
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async deleteById({ id, tx }: { id: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return 0;
    }

    return this.deleteOneCount({ _id: idOid }, txOpts);
  }

  async deleteByTeamId({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }
}
