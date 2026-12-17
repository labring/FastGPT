import { createHash } from 'node:crypto';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import {
  CHAT_STEP_MEMO_INLINE_MAX_BYTES,
  CHAT_STEP_MEMO_TTL_SECONDS,
  type ChatStepMemoDomainDTO,
  type ChatStepMemoRepository
} from '@fastgpt/dal/db/repos/chatStepMemo/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getLogger, LogCategories } from '../../../common/logger';
import {
  getS3ToolOutputSpillSource,
  type S3ToolOutputSpillSource
} from '../../../common/s3/sources/toolOutputSpill';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);

const STEP_MEMO_SPILL_TOOL_NAME = 'workflow_step_memo';

export type SaveChatStepMemoParams = {
  teamId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  runId: string;
  epoch: number;
  memoKey: string;
  inputDigest: string;
  payload: Record<string, unknown>;
  nodeResponseId?: string;
  /** 可选覆盖备忘过期时间（毫秒），默认 24 小时。 */
  ttlMs?: number;
  signal?: AbortSignal;
};

/** 按 `(runId, memoKey, inputDigest)` 确定性派生合法 S3 spillId（满足 `TOOL_OUTPUT_SPILL_ID_PATTERN` 37B）。 */
export const buildStepMemoSpillId = ({
  runId,
  memoKey,
  inputDigest
}: {
  runId: string;
  memoKey: string;
  inputDigest: string;
}): string => {
  const hash = createHash('sha256')
    .update(`${runId}\0${memoKey}\0${inputDigest}`)
    .digest('hex')
    .slice(0, 32);
  return `memo_${hash}`;
};

type StepMemoSpillAdapter = Pick<S3ToolOutputSpillSource, 'saveSpill' | 'readSpill'>;

/**
 * 节点级结果备忘服务（物理隔离于 `chat_checkpoints`）：
 * - 单条结构化输出 `<= 64 KiB` 直接内联写入 `chat_step_memos.outputPayload`；
 * - 超过 `64 KiB` 自动溢出至 `S3ToolOutputSpillSource`（`tool-spill/` 独立私有前缀，严禁落 `chat/`），
 *   并在 `chat_step_memos` 中仅持久化 `spillRef`；
 * - 对象存储 I/O 绝不置于数据库事务内，读取过期/缺失对象时安全降级为 `null`（视作未命中）。
 */
export class ChatStepMemoService {
  private readonly getRepo: () => ChatStepMemoRepository;
  private readonly getSpillSource: () => StepMemoSpillAdapter;
  private readonly inlineMaxBytes: number;

  constructor({
    getRepo = () => injectRepo(ChatStepMemoRepoToken),
    getSpillSource = () => getS3ToolOutputSpillSource(),
    inlineMaxBytes = CHAT_STEP_MEMO_INLINE_MAX_BYTES
  }: {
    getRepo?: () => ChatStepMemoRepository;
    getSpillSource?: () => StepMemoSpillAdapter;
    inlineMaxBytes?: number;
  } = {}) {
    this.getRepo = getRepo;
    this.getSpillSource = getSpillSource;
    this.inlineMaxBytes = inlineMaxBytes;
  }

  /** 持久化单条节点备忘（按体积自动选择内联或 S3ToolOutputSpillSource 溢出）。 */
  async saveMemo({
    teamId,
    sourceType,
    sourceId,
    chatId,
    runId,
    epoch,
    memoKey,
    inputDigest,
    payload,
    nodeResponseId,
    ttlMs = CHAT_STEP_MEMO_TTL_SECONDS * 1000,
    signal
  }: SaveChatStepMemoParams): Promise<ChatStepMemoDomainDTO> {
    const serialized = JSON.stringify(payload);
    const byteLength = Buffer.byteLength(serialized, 'utf-8');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMs);

    if (byteLength <= this.inlineMaxBytes) {
      return this.getRepo().upsertByRunAndKey({
        data: {
          teamId: String(teamId),
          sourceType,
          sourceId: String(sourceId),
          chatId,
          runId,
          epoch,
          memoKey,
          inputDigest,
          outputPayload: payload,
          ...(nodeResponseId ? { nodeResponseId } : {}),
          expiresAt
        },
        now
      });
    }

    const spillId = buildStepMemoSpillId({ runId, memoKey, inputDigest });
    // 先将超限输出写入 S3ToolOutputSpillSource（先登记 s3_ttls 再传私有桶 tool-spill/ 前缀），成功后再写 Mongo 索引行。
    await this.getSpillSource().saveSpill({
      teamId: String(teamId),
      sourceType,
      sourceId: String(sourceId),
      chatId,
      spillId,
      toolName: STEP_MEMO_SPILL_TOOL_NAME,
      callId: memoKey,
      format: 'json',
      content: serialized,
      internalOnly: true,
      hideInUI: true,
      ttlMs,
      signal
    });

    return this.getRepo().upsertByRunAndKey({
      data: {
        teamId: String(teamId),
        sourceType,
        sourceId: String(sourceId),
        chatId,
        runId,
        epoch,
        memoKey,
        inputDigest,
        spillRef: spillId,
        ...(nodeResponseId ? { nodeResponseId } : {}),
        expiresAt
      },
      now
    });
  }

  /** 读取单条节点备忘的结构化输出（内联直返；溢出从 S3ToolOutputSpillSource 还原，过期或损坏返回 null）。 */
  async loadPayload({
    memo,
    signal
  }: {
    memo: ChatStepMemoDomainDTO;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown> | null> {
    if (memo.outputPayload !== undefined) {
      return memo.outputPayload;
    }
    if (!memo.spillRef) {
      return null;
    }

    const spillRes = await this.getSpillSource().readSpill({
      teamId: memo.teamId,
      sourceType: memo.sourceType,
      sourceId: memo.sourceId,
      chatId: memo.chatId,
      spillId: memo.spillRef,
      signal
    });
    if (!spillRes.ok) {
      logger.warn('Workflow step memo S3 spill unavailable; treating memo as miss', {
        runId: memo.runId,
        memoKey: memo.memoKey,
        spillRef: memo.spillRef,
        reason: spillRes.reason
      });
      return null;
    }

    try {
      const parsed: unknown = JSON.parse(spillRes.content);
      return isPlainRecord(parsed) ? parsed : null;
    } catch (error) {
      logger.warn('Failed to parse spilled workflow step memo JSON; treating memo as miss', {
        runId: memo.runId,
        memoKey: memo.memoKey,
        spillRef: memo.spillRef,
        error
      });
      return null;
    }
  }

  /** 按 runId 一次预加载本轮全部备忘（用于 epoch + 1 启动短路恢复）。 */
  findByRunId({ runId, tx }: { runId: string; tx?: DbSession }): Promise<ChatStepMemoDomainDTO[]> {
    return this.getRepo().findByRunId({ runId, tx });
  }

  deleteByRunId({ runId, tx }: { runId: string; tx?: DbSession }): Promise<number> {
    return this.getRepo().deleteByRunId({ runId, tx });
  }

  deleteByChat({
    sourceType,
    sourceId,
    chatId,
    tx
  }: {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    chatId: string;
    tx?: DbSession;
  }): Promise<number> {
    return this.getRepo().deleteByChat({
      sourceType,
      sourceId: String(sourceId),
      chatId,
      tx
    });
  }

  deleteByChats({
    sourceType,
    sourceId,
    chatIds,
    tx
  }: {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    chatIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    return this.getRepo().deleteByChats({
      sourceType,
      sourceId: String(sourceId),
      chatIds,
      tx
    });
  }

  deleteBySource({
    sourceType,
    sourceId,
    tx
  }: {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    tx?: DbSession;
  }): Promise<number> {
    return this.getRepo().deleteBySource({
      sourceType,
      sourceId: String(sourceId),
      tx
    });
  }
}

export const chatStepMemoService = new ChatStepMemoService();
