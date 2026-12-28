import type { FilterQuery, Types } from 'mongoose';
import { DbRecordCorruptedError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { MAX_MONGO_INSERT_CHUNK_SIZE } from '../../../mongo/query';
import { clampQueryLimit } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateTeamMemberLeaveTaskWriteSchema,
  TeamMemberLeaveTaskFallbackWriteSchema,
  TeamMemberLeaveTaskPendingRefReadSchema,
  TeamMemberLeaveTaskReadSchema,
  TeamMemberLeaveTaskTmbIdReadSchema,
  type AdvanceTeamMemberLeaveTaskProgressInput,
  type ClaimTeamMemberLeaveTaskResult,
  type CreateTeamMemberLeaveTaskWriteInput,
  type TeamMemberLeaveTaskDTO,
  type TeamMemberLeaveTaskPendingRefDTO,
  type TeamMemberLeaveTaskRepository
} from '../repo.type';
import { teamMemberLeaveTaskMongoCollection, type TeamMemberLeaveTaskMongoDoc } from './schema';

const EPOCH = new Date(0);
const DEFAULT_PENDING_BATCH_SIZE = 200;
const MAX_PENDING_BATCH_SIZE = 1000;

const TEAM_MEMBER_LEAVE_TASK_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  targetTmbId: 1,
  effectiveTargetTmbId: 1,
  fallbackAt: 1,
  fallbackReason: 1,
  runId: 1,
  leaseUntil: 1,
  collectionOwnerCursor: 1,
  collectionOwnersCompletedAt: 1,
  skippedSyncDatasetIds: 1,
  collectionAclCursor: 1,
  collectionAclsScannedAt: 1,
  collectionsCompletedAt: 1,
  channelCleanupCompletedAt: 1,
  isolatedAt: 1,
  isolationError: 1,
  createTime: 1,
  updateTime: 1
} as const;

const PENDING_TASK_PROJECTION = {
  _id: 1,
  teamId: 1,
  createTime: 1
} as const;

const assertPositiveLeaseMs = (leaseMs: number): number => {
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
    throw new RangeError(`leaseMs must be a positive integer, got ${String(leaseMs)}`);
  }
  return leaseMs;
};

const assertNonEmptyRunId = (runId: string): string => {
  if (typeof runId !== 'string' || runId.trim().length === 0) {
    throw new RangeError('runId must be a non-empty string');
  }
  return runId;
};

/** 成员离职异步交接临时任务 MongoDB 仓储实现。 */
export class MongoTeamMemberLeaveTaskRepository
  extends MongoRepositoryBase<TeamMemberLeaveTaskMongoDoc, typeof TeamMemberLeaveTaskReadSchema>
  implements TeamMemberLeaveTaskRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: teamMemberLeaveTaskMongoCollection,
      readSchema: TeamMemberLeaveTaskReadSchema,
      runtime
    });
  }

  override getServerTime(): Promise<Date> {
    return super.getServerTime();
  }

  async create({
    data,
    tx
  }: {
    data: CreateTeamMemberLeaveTaskWriteInput;
  } & DbWriteOptions): Promise<TeamMemberLeaveTaskDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateTeamMemberLeaveTaskWriteSchema.parse(data);
    const now = new Date();
    const createTime = parsed.createTime ?? now;
    const updateTime = parsed.updateTime ?? createTime;

    return this.createOne({
      doc: {
        ...(parsed._id !== undefined ? { _id: this.oid(parsed._id) } : {}),
        teamId: this.oid(parsed.teamId),
        tmbId: this.oid(parsed.tmbId),
        targetTmbId: this.oid(parsed.targetTmbId),
        effectiveTargetTmbId: this.oid(parsed.effectiveTargetTmbId ?? parsed.targetTmbId),
        fallbackAt: null,
        fallbackReason: null,
        runId: null,
        leaseUntil: null,
        collectionOwnerCursor: null,
        collectionOwnersCompletedAt: null,
        skippedSyncDatasetIds: [],
        collectionAclCursor: null,
        collectionAclsScannedAt: null,
        collectionsCompletedAt: null,
        channelCleanupCompletedAt: null,
        isolatedAt: null,
        isolationError: null,
        createTime,
        updateTime
      },
      txOpts
    });
  }

  async findById({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & Pick<
    DbReadOptions,
    'tx'
  >): Promise<TeamMemberLeaveTaskDTO | null> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, teamId: teamOid }, TEAM_MEMBER_LEAVE_TASK_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc);
  }

  async claimExecution({
    id,
    teamId,
    runId,
    leaseMs
  }: {
    id: string;
    teamId: string;
    runId: string;
    leaseMs: number;
  }): Promise<ClaimTeamMemberLeaveTaskResult> {
    const txOpts = this.txOpts();
    const safeRunId = assertNonEmptyRunId(runId);
    const safeLeaseMs = assertPositiveLeaseMs(leaseMs);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return { status: 'not_found' };
    }

    const claimedDoc = await this.model
      .findOneAndUpdate(
        {
          _id: idOid,
          teamId: teamOid,
          isolatedAt: null,
          $or: [
            { leaseUntil: null },
            {
              $expr: {
                $lte: [{ $ifNull: ['$leaseUntil', EPOCH] }, '$$NOW']
              }
            }
          ]
        },
        [
          {
            $set: {
              runId: { $literal: safeRunId },
              leaseUntil: { $add: ['$$NOW', safeLeaseMs] },
              updateTime: '$$NOW'
            }
          }
        ],
        {
          ...txOpts,
          projection: TEAM_MEMBER_LEAVE_TASK_PROJECTION,
          returnDocument: 'after'
        }
      )
      .lean();

    if (claimedDoc !== null) {
      try {
        return {
          status: 'claimed',
          task: this.parseRow(claimedDoc)
        };
      } catch (error) {
        if (error instanceof DbRecordCorruptedError) {
          return {
            status: 'corrupted',
            taskId: idOid.toHexString(),
            runId: safeRunId,
            errorMessage: error.message
          };
        }
        throw error;
      }
    }

    const exists = await this.model
      .findOne(
        { _id: idOid, teamId: teamOid },
        { _id: 1, isolatedAt: 1 },
        this.readOpts({ forcePrimary: true })
      )
      .lean();
    if (exists === null) {
      return { status: 'not_found' };
    }
    if (exists.isolatedAt !== null && exists.isolatedAt !== undefined) {
      return { status: 'isolated', taskId: idOid.toHexString() };
    }
    return { status: 'busy' };
  }

  async advanceProgress(params: AdvanceTeamMemberLeaveTaskProgressInput): Promise<boolean> {
    const txOpts = this.txOpts(params.tx);
    const safeRunId = assertNonEmptyRunId(params.runId);
    const safeLeaseMs = assertPositiveLeaseMs(params.leaseMs);
    const idOid = this.tryOid(params.id);
    const teamOid = this.tryOid(params.teamId);
    if (idOid === null || teamOid === null) {
      return false;
    }

    const filter: FilterQuery<TeamMemberLeaveTaskMongoDoc> = {
      _id: idOid,
      teamId: teamOid,
      runId: safeRunId,
      isolatedAt: null,
      $expr: {
        $gt: ['$leaseUntil', '$$NOW']
      }
    };

    // Mongoose 8 不会自动强转聚合管道更新中的字段类型，所有 ObjectId 显式转换，外部字符串包 $literal。
    const setFields: Record<string, unknown> = {
      leaseUntil: { $add: ['$$NOW', safeLeaseMs] },
      updateTime: '$$NOW'
    };

    const applyFallback = (fallback?: { effectiveTargetTmbId: string; reason: string }) => {
      if (!fallback) return;
      const parsedFallback = TeamMemberLeaveTaskFallbackWriteSchema.parse(fallback);
      setFields.effectiveTargetTmbId = this.oid(parsedFallback.effectiveTargetTmbId);
      setFields.fallbackAt = { $ifNull: ['$fallbackAt', '$$NOW'] };
      setFields.fallbackReason = {
        $ifNull: ['$fallbackReason', { $literal: parsedFallback.reason }]
      };
    };

    switch (params.stage) {
      case 'collectionOwners': {
        const expectedOwnerCursorOid =
          params.expectedOwnerCursor !== null ? this.tryOid(params.expectedOwnerCursor) : null;
        if (params.expectedOwnerCursor !== null && expectedOwnerCursorOid === null) {
          return false;
        }
        filter.collectionOwnersCompletedAt = null;
        filter.collectionOwnerCursor = expectedOwnerCursorOid;

        const addSkippedOids =
          params.addSkippedSyncDatasetIds && params.addSkippedSyncDatasetIds.length > 0
            ? this.validUniqueOids(params.addSkippedSyncDatasetIds)
            : [];
        if (addSkippedOids.length > 0) {
          setFields.skippedSyncDatasetIds = {
            $setUnion: [{ $ifNull: ['$skippedSyncDatasetIds', []] }, addSkippedOids]
          };
        }
        if (params.markOwnersCompleted) {
          setFields.collectionOwnersCompletedAt = {
            $ifNull: ['$collectionOwnersCompletedAt', '$$NOW']
          };
        } else {
          const nextOwnerCursorOid = this.tryOid(params.collectionOwnerCursor);
          if (nextOwnerCursorOid === null) return false;
          setFields.collectionOwnerCursor = nextOwnerCursorOid;
        }
        applyFallback(params.fallback);
        break;
      }

      case 'collectionAcls': {
        const expectedAclCursorOid =
          params.expectedAclCursor !== null ? this.tryOid(params.expectedAclCursor) : null;
        if (params.expectedAclCursor !== null && expectedAclCursorOid === null) {
          return false;
        }
        filter.collectionOwnersCompletedAt = { $ne: null };
        filter.collectionAclsScannedAt = null;
        filter.collectionsCompletedAt = null;
        filter.collectionAclCursor = expectedAclCursorOid;

        if (params.markCollectionsCompleted) {
          // 强约束：仅当 skippedSyncDatasetIds 为空时才允许从 ACL 末页直接完结集合交接，否则必须进入有界托管复核阶段。
          filter.$expr = {
            $and: [
              { $gt: ['$leaseUntil', '$$NOW'] },
              { $eq: [{ $size: { $ifNull: ['$skippedSyncDatasetIds', []] } }, 0] }
            ]
          };
          setFields.collectionAclsScannedAt = {
            $ifNull: ['$collectionAclsScannedAt', '$$NOW']
          };
          setFields.collectionsCompletedAt = {
            $ifNull: ['$collectionsCompletedAt', '$$NOW']
          };
        } else {
          const addSkippedOids =
            params.addSkippedSyncDatasetIds && params.addSkippedSyncDatasetIds.length > 0
              ? this.validUniqueOids(params.addSkippedSyncDatasetIds)
              : [];
          if (addSkippedOids.length > 0) {
            setFields.skippedSyncDatasetIds = {
              $setUnion: [{ $ifNull: ['$skippedSyncDatasetIds', []] }, addSkippedOids]
            };
          }
          if (params.markAclsScanned) {
            setFields.collectionAclsScannedAt = {
              $ifNull: ['$collectionAclsScannedAt', '$$NOW']
            };
          } else {
            const nextAclCursorOid = this.tryOid(params.collectionAclCursor);
            if (nextAclCursorOid === null) return false;
            setFields.collectionAclCursor = nextAclCursorOid;
          }
        }
        applyFallback(params.fallback);
        break;
      }

      case 'verifySkippedSync': {
        filter.collectionOwnersCompletedAt = { $ne: null };
        filter.collectionAclsScannedAt = { $ne: null };
        filter.collectionsCompletedAt = null;

        const removeOids =
          params.removeSkippedSyncDatasetIds && params.removeSkippedSyncDatasetIds.length > 0
            ? this.validUniqueOids(params.removeSkippedSyncDatasetIds)
            : [];

        if (params.action === 'reopenHandover') {
          if (removeOids.length === 0) {
            return false;
          }
          setFields.skippedSyncDatasetIds = {
            $setDifference: [{ $ifNull: ['$skippedSyncDatasetIds', []] }, removeOids]
          };
          setFields.collectionOwnerCursor = null;
          setFields.collectionOwnersCompletedAt = null;
          setFields.collectionAclCursor = null;
          setFields.collectionAclsScannedAt = null;
        } else if (params.action === 'popVerifiedBatch') {
          if (removeOids.length === 0) {
            return false;
          }
          setFields.skippedSyncDatasetIds = {
            $setDifference: [{ $ifNull: ['$skippedSyncDatasetIds', []] }, removeOids]
          };
        } else {
          setFields.skippedSyncDatasetIds =
            removeOids.length > 0
              ? {
                  $setDifference: [{ $ifNull: ['$skippedSyncDatasetIds', []] }, removeOids]
                }
              : [];
          setFields.collectionsCompletedAt = {
            $ifNull: ['$collectionsCompletedAt', '$$NOW']
          };
        }
        break;
      }

      case 'channelCleanup': {
        filter.collectionsCompletedAt = { $ne: null };
        setFields.channelCleanupCompletedAt = {
          $ifNull: ['$channelCleanupCompletedAt', '$$NOW']
        };
        break;
      }

      case 'abandonTeamDeleted': {
        setFields.collectionOwnersCompletedAt = {
          $ifNull: ['$collectionOwnersCompletedAt', '$$NOW']
        };
        setFields.collectionAclsScannedAt = {
          $ifNull: ['$collectionAclsScannedAt', '$$NOW']
        };
        setFields.collectionsCompletedAt = {
          $ifNull: ['$collectionsCompletedAt', '$$NOW']
        };
        setFields.channelCleanupCompletedAt = {
          $ifNull: ['$channelCleanupCompletedAt', '$$NOW']
        };
        break;
      }
    }

    const res = await this.model.updateOne(filter, [{ $set: setFields }], txOpts);
    return (res.matchedCount ?? 0) === 1;
  }

  async isolateTask({
    id,
    teamId,
    runId,
    reason,
    tx
  }: {
    id: string;
    teamId: string;
    runId?: string;
    reason: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    const trimmedReason = reason.trim();
    if (idOid === null || teamOid === null || trimmedReason.length === 0) {
      return false;
    }

    const filter: FilterQuery<TeamMemberLeaveTaskMongoDoc> = {
      _id: idOid,
      teamId: teamOid,
      ...(runId !== undefined ? { runId: assertNonEmptyRunId(runId) } : {})
    };
    const res = await this.model.updateOne(
      filter,
      [
        {
          $set: {
            isolatedAt: { $ifNull: ['$isolatedAt', '$$NOW'] },
            isolationError: { $literal: trimmedReason.slice(0, 1000) },
            runId: null,
            leaseUntil: null,
            updateTime: '$$NOW'
          }
        }
      ],
      txOpts
    );
    return (res.matchedCount ?? 0) === 1;
  }

  async reopenPendingCollectionsForTeam({
    teamId,
    tx
  }: { teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    const res = await this.model.updateMany(
      {
        teamId: teamOid,
        collectionsCompletedAt: null,
        isolatedAt: null
      },
      [
        {
          $unset: [
            'collectionOwnerCursor',
            'collectionOwnersCompletedAt',
            'collectionAclCursor',
            'collectionAclsScannedAt',
            'skippedSyncDatasetIds'
          ]
        },
        {
          $set: {
            updateTime: '$$NOW'
          }
        }
      ],
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async deleteCompletedByRun({
    id,
    teamId,
    runId,
    tx
  }: {
    id: string;
    teamId: string;
    runId: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const safeRunId = assertNonEmptyRunId(runId);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return false;
    }

    const deletedCount = await this.deleteOneCount(
      {
        _id: idOid,
        teamId: teamOid,
        runId: safeRunId,
        $expr: {
          $gt: ['$leaseUntil', '$$NOW']
        },
        collectionsCompletedAt: { $ne: null },
        channelCleanupCompletedAt: { $ne: null }
      },
      txOpts
    );
    return deletedCount === 1;
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }

  async existsByTeamAndTmb({
    teamId,
    tmbId,
    tx
  }: {
    teamId: string;
    tmbId: string;
  } & Pick<DbReadOptions, 'tx'>): Promise<boolean> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne({ teamId: teamOid, tmbId: tmbOid }, { _id: 1 }, readOpts)
      .lean();
    return doc !== null;
  }

  async existsPendingCollectionTarget({
    teamId,
    targetTmbId,
    tx
  }: {
    teamId: string;
    targetTmbId: string;
  } & Pick<DbReadOptions, 'tx'>): Promise<boolean> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    const targetOid = this.tryOid(targetTmbId);
    if (teamOid === null || targetOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne(
        {
          teamId: teamOid,
          effectiveTargetTmbId: targetOid,
          collectionsCompletedAt: null
        },
        { _id: 1 },
        readOpts
      )
      .lean();
    return doc !== null;
  }

  async listActiveTmbIdsByTeamAndIds({
    teamId,
    tmbIds,
    tx
  }: {
    teamId: string;
    tmbIds: readonly string[];
  } & Pick<DbReadOptions, 'tx'>): Promise<string[]> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    const tmbOids = this.validUniqueOids(tmbIds);
    if (teamOid === null || tmbOids.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: tmbOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: { _id: 0, tmbId: 1 },
      readSchema: TeamMemberLeaveTaskTmbIdReadSchema,
      readOpts,
      buildFilter: (tmbIdFilter) => ({
        teamId: teamOid,
        tmbId: tmbIdFilter
      })
    });
    return Array.from(new Set(rows.map((row) => row.tmbId)));
  }

  async *iteratePendingTasks({
    beforeCreateTime,
    batchSize = DEFAULT_PENDING_BATCH_SIZE
  }: {
    beforeCreateTime: Date;
    batchSize?: number;
  }): AsyncGenerator<TeamMemberLeaveTaskPendingRefDTO> {
    const readOpts = this.readOpts({ forcePrimary: true });
    if (!(beforeCreateTime instanceof Date) || Number.isNaN(beforeCreateTime.getTime())) {
      throw new RangeError('beforeCreateTime must be a valid Date');
    }
    const safeBatchSize = clampQueryLimit(batchSize, {
      defaultLimit: DEFAULT_PENDING_BATCH_SIZE,
      maxLimit: MAX_PENDING_BATCH_SIZE
    });

    // BSON 排序中 null/missing < Date；显式覆盖 createTime 为 null 或缺失的历史文档，与 ReadSchema 兜底语义对齐。
    let cursor: { createTime: Date | null; id: Types.ObjectId } | undefined;

    while (true) {
      // 跳过已持久化隔离的任务（isolatedAt != null），同时覆盖缺失与 null 的历史文档。
      const filter: FilterQuery<TeamMemberLeaveTaskMongoDoc> =
        cursor === undefined
          ? {
              isolatedAt: null,
              $or: [{ createTime: null }, { createTime: { $lte: beforeCreateTime } }]
            }
          : cursor.createTime === null
            ? {
                isolatedAt: null,
                $or: [
                  {
                    createTime: null,
                    _id: { $gt: cursor.id }
                  },
                  {
                    createTime: { $lte: beforeCreateTime }
                  }
                ]
              }
            : {
                isolatedAt: null,
                $or: [
                  {
                    createTime: cursor.createTime,
                    _id: { $gt: cursor.id }
                  },
                  {
                    createTime: {
                      $gt: cursor.createTime,
                      $lte: beforeCreateTime
                    }
                  }
                ]
              };

      const rawDocs = await this.model
        .find(filter, PENDING_TASK_PROJECTION, {
          ...readOpts,
          sort: { createTime: 1, _id: 1 },
          limit: safeBatchSize
        })
        .lean();

      if (rawDocs.length === 0) {
        break;
      }

      for (const parsed of this.parseList(rawDocs, TeamMemberLeaveTaskPendingRefReadSchema)) {
        yield parsed;
      }

      if (rawDocs.length < safeBatchSize) {
        break;
      }

      // 游标基于本批末条原始文档推进；遇到非预期损坏游标时显式抛错告警而非静默截断后续补偿扫描。
      const tail = rawDocs[rawDocs.length - 1];
      if (!tail || !tail._id) {
        throw new DbRecordCorruptedError({
          table: this.collection.name,
          recordId: 'unknown',
          issues: [{ message: 'Tail document missing _id during iteratePendingTasks' }]
        });
      }
      const tailCreateTime = tail.createTime;
      if (
        tailCreateTime !== null &&
        tailCreateTime !== undefined &&
        !(tailCreateTime instanceof Date)
      ) {
        throw new DbRecordCorruptedError({
          table: this.collection.name,
          recordId: String(tail._id),
          issues: [{ message: 'Tail document has corrupted createTime during iteratePendingTasks' }]
        });
      }
      cursor = {
        createTime: tailCreateTime ?? null,
        id: tail._id
      };
    }
  }
}
