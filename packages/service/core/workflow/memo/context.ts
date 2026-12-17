import { z } from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import type { ChatStepMemoDomainDTO } from '@fastgpt/dal/db/repos/chatStepMemo/repo.type';
import {
  workflowRunGateStore,
  type WorkflowRunGateStore
} from '@fastgpt/dal/redis/workflow/runGate';
import { isSkipSaveChatId, type ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { encodeScopeSegment } from '@fastgpt/global/core/workflow/checkpoint/utils';
import type { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { getLogger, LogCategories } from '../../../common/logger';
import { canRecomputeOnInputDigestDrift } from './policy';
import { chatStepMemoService, type ChatStepMemoService } from './service';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

/** 节点备忘输出载荷结构（存入 `chat_step_memos.outputPayload` 或超 64KB 溢出至 S3）。 */
export const StepMemoPayloadSchema = z.object({
  data: z.record(z.string(), z.unknown()).optional(),
  error: z.record(z.string(), z.unknown()).optional(),
  skipHandleId: z.array(z.string()).optional(),
  answerText: z.string().optional(),
  reasoningText: z.string().optional(),
  assistantResponses: z.array(z.unknown()).optional(),
  toolResponse: z.unknown().optional(),
  customFeedbacks: z.array(z.string()).optional(),
  system_memories: z.record(z.string(), z.unknown()).optional(),
  nodeResponse: z.record(z.string(), z.unknown()).optional(),
  nodeSummary: z
    .object({
      llmInputTokens: z.number().optional(),
      llmOutputTokens: z.number().optional(),
      totalPoints: z.number().optional(),
      citeCollectionIds: z.array(z.string()).optional(),
      hasModerationBlock: z.boolean().optional(),
      hasToolResultModerated: z.boolean().optional()
    })
    .optional()
});
export type StepMemoPayload = z.infer<typeof StepMemoPayloadSchema>;

export type StepMemoLookupResult =
  | { status: 'miss' }
  | { status: 'hit'; memo: ChatStepMemoDomainDTO; payload: StepMemoPayload }
  | { status: 'drift_recompute'; memo: ChatStepMemoDomainDTO }
  | {
      status: 'drift_abort';
      memo: ChatStepMemoDomainDTO;
      reason: 'digest_mismatch' | 'payload_missing';
    };

type StepMemoRootState = {
  readonly runId: string;
  readonly epoch: number;
  readonly teamId: string;
  readonly sourceType: ChatSourceTypeEnum;
  readonly sourceId: string;
  readonly chatId?: string;
  readonly responseChatItemId?: string;
  readonly canPersistMemos: boolean;
  readonly trackRedisGate: boolean;
  readonly memoService: Pick<ChatStepMemoService, 'findByRunId' | 'saveMemo' | 'loadPayload'>;
  readonly gateStore: Pick<
    WorkflowRunGateStore,
    'enterNonIdempotentWrite' | 'leaveNonIdempotentWrite'
  >;
  readonly preloadedMemos: Map<string, ChatStepMemoDomainDTO>;
  readonly activationCounters: Map<string, number>;
  readonly alreadyPersistedResponseIds: Set<string>;
  preloaded: boolean;
};

/**
 * 工作流节点级备忘运行期上下文：
 * - 独立于 `checkpointContext.scopePath` 维护确定性嵌套作用域路径（循环与并行迭代均显式编码下标）；
 * - `epoch > 1` 启动前一次 `findByRunId` 预加载本轮全量备忘，并预加载已落盘的 `chat_item_responses` ID 集合防跨代重复树；
 * - 统一代理非幂等外部写/有状态循环节点的 `inFlightNonIdempotentWrite` Redis 闸门计数。
 */
export class WorkflowStepMemoContext {
  private readonly root: StepMemoRootState;
  readonly scopePath: string;

  constructor(
    params:
      | {
          root: StepMemoRootState;
          scopePath: string;
        }
      | {
          runId: string;
          epoch: number;
          teamId: string;
          sourceType: ChatSourceTypeEnum;
          sourceId: string;
          chatId?: string;
          responseChatItemId?: string;
          canPersistMemos?: boolean;
          trackRedisGate?: boolean;
          memoService?: Pick<ChatStepMemoService, 'findByRunId' | 'saveMemo' | 'loadPayload'>;
          gateStore?: Pick<
            WorkflowRunGateStore,
            'enterNonIdempotentWrite' | 'leaveNonIdempotentWrite'
          >;
          scopePath?: string;
        }
  ) {
    if ('root' in params) {
      this.root = params.root;
      this.scopePath = params.scopePath;
      return;
    }

    const canPersistMemos =
      params.canPersistMemos ??
      Boolean(params.chatId && !isSkipSaveChatId(params.chatId) && params.runId);
    this.root = {
      runId: params.runId,
      epoch: params.epoch,
      teamId: params.teamId,
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatId: params.chatId,
      responseChatItemId: params.responseChatItemId,
      canPersistMemos,
      trackRedisGate: params.trackRedisGate ?? true,
      memoService: params.memoService ?? chatStepMemoService,
      gateStore: params.gateStore ?? workflowRunGateStore,
      preloadedMemos: new Map(),
      activationCounters: new Map(),
      alreadyPersistedResponseIds: new Set(),
      preloaded: false
    };
    this.scopePath = params.scopePath ?? 'root';
  }

  get runId(): string {
    return this.root.runId;
  }

  get epoch(): number {
    return this.root.epoch;
  }

  get canPersistMemos(): boolean {
    return this.root.canPersistMemos;
  }

  /** `epoch > 1` 预加载出的历史已落盘 `chat_item_responses.data.id` 集合（用于跳过重复写库）。 */
  get alreadyPersistedResponseIds(): ReadonlySet<string> {
    return this.root.alreadyPersistedResponseIds;
  }

  /** 派生子作用域备忘上下文（共享同一根状态、激活计数器与预加载备忘表）。 */
  forkScope(segment: string): WorkflowStepMemoContext {
    return new WorkflowStepMemoContext({
      root: this.root,
      scopePath: `${this.scopePath}/${encodeScopeSegment(segment)}`
    });
  }

  /** 为当前作用域下的指定节点分配单调递增的局部激活序号（0-based，独立于并发兄弟分支调度顺序）。 */
  nextActivationIndex(nodeId: string): number {
    const counterKey = `${this.scopePath}::${nodeId}`;
    const current = this.root.activationCounters.get(counterKey) ?? 0;
    this.root.activationCounters.set(counterKey, current + 1);
    return current;
  }

  /**
   * 续跑代次（`epoch > 1`）启动前一次预加载本轮 `chat_step_memos` 与已落盘 `chat_item_responses` ID 集合。
   * 单次查询覆写全轮，避免节点执行期逐个回表。
   */
  async preload(): Promise<void> {
    if (this.root.preloaded) return;
    this.root.preloaded = true;
    if (this.root.epoch <= 1 || !this.root.canPersistMemos) return;

    const memos = await this.root.memoService.findByRunId({ runId: this.root.runId });
    for (const memo of memos) {
      this.root.preloadedMemos.set(memo.memoKey, memo);
    }

    if (this.root.chatId && this.root.responseChatItemId && !isSkipSaveChatId(this.root.chatId)) {
      try {
        const existingRows = await injectRepo(ChatItemResponseRepoToken).listByChatItemDataIds({
          sourceType: this.root.sourceType,
          sourceId: this.root.sourceId,
          chatId: this.root.chatId,
          chatItemDataIds: [this.root.responseChatItemId],
          mode: 'preview'
        });
        for (const row of existingRows) {
          if (row.data?.id) {
            this.root.alreadyPersistedResponseIds.add(row.data.id);
          }
        }
      } catch (error) {
        logger.warn('Failed to preload existing chat_item_responses IDs for epoch recovery', {
          runId: this.root.runId,
          epoch: this.root.epoch,
          chatId: this.root.chatId,
          error
        });
      }
    }
  }

  /** 按 `(memoKey, inputDigest)` 检索预加载备忘；若外部写节点入参漂移或溢出丢失返回 `drift_abort` 严格禁重放。 */
  async lookupMemo({
    memoKey,
    inputDigest,
    flowNodeType
  }: {
    memoKey: string;
    inputDigest: string;
    flowNodeType: FlowNodeTypeEnum;
  }): Promise<StepMemoLookupResult> {
    if (this.root.preloadedMemos.size === 0) {
      return { status: 'miss' };
    }
    const memo = this.root.preloadedMemos.get(memoKey);
    if (!memo) {
      return { status: 'miss' };
    }
    if (memo.inputDigest !== inputDigest) {
      return canRecomputeOnInputDigestDrift(flowNodeType)
        ? { status: 'drift_recompute', memo }
        : { status: 'drift_abort', memo, reason: 'digest_mismatch' };
    }

    const rawPayload = await this.root.memoService.loadPayload({ memo });
    if (!rawPayload) {
      return canRecomputeOnInputDigestDrift(flowNodeType)
        ? { status: 'miss' }
        : { status: 'drift_abort', memo, reason: 'payload_missing' };
    }

    const parsed = StepMemoPayloadSchema.safeParse(rawPayload);
    if (!parsed.success) {
      logger.warn('Preloaded step memo payload failed schema validation', {
        runId: this.root.runId,
        memoKey,
        error: parsed.error.message
      });
      return canRecomputeOnInputDigestDrift(flowNodeType)
        ? { status: 'miss' }
        : { status: 'drift_abort', memo, reason: 'payload_missing' };
    }
    return { status: 'hit', memo, payload: parsed.data };
  }

  /** 将节点完成态结果追加写入 `chat_step_memos`（超 64KB 自动溢出至 S3）。返回 true 表示已成功持久化。 */
  async saveMemo({
    memoKey,
    inputDigest,
    payload,
    nodeResponseId
  }: {
    memoKey: string;
    inputDigest: string;
    payload: StepMemoPayload;
    nodeResponseId?: string;
  }): Promise<boolean> {
    if (!this.root.canPersistMemos || !this.root.chatId) {
      return false;
    }
    try {
      const saved = await this.root.memoService.saveMemo({
        teamId: this.root.teamId,
        sourceType: this.root.sourceType,
        sourceId: this.root.sourceId,
        chatId: this.root.chatId,
        runId: this.root.runId,
        epoch: this.root.epoch,
        memoKey,
        inputDigest,
        payload,
        ...(nodeResponseId ? { nodeResponseId } : {})
      });
      this.root.preloadedMemos.set(memoKey, saved);
      return true;
    } catch (error) {
      logger.warn('Failed to persist workflow step memo', {
        runId: this.root.runId,
        epoch: this.root.epoch,
        memoKey,
        error
      });
      return false;
    }
  }

  /** 进入非幂等外部写或有状态沙箱循环节点前递增 Redis 闸门计数。 */
  async enterNonIdempotentWrite(): Promise<void> {
    if (!this.root.trackRedisGate) return;
    await this.root.gateStore
      .enterNonIdempotentWrite({
        runId: this.root.runId,
        epoch: this.root.epoch
      })
      .catch((error) => {
        logger.warn('Failed to mark inFlightNonIdempotentWrite gate on workflow run', {
          runId: this.root.runId,
          epoch: this.root.epoch,
          error
        });
      });
  }

  /** 非幂等外部写或有状态循环节点成功并完成备忘落盘后递减 Redis 闸门计数。 */
  async leaveNonIdempotentWrite(): Promise<void> {
    if (!this.root.trackRedisGate) return;
    await this.root.gateStore
      .leaveNonIdempotentWrite({
        runId: this.root.runId,
        epoch: this.root.epoch
      })
      .catch((error) => {
        logger.warn('Failed to clear inFlightNonIdempotentWrite gate on workflow run', {
          runId: this.root.runId,
          epoch: this.root.epoch,
          error
        });
      });
  }
}
