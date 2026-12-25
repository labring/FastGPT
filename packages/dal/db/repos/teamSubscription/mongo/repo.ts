import type { FilterQuery, PipelineStage, ProjectionType } from 'mongoose';
import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { StandardSubLevelEnum, SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { MongoRepositoryBase } from '../../../mongo/base';
import {
  buildEqOrInFilter,
  DEFAULT_MONGO_INSERT_CHUNK_SIZE,
  extractMongoBsonNumber,
  normalizeMongoNumericFields
} from '../../../mongo/query';
import {
  clampQueryLimit,
  clampQueryOffset,
  omitUndefinedFields,
  PersistedDateSchema
} from '../../../parse';
import { withLocalReplicaReadOpts } from '../../../mongo/session';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  CreateTeamSubscriptionWriteSchema,
  DEFAULT_TEAM_SUBSCRIPTION_PAGE_LIMIT,
  MAX_TEAM_SUBSCRIPTION_PAGE_LIMIT,
  TEAM_SUBSCRIPTION_NUMERIC_FIELDS,
  TeamPointCandidateReadSchema,
  TeamSubscriptionExpiredTrackReadSchema,
  TeamSubscriptionExpireSoonReadSchema,
  TeamSubscriptionFreeExpireReadSchema,
  TeamSubscriptionReadPreferenceSchema,
  TeamSubscriptionReadSchema,
  TeamSubscriptionRetentionFieldSchema,
  TeamSubscriptionCandidateReadSchema,
  TeamSubscriptionRetentionReadSchema,
  TeamSubscriptionSortDirectionSchema,
  TeamSubscriptionStandardLevelSchema,
  TeamSubscriptionTypeSchema,
  UpdateTeamSubscriptionWriteSchema,
  type CreateTeamSubscriptionWriteInput,
  type TeamPointDeduction,
  type TeamSubscriptionDTO,
  type TeamSubscriptionExpiredTrackDTO,
  type TeamSubscriptionExpireSoonDTO,
  type TeamSubscriptionFreeExpireDTO,
  type TeamSubscriptionReadPreference,
  type TeamSubscriptionRepository,
  type TeamSubscriptionCandidateDTO,
  type TeamSubscriptionRetentionField,
  type TeamSubscriptionSortDirection,
  type TeamSubscriptionStandardLevel,
  type TeamSubscriptionType,
  type UpdateTeamSubscriptionWriteInput
} from '../repo.type';
import { teamSubscriptionMongoCollection, type TeamSubscriptionMongoDoc } from './schema';

const TEAM_SUBSCRIPTION_FULL_PROJECTION: ProjectionType<TeamSubscriptionMongoDoc> = {
  _id: 1,
  teamId: 1,
  type: 1,
  startTime: 1,
  expiredTime: 1,
  currentMode: 1,
  nextMode: 1,
  currentSubLevel: 1,
  nextSubLevel: 1,
  maxTeamMember: 1,
  maxApp: 1,
  maxDataset: 1,
  requestsPerMinute: 1,
  teamModelRequestsPerMinute: 1,
  chatHistoryStoreDuration: 1,
  maxDatasetSize: 1,
  websiteSyncPerDataset: 1,
  appRegistrationCount: 1,
  auditLogStoreDuration: 1,
  ticketResponseTime: 1,
  customDomain: 1,
  maxUploadFileSize: 1,
  maxUploadFileCount: 1,
  canHideShareBrandOverride: 1,
  enableSandbox: 1,
  totalPoints: 1,
  surplusPoints: 1,
  currentExtraDatasetSize: 1
};

const TEAM_SUBSCRIPTION_EXPIRED_TRACK_PROJECTION: ProjectionType<TeamSubscriptionMongoDoc> = {
  _id: 1,
  teamId: 1,
  type: 1,
  startTime: 1,
  expiredTime: 1,
  totalPoints: 1,
  surplusPoints: 1
};

const TEAM_SUBSCRIPTION_EXPIRE_SOON_PROJECTION: ProjectionType<TeamSubscriptionMongoDoc> = {
  _id: 1,
  teamId: 1,
  type: 1,
  currentSubLevel: 1,
  currentExtraDatasetSize: 1,
  totalPoints: 1,
  surplusPoints: 1,
  expiredTime: 1
};

const TEAM_SUBSCRIPTION_FREE_EXPIRE_PROJECTION: ProjectionType<TeamSubscriptionMongoDoc> = {
  _id: 1,
  teamId: 1,
  expiredTime: 1
};

const TeamIdAggregateRowSchema = z.object({ _id: EntityIdSchema });
const FiniteDeltaSchema = z.number().finite();

const normalizeRawSubscriptionDoc = (raw: unknown): unknown =>
  normalizeMongoNumericFields(raw, TEAM_SUBSCRIPTION_NUMERIC_FIELDS);

const buildMongoUpdatePayload = (
  parsed: z.output<typeof UpdateTeamSubscriptionWriteSchema>
): { $set?: Record<string, unknown>; $unset?: Record<string, 1> } | null => {
  const { canHideShareBrandOverride, enableSandbox, ...directFields } = parsed;
  // startTime、expiredTime 与 13 个数值配额覆盖字段保留显式 null，其余未传字段（undefined）由 omitUndefinedFields 过滤。
  const setFields: Record<string, unknown> = omitUndefinedFields(directFields);
  const unsetFields: Record<string, 1> = {};

  // 布尔覆盖字段传入 null 时执行 $unset 移除键，未传（undefined）保持原值。
  if (canHideShareBrandOverride === null) {
    unsetFields.canHideShareBrandOverride = 1;
  } else if (canHideShareBrandOverride !== undefined) {
    setFields.canHideShareBrandOverride = canHideShareBrandOverride;
  }

  if (enableSandbox === null) {
    unsetFields.enableSandbox = 1;
  } else if (enableSandbox !== undefined) {
    setFields.enableSandbox = enableSandbox;
  }

  const hasSet = Object.keys(setFields).length > 0;
  const hasUnset = Object.keys(unsetFields).length > 0;
  if (!hasSet && !hasUnset) {
    return null;
  }

  return {
    ...(hasSet ? { $set: setFields } : {}),
    ...(hasUnset ? { $unset: unsetFields } : {})
  };
};

/** 团队订阅仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoTeamSubscriptionRepository
  extends MongoRepositoryBase<TeamSubscriptionMongoDoc, typeof TeamSubscriptionReadSchema>
  implements TeamSubscriptionRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: teamSubscriptionMongoCollection,
      readSchema: TeamSubscriptionReadSchema,
      runtime
    });
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamSubscriptionDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const oid = this.tryOid(id);
    if (oid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: oid }, TEAM_SUBSCRIPTION_FULL_PROJECTION, readOpts)
      .lean();
    return doc === null ? null : this.parseRow(normalizeRawSubscriptionDoc(doc));
  }

  async findByTeamAndStandardLevel({
    teamId,
    level,
    excludeId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    level: TeamSubscriptionStandardLevel;
    excludeId?: string;
  } & DbReadOptions): Promise<TeamSubscriptionDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const validLevel = TeamSubscriptionStandardLevelSchema.parse(level);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return null;
    }
    const excludeOid = excludeId !== undefined ? this.tryOid(excludeId) : null;

    const filter: FilterQuery<TeamSubscriptionMongoDoc> = {
      teamId: teamOid,
      type: SubTypeEnum.standard,
      currentSubLevel: validLevel,
      ...(excludeOid !== null ? { _id: { $ne: excludeOid } } : {})
    };

    const doc = await this.model
      .findOne(filter, TEAM_SUBSCRIPTION_FULL_PROJECTION, readOpts)
      .lean();
    return doc === null ? null : this.parseRow(normalizeRawSubscriptionDoc(doc));
  }

  async listByTeam({
    teamId,
    type,
    activeAfter,
    sortByExpiredTime,
    readPreference,
    tx,
    useReadReplica
  }: {
    teamId: string;
    type?: TeamSubscriptionType;
    activeAfter?: Date;
    sortByExpiredTime?: TeamSubscriptionSortDirection;
    readPreference?: TeamSubscriptionReadPreference;
  } & DbReadOptions): Promise<TeamSubscriptionDTO[]> {
    const baseReadOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica === false
    });
    const validType = type !== undefined ? TeamSubscriptionTypeSchema.parse(type) : undefined;
    const validActiveAfter =
      activeAfter !== undefined ? PersistedDateSchema.parse(activeAfter) : undefined;
    const validSort =
      sortByExpiredTime !== undefined
        ? TeamSubscriptionSortDirectionSchema.parse(sortByExpiredTime)
        : undefined;
    const validReadPreference =
      readPreference !== undefined
        ? TeamSubscriptionReadPreferenceSchema.parse(readPreference)
        : undefined;
    const effectiveReadOpts =
      baseReadOpts.session !== undefined
        ? baseReadOpts
        : validReadPreference !== undefined
          ? { readPreference: validReadPreference }
          : baseReadOpts;

    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const filter: FilterQuery<TeamSubscriptionMongoDoc> = {
      teamId: teamOid,
      ...(validType !== undefined ? { type: validType } : {}),
      ...(validActiveAfter !== undefined ? { expiredTime: { $gt: validActiveAfter } } : {})
    };

    const docs = await this.model
      .find(filter, TEAM_SUBSCRIPTION_FULL_PROJECTION, {
        ...effectiveReadOpts,
        ...(validSort !== undefined ? { sort: { expiredTime: validSort === 'asc' ? 1 : -1 } } : {})
      })
      .lean();
    // 该结果决定是否补建免费套餐、积分缓存和续期顺序。少一行与没有套餐的业务含义不同。
    return docs.map((doc) => this.parseRow(normalizeRawSubscriptionDoc(doc)));
  }

  async hasPaidSubscription({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<boolean> {
    // 默认强制走主库，避免外部通知限流误受从库复制延迟影响。
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica !== true });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: teamOid,
          $or: [
            { type: { $ne: SubTypeEnum.standard } },
            { type: SubTypeEnum.standard, currentSubLevel: { $ne: StandardSubLevelEnum.free } }
          ]
        },
        { _id: 1 },
        readOpts
      )
      .lean();
    return doc !== null;
  }

  async findAdminPage({
    teamId,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId?: string;
    offset?: number;
    limit?: number;
  } & DbReadOptions): Promise<{ total: number; list: TeamSubscriptionDTO[] }> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    let filter: FilterQuery<TeamSubscriptionMongoDoc> = {};
    if (teamId !== undefined) {
      const teamOid = this.tryOid(teamId);
      if (teamOid === null) {
        return { total: 0, list: [] };
      }
      filter = { teamId: teamOid };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TEAM_SUBSCRIPTION_PAGE_LIMIT,
      maxLimit: MAX_TEAM_SUBSCRIPTION_PAGE_LIMIT
    });

    const [total, docs] = await this.runMongoReadPair({
      readOpts,
      runFirst: () => this.model.countDocuments(filter, readOpts),
      runSecond: () =>
        this.model
          .find(filter, TEAM_SUBSCRIPTION_FULL_PROJECTION, {
            ...readOpts,
            sort: { startTime: -1, _id: -1 },
            skip: safeOffset,
            limit: safeLimit
          })
          .lean()
    });

    return {
      total,
      list: this.parseList(docs.map(normalizeRawSubscriptionDoc))
    };
  }

  async listExpiredForTrack({
    before,
    standardLevels,
    tx,
    useReadReplica
  }: {
    before: Date;
    standardLevels: readonly TeamSubscriptionStandardLevel[];
  } & DbReadOptions): Promise<TeamSubscriptionExpiredTrackDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const validBefore = PersistedDateSchema.parse(before);
    const uniqueLevels = Array.from(
      new Set(z.array(TeamSubscriptionStandardLevelSchema).parse(standardLevels))
    );

    const orClauses: FilterQuery<TeamSubscriptionMongoDoc>[] = [
      {
        type: SubTypeEnum.extraPoints,
        expiredTime: { $lte: validBefore }
      }
    ];
    if (uniqueLevels.length > 0) {
      orClauses.push({
        type: SubTypeEnum.standard,
        expiredTime: { $lte: validBefore },
        currentSubLevel: buildEqOrInFilter(uniqueLevels)
      });
    }

    const docs = await this.model
      .find(
        orClauses.length === 1 ? orClauses[0] : { $or: orClauses },
        TEAM_SUBSCRIPTION_EXPIRED_TRACK_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(
      docs.map((doc) => normalizeMongoNumericFields(doc, ['totalPoints', 'surplusPoints'])),
      TeamSubscriptionExpiredTrackReadSchema
    );
  }

  async listExpiredNonFreeStandardPlans({
    before,
    tx,
    useReadReplica
  }: { before: Date } & DbReadOptions): Promise<TeamSubscriptionDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const validBefore = PersistedDateSchema.parse(before);

    const docs = await this.model
      .find(
        {
          type: SubTypeEnum.standard,
          currentSubLevel: { $ne: StandardSubLevelEnum.free },
          expiredTime: { $lte: validBefore }
        },
        TEAM_SUBSCRIPTION_FULL_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs.map(normalizeRawSubscriptionDoc));
  }

  async listStandardPlanCandidates({
    teamIds,
    durationField,
    tx,
    useReadReplica
  }: {
    teamIds: readonly string[];
    durationField?: TeamSubscriptionRetentionField;
  } & DbReadOptions): Promise<TeamSubscriptionCandidateDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const validField = TeamSubscriptionRetentionFieldSchema.optional().parse(durationField);
    const uniqueTeamOids = this.validUniqueOids(teamIds);
    if (uniqueTeamOids.length === 0) {
      return [];
    }

    const projection: ProjectionType<TeamSubscriptionMongoDoc> = {
      _id: 1,
      teamId: 1,
      type: 1,
      currentSubLevel: 1,
      startTime: 1,
      expiredTime: 1,
      ...(validField ? { [validField]: 1 } : {})
    };

    const parsedRows: TeamSubscriptionCandidateDTO[] = [];
    // 同一团队只进入一个分片。清理沿用 _id 降序，积分候选无需额外排序。
    for (const chunk of this.chunkBatch(uniqueTeamOids, DEFAULT_MONGO_INSERT_CHUNK_SIZE)) {
      const docs = await this.model
        .find(
          {
            teamId: buildEqOrInFilter(chunk),
            type: SubTypeEnum.standard
          },
          projection,
          {
            ...readOpts,
            ...(validField ? { sort: { _id: -1 } } : {})
          }
        )
        .lean();

      for (const rawDoc of docs) {
        const candidate = validField
          ? this.parseRow(
              { ...rawDoc, duration: extractMongoBsonNumber(rawDoc[validField]) },
              TeamSubscriptionRetentionReadSchema
            )
          : this.parseRow(rawDoc, TeamSubscriptionCandidateReadSchema);
        const { _id, teamId, type, ...fields } = candidate;
        parsedRows.push({ _id, teamId, type, ...omitUndefinedFields(fields) });
      }
    }

    return parsedRows;
  }

  async listExpiringSoon({
    startTime,
    endTime,
    tx,
    useReadReplica
  }: {
    startTime: Date;
    endTime: Date;
  } & DbReadOptions): Promise<TeamSubscriptionExpireSoonDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const validStart = PersistedDateSchema.parse(startTime);
    const validEnd = PersistedDateSchema.parse(endTime);

    const docs = await this.model
      .find(
        {
          $or: [
            {
              type: SubTypeEnum.standard,
              currentSubLevel: { $ne: StandardSubLevelEnum.free }
            },
            {
              type: { $in: [SubTypeEnum.extraDatasetSize, SubTypeEnum.extraPoints] }
            }
          ],
          expiredTime: {
            $gte: validStart,
            $lte: validEnd
          }
        },
        TEAM_SUBSCRIPTION_EXPIRE_SOON_PROJECTION,
        withLocalReplicaReadOpts(readOpts, useReadReplica)
      )
      .lean();

    return this.parseList(
      docs.map((doc) =>
        normalizeMongoNumericFields(doc, [
          'currentExtraDatasetSize',
          'totalPoints',
          'surplusPoints'
        ])
      ),
      TeamSubscriptionExpireSoonReadSchema
    );
  }

  async listFreePlansExpiringBetween({
    minExpiredTime,
    maxExpiredTime,
    tx,
    useReadReplica
  }: {
    minExpiredTime: Date;
    maxExpiredTime: Date;
  } & DbReadOptions): Promise<TeamSubscriptionFreeExpireDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const validMin = PersistedDateSchema.parse(minExpiredTime);
    const validMax = PersistedDateSchema.parse(maxExpiredTime);

    const docs = await this.model
      .find(
        {
          type: SubTypeEnum.standard,
          expiredTime: { $lte: validMax, $gte: validMin },
          currentSubLevel: StandardSubLevelEnum.free
        },
        TEAM_SUBSCRIPTION_FREE_EXPIRE_PROJECTION,
        withLocalReplicaReadOpts(readOpts, useReadReplica)
      )
      .lean();

    return this.parseList(docs, TeamSubscriptionFreeExpireReadSchema);
  }

  async listReminderTeams({
    activeAfter,
    afterTeamId,
    limit,
    tx,
    useReadReplica
  }: {
    activeAfter: Date;
    afterTeamId?: string;
    limit: number;
  } & DbReadOptions) {
    const opts = this.readOpts({ tx, useReadReplica });
    const size = clampQueryLimit(limit, { defaultLimit: 100, maxLimit: 500 });
    const filter: FilterQuery<TeamSubscriptionMongoDoc> = {
      expiredTime: { $gt: PersistedDateSchema.parse(activeAfter) },
      teamId: {
        $type: 'objectId',
        ...(afterTeamId === undefined ? {} : { $gt: this.oid(EntityIdSchema.parse(afterTeamId)) })
      }
    };
    // 利用现有团队索引顺序，多读一行区分末尾单订阅和跨页多订阅。团队完整权益由处理时重新读取。
    const rows = await this.model
      .find(filter, { teamId: 1, type: 1, currentSubLevel: 1 }, opts)
      .hint({ teamId: 1, type: 1, expiredTime: -1 })
      .sort({ teamId: 1 })
      .limit(size + 1)
      .lean();
    const items: { teamId: string; notifyDataset: boolean }[] = [];
    let nextCursor: string | undefined;
    for (let i = 0; i < Math.min(size, rows.length); ) {
      // 分页只解析团队标识。未知类型交给逐团队读取时严格校验并记录，不能挡住后续团队。
      const row = rows[i];
      const teamId = EntityIdSchema.parse(row.teamId);
      let end = i + 1;
      while (end < rows.length && String(rows[end].teamId) === teamId) end++;
      const notifyDataset = end - i > 1;
      if (
        notifyDataset ||
        row.type !== SubTypeEnum.standard ||
        (row.currentSubLevel && row.currentSubLevel !== StandardSubLevelEnum.free)
      ) {
        items.push({ teamId, notifyDataset });
      }
      if (rows.length > size) nextCursor = teamId;
      i = end;
    }
    return { items, nextCursor };
  }

  async listTeamIdsWithMultipleActivePlans({
    activeAfter,
    tx,
    useReadReplica
  }: { activeAfter: Date } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica, forcePrimary: useReadReplica === false });
    const validActiveAfter = PersistedDateSchema.parse(activeAfter);

    const pipeline: PipelineStage[] = [
      {
        $match: {
          expiredTime: { $gt: validActiveAfter }
        }
      },
      {
        $group: {
          _id: '$teamId',
          subscriptionCount: { $sum: 1 }
        }
      },
      {
        $match: {
          subscriptionCount: { $gte: 2 }
        }
      },
      {
        $project: {
          _id: 1
        }
      }
    ];

    const rows = await this.model.aggregate(pipeline, readOpts).exec();
    return this.parseList(rows, TeamIdAggregateRowSchema).map((row) => row._id);
  }

  async create({
    data,
    tx
  }: { data: CreateTeamSubscriptionWriteInput } & DbWriteOptions): Promise<TeamSubscriptionDTO> {
    const txOpts = this.txOpts(tx);
    const { _id, teamId, ...rest } = CreateTeamSubscriptionWriteSchema.parse(data);

    const doc: Record<string, unknown> = {
      ...(_id !== undefined ? { _id: this.oid(_id) } : {}),
      teamId: this.oid(teamId),
      ...omitUndefinedFields(rest)
    };

    return this.createOne({
      doc,
      txOpts,
      transformRaw: normalizeRawSubscriptionDoc
    });
  }

  async updateById({
    id,
    data,
    tx
  }: {
    id: string;
    data: UpdateTeamSubscriptionWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateTeamSubscriptionWriteSchema.parse(data);
    const oid = this.tryOid(id);
    if (oid === null) {
      return false;
    }

    const update = buildMongoUpdatePayload(parsed);
    if (update === null) {
      return false;
    }

    const res = await this.withUniqueConflict(() =>
      this.model.updateOne({ _id: oid }, update, txOpts)
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async resetExpiredFreePlanById({
    id,
    expectedExpiredTime,
    grantPoints,
    data,
    tx
  }: {
    id: string;
    expectedExpiredTime: Date;
    grantPoints: number;
    data: UpdateTeamSubscriptionWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateTeamSubscriptionWriteSchema.parse(data);
    const validExpected = PersistedDateSchema.parse(expectedExpiredTime);
    const validGrantPoints = FiniteDeltaSchema.parse(grantPoints);
    const oid = this.tryOid(id);
    if (oid === null) {
      return false;
    }

    const update = buildMongoUpdatePayload(parsed);
    if (update === null) {
      return false;
    }
    const setFields = update.$set ?? {};
    const unsetKeys = Object.keys(update.$unset ?? {});

    const pipeline: Array<Record<string, unknown>> = [
      {
        $set: {
          ...setFields,
          surplusPoints: validGrantPoints
        }
      }
    ];
    if (unsetKeys.length > 0) {
      pipeline.push({ $unset: unsetKeys });
    }

    const res = await this.withUniqueConflict(() =>
      this.model.updateOne(
        {
          _id: oid,
          type: SubTypeEnum.standard,
          currentSubLevel: StandardSubLevelEnum.free,
          expiredTime: validExpected
        },
        pipeline,
        txOpts
      )
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async updateFirstStandardPlanByTeam({
    teamId,
    data,
    tx
  }: {
    teamId: string;
    data: UpdateTeamSubscriptionWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateTeamSubscriptionWriteSchema.parse(data);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }

    const update = buildMongoUpdatePayload(parsed);
    if (update === null) {
      return false;
    }

    const updated = await this.withUniqueConflict(() =>
      this.model
        .findOneAndUpdate({ teamId: teamOid, type: SubTypeEnum.standard }, update, {
          ...txOpts,
          projection: { _id: 1 }
        })
        .lean()
    );
    return updated !== null;
  }

  async listPointCandidates({ teamId, now, tx }: { teamId: string; now: Date; tx: DbSession }) {
    const opts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    if (!teamOid) return null;
    const at = PersistedDateSchema.parse(now);
    const pageSize = 100;
    // 标准套餐必须一起选档（包括已用尽的付费档），其后按实际消费顺序取积分包。无到期时间的旧包最后扣。
    const docs = await this.model
      .aggregate<TeamSubscriptionMongoDoc>(
        [
          {
            $match: {
              teamId: teamOid,
              $or: [
                { type: SubTypeEnum.standard },
                { type: SubTypeEnum.extraPoints, surplusPoints: { $gt: 0 } }
              ],
              $and: [
                { $or: [{ startTime: null }, { startTime: { $lte: at } }] },
                { $or: [{ expiredTime: null }, { expiredTime: { $gt: at } }] }
              ]
            }
          },
          {
            $project: {
              teamId: 1,
              type: 1,
              currentSubLevel: 1,
              startTime: 1,
              expiredTime: 1,
              surplusPoints: 1,
              expires: { $ifNull: ['$expiredTime', new Date(8640000000000000)] }
            }
          },
          { $sort: { type: -1, expires: 1, _id: 1 } },
          { $limit: pageSize + 1 }
        ],
        opts
      )
      .exec();
    if (!docs.length) {
      const existing = await this.model
        .findOne(
          { teamId: teamOid, type: { $in: [SubTypeEnum.standard, SubTypeEnum.extraPoints] } },
          { _id: 1 },
          opts
        )
        .lean();
      if (!existing) return null;
    }
    const plans = docs.map((doc) => ({
      ...this.parseRow(normalizeRawSubscriptionDoc(doc), TeamPointCandidateReadSchema),
      exactPoints: doc.surplusPoints?.toString()
    }));
    const next = plans[pageSize];
    if (next?.type === SubTypeEnum.standard) throw new Error('Too many standard subscriptions');
    return { plans, nextSourceId: next?._id };
  }

  async deductPointSources({
    teamId,
    deductions,
    tx
  }: {
    teamId: string;
    deductions: readonly TeamPointDeduction[];
    tx: DbSession;
  }): Promise<void> {
    const opts = this.txOpts(tx);
    if (!this.isInActiveTransaction(opts))
      throw new Error('Point deductions require a transaction');
    if (!deductions.length) return;
    if (deductions.length > 100) throw new Error('Point deduction batch too large');
    const teamOid = this.tryOid(teamId);
    if (!teamOid) throw new Error('Invalid team ID');
    const operations = deductions.map(({ id, amount, overdraftFrom }, index) => {
      const _id = this.tryOid(id);
      if (
        !_id ||
        !Number.isFinite(Number(amount)) ||
        Number(amount) <= 0 ||
        (overdraftFrom !== undefined && index !== deductions.length - 1)
      )
        throw new Error('Invalid point deduction');
      // 双精度值经十进制文本转换，避免直接转 Decimal 时 Mongo 只取 15 位有效数字。
      const balance = { $toDecimal: { $toString: '$surplusPoints' } };
      const debit = { $toDecimal: amount };
      const rest = { $subtract: [balance, debit] };
      return {
        updateOne: {
          filter: {
            _id,
            teamId: teamOid,
            type: { $in: [SubTypeEnum.standard, SubTypeEnum.extraPoints] },
            // 超扣的分摊策略由结算层判断。原始余量变化、已耗尽或普通扣款不足时中止事务。
            $expr:
              overdraftFrom !== undefined
                ? {
                    $and: [
                      { $gt: [balance, 0] },
                      { $lt: [rest, 0] },
                      { $eq: [balance, { $toDecimal: overdraftFrom }] }
                    ]
                  }
                : { $gte: [balance, debit] }
          },
          update: [
            {
              $set: {
                surplusPoints: {
                  $cond: [
                    { $eq: [{ $type: '$surplusPoints' }, 'decimal'] },
                    rest,
                    { $toDouble: rest }
                  ]
                }
              }
            }
          ]
        }
      };
    });
    const { filter, update } = operations[0].updateOne;
    const result =
      operations.length === 1
        ? await this.model.updateOne(filter, update, opts)
        : await this.model.bulkWrite(operations, opts);
    if (result.matchedCount !== operations.length) throw new Error('Point deduction mismatch');
  }

  async incrementEarliestAvailablePoints({
    teamId,
    standardPlanIds,
    delta,
    tx
  }: {
    teamId: string;
    standardPlanIds: readonly string[];
    delta: number;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validDelta = FiniteDeltaSchema.parse(delta);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }

    const standardOids = this.validUniqueOids(standardPlanIds);
    // 优先原子扣减最早过期且仍有余额（>= 0）的标准套餐或额外积分包；仅投影 _id 避免写后全字段校验阻塞账务。
    const updated = await this.model
      .findOneAndUpdate(
        {
          teamId: teamOid,
          $or: [
            { type: SubTypeEnum.extraPoints },
            { type: SubTypeEnum.standard, _id: { $in: standardOids } }
          ],
          surplusPoints: { $gte: 0 }
        },
        {
          $inc: { surplusPoints: validDelta }
        },
        {
          ...txOpts,
          sort: { expiredTime: 1 },
          projection: { _id: 1 }
        }
      )
      .lean();
    return updated !== null;
  }

  async incrementStandardPlanPoints({
    teamId,
    id,
    delta,
    tx
  }: {
    teamId: string;
    id: string;
    delta: number;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const subscriptionOid = this.tryOid(id);
    const validDelta = FiniteDeltaSchema.parse(delta);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || subscriptionOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        teamId: teamOid,
        type: SubTypeEnum.standard,
        _id: subscriptionOid
      },
      {
        $inc: { surplusPoints: validDelta }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }

  async deleteByTeamAndStandardLevel({
    teamId,
    level,
    tx
  }: {
    teamId: string;
    level: TeamSubscriptionStandardLevel;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const validLevel = TeamSubscriptionStandardLevelSchema.parse(level);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteOneCount(
      {
        teamId: teamOid,
        type: SubTypeEnum.standard,
        currentSubLevel: validLevel
      },
      txOpts
    );
  }

  async deleteExpiredByTypes({
    types,
    before,
    tx
  }: {
    types: readonly TeamSubscriptionType[];
    before: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const validBefore = PersistedDateSchema.parse(before);
    const uniqueTypes = Array.from(new Set(z.array(TeamSubscriptionTypeSchema).parse(types)));
    if (uniqueTypes.length === 0) {
      return 0;
    }

    return this.deleteManyCount(
      {
        type: buildEqOrInFilter(uniqueTypes),
        expiredTime: { $lte: validBefore }
      },
      txOpts
    );
  }

  async deleteExpiredStandardByLevels({
    levels,
    before,
    tx
  }: {
    levels: readonly TeamSubscriptionStandardLevel[];
    before: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const validBefore = PersistedDateSchema.parse(before);
    const uniqueLevels = Array.from(
      new Set(z.array(TeamSubscriptionStandardLevelSchema).parse(levels))
    );
    if (uniqueLevels.length === 0) {
      return 0;
    }

    return this.deleteManyCount(
      {
        type: SubTypeEnum.standard,
        expiredTime: { $lte: validBefore },
        currentSubLevel: buildEqOrInFilter(uniqueLevels)
      },
      txOpts
    );
  }
}
