import type { FilterQuery } from 'mongoose';
import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { DbConfigurationError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  SystemMigrationClaimedLeaseReadSchema,
  SystemMigrationStateReadSchema,
  SystemMigrationStateStatusOnlyReadSchema,
  type ActiveSystemMigrationRunInput,
  type ClaimSystemMigrationLeaseInput,
  type IsSystemMigrationSucceededInput,
  type MarkSystemMigrationFailedInput,
  type MarkSystemMigrationSucceededInput,
  type RenewSystemMigrationLeaseInput,
  type SaveSystemMigrationCheckpointInput,
  type SaveSystemMigrationStageProgressInput,
  type SystemMigrationClaimedLeaseDTO,
  type SystemMigrationStateDTO,
  type SystemMigrationStateEnsureEntry,
  type SystemMigrationStateRepository,
  type TouchSystemMigrationRunInput
} from '../repo.type';
import { systemMigrationStateMongoCollection, type SystemMigrationStateMongoDoc } from './schema';

const EPOCH = new Date(0);

const SYSTEM_MIGRATION_STATE_PROJECTION = {
  _id: 1,
  status: 1,
  runId: 1,
  heartbeatAt: 1,
  leaseExpireAt: 1,
  checkpoint: 1,
  progress: 1,
  result: 1,
  lastError: 1,
  startedAt: 1,
  lastStartedAt: 1,
  completedAt: 1,
  createdAt: 1,
  updatedAt: 1
} as const;

/** `claimLease` 写后仅投影执行器实际消费与本次写入的字段，隔离无关历史坏字段。 */
const SYSTEM_MIGRATION_CLAIMED_LEASE_PROJECTION = {
  _id: 1,
  status: 1,
  runId: 1,
  heartbeatAt: 1,
  leaseExpireAt: 1,
  lastStartedAt: 1,
  checkpoint: 1,
  'progress.key': 1,
  'progress.status': 1
} as const;

/** 只允许仍处于 running、runId 匹配且 lease 未过期的执行者修改运行状态。 */
const buildActiveRunFilter = ({
  migrationId,
  runId
}: {
  migrationId: string;
  runId: string;
}): FilterQuery<SystemMigrationStateMongoDoc> => ({
  _id: migrationId,
  status: SystemMigrationStatusEnum.running,
  runId,
  $expr: {
    $gt: ['$leaseExpireAt', '$$NOW']
  }
});

/** 系统升级任务状态 MongoDB 仓储实现。 */
export class MongoSystemMigrationStateRepository
  extends MongoRepositoryBase<SystemMigrationStateMongoDoc, typeof SystemMigrationStateReadSchema>
  implements SystemMigrationStateRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: systemMigrationStateMongoCollection,
      readSchema: SystemMigrationStateReadSchema,
      runtime
    });
  }

  override getServerTime(): Promise<Date> {
    return super.getServerTime();
  }

  async ensureStates({
    entries,
    tx
  }: {
    entries: readonly SystemMigrationStateEnsureEntry[];
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    if (entries.length === 0) return;

    const now = new Date();
    await this.bulkUpsertChunked({
      operations: entries.map(({ id: migrationId, manual }) => ({
        filter: { _id: migrationId },
        update: {
          $setOnInsert: {
            _id: migrationId,
            status: manual ? SystemMigrationStatusEnum.waiting : SystemMigrationStatusEnum.pending,
            createdAt: now,
            updatedAt: now
          }
        }
      })),
      uniqueKeyFields: ['_id'],
      txOpts
    });
  }

  async findByIds({
    migrationIds,
    tx
  }: {
    migrationIds: readonly string[];
    tx?: DbSession;
  }): Promise<SystemMigrationStateDTO[]> {
    // 调度与依赖检查必须读取主库（事务内由 readOpts 自动透传 session）。
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const targetIds = dedupeNonEmptyStrings(migrationIds);
    if (targetIds.length === 0) return [];

    const docs = await this.model
      .find({ _id: { $in: targetIds } }, SYSTEM_MIGRATION_STATE_PROJECTION, readOpts)
      .lean();
    // 调度与依赖检查属于控制面权威读取，遇到损坏状态文档必须 Fail-Fast 暴露而非静默跳过
    return docs.map((doc) => this.parseRow(doc));
  }

  async isSucceeded({
    migrationId,
    readConsistency = 'default',
    tx,
    useReadReplica
  }: IsSystemMigrationSucceededInput): Promise<boolean> {
    const readOpts = this.readOpts({
      tx,
      useReadReplica,
      forcePrimary: useReadReplica !== true
    });
    const findOptions = {
      ...readOpts,
      // 事务内不允许下发单条命令 readConcern，由事务自身 snapshot/majority 保证。
      ...(readConsistency === 'majority' && !this.isInActiveTransaction(readOpts)
        ? { readConcern: { level: 'majority' } as const }
        : {})
    };
    const doc = await this.model
      .findOne({ _id: migrationId }, { _id: 0, status: 1 }, findOptions)
      .lean();
    if (!doc) return false;

    const parsed = this.parseRow(doc, SystemMigrationStateStatusOnlyReadSchema);
    return parsed.status === SystemMigrationStatusEnum.succeeded;
  }

  async claimLease({
    migrationId,
    runId,
    leaseDurationMs,
    allowFailed = false,
    allowSucceeded = false,
    allowWaiting = false,
    tx
  }: ClaimSystemMigrationLeaseInput): Promise<SystemMigrationClaimedLeaseDTO | null> {
    const txOpts = this.txOpts(tx);
    const expiredStatuses = allowFailed
      ? [SystemMigrationStatusEnum.running, SystemMigrationStatusEnum.failed]
      : [SystemMigrationStatusEnum.running];

    const doc = await this.model
      .findOneAndUpdate(
        {
          _id: migrationId,
          $or: [
            { status: SystemMigrationStatusEnum.pending },
            {
              status: { $in: expiredStatuses },
              $expr: {
                $lte: [{ $ifNull: ['$leaseExpireAt', EPOCH] }, '$$NOW']
              }
            },
            // 只放行显式允许的状态；running 分支仍要求 lease 过期，避免抢走活跃 runId。
            ...(allowSucceeded ? [{ status: SystemMigrationStatusEnum.succeeded }] : []),
            ...(allowWaiting ? [{ status: SystemMigrationStatusEnum.waiting }] : [])
          ]
        },
        [
          {
            $set: {
              status: SystemMigrationStatusEnum.running,
              runId: { $literal: runId },
              startedAt: { $ifNull: ['$startedAt', '$$NOW'] },
              lastStartedAt: '$$NOW',
              heartbeatAt: '$$NOW',
              // 新一轮执行开始后，旧成功结果不再代表本轮状态。
              result: '$$REMOVE',
              leaseExpireAt: {
                // 使用 $add 兼容 MongoDB 4.4，并完全基于服务端时钟计算租约过期时间。
                $add: ['$$NOW', leaseDurationMs]
              },
              updatedAt: '$$NOW'
            }
          }
        ],
        {
          ...txOpts,
          projection: SYSTEM_MIGRATION_CLAIMED_LEASE_PROJECTION,
          returnDocument: 'after'
        }
      )
      .lean();

    // 写后仅解析执行器所需的窄视图，避免无关历史脏字段在租约落库后抛错导致悬挂租约。
    return this.parseNullable(doc, SystemMigrationClaimedLeaseReadSchema);
  }

  async renewLease({
    migrationId,
    runId,
    leaseDurationMs,
    allowFailed = false,
    tx
  }: RenewSystemMigrationLeaseInput): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const result = await this.model.updateOne(
      {
        ...buildActiveRunFilter({ migrationId, runId }),
        ...(allowFailed
          ? {
              status: {
                $in: [SystemMigrationStatusEnum.running, SystemMigrationStatusEnum.failed]
              }
            }
          : {})
      },
      [
        {
          $set: {
            heartbeatAt: '$$NOW',
            leaseExpireAt: {
              $add: ['$$NOW', leaseDurationMs]
            },
            updatedAt: '$$NOW'
          }
        }
      ],
      txOpts
    );
    return result.matchedCount === 1;
  }

  async isLeaseActive({ migrationId, runId, tx }: ActiveSystemMigrationRunInput): Promise<boolean> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const doc = await this.model
      .findOne(buildActiveRunFilter({ migrationId, runId }), { _id: 1 }, readOpts)
      .lean();
    return doc !== null;
  }

  async saveCheckpoint({
    migrationId,
    runId,
    checkpoint,
    tx
  }: SaveSystemMigrationCheckpointInput): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const result = await this.model.updateOne(
      buildActiveRunFilter({ migrationId, runId }),
      {
        $set: {
          checkpoint,
          updatedAt: new Date()
        }
      },
      txOpts
    );
    return result.matchedCount === 1;
  }

  async touchActiveRun({
    migrationId,
    runId,
    now = new Date(),
    tx
  }: TouchSystemMigrationRunInput): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const result = await this.model.updateOne(
      buildActiveRunFilter({ migrationId, runId }),
      {
        $set: { updatedAt: now }
      },
      txOpts
    );
    return result.matchedCount === 1;
  }

  async saveStageProgress({
    migrationId,
    runId,
    progress,
    tx
  }: SaveSystemMigrationStageProgressInput): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const updatedAt = new Date();
    const activeFilter = buildActiveRunFilter({ migrationId, runId });
    const storedProgress = {
      ...progress,
      updatedAt
    };

    const updateExistingResult = await this.model.updateOne(
      {
        ...activeFilter,
        'progress.key': progress.key
      },
      {
        $set: {
          'progress.$': storedProgress,
          updatedAt
        }
      },
      txOpts
    );
    // 相同毫秒重复上报相同值也属于成功；是否仍持有 lease 由 matchedCount 判断。
    if (updateExistingResult.matchedCount === 1) return true;

    const appendResult = await this.model.updateOne(
      {
        ...activeFilter,
        $or: [
          { progress: { $exists: false } },
          { progress: { $type: 'array' }, 'progress.key': { $ne: progress.key } }
        ]
      },
      {
        $push: { progress: storedProgress },
        $set: { updatedAt }
      },
      txOpts
    );
    if (appendResult.matchedCount === 1) return true;

    // 兜底历史或损坏数据中 `progress: null` 导致 `$push` 报错的文档，初始化为单元素数组。
    const initNullResult = await this.model.updateOne(
      {
        ...activeFilter,
        progress: { $type: 'null' }
      },
      {
        $set: {
          progress: [storedProgress],
          updatedAt
        }
      },
      txOpts
    );
    return initNullResult.matchedCount === 1;
  }

  async markSucceeded({
    migrationId,
    runId,
    result: migrationResult,
    tx
  }: MarkSystemMigrationSucceededInput): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const completedAt = new Date();
    const hasResult = migrationResult !== undefined;
    const updateResult = await this.model.updateOne(
      buildActiveRunFilter({ migrationId, runId }),
      {
        $set: {
          status: SystemMigrationStatusEnum.succeeded,
          ...(hasResult ? { result: migrationResult } : {}),
          completedAt,
          updatedAt: completedAt
        },
        $unset: {
          leaseExpireAt: '',
          runId: '',
          lastError: '',
          ...(hasResult ? {} : { result: '' })
        }
      },
      txOpts
    );
    return updateResult.modifiedCount === 1;
  }

  async markFailed({
    migrationId,
    runId,
    stageKey,
    lastError,
    failedStageKeys = [],
    now = new Date(),
    tx
  }: MarkSystemMigrationFailedInput): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    // 需分别更新任务终态与各阶段错误，必须在活跃事务内执行以避免部分提交
    if (!this.isInActiveTransaction(txOpts)) {
      throw new DbConfigurationError(
        'SystemMigrationStateRepository.markFailed requires an active transaction'
      );
    }
    const statusResult = await this.model.updateOne(
      buildActiveRunFilter({ migrationId, runId }),
      {
        $set: {
          status: SystemMigrationStatusEnum.failed,
          lastError,
          updatedAt: now
        }
      },
      txOpts
    );
    if (statusResult.modifiedCount !== 1) return false;

    const failedStageKeySet = new Set(failedStageKeys);
    const failedFilter = {
      _id: migrationId,
      status: SystemMigrationStatusEnum.failed,
      runId
    };

    const updateExistingStage = async (targetKey: string, includeError: boolean) =>
      this.model.updateOne(
        {
          ...failedFilter,
          'progress.key': targetKey
        },
        {
          $set: {
            'progress.$[stage].status': SystemMigrationStatusEnum.failed,
            ...(includeError ? { 'progress.$[stage].error': lastError } : {}),
            'progress.$[stage].updatedAt': now
          }
        },
        {
          ...txOpts,
          arrayFilters: [{ 'stage.key': targetKey }]
        }
      );

    if (stageKey && !failedStageKeySet.has(stageKey)) {
      await updateExistingStage(stageKey, true);
    }

    for (const failedStageKey of failedStageKeySet) {
      const includeError = failedStageKey === stageKey;
      const stageUpdateResult = await updateExistingStage(failedStageKey, includeError);
      if (stageUpdateResult.matchedCount === 0) {
        const entry = {
          key: failedStageKey,
          status: SystemMigrationStatusEnum.failed,
          ...(includeError ? { error: lastError } : {}),
          updatedAt: now
        };
        const pushResult = await this.model.updateOne(
          {
            ...failedFilter,
            $or: [
              { progress: { $exists: false } },
              { progress: { $type: 'array' }, 'progress.key': { $ne: failedStageKey } }
            ]
          },
          {
            $push: { progress: entry }
          },
          txOpts
        );
        if (pushResult.matchedCount === 0) {
          await this.model.updateOne(
            {
              ...failedFilter,
              progress: { $type: 'null' }
            },
            {
              $set: { progress: [entry] }
            },
            txOpts
          );
        }
      }
    }

    return true;
  }

  async resetFailed({
    migrationId,
    tx
  }: {
    migrationId: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const result = await this.model.updateOne(
      {
        _id: migrationId,
        status: SystemMigrationStatusEnum.failed
      },
      {
        $set: {
          status: SystemMigrationStatusEnum.pending,
          updatedAt: new Date()
        },
        $unset: {
          runId: '',
          heartbeatAt: '',
          leaseExpireAt: ''
        }
      },
      txOpts
    );
    return result.modifiedCount === 1;
  }

  async enqueueManual({
    migrationId,
    tx
  }: {
    migrationId: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const result = await this.model.updateOne(
      { _id: migrationId, status: SystemMigrationStatusEnum.waiting },
      { $set: { status: SystemMigrationStatusEnum.pending }, $currentDate: { updatedAt: true } },
      txOpts
    );
    return result.modifiedCount === 1;
  }
}
