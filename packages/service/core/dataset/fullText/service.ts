import { getErrText } from '@fastgpt/global/common/error/utils';
import { injectRepo } from '@fastgpt/dal/db/container';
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

  /** 按迁移 ID 更新迁移状态与进度（缺省 `updatedAt` 使用注入时钟）。 */
  async updateLog({
    migrationId,
    data,
    tx
  }: {
    migrationId: string;
    data: UpdateFullTextMigrationLogWriteInput;
    tx?: DbSession;
  }): Promise<boolean> {
    return this.logRepo.updateByMigrationId({
      migrationId,
      data: {
        ...data,
        updatedAt: data.updatedAt ?? this.now()
      },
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
