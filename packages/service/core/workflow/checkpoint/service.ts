import { injectRepo } from '@fastgpt/dal/db/container';
import { WorkflowCheckpointRepoToken } from '@fastgpt/dal/db/repos/workflowCheckpoint/repo';
import type {
  WorkflowCheckpointChatScope,
  WorkflowCheckpointDomainDTO,
  WorkflowCheckpointRepository
} from '@fastgpt/dal/db/repos/workflowCheckpoint/repo.type';
import type { DbReadOptions, DbWriteOptions } from '@fastgpt/dal/db/types';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  PendingInterruptEntry,
  ScopeCheckpoint
} from '@fastgpt/global/core/workflow/checkpoint/type';
import type {
  InteractiveAction,
  InteractiveContinuationMode
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { sortPendingInterrupts } from './context';

export const DEFAULT_WORKFLOW_CHECKPOINT_ACTIVE_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_WORKFLOW_CHECKPOINT_CONSUMED_TTL_SECONDS = 24 * 60 * 60;
export const WORKFLOW_INTERRUPT_EXPIRED_ERROR =
  'Interactive prompt has expired or already been submitted';

const parsePositiveTtlSeconds = (raw: string | undefined, fallbackSeconds: number): number => {
  if (!raw) return fallbackSeconds;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallbackSeconds;
};

export type WorkflowCheckpointServiceDeps = {
  checkpointRepo?: WorkflowCheckpointRepository;
  activeTtlMs?: number;
  consumedTtlMs?: number;
  now?: () => Date;
};

export type ResolveActiveCheckpointResult =
  | { kind: 'none' }
  | {
      kind: 'cancelled';
      cancelledCheckpoint?: WorkflowCheckpointDomainDTO;
    }
  | {
      kind: 'resume';
      checkpoint: WorkflowCheckpointDomainDTO;
      answeringInterrupt: PendingInterruptEntry;
    };

/**
 * 工作流交互断点控制面服务：
 * - 统一管理 active（默认 7 天）与 query 模式 consumed（默认 24 小时）两态生命周期；
 * - 显式传入过期/不匹配 interruptId 时明确抛出 UserError，防止静默降级为普通聊天；
 * - submit 模式完成、Stop 或软删承载 AI 消息时立即物理删除断点，保持 DB 零运行态残留。
 */
export class WorkflowCheckpointService {
  private readonly checkpointRepo: WorkflowCheckpointRepository;
  private readonly activeTtlMs: number;
  private readonly consumedTtlMs: number;
  private readonly now: () => Date;

  constructor(deps: WorkflowCheckpointServiceDeps = {}) {
    this.checkpointRepo = deps.checkpointRepo ?? injectRepo(WorkflowCheckpointRepoToken);
    this.activeTtlMs =
      deps.activeTtlMs ??
      parsePositiveTtlSeconds(
        process.env.WORKFLOW_CHECKPOINT_ACTIVE_TTL_SECONDS,
        DEFAULT_WORKFLOW_CHECKPOINT_ACTIVE_TTL_SECONDS
      ) * 1000;
    this.consumedTtlMs =
      deps.consumedTtlMs ??
      parsePositiveTtlSeconds(
        process.env.WORKFLOW_CHECKPOINT_CONSUMED_TTL_SECONDS,
        DEFAULT_WORKFLOW_CHECKPOINT_CONSUMED_TTL_SECONDS
      ) * 1000;
    this.now = deps.now ?? (() => new Date());
  }

  /** 按会话 O(1) 查询当前未过期的唯一 active 断点。 */
  async findActiveByChat(
    params: WorkflowCheckpointChatScope &
      DbReadOptions & {
        teamId?: string;
      }
  ): Promise<WorkflowCheckpointDomainDTO | null> {
    return this.checkpointRepo.findActiveByChat({
      ...params,
      now: this.now()
    });
  }

  /** 轻量查询会话当前未过期 active 断点的队首 interruptId（不搬运 scopes 执行态）。 */
  async findActiveHeadInterruptIdByChat(
    params: WorkflowCheckpointChatScope &
      DbReadOptions & {
        teamId?: string;
      }
  ): Promise<string | null> {
    return this.checkpointRepo.findActiveHeadInterruptIdByChat({
      ...params,
      now: this.now()
    });
  }

  /**
   * 持 Redis generationLease 后解析本次请求的权威断点：
   * - interruptAction === 'cancel'：删除匹配的 active 断点并通知上层按普通新轮次执行；
   * - 显式传入 interruptId 但已过期/已提交/不匹配：立即抛出明确 UserError；
   * - 省略 interruptId（外部 OpenAI API 兼容）：自动命中当前会话唯一 active 断点队首。
   */
  async resolveActiveForResume({
    sourceType,
    sourceId,
    chatId,
    teamId,
    interruptId,
    interruptAction,
    tx
  }: WorkflowCheckpointChatScope &
    DbWriteOptions & {
      teamId?: string;
      interruptId?: string;
      interruptAction?: InteractiveAction;
    }): Promise<ResolveActiveCheckpointResult> {
    const active = await this.findActiveByChat({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tx
    });
    const normalizedInterruptId = interruptId?.trim() || undefined;

    if (interruptAction === 'cancel') {
      if (!active) {
        return { kind: 'cancelled' };
      }
      if (
        normalizedInterruptId &&
        !active.pendingInterrupts.some((entry) => entry.interruptId === normalizedInterruptId)
      ) {
        // 旧页面取消过期卡时会话已有另一张活跃卡：拒绝并终止请求，保留当前卡且不创建新消息轮次。
        throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
      }
      await this.checkpointRepo.deleteById({ id: active._id, tx });
      return {
        kind: 'cancelled',
        cancelledCheckpoint: active
      };
    }

    if (!active || active.pendingInterrupts.length === 0) {
      if (normalizedInterruptId) {
        throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
      }
      return { kind: 'none' };
    }

    const answeringInterrupt = normalizedInterruptId
      ? active.pendingInterrupts.find((entry) => entry.interruptId === normalizedInterruptId)
      : active.pendingInterrupts[0];

    if (!answeringInterrupt) {
      throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
    }

    return {
      kind: 'resume',
      checkpoint: active,
      answeringInterrupt
    };
  }

  /** 落盘或原位覆盖当前会话唯一 active 断点（刷新 aiChatItemDataId 与 7d expiresAt）。 */
  async saveSuspendedCheckpoint({
    teamId,
    sourceType,
    sourceId,
    chatId,
    aiChatItemDataId,
    usageId,
    scopes,
    pendingInterrupts,
    tx
  }: WorkflowCheckpointChatScope &
    DbWriteOptions & {
      teamId: string;
      aiChatItemDataId: string;
      usageId?: string;
      scopes: Record<string, ScopeCheckpoint>;
      pendingInterrupts: PendingInterruptEntry[];
    }): Promise<WorkflowCheckpointDomainDTO> {
    const now = this.now();
    const expiresAt = new Date(now.getTime() + this.activeTtlMs);
    const sortedInterrupts = sortPendingInterrupts(pendingInterrupts);

    return this.checkpointRepo.upsertActive({
      data: {
        teamId,
        sourceType,
        sourceId,
        chatId,
        aiChatItemDataId,
        ...(usageId ? { usageId } : {}),
        scopes,
        pendingInterrupts: sortedInterrupts,
        expiresAt
      },
      now,
      tx
    });
  }

  /**
   * 本轮续跑正常结束时收口断点：
   * - submit 模式：立即物理删除，DB 零残留；
   * - query 模式（agentAsk / workflowBuilderPreview）：转 consumed 并保留 24h，支持软删回复后重开。
   */
  async completeCheckpoint({
    checkpoint,
    continuationMode,
    answeredByDataId,
    tx
  }: DbWriteOptions & {
    checkpoint: Pick<WorkflowCheckpointDomainDTO, '_id' | 'pendingInterrupts'>;
    continuationMode?: InteractiveContinuationMode;
    answeredByDataId?: string;
  }): Promise<void> {
    const resolvedMode =
      continuationMode ?? checkpoint.pendingInterrupts[0]?.continuationMode ?? 'submit';

    if (resolvedMode === 'query' && answeredByDataId) {
      const now = this.now();
      const expiresAt = new Date(now.getTime() + this.consumedTtlMs);
      await this.checkpointRepo.markConsumed({
        id: checkpoint._id,
        answeredByDataId,
        expiresAt,
        now,
        tx
      });
      return;
    }

    await this.checkpointRepo.deleteById({ id: checkpoint._id, tx });
  }

  /** 物理删除单条断点（submit 完成或显式取消）。 */
  async deleteById({ id, tx }: DbWriteOptions & { id: string }): Promise<number> {
    return this.checkpointRepo.deleteById({ id, tx });
  }

  /** 物理删除单个会话下的全部断点（用户 Stop 或清空会话）。 */
  async deleteByChat(params: WorkflowCheckpointChatScope & DbWriteOptions): Promise<number> {
    return this.checkpointRepo.deleteByChat(params);
  }

  /** 软删步骤 2：按承载 AI 消息 dataId 删除关联断点。 */
  async deleteByAiChatItemDataIds(
    params: WorkflowCheckpointChatScope &
      DbWriteOptions & {
        aiChatItemDataIds: readonly string[];
      }
  ): Promise<number> {
    return this.checkpointRepo.deleteByAiChatItemDataIds(params);
  }

  /**
   * 软删步骤 3（必须在删除 aiChatItemDataId 关联的新活断点之后执行）：
   * 反查由被删轮次回答且未过期的最新 consumed 断点，经调用方校验原提问仍可见且无更晚 AI 后重开为 active。
   */
  async reopenConsumedOnSoftDelete({
    sourceType,
    sourceId,
    chatId,
    deletedDataIds,
    canReopen,
    tx
  }: WorkflowCheckpointChatScope &
    DbWriteOptions & {
      deletedDataIds: readonly string[];
      canReopen?: (checkpoint: WorkflowCheckpointDomainDTO) => Promise<boolean> | boolean;
    }): Promise<WorkflowCheckpointDomainDTO | null> {
    const now = this.now();
    const candidate = await this.checkpointRepo.findLatestConsumedByAnsweredDataIds({
      sourceType,
      sourceId,
      chatId,
      answeredByDataIds: deletedDataIds,
      now,
      tx
    });
    if (!candidate) {
      return null;
    }

    if (canReopen && !(await canReopen(candidate))) {
      return null;
    }

    const expiresAt = new Date(now.getTime() + this.activeTtlMs);
    const reopened = await this.checkpointRepo.reopenConsumed({
      id: candidate._id,
      expiresAt,
      now,
      tx
    });
    return reopened ? candidate : null;
  }

  /** 按会话列表批量删除断点。 */
  async deleteByChats(
    params: DbWriteOptions & {
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
      chatIds: readonly string[];
    }
  ): Promise<number> {
    return this.checkpointRepo.deleteByChats(params);
  }

  /** 整源删除指定 App / Skill 的全部断点。 */
  async deleteBySource(
    params: DbWriteOptions & {
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
    }
  ): Promise<number> {
    return this.checkpointRepo.deleteBySource(params);
  }
}

export const workflowCheckpointService = new WorkflowCheckpointService();
