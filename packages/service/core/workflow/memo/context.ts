import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import {
  CHAT_STEP_MEMO_TTL_SECONDS,
  type ChatStepMemoDomainDTO,
  type ChatStepMemoRepository
} from '@fastgpt/dal/db/repos/chatStepMemo/repo.type';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { isSkipSaveChatId, type ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { AIChatItemValueSchema, type ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import {
  getChildrenResponses,
  selectEffectiveNodeResponseRows
} from '@fastgpt/global/core/chat/utils/mergeNode';
import { encodeScopeSegment } from '@fastgpt/global/core/workflow/checkpoint/utils';
import { isApiHttpError } from '../../../common/http/apiError';
import { getLogger, LogCategories } from '../../../common/logger';
import { composeNodeResponseDetail } from '../../chat/nodeResponseStorage';
import { hydrateNodeResponseRows } from '../../chat/offload';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

/**
 * 单条节点备忘安全落库上限（15 MiB，留出约 1 MiB 裕量低于 MongoDB 16 MiB BSON 文档上限）。
 * 超限时直接跳过持久化并记日志，绝不截断载荷破坏业务语义。
 */
export const MAX_CHAT_STEP_MEMO_BYTES = 15 * 1024 * 1024;
const CHAT_STEP_MEMO_DEFAULT_TTL_MS = CHAT_STEP_MEMO_TTL_SECONDS * 1000;

const isOversizedMemoWriteError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false;
  if ('code' in error && error.code === 10334) {
    return true;
  }
  const name = 'name' in error && typeof error.name === 'string' ? error.name : '';
  const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
  if (
    name === 'BSONError' ||
    name === 'BSONSerializeError' ||
    /BSONObjectTooLarge|Document exceeds maximum|exceeds.*16777216|size .* is larger than/i.test(
      message
    )
  ) {
    return true;
  }
  if ('cause' in error && error.cause !== undefined && error.cause !== error) {
    return isOversizedMemoWriteError(error.cause);
  }
  return false;
};

/** 节点备忘输出载荷结构（纯 DB 存储于 `chat_step_memos.outputPayload`，不冗余拷贝 `nodeResponse` 或 `usages`）。 */
const StepMemoPayloadSchema = z.object({
  data: z.record(z.string(), z.unknown()).optional(),
  skipHandleId: z.array(z.string()).optional(),
  answerText: z.string().optional(),
  reasoningText: z.string().optional(),
  assistantResponses: z.array(AIChatItemValueSchema).optional(),
  toolResponse: z.unknown().optional(),
  /** 当 `toolResponse` 与 `data` 字段同值时仅存一份，按 key 引用还原（避免 HTTP 原响应等大载荷双倍序列化）。 */
  toolResponseRef: z.union([z.string(), z.array(z.string())]).optional(),
  customFeedbacks: z.array(z.string()).optional(),
  system_memories: z.record(z.string(), z.unknown()).optional(),
  nodeSummary: z
    .object({
      llmInputTokens: z.number().optional(),
      llmOutputTokens: z.number().optional(),
      totalPoints: z.number().optional(),
      childResponseCount: z.number().optional(),
      citeCollectionIds: z.array(z.string()).optional(),
      hasModerationBlock: z.boolean().optional(),
      hasToolResultModerated: z.boolean().optional(),
      hasToolStop: z.boolean().optional()
    })
    .optional()
});
type StepMemoPayload = z.infer<typeof StepMemoPayloadSchema>;

/**
 * 持久化前将与 `data` 共用同一份内容的 `toolResponse` 转为 key 引用，仅存一份；
 * 保留 `false` / `0` / `""` / `null` 等假值原义，内容不同时分别保留。
 */
const encodeStepMemoPayload = (payload: StepMemoPayload): StepMemoPayload => {
  const { data, toolResponse } = payload;
  if (!data || toolResponse === undefined) {
    return payload;
  }

  const matchedKey = Object.keys(data).find((key) => isDeepStrictEqual(data[key], toolResponse));
  if (matchedKey !== undefined) {
    const rest = { ...payload };
    delete rest.toolResponse;
    return { ...rest, toolResponseRef: matchedKey };
  }

  if (isPlainRecord(toolResponse)) {
    const keys = Object.keys(toolResponse);
    if (
      keys.length > 0 &&
      keys.every(
        (key) => Object.hasOwn(data, key) && isDeepStrictEqual(data[key], toolResponse[key])
      )
    ) {
      const rest = { ...payload };
      delete rest.toolResponse;
      return { ...rest, toolResponseRef: keys };
    }
  }

  return payload;
};

/** 读取备忘时按 `toolResponseRef` 从 `data` 还原 `toolResponse`。 */
const decodeStepMemoPayload = (payload: StepMemoPayload): StepMemoPayload => {
  if (
    payload.toolResponse !== undefined ||
    payload.toolResponseRef === undefined ||
    !payload.data
  ) {
    return payload;
  }

  const { toolResponseRef } = payload;
  const rest = { ...payload };
  delete rest.toolResponseRef;

  if (typeof toolResponseRef === 'string') {
    if (Object.hasOwn(payload.data, toolResponseRef)) {
      return { ...rest, toolResponse: payload.data[toolResponseRef] };
    }
    return rest;
  }

  if (toolResponseRef.every((key) => Object.hasOwn(payload.data!, key))) {
    return {
      ...rest,
      toolResponse: Object.fromEntries(toolResponseRef.map((key) => [key, payload.data![key]]))
    };
  }
  return rest;
};

type StepMemoLookupResult =
  | { status: 'miss' }
  | {
      status: 'hit';
      memo: ChatStepMemoDomainDTO;
      payload: StepMemoPayload;
      /** 当开启 `shouldReplayVisibleOutput` 且 `chat_item_responses` 中已落盘对应详情时预加载返回，供回放 V2 卡片。 */
      nodeResponse?: ChatHistoryItemResType;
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
  readonly replayVisibleOutputOnMemoHit: boolean;
  repo?: ChatStepMemoRepository;
  readonly maxMemoBytes: number;
  readonly preloadedMemos: Map<string, ChatStepMemoDomainDTO>;
  readonly preloadedNodeResponsesById: Map<string, ChatHistoryItemResType>;
  readonly activationCounters: Map<string, number>;
  readonly onVisibleStreamStateChange?: (inFlightVisible: boolean) => Promise<void> | void;
  readonly flushVisibleStream?: () => Promise<boolean>;
  readonly verifyEpochActive?: () => Promise<boolean>;
  inFlightVisibleNodeCount: number;
  redisInFlightVisibleConfirmed: boolean;
  pendingMarkVisiblePromise?: Promise<void>;
  preloaded: boolean;
};

const indexComposedNodeResponsesById = (
  nodes: readonly ChatHistoryItemResType[],
  target: Map<string, ChatHistoryItemResType>
) => {
  for (const node of nodes) {
    if (node.id && !target.has(node.id)) {
      target.set(node.id, node);
    }
    const children = getChildrenResponses(node);
    if (children.length > 0) {
      indexComposedNodeResponsesById(children, target);
    }
  }
};

/**
 * 工作流节点级备忘运行期上下文：
 * - 独立于 `checkpointContext.scopePath` 维护确定性嵌套作用域路径（循环与并行迭代均显式编码下标）；
 * - `epoch > 1` 启动前一次 `findByRunId` 预加载本轮全量备忘，按 `(runId, memoKey)` 精确命中复用；
 * - 开启 `replayVisibleOutputOnMemoHit`（`streamReset` 续跑）时，同步从 `chat_item_responses` 预加载节点详情树供回放 V2 卡片；
 * - 写入采用纯 DB JSON 持久化（7 天 TTL），超 15 MiB 或底层报 BSON 超限时跳过落库且不截断。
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
          replayVisibleOutputOnMemoHit?: boolean;
          onVisibleStreamStateChange?: (inFlightVisible: boolean) => Promise<void> | void;
          flushVisibleStream?: () => Promise<boolean>;
          verifyEpochActive?: () => Promise<boolean>;
          repo?: ChatStepMemoRepository;
          maxMemoBytes?: number;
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
      replayVisibleOutputOnMemoHit: params.replayVisibleOutputOnMemoHit ?? false,
      onVisibleStreamStateChange: params.onVisibleStreamStateChange,
      flushVisibleStream: params.flushVisibleStream,
      verifyEpochActive: params.verifyEpochActive,
      repo: params.repo,
      maxMemoBytes: params.maxMemoBytes ?? MAX_CHAT_STEP_MEMO_BYTES,
      preloadedMemos: new Map(),
      preloadedNodeResponsesById: new Map(),
      activationCounters: new Map(),
      inFlightVisibleNodeCount: 0,
      redisInFlightVisibleConfirmed: false,
      preloaded: false
    };
    this.scopePath = params.scopePath ?? 'root';
  }

  /** 延迟解析仓储实例，确保 `canPersistMemos === false` 时绝不触发 `ChatStepMemoRepoToken` DI 解析。 */
  private getRepo(): ChatStepMemoRepository {
    this.root.repo ??= injectRepo(ChatStepMemoRepoToken);
    return this.root.repo;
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

  /** 是否应在备忘命中时向当前 SSE 流回放已过审可见输出与 `flowNodeResponse`（仅在 `streamReset` 清泡后的续跑代次开启）。 */
  get shouldReplayVisibleOutput(): boolean {
    return this.root.replayVisibleOutputOnMemoHit;
  }

  /**
   * 标记当前运行中某个流式节点开始输出可见内容（引用计数 `0 -> 1` 时通知 Redis 置位在途未备忘可见流）。
   * 仅由该节点完成备忘持久化后调用 `endInFlightVisibleStream` 递减清除。
   */
  beginInFlightVisibleStream(): Promise<void> {
    this.root.inFlightVisibleNodeCount += 1;
    if (this.root.inFlightVisibleNodeCount === 1 && !this.root.redisInFlightVisibleConfirmed) {
      const markPromise = Promise.resolve(this.root.onVisibleStreamStateChange?.(true)).then(() => {
        if (this.root.inFlightVisibleNodeCount > 0) {
          this.root.redisInFlightVisibleConfirmed = true;
        }
      });
      this.root.pendingMarkVisiblePromise = markPromise;
      return markPromise;
    }
    return this.root.pendingMarkVisiblePromise ?? Promise.resolve();
  }

  /**
   * 供 `WorkflowStreamWriter` 在将可见流批次写入 Redis Stream 前调用，确保严格 happens-before：
   * - 若当前有在途未备忘流式节点（`inFlightVisibleNodeCount > 0`），必须确认 Redis 已置位 `inFlightVisibleStream = 1`；
   * - 若节点已先完成备忘落盘（`inFlightVisibleNodeCount === 0`），直接放行，严禁重设脏标记覆盖已清位状态。
   */
  async ensureInFlightVisibleStreamPersisted(): Promise<void> {
    if (this.root.inFlightVisibleNodeCount <= 0) {
      return;
    }
    if (this.root.redisInFlightVisibleConfirmed) {
      return;
    }
    if (this.root.pendingMarkVisiblePromise) {
      await this.root.pendingMarkVisiblePromise;
      return;
    }
    await this.root.onVisibleStreamStateChange?.(true);
    if (this.root.inFlightVisibleNodeCount > 0) {
      this.root.redisInFlightVisibleConfirmed = true;
    }
  }

  /**
   * 流式节点完成备忘持久化后释放其在途未备忘可见流计数：
   * - 必须先确认本节点对应的待写可见 SSE 尾帧已可靠落盘且未发生写入失败/截断，才允许递减计数并在 `1 -> 0` 时清回 Redis 脏标记；
   * - 若置位失败或刷帧失败/截断，保留在途脏标记，确保续跑代次仍会下发 `streamReset` 关闭脏连接而绝不漏字。
   */
  async endInFlightVisibleStream(): Promise<void> {
    if (this.root.pendingMarkVisiblePromise) {
      let markSucceeded = true;
      await this.root.pendingMarkVisiblePromise.catch(() => {
        markSucceeded = false;
      });
      this.root.pendingMarkVisiblePromise = undefined;
      if (!markSucceeded) return;
    }
    if (this.root.inFlightVisibleNodeCount <= 0) return;
    if (this.root.flushVisibleStream) {
      const flushedOk = await this.root.flushVisibleStream().catch(() => false);
      if (!flushedOk) return;
    }
    this.root.inFlightVisibleNodeCount -= 1;
    if (this.root.inFlightVisibleNodeCount === 0) {
      this.root.redisInFlightVisibleConfirmed = false;
      await this.root.onVisibleStreamStateChange?.(false);
    }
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
   * 续跑代次（`epoch > 1`）启动前一次预加载本轮 `chat_step_memos`；
   * 仅当开启 `replayVisibleOutputOnMemoHit`（`streamReset` 清泡后重放）时，才顺带一次预加载 `chat_item_responses`
   * 以便命中备忘时向前端重放 `flowNodeResponse` 详情卡片。
   */
  async preload(): Promise<void> {
    if (this.root.preloaded) return;
    this.root.preloaded = true;
    if (this.root.epoch <= 1 || !this.root.canPersistMemos) return;

    const memos = await this.getRepo().findByRunId({ runId: this.root.runId });
    for (const memo of memos) {
      this.root.preloadedMemos.set(memo.memoKey, memo);
    }

    const now = Date.now();
    const referencedIds = new Set(
      [...this.root.preloadedMemos.values()].flatMap((m) =>
        m.nodeResponseId && m.expiresAt.getTime() > now ? [m.nodeResponseId] : []
      )
    );
    if (
      this.root.replayVisibleOutputOnMemoHit &&
      referencedIds.size > 0 &&
      this.root.chatId &&
      this.root.responseChatItemId &&
      !isSkipSaveChatId(this.root.chatId)
    ) {
      try {
        const existingRows = await injectRepo(ChatItemResponseRepoToken).listByChatItemDataIds({
          sourceType: this.root.sourceType,
          sourceId: this.root.sourceId,
          chatId: this.root.chatId,
          chatItemDataIds: [this.root.responseChatItemId],
          mode: 'full'
        });
        const effectiveRows = selectEffectiveNodeResponseRows(existingRows);
        const neededIds = new Set(referencedIds);
        for (let prevSize = 0; neededIds.size !== prevSize; ) {
          prevSize = neededIds.size;
          for (const row of effectiveRows) {
            if (row.data?.id && row.data.parentId && neededIds.has(row.data.parentId)) {
              neededIds.add(row.data.id);
            }
          }
        }
        const relevantRows = effectiveRows.filter((r) => r.data?.id && neededIds.has(r.data.id));
        if (relevantRows.length > 0) {
          const hydratedRows = await hydrateNodeResponseRows({
            rows: relevantRows,
            sourceType: this.root.sourceType,
            sourceId: this.root.sourceId
          });
          indexComposedNodeResponsesById(
            composeNodeResponseDetail(hydratedRows),
            this.root.preloadedNodeResponsesById
          );
        }
      } catch (error) {
        if (isApiHttpError(error)) throw error;
        logger.warn('Failed to preload chat_item_responses for streamReset card replay', {
          runId: this.root.runId,
          epoch: this.root.epoch,
          chatId: this.root.chatId,
          error
        });
      }
    }
  }

  /** 严格按 `(runId, memoKey)` 检索预加载备忘：存在有效成功记录即无条件复用。 */
  lookupMemo({ memoKey }: { memoKey: string }): StepMemoLookupResult {
    if (this.root.preloadedMemos.size === 0) {
      return { status: 'miss' };
    }
    const memo = this.root.preloadedMemos.get(memoKey);
    if (!memo || memo.expiresAt.getTime() <= Date.now()) {
      return { status: 'miss' };
    }

    const parsed = StepMemoPayloadSchema.safeParse(memo.outputPayload);
    if (!parsed.success) {
      logger.warn('Preloaded step memo payload failed schema validation', {
        runId: this.root.runId,
        memoKey,
        error: parsed.error.message
      });
      return { status: 'miss' };
    }
    const nodeResponse = memo.nodeResponseId
      ? this.root.preloadedNodeResponsesById.get(memo.nodeResponseId)
      : undefined;
    return {
      status: 'hit',
      memo,
      payload: decodeStepMemoPayload(parsed.data),
      ...(nodeResponse ? { nodeResponse } : {})
    };
  }

  /** 将节点完成态结果追加写入 `chat_step_memos`（超安全上限直接跳过不截断）。返回 true 表示已成功持久化。 */
  async saveMemo({
    memoKey,
    payload,
    nodeResponseId
  }: {
    memoKey: string;
    payload: StepMemoPayload;
    nodeResponseId?: string;
  }): Promise<boolean> {
    if (!this.root.canPersistMemos || !this.root.chatId) {
      return false;
    }

    let byteLength = 0;
    try {
      const encodedPayload = encodeStepMemoPayload(payload);
      const serialized = JSON.stringify(encodedPayload);
      if (serialized === undefined) {
        logger.warn('Skip persisting non-serializable workflow step memo', {
          runId: this.root.runId,
          epoch: this.root.epoch,
          memoKey
        });
        return false;
      }
      byteLength = Buffer.byteLength(serialized, 'utf-8');
      if (byteLength > this.root.maxMemoBytes) {
        logger.warn('Skip persisting oversized workflow step memo without truncation', {
          runId: this.root.runId,
          epoch: this.root.epoch,
          memoKey,
          byteLength,
          maxBytes: this.root.maxMemoBytes
        });
        return false;
      }

      // 落盘前校验当前代次仍处于有效执行权，防止僵尸旧代次在空 memoKey 上迟到写入污染新代次。
      if (this.root.verifyEpochActive) {
        const active = await this.root.verifyEpochActive();
        if (!active) {
          logger.warn('Skip persisting workflow step memo for inactive or superseded epoch', {
            runId: this.root.runId,
            epoch: this.root.epoch,
            memoKey
          });
          return false;
        }
      }

      const now = new Date();
      const expiresAt = new Date(now.getTime() + CHAT_STEP_MEMO_DEFAULT_TTL_MS);
      const upsertResult = await this.getRepo().upsertByRunAndKey({
        data: {
          teamId: String(this.root.teamId),
          sourceType: this.root.sourceType,
          sourceId: String(this.root.sourceId),
          chatId: this.root.chatId,
          runId: this.root.runId,
          epoch: this.root.epoch,
          memoKey,
          outputPayload: encodedPayload,
          ...(nodeResponseId ? { nodeResponseId } : {}),
          expiresAt
        },
        now
      });
      if (upsertResult.status === 'stale') {
        logger.warn('Skip stale workflow step memo write superseded by higher epoch', {
          runId: this.root.runId,
          epoch: this.root.epoch,
          memoKey
        });
        return false;
      }
      this.root.preloadedMemos.set(memoKey, upsertResult.memo);
      return true;
    } catch (error) {
      if (isDbTransactionOutcomeUnknownError(error)) {
        throw error;
      }
      if (isOversizedMemoWriteError(error)) {
        logger.warn('Database rejected oversized workflow step memo; skipping without truncation', {
          runId: this.root.runId,
          epoch: this.root.epoch,
          memoKey,
          byteLength,
          error
        });
        return false;
      }
      logger.warn('Failed to persist workflow step memo', {
        runId: this.root.runId,
        epoch: this.root.epoch,
        memoKey,
        error
      });
      return false;
    }
  }
}
