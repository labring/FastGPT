import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import type {
  ChatCheckpointDomainDTO,
  ChatCheckpointRepository,
  ChatCheckpointScope
} from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import type { DbReadOptions, DbWriteOptions } from '@fastgpt/dal/db/types';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  PendingInterruptEntry,
  ScopeCheckpoint,
  WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { getInteractiveContinuationMode } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import { sortPendingInterrupts } from './context';
import type { AnsweringInterruptInput } from './type';
import { normalizeAndValidateInterruptAnswer } from '../../chat/interactiveCard';

export const WORKFLOW_INTERRUPT_EXPIRED_ERROR = ChatErrEnum.chatInterruptExpired;
export const WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR = ChatErrEnum.chatInterruptVersionChanged;

type MatchedInterruptAnswer = {
  entry: PendingInterruptEntry;
  payload?: WorkflowInterruptAnswerItem['payload'];
};

/**
 * 将提交的批量答卷按 `interruptId` 去重并校验归属当前活跃中断集合（不做载荷校验）；
 * 供 `resolveForResume` 版本检查前置归属校验与 `matchAndValidateInterruptAnswers` 共用。
 */
const matchInterruptAnswers = ({
  entries,
  answers
}: {
  entries: readonly PendingInterruptEntry[];
  answers: readonly WorkflowInterruptAnswerItem[];
}): MatchedInterruptAnswer[] => {
  const pendingById = new Map(entries.map((entry) => [entry.interruptId, entry] as const));
  const seenIds = new Set<string>();
  const matched: MatchedInterruptAnswer[] = [];

  for (const answer of answers) {
    const targetId = answer.interruptId.trim();
    if (!targetId || seenIds.has(targetId)) {
      throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
    }
    const entry = pendingById.get(targetId);
    if (!entry) {
      throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
    }
    seenIds.add(targetId);
    matched.push({ entry, payload: answer.payload });
  }

  return matched;
};

const validateMatchedInterruptAnswers = ({
  matched,
  requireSubmitMode = false
}: {
  matched: readonly MatchedInterruptAnswer[];
  requireSubmitMode?: boolean;
}): AnsweringInterruptInput[] =>
  matched.map(({ entry, payload }) => {
    if (requireSubmitMode && getInteractiveContinuationMode(entry.prompt.type) !== 'submit') {
      throw new UserError('Query-mode interactive prompts must be submitted via chat completions');
    }
    const { normalizedPayload } = normalizeAndValidateInterruptAnswer({
      entry,
      payload
    });
    return {
      entry,
      ...(normalizedPayload !== undefined ? { payload: normalizedPayload } : {}),
      isStructuredAnswer: true
    };
  });

/**
 * 将提交的批量答卷按 `interruptId` 去重匹配到活跃中断集合，并逐项校验归一化载荷；
 * 供 `ChatCheckpointService.resolveForResume`（冷路径）与 `POST /api/core/chat/interrupt/submit`（热路径）共用。
 */
export const matchAndValidateInterruptAnswers = ({
  entries,
  answers,
  requireSubmitMode = false
}: {
  entries: readonly PendingInterruptEntry[];
  answers: readonly WorkflowInterruptAnswerItem[];
  requireSubmitMode?: boolean;
}): AnsweringInterruptInput[] =>
  validateMatchedInterruptAnswers({
    matched: matchInterruptAnswers({ entries, answers }),
    requireSubmitMode
  });

export type ChatCheckpointServiceDeps = {
  checkpointRepo?: ChatCheckpointRepository;
  now?: () => Date;
};

export type ResolveChatCheckpointResult =
  | { kind: 'none' }
  | {
      kind: 'resume';
      checkpoint: ChatCheckpointDomainDTO;
      answeringInterrupt: PendingInterruptEntry;
      answeringInterrupts: AnsweringInterruptInput[];
    };

/**
 * 会话交互断点控制面服务（chat_checkpoints）：
 * - 表中仅保留当前未完成的唯一活跃断点（存在即活跃，无 TTL 与 consumed 中间态）；
 * - 显式传入已失效或不匹配的 interruptId 时明确抛出 UserError，防止表单载荷静默降级为普通聊天文本；
 * - 校验可选 appVersionId，阻止长期未交互后因画布发版导致的陈年断点漂移；
 * - 交互全部完成、用户主动停止、消息回滚或删除会话/应用时立即物理删除断点，保持数据库零运行态残留。
 */
export class ChatCheckpointService {
  private readonly checkpointRepo: ChatCheckpointRepository;
  private readonly now: () => Date;

  constructor(deps: ChatCheckpointServiceDeps = {}) {
    this.checkpointRepo = deps.checkpointRepo ?? injectRepo(ChatCheckpointRepoToken);
    this.now = deps.now ?? (() => new Date());
  }

  /** 按会话 O(1) 查询当前唯一活跃断点。 */
  async findByChat(
    params: ChatCheckpointScope &
      DbReadOptions & {
        teamId?: string;
      }
  ): Promise<ChatCheckpointDomainDTO | null> {
    return this.checkpointRepo.findByChat(params);
  }

  /**
   * 持 Redis generationLease 后解析本次请求的权威断点（支持单中断与多中断并发提交）：
   * - 显式传入 answers 或 interruptId 但断点不存在/不匹配/重复：立即抛出明确 UserError；
   * - 存在 appVersionId 且与当前发布版本不一致：立即抛出版本漂移 UserError；
   * - 省略 interruptId 与 answers（外部 OpenAI API 兼容）：自动命中当前会话唯一活跃断点队首。
   */
  async resolveForResume({
    sourceType,
    sourceId,
    chatId,
    teamId,
    interruptId,
    interruptAnswers,
    appVersionId,
    resolveAuthoritativeAppVersionId,
    onStaleActiveRun,
    onVersionMismatch,
    tx
  }: ChatCheckpointScope &
    DbReadOptions & {
      teamId?: string;
      interruptId?: string;
      interruptAnswers?: readonly WorkflowInterruptAnswerItem[];
      appVersionId?: string;
      /** 可选：仅在检测到版本漂移时按需回查权威最新正式版本 ID，防调用方旧快照误判新断点过期。 */
      resolveAuthoritativeAppVersionId?: () => Promise<string | undefined>;
      /** 可选：调用方确认已持全新生成租约后，遇到崩溃遗留的孤儿 activeRun 时先剥离/清理再返回刷新后的断点。 */
      onStaleActiveRun?: (
        checkpoint: ChatCheckpointDomainDTO
      ) => Promise<ChatCheckpointDomainDTO | null>;
      /** 可选：显式恢复确认命中已过期版本断点时在抛错前按精确旧断点快照执行条件失效清理。 */
      onVersionMismatch?: (checkpoint: ChatCheckpointDomainDTO) => Promise<void>;
    }): Promise<ResolveChatCheckpointResult> {
    let active = await this.findByChat({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tx
    });
    if (active?.activeRun && onStaleActiveRun) {
      active = await onStaleActiveRun(active);
    }
    const normalizedInterruptId = interruptId?.trim() || undefined;
    const hasExplicitAnswers = Boolean(interruptAnswers && interruptAnswers.length > 0);

    if (!active || active.pendingInterrupts.length === 0) {
      if (normalizedInterruptId || hasExplicitAnswers) {
        throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
      }
      return { kind: 'none' };
    }

    // 1. 显式传入中断 ID 时必须先独立校验全部 ID 归属于当前断点（不跳过同时传入的顶层 interruptId）：
    //    未命中直接拒收零写入，避免迟到旧请求（携带旧快照 ver-1 + int-v1）或过期顶层 interruptId 误触发续跑或版本漂移清理。
    const matchedAnswers =
      hasExplicitAnswers && interruptAnswers
        ? matchInterruptAnswers({
            entries: active.pendingInterrupts,
            answers: interruptAnswers
          })
        : undefined;
    const matchedInterrupt = normalizedInterruptId
      ? active.pendingInterrupts.find((entry) => entry.interruptId === normalizedInterruptId)
      : undefined;
    if (normalizedInterruptId && !matchedInterrupt) {
      throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
    }

    // 2. 仅当断点版本与请求快照不一致时按需核实权威当前发布版本（正常匹配路径零额外开销）：
    //    - 区分「未传回调（兼容非 App 源/单测）」与「已传回调查空（Fail-Closed）」：查空或断点版本等于权威最新版本时严禁清理断点；
    //    - 普通新消息仅在调用方快照已对齐权威最新版本时才放行作废旧断点，防止三版本漂移（caller=v1/active=v2/auth=v3）误放行旧快照。
    const hasVersionMismatch = Boolean(
      active.appVersionId && appVersionId && active.appVersionId !== appVersionId
    );
    if (hasVersionMismatch) {
      const authoritativeAppVersionId = resolveAuthoritativeAppVersionId
        ? (await resolveAuthoritativeAppVersionId())?.trim() || undefined
        : appVersionId;

      if (!authoritativeAppVersionId || active.appVersionId === authoritativeAppVersionId) {
        throw new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR);
      }
      if (!normalizedInterruptId && !hasExplicitAnswers) {
        if (appVersionId !== authoritativeAppVersionId) {
          throw new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR);
        }
        return { kind: 'none' };
      }
      await onVersionMismatch?.(active);
      throw new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR);
    }

    // 3. 版本确认后再校验并归一化结构化答卷载荷，避免旧版本有效 ID 提前报载荷错误掩盖版本变更错误。
    if (matchedAnswers) {
      const validated = validateMatchedInterruptAnswers({ matched: matchedAnswers });

      return {
        kind: 'resume',
        checkpoint: active,
        answeringInterrupt: validated[0].entry,
        answeringInterrupts: validated
      };
    }

    const answeringInterrupt = matchedInterrupt ?? active.pendingInterrupts[0];

    return {
      kind: 'resume',
      checkpoint: active,
      answeringInterrupt,
      answeringInterrupts: [{ entry: answeringInterrupt }]
    };
  }

  /** 落盘或原位覆盖当前会话唯一活跃断点。 */
  async saveSuspendedCheckpoint({
    teamId,
    sourceType,
    sourceId,
    chatId,
    aiChatItemDataId,
    usageId,
    appVersionId,
    scopes,
    pendingInterrupts,
    tx
  }: ChatCheckpointScope &
    DbWriteOptions & {
      teamId: string;
      aiChatItemDataId: string;
      usageId?: string;
      appVersionId?: string;
      scopes: Record<string, ScopeCheckpoint>;
      pendingInterrupts: PendingInterruptEntry[];
    }): Promise<ChatCheckpointDomainDTO> {
    const sortedInterrupts = sortPendingInterrupts(pendingInterrupts);

    return this.checkpointRepo.upsertByChat({
      data: {
        teamId,
        sourceType,
        sourceId,
        chatId,
        aiChatItemDataId,
        ...(usageId ? { usageId } : {}),
        ...(appVersionId ? { appVersionId } : {}),
        scopes,
        pendingInterrupts: sortedInterrupts
      },
      now: this.now(),
      tx
    });
  }

  /** 物理删除单个会话下的活跃断点；条件过滤参数复用仓储契约单一声明。 */
  async deleteByChat(
    params: Parameters<ChatCheckpointRepository['deleteByChat']>[0]
  ): Promise<number> {
    return this.checkpointRepo.deleteByChat(params);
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
      limit?: number;
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
    }
  ): Promise<number> {
    return this.checkpointRepo.deleteBySource(params);
  }
}

export const chatCheckpointService = new ChatCheckpointService();
