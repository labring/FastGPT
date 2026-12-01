import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { LLMRequestRecordRepoToken } from '@fastgpt/dal/db/repos/llmRequestRecord/repo';
import type {
  CreateLLMRequestRecordWriteInput,
  LLMRequestRecordDTO,
  LLMRequestRecordRepository
} from '@fastgpt/dal/db/repos/llmRequestRecord/repo.type';
import type { DbLogger, DbSession } from '@fastgpt/dal/db/types';
import { getLogger, LogCategories } from '../../../common/logger';

export type LLMRequestRecordLogger = Pick<DbLogger, 'error'>;

export type LLMRequestRecordServiceDeps = {
  llmRequestRecordRepo?: LLMRequestRecordRepository;
  logger?: LLMRequestRecordLogger;
};

/** LLM 请求追踪记录领域服务，通过构造函数注入仓储与结构化日志依赖。 */
export class LLMRequestRecordService {
  private readonly llmRequestRecordRepo: LLMRequestRecordRepository;
  private readonly logger: LLMRequestRecordLogger;

  constructor(deps: LLMRequestRecordServiceDeps = {}) {
    this.llmRequestRecordRepo = deps.llmRequestRecordRepo ?? injectRepo(LLMRequestRecordRepoToken);
    this.logger = deps.logger ?? getLogger(LogCategories.MODULE.AI);
  }

  /**
   * 静默保存 LLM 请求追踪记录（不阻塞业务主流程）。
   *
   * 捕获入参校验与常规持久化异常并记录结构化日志；
   * 若捕获 `DbTransactionOutcomeUnknownError` 则按规范向上传播，绝不吞掉提交结果未知异常。
   */
  async saveRecord({
    data,
    tx
  }: {
    data: CreateLLMRequestRecordWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    try {
      await this.llmRequestRecordRepo.create({ data, tx });
    } catch (error) {
      this.logger.error('Failed to save LLM request record', {
        requestId: data.requestId,
        error
      });
      if (isDbTransactionOutcomeUnknownError(error)) {
        throw error;
      }
    }
  }

  /** 按团队与 `requestId` 查询单条 LLM 请求追踪记录。 */
  async getRecord({
    requestId,
    teamId,
    tx,
    useReadReplica
  }: {
    requestId: string;
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<LLMRequestRecordDTO | null> {
    return this.llmRequestRecordRepo.findByTeamAndRequestId({
      teamId,
      requestId,
      tx,
      useReadReplica
    });
  }

  /** 按团队与 `requestIds` 批量查询 LLM 请求追踪记录。 */
  async getRecords({
    requestIds,
    teamId,
    tx,
    useReadReplica
  }: {
    requestIds: readonly string[];
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<LLMRequestRecordDTO[]> {
    return this.llmRequestRecordRepo.findByTeamAndRequestIds({
      teamId,
      requestIds,
      tx,
      useReadReplica
    });
  }
}

export const llmRequestRecordService = new LLMRequestRecordService();
