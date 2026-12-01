import { injectRepo } from '@fastgpt/dal/db/container';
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
   * 静默记录应用使用时间（upsert）。
   *
   * 捕获入参校验与持久化异常并通过结构化日志告警，绝不阻断对话主链路。
   */
  async recordUsage({
    appId,
    tmbId,
    teamId,
    tx
  }: {
    appId: string;
    tmbId: string;
    teamId: string;
    tx?: DbSession;
  }): Promise<void> {
    try {
      await this.appRecordRepo.upsertUsage({
        data: {
          appId,
          tmbId,
          teamId,
          lastUsedTime: this.now()
        },
        tx
      });
    } catch (error) {
      this.logger.error('Failed to record app usage', { appId, tmbId, teamId, error });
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
}

export const appRecordService = new AppRecordService();
