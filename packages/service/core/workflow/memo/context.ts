import { z } from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import type { ChatStepMemoDomainDTO } from '@fastgpt/dal/db/repos/chatStepMemo/repo.type';
import {
  workflowRunGateStore,
  type WorkflowRunGateStore
} from '@fastgpt/dal/redis/workflow/runGate';
import { isSkipSaveChatId, type ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { AIChatItemValueSchema, ChatHistoryItemResSchema } from '@fastgpt/global/core/chat/type';
import { encodeScopeSegment } from '@fastgpt/global/core/workflow/checkpoint/utils';
import type { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { getLogger, LogCategories } from '../../../common/logger';
import {
  buildRunNodeResponseIdPrefix,
  canRecomputeOnInputDigestDrift,
  type NodeMemoPolicyTarget
} from './policy';
import { chatStepMemoService, type ChatStepMemoService } from './service';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

const StepMemoUsageItemSchema = z.object({
  totalPoints: z.number(),
  moduleName: z.string(),
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  cacheReadTokens: z.number().optional(),
  cacheCreationTokens: z.number().optional(),
  modelId: z.string().optional(),
  pages: z.number().optional(),
  // 备忘内记录的用量必须携带非空确定性 dedupeKey，禁止损坏载荷以无键明细回放绕过唯一索引去重。
  dedupeKey: z.string().trim().min(1)
});

/** 节点备忘输出载荷结构（存入 `chat_step_memos.outputPayload` 或超 64KB 溢出至 S3）。 */
export const StepMemoPayloadSchema = z.object({
  data: z.record(z.string(), z.unknown()).optional(),
  error: z.record(z.string(), z.unknown()).optional(),
  skipHandleId: z.array(z.string()).optional(),
  answerText: z.string().optional(),
  reasoningText: z.string().optional(),
  assistantResponses: z.array(AIChatItemValueSchema).optional(),
  toolResponse: z.unknown().optional(),
  customFeedbacks: z.array(z.string()).optional(),
  system_memories: z.record(z.string(), z.unknown()).optional(),
  nodeResponse: ChatHistoryItemResSchema.optional(),
  nodeSummary: z
    .object({
      llmInputTokens: z.number().optional(),
      llmOutputTokens: z.number().optional(),
      totalPoints: z.number().optional(),
      citeCollectionIds: z.array(z.string()).optional(),
      hasModerationBlock: z.boolean().optional(),
      hasToolResultModerated: z.boolean().optional()
    })
    .optional(),
  /**
   * 节点执行产生的计费明细（含首代确定性 `dedupeKey`）：
   * 备忘命中时回放至 `chatNodeUsages` 与根 `usageSink`，由 `usage_items` 唯一索引确保已落账根项零重扣、
   * 容器子队列崩溃前未刷盘项准确补账，且 `dispatchRes.flowUsages` 保持完整供外链/API Key 额度统计。
   */
  usages: z.array(StepMemoUsageItemSchema).optional()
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

  /** `epoch > 1` 预加载出的归属当前 `runId` 的已落盘 `chat_item_responses.data.id` 集合（用于跳过重复写库）。 */
  get alreadyPersistedResponseIds(): ReadonlySet<string> {
    return this.root.alreadyPersistedResponseIds;
  }

  /** 当只读/B1 节点因 `inputDigest` 漂移需重新计算时，允许其最新节点详情落库更新。 */
  unmarkPersistedResponseId(responseId: string): void {
    this.root.alreadyPersistedResponseIds.delete(responseId);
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
        const currentRunPrefix = buildRunNodeResponseIdPrefix(this.root.runId);
        const existingRows = await injectRepo(ChatItemResponseRepoToken).listByChatItemDataIds({
          sourceType: this.root.sourceType,
          sourceId: this.root.sourceId,
          chatId: this.root.chatId,
          chatItemDataIds: [this.root.responseChatItemId],
          mode: 'preview'
        });
        // 仅收录归属当前 runId 确定性派生的详情 ID（严格排除交互 submit 跨轮复用的 priorPaused.nodeResponseId 及其迭代包装行）。
        for (const row of existingRows) {
          if (row.data?.id && row.data.id.startsWith(currentRunPrefix)) {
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
    flowNodeType,
    pluginId
  }: {
    memoKey: string;
    inputDigest: string;
    flowNodeType: FlowNodeTypeEnum;
    pluginId?: string;
  }): Promise<StepMemoLookupResult> {
    if (this.root.preloadedMemos.size === 0) {
      return { status: 'miss' };
    }
    const memo = this.root.preloadedMemos.get(memoKey);
    if (!memo) {
      return { status: 'miss' };
    }
    const policyTarget: NodeMemoPolicyTarget = { flowNodeType, pluginId };
    if (memo.inputDigest !== inputDigest) {
      return canRecomputeOnInputDigestDrift(policyTarget)
        ? { status: 'drift_recompute', memo }
        : { status: 'drift_abort', memo, reason: 'digest_mismatch' };
    }

    const rawPayload = await this.root.memoService.loadPayload({ memo });
    if (!rawPayload) {
      return canRecomputeOnInputDigestDrift(policyTarget)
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
      return canRecomputeOnInputDigestDrift(policyTarget)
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

  /**
   * 进入非幂等外部写或有状态沙箱循环节点前递增 Redis 闸门计数（严格 Fail-Closed）：
   * 主 Redis 异常、闸门缺失、已封口或代次失配（返回 `< 1`）时直接抛错，严禁在无红线保护下启动外部副作用。
   */
  async enterNonIdempotentWrite(): Promise<void> {
    if (!this.root.trackRedisGate) return;
    const nextCount = await this.root.gateStore.enterNonIdempotentWrite({
      runId: this.root.runId,
      epoch: this.root.epoch
    });
    if (!Number.isFinite(nextCount) || nextCount < 1) {
      throw new Error(
        `Failed to arm inFlightNonIdempotentWrite gate (runId=${this.root.runId}, epoch=${this.root.epoch}, count=${nextCount})`
      );
    }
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
