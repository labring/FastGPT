import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ModerationRecordRepoToken } from '@fastgpt/dal/db/repos/moderationRecord/repo';
import type {
  CreateModerationRecordWriteInput,
  FindModerationRecordsPageFilter,
  ModerationRecordDomainDTO,
  ModerationRecordRepository
} from '@fastgpt/dal/db/repos/moderationRecord/repo.type';
import type { DbLogger, DbSession } from '@fastgpt/dal/db/types';
import { getLogger, LogCategories } from '../../../../common/logger';

export type ModerationRecordLogger = Pick<DbLogger, 'error'>;

export type ModerationRecordServiceDeps = {
  moderationRecordRepo?: ModerationRecordRepository;
  now?: () => Date;
  logger?: ModerationRecordLogger;
};

export type FindModerationRecordsServiceParams = FindModerationRecordsPageFilter & {
  offset?: number;
  limit?: number;
  tx?: DbSession;
  useReadReplica?: boolean;
};

/** 内容审查审计记录领域服务，通过构造函数注入仓储与时钟/日志依赖。 */
export class ModerationRecordService {
  private readonly moderationRecordRepo: ModerationRecordRepository;
  private readonly now: () => Date;
  private readonly logger: ModerationRecordLogger;

  constructor(deps: ModerationRecordServiceDeps = {}) {
    this.moderationRecordRepo = deps.moderationRecordRepo ?? injectRepo(ModerationRecordRepoToken);
    this.now = deps.now ?? (() => new Date());
    this.logger = deps.logger ?? getLogger(LogCategories.MODULE.PLUGIN);
  }

  /** 插入单条内容审查审计记录（默认使用当前时钟作为 `createTime`）。 */
  async createRecord({
    data,
    tx
  }: {
    data: CreateModerationRecordWriteInput;
    tx?: DbSession;
  }): Promise<ModerationRecordDomainDTO> {
    return this.moderationRecordRepo.create({
      data: {
        ...data,
        createTime: data.createTime ?? this.now()
      },
      tx
    });
  }

  /**
   * 异步静默记录审查事件。
   *
   * - 非事务场景下捕获普通持久化异常并通过结构化日志告警，不阻塞业务主链路；
   * - 若命中 `DbTransactionOutcomeUnknownError` 或调用方传入了活跃事务 `tx`（写失败可能导致服务端事务中止），
   *   记录日志后必须向上抛出，绝不吞掉提交结果未知异常或破坏外层事务一致性。
   */
  async recordEventSilently({
    data,
    tx
  }: {
    data: CreateModerationRecordWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    try {
      await this.createRecord({ data, tx });
    } catch (error) {
      this.logger.error('Failed to asynchronously persist moderation record', {
        error,
        stage: data.stage,
        targetField: data.targetField,
        pluginId: data.pluginId
      });
      if (isDbTransactionOutcomeUnknownError(error) || tx !== undefined) {
        throw error;
      }
    }
  }

  /** 分页查询内容审查记录（支持多维过滤与时间倒序）。 */
  async findRecords({
    teamId,
    appId,
    stage,
    verdict,
    actionTaken,
    startTime,
    endTime,
    offset,
    limit,
    tx,
    useReadReplica
  }: FindModerationRecordsServiceParams = {}): Promise<{
    total: number;
    list: ModerationRecordDomainDTO[];
  }> {
    return this.moderationRecordRepo.findPage({
      filter: {
        teamId,
        appId,
        stage,
        verdict,
        actionTaken,
        startTime,
        endTime
      },
      offset,
      limit,
      tx,
      useReadReplica
    });
  }
}

export const moderationRecordService = new ModerationRecordService();
