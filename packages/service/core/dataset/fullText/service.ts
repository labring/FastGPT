import { getErrText } from '@fastgpt/global/common/error/utils';
import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { FullTextMigrationFailedRepoToken } from '@fastgpt/dal/db/repos/fullTextMigrationFailed/repo';
import type {
  FullTextMigrationFailedDomainDTO,
  FullTextMigrationFailedRepository
} from '@fastgpt/dal/db/repos/fullTextMigrationFailed/repo.type';
import { FullTextMigrationLogRepoToken } from '@fastgpt/dal/db/repos/fullTextMigrationLog/repo';
import type {
  CreateFullTextMigrationLogWriteInput,
  FullTextMigrationEngine,
  FullTextMigrationLogDomainDTO,
  FullTextMigrationLogRepository,
  UpdateFullTextMigrationLogExpectedInput,
  UpdateFullTextMigrationLogWriteInput
} from '@fastgpt/dal/db/repos/fullTextMigrationLog/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

export type FullTextMigrationServiceDeps = {
  logRepo?: FullTextMigrationLogRepository;
  failedRepo?: FullTextMigrationFailedRepository;
  now?: () => Date;
};

/** 全文索引迁移日志与失败记录领域服务（构造函数注入双仓储 Token 与时钟）。 */
export class FullTextMigrationService {
  private readonly logRepo: FullTextMigrationLogRepository;
  private readonly failedRepo: FullTextMigrationFailedRepository;
  private readonly now: () => Date;

  constructor(deps: FullTextMigrationServiceDeps = {}) {
    this.logRepo = deps.logRepo ?? injectRepo(FullTextMigrationLogRepoToken);
    this.failedRepo = deps.failedRepo ?? injectRepo(FullTextMigrationFailedRepoToken);
    this.now = deps.now ?? (() => new Date());
  }

  /** 按迁移 ID 查询迁移日志。 */
  async findLogByMigrationId({
    migrationId,
    tx,
    useReadReplica
  }: {
    migrationId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<FullTextMigrationLogDomainDTO | null> {
    return this.logRepo.findByMigrationId({ migrationId, tx, useReadReplica });
  }

  /** 查询指定引擎当前处于 `running` 状态的迁移日志。 */
  async findRunningLog({
    newEngine,
    tx,
    useReadReplica
  }: {
    newEngine: FullTextMigrationEngine;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<FullTextMigrationLogDomainDTO | null> {
    return this.logRepo.findRunningByEngine({ newEngine, tx, useReadReplica });
  }

  /** 创建迁移日志记录（缺省时间使用注入时钟）。 */
  async createLog({
    data,
    tx
  }: {
    data: CreateFullTextMigrationLogWriteInput;
    tx?: DbSession;
  }): Promise<FullTextMigrationLogDomainDTO> {
    const current = this.now();
    return this.logRepo.create({
      data: {
        ...data,
        updatedAt: data.updatedAt ?? current,
        createdAt: data.createdAt ?? current
      },
      tx
    });
  }

  /** 按迁移 ID 更新迁移状态与进度（缺省 `updatedAt` 使用注入时钟，支持可选 CAS `expected` 条件）。 */
  async updateLog({
    migrationId,
    data,
    expected,
    tx
  }: {
    migrationId: string;
    data: UpdateFullTextMigrationLogWriteInput;
    expected?: UpdateFullTextMigrationLogExpectedInput;
    tx?: DbSession;
  }): Promise<boolean> {
    return this.logRepo.updateByMigrationId({
      migrationId,
      data: {
        ...data,
        updatedAt: data.updatedAt ?? this.now()
      },
      ...(expected !== undefined ? { expected } : {}),
      tx
    });
  }

  /** 查询指定迁移任务遗留的失败记录列表。 */
  async listFailedRows({
    migrationId,
    tx,
    useReadReplica
  }: {
    migrationId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<FullTextMigrationFailedDomainDTO[]> {
    return this.failedRepo.listByMigrationId({ migrationId, tx, useReadReplica });
  }

  /** 按 `(migrationId, dataId)` 批量幂等记录失败行（始终交由仓储校验 `tx` 边界）。 */
  async recordFailedRows({
    migrationId,
    dataIds,
    error,
    tx
  }: {
    migrationId: string;
    dataIds: readonly string[];
    error: unknown;
    tx?: DbSession;
  }): Promise<void> {
    const errText = getErrText(error);
    const createdAt = this.now();
    await this.failedRepo.upsertMany({
      items: dataIds.map((dataId) => ({
        migrationId,
        dataId,
        error: errText,
        createdAt
      })),
      tx
    });
  }

  /**
   * 唯一部分索引 `{ newEngine: 1, status: 'running' }` 并发冲突转明确业务错误，
   * 屏蔽底层 DAL 错误类型细节。
   */
  private async throwConcurrentRunningError({
    error,
    newEngine,
    tx
  }: {
    error: unknown;
    newEngine: FullTextMigrationEngine;
    tx?: DbSession;
  }): Promise<never> {
    if (isDbUniqueConflictError(error)) {
      const running = await this.findRunningLog({ newEngine, tx });
      if (running) {
        throw new Error(
          `Migration already running (${running.migrationId}). Resume it with resumeMigrationId=${running.migrationId}; if the previous run was interrupted (server restart), resume takes over from the last batch.`
        );
      }
      throw new Error('Migration already running or just completed; please retry.');
    }
    throw error;
  }

  /**
   * 启动全新迁移任务：先检同引擎 running 日志，再创建 running 日志并以唯一部分索引兜底并发窗口。
   */
  async startRun({
    migrationId,
    newEngine,
    totalCount,
    tx
  }: {
    migrationId: string;
    newEngine: FullTextMigrationEngine;
    totalCount: number;
    tx?: DbSession;
  }): Promise<FullTextMigrationLogDomainDTO> {
    const running = await this.findRunningLog({ newEngine, tx });
    if (running) {
      throw new Error(
        `Migration already running (${running.migrationId}). Resume it with resumeMigrationId=${running.migrationId}; if the previous run was interrupted (server restart), resume takes over from the last batch.`
      );
    }

    try {
      return await this.createLog({
        data: {
          migrationId,
          newEngine,
          status: 'running',
          cursor: '',
          totalCount,
          processedCount: 0,
          skippedCount: 0,
          failedCount: 0
        },
        tx
      });
    } catch (error) {
      return this.throwConcurrentRunningError({ error, newEngine, tx });
    }
  }

  /**
   * 校验并接管断点续跑日志：
   * - 历史 `running` 日志若 `updatedAt` 缺失（旧库 `null` 归约为 `undefined`）或超过 `staleMs` 视为僵死可接管；
   * - `dryRun: true` 时仅执行只读校验，不修改日志状态；
   * - 正式续跑时切回 `running` 并传 `error: null` 清理旧错误信息，并发冲突转明确业务提示。
   */
  async resumeRun({
    migrationId,
    newEngine,
    staleMs,
    dryRun = false,
    tx
  }: {
    migrationId: string;
    newEngine: FullTextMigrationEngine;
    staleMs: number;
    dryRun?: boolean;
    tx?: DbSession;
  }): Promise<{
    log: FullTextMigrationLogDomainDTO;
    staleRunning: boolean;
  }> {
    const log = await this.findLogByMigrationId({ migrationId, tx });
    if (!log) {
      throw new Error(`Migration log not found: ${migrationId}`);
    }
    if (log.status === 'done') {
      throw new Error(`Migration ${migrationId} already done`);
    }

    // 缺失 updatedAt 的旧 running 日志同样视为僵死可接管，防止被唯一部分索引永久死锁。
    const lastUpdatedAt = log.updatedAt;
    const staleRunning =
      log.status === 'running' &&
      (lastUpdatedAt === undefined || this.now().getTime() - lastUpdatedAt.getTime() > staleMs);
    if (log.status === 'running' && !staleRunning) {
      throw new Error(
        `Migration ${migrationId} is still running. Interrupt the original request (curl Ctrl+C) to cancel it first.`
      );
    }
    if (log.newEngine !== newEngine) {
      throw new Error(`Migration log engine mismatch: expected ${newEngine}`);
    }

    if (!dryRun) {
      // 原子 CAS 接管：要求旧状态与旧 updatedAt 同时匹配且推进新时间戳，防止双并发续跑重复接管同一条日志。
      const now = this.now();
      const claimUpdatedAt =
        lastUpdatedAt !== undefined && now.getTime() <= lastUpdatedAt.getTime()
          ? new Date(lastUpdatedAt.getTime() + 1)
          : now;
      let claimed: boolean;
      try {
        claimed = await this.updateLog({
          migrationId,
          data: { status: 'running', error: null, updatedAt: claimUpdatedAt },
          expected: {
            status: log.status,
            updatedAt: lastUpdatedAt ?? null
          },
          tx
        });
      } catch (error) {
        return this.throwConcurrentRunningError({ error, newEngine, tx });
      }
      if (!claimed) {
        throw new Error(
          `Migration ${migrationId} is still running or was already claimed by another request.`
        );
      }
    }

    return { log, staleRunning };
  }

  /** 按 `dataIds` 批量清理迁移失败记录。 */
  async clearFailedRows({
    migrationId,
    dataIds,
    tx
  }: {
    migrationId: string;
    dataIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    return this.failedRepo.deleteByDataIds({ migrationId, dataIds, tx });
  }
}

export const fullTextMigrationService = new FullTextMigrationService();
