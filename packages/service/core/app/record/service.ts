import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { AppRecordRepoToken } from '@fastgpt/dal/db/repos/appRecord/repo';
import type {
  AppRecordRepository,
  RecentAppRecordDTO
} from '@fastgpt/dal/db/repos/appRecord/repo.type';
import type { DbLogger, DbSession } from '@fastgpt/dal/db/types';
import { getLogger, LogCategories } from '../../../common/logger';

export type AppRecordLogger = Pick<DbLogger, 'error'>;

export type AppRecordServiceDeps = {
  appRecordRepo?: AppRecordRepository;
  now?: () => Date;
  logger?: AppRecordLogger;
};

/** 应用使用记录领域服务，通过构造函数注入仓储与时钟/日志依赖。 */
export class AppRecordService {
  private readonly appRecordRepo: AppRecordRepository;
  private readonly now: () => Date;
  private readonly logger: AppRecordLogger;

  constructor(deps: AppRecordServiceDeps = {}) {
    this.appRecordRepo = deps.appRecordRepo ?? injectRepo(AppRecordRepoToken);
    this.now = deps.now ?? (() => new Date());
    this.logger = deps.logger ?? getLogger(LogCategories.MODULE.APP.LOGS);
  }

  /**
   * 静默记录应用使用时间（纯非事务 upsert）。
   *
   * 捕获入参校验与常规持久化异常并记录结构化日志，不阻断对话主链路；
   * 若捕获 `DbTransactionOutcomeUnknownError` 则按规范必须向上传播，严禁吞掉提交结果未知异常。
   */
  async recordUsage({
    appId,
    tmbId,
    teamId
  }: {
    appId: string;
    tmbId: string;
    teamId: string;
  }): Promise<void> {
    try {
      await this.appRecordRepo.upsertUsage({
        data: {
          appId,
          tmbId,
          teamId,
          lastUsedTime: this.now()
        }
      });
    } catch (error) {
      this.logger.error('Failed to record app usage', { appId, tmbId, teamId, error });
      if (isDbTransactionOutcomeUnknownError(error)) {
        throw error;
      }
    }
  }

  /** 查询成员最近使用的应用列表（按 `lastUsedTime` 倒序）。 */
  async findRecentByMember({
    tmbId,
    limit,
    tx,
    useReadReplica
  }: {
    tmbId: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<RecentAppRecordDTO[]> {
    return this.appRecordRepo.findRecentByMember({ tmbId, limit, tx, useReadReplica });
  }

  /** 删除指定成员对指定应用的使用记录。 */
  async deleteByMemberAndApp({
    tmbId,
    appId,
    tx
  }: {
    tmbId: string;
    appId: string;
    tx?: DbSession;
  }): Promise<number> {
    return this.appRecordRepo.deleteByMemberAndApp({ tmbId, appId, tx });
  }

  /** 按团队与多个应用 ID 批量删除应用使用记录。 */
  async deleteByTeamAndAppIds({
    teamId,
    appIds,
    tx
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    return this.appRecordRepo.deleteByTeamAndAppIds({ teamId, appIds, tx });
  }

  /** 统计指定团队与多个应用 ID 命中的应用使用记录数（用于同步删前限额校验）。 */
  async countByTeamAndAppIds({
    teamId,
    appIds,
    tx
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    return this.appRecordRepo.countByTeamAndAppIds({ teamId, appIds, tx });
  }
}

export const appRecordService = new AppRecordService();
