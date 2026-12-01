import { injectRepo } from '@fastgpt/dal/db/container';
import { ModelStatusProbeRecordRepoToken } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo';
import {
  DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT,
  MODEL_STATUS_PROBE_RECORD_TTL_MS,
  RequiredPersistedDateSchema,
  type CreateModelStatusProbeRecordWriteInput,
  type ModelStatusProbeRecordDomainDTO,
  type ModelStatusProbeRecordRepository
} from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

export type ModelStatusProbeRecordServiceDeps = {
  probeRecordRepo?: ModelStatusProbeRecordRepository;
  now?: () => Date;
};

/** 模型状态探测记录领域服务，封装 30 天内联 TTL 边界与分批清理并通过构造函数注入仓储。 */
export class ModelStatusProbeRecordService {
  private readonly probeRecordRepo: ModelStatusProbeRecordRepository;
  private readonly now: () => Date;

  constructor(deps: ModelStatusProbeRecordServiceDeps = {}) {
    this.probeRecordRepo = deps.probeRecordRepo ?? injectRepo(ModelStatusProbeRecordRepoToken);
    this.now = deps.now ?? (() => new Date());
  }

  /** 插入单条探测记录（`startedAt` 缺省时使用注入时钟；`requestEndedAt` 必须由调用方显式传入）。 */
  async createRecord({
    data,
    tx
  }: {
    data: CreateModelStatusProbeRecordWriteInput;
    tx?: DbSession;
  }): Promise<ModelStatusProbeRecordDomainDTO> {
    return this.probeRecordRepo.create({
      data: {
        ...data,
        startedAt: data.startedAt ?? this.now()
      },
      tx
    });
  }

  /**
   * 按模型 ID 列表查询最近探测历史，并将查询下界钳制在 `max(since, now - TTL)`，
   * 确保 TTL 后台清理尚未执行时也不会回流已过期记录。
   */
  async findRecentByModelIds({
    modelIds,
    since,
    tx,
    useReadReplica
  }: {
    modelIds: readonly string[];
    since: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ModelStatusProbeRecordDomainDTO[]> {
    const validSince = RequiredPersistedDateSchema.parse(since);
    if (modelIds.length === 0) {
      return [];
    }

    const ttlLowerBound = new Date(this.now().getTime() - MODEL_STATUS_PROBE_RECORD_TTL_MS);
    const effectiveSince =
      validSince.getTime() >= ttlLowerBound.getTime() ? validSince : ttlLowerBound;

    return this.probeRecordRepo.findByModelIdsSince({
      modelIds,
      since: effectiveSince,
      tx,
      useReadReplica
    });
  }

  /** 查询单个模型最近一条未过期（`requestEndedAt > now - TTL`）的探测记录。 */
  async findLatestByModelId({
    modelId,
    tx,
    useReadReplica
  }: {
    modelId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ModelStatusProbeRecordDomainDTO | null> {
    if (modelId.length === 0) {
      return null;
    }

    const minRequestEndedAt = new Date(this.now().getTime() - MODEL_STATUS_PROBE_RECORD_TTL_MS);
    return this.probeRecordRepo.findLatestByModelId({
      modelId,
      minRequestEndedAt,
      tx,
      useReadReplica
    });
  }

  /** 统计全部或指定模型 ID 的探测记录条数。 */
  async countByModelIds({
    modelIds,
    tx,
    useReadReplica
  }: {
    modelIds?: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  } = {}): Promise<number> {
    if (modelIds !== undefined && modelIds.length === 0) {
      return 0;
    }

    return this.probeRecordRepo.countByModelIds({
      modelIds,
      tx,
      useReadReplica
    });
  }

  /** 按模型 ID 列表批量删除探测记录（支持事务透传，用于模型删除/替换级联清理）。 */
  async deleteByModelIds({
    modelIds,
    tx
  }: {
    modelIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    if (modelIds.length === 0) {
      return 0;
    }

    return this.probeRecordRepo.deleteByModelIds({
      modelIds,
      tx
    });
  }

  /** 分批清理超过 30 天保留窗口的过期探测记录（省略 `before` 默认 `now - TTL`，省略 `limit` 默认 500）。 */
  async deleteExpiredBefore({
    before,
    limit = DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT,
    tx
  }: {
    before?: Date;
    limit?: number;
    tx?: DbSession;
  } = {}): Promise<number> {
    const cutoff =
      before !== undefined
        ? RequiredPersistedDateSchema.parse(before)
        : new Date(this.now().getTime() - MODEL_STATUS_PROBE_RECORD_TTL_MS);

    return this.probeRecordRepo.deleteExpiredBefore({
      before: cutoff,
      limit,
      tx
    });
  }
}

export const modelStatusProbeRecordService = new ModelStatusProbeRecordService();
