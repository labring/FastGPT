import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import type {
  ChatCheckpointDomainDTO,
  ChatCheckpointRepository,
  ChatCheckpointScope
} from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import type { DbReadOptions, DbWriteOptions } from '@fastgpt/dal/db/types';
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

export const WORKFLOW_INTERRUPT_EXPIRED_ERROR =
  'Interactive prompt has expired or already been submitted';
export const WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR =
  'Workflow version has changed since this interactive prompt was created';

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
}): AnsweringInterruptInput[] => {
  const pendingById = new Map(entries.map((entry) => [entry.interruptId, entry] as const));
  const seenIds = new Set<string>();
  const matched: AnsweringInterruptInput[] = [];

  for (const answer of answers) {
    const targetId = answer.interruptId.trim();
    if (!targetId || seenIds.has(targetId)) {
      throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
    }
    const entry = pendingById.get(targetId);
    if (!entry) {
      throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
    }
    if (requireSubmitMode && getInteractiveContinuationMode(entry.prompt.type) !== 'submit') {
      throw new UserError('Query-mode interactive prompts must be submitted via chat completions');
    }
    const { normalizedPayload } = normalizeAndValidateInterruptAnswer({
      entry,
      payload: answer.payload
    });
    seenIds.add(targetId);
    matched.push({
      entry,
      ...(normalizedPayload !== undefined ? { payload: normalizedPayload } : {}),
      isStructuredAnswer: true
    });
  }

  return matched;
};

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

const assertCheckpointAppVersionMatches = ({
  checkpoint,
  expectedAppVersionId
}: {
  checkpoint: ChatCheckpointDomainDTO;
  expectedAppVersionId?: string;
}): void => {
  if (
    checkpoint.appVersionId &&
    expectedAppVersionId &&
    checkpoint.appVersionId !== expectedAppVersionId
  ) {
    throw new UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR);
  }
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
    tx
  }: ChatCheckpointScope &
    DbReadOptions & {
      teamId?: string;
      interruptId?: string;
      interruptAnswers?: readonly WorkflowInterruptAnswerItem[];
      appVersionId?: string;
    }): Promise<ResolveChatCheckpointResult> {
    const active = await this.findByChat({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tx
    });
    const normalizedInterruptId = interruptId?.trim() || undefined;
    const hasExplicitAnswers = Boolean(interruptAnswers && interruptAnswers.length > 0);

    if (!active || active.pendingInterrupts.length === 0) {
      if (normalizedInterruptId || hasExplicitAnswers) {
        throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
      }
      return { kind: 'none' };
    }

    assertCheckpointAppVersionMatches({
      checkpoint: active,
      expectedAppVersionId: appVersionId
    });

    if (hasExplicitAnswers && interruptAnswers) {
      const matched = matchAndValidateInterruptAnswers({
        entries: active.pendingInterrupts,
        answers: interruptAnswers
      });

      return {
        kind: 'resume',
        checkpoint: active,
        answeringInterrupt: matched[0].entry,
        answeringInterrupts: matched
      };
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

  /** 物理删除单个会话下的活跃断点；传入 aiChatItemDataId / interruptId 时由底层执行单条原子 CAS 过滤。 */
  async deleteByChat(
    params: ChatCheckpointScope &
      DbWriteOptions & {
        aiChatItemDataId?: string;
        interruptId?: string;
      }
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
