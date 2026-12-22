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
  ScopeCheckpoint
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { sortPendingInterrupts } from './context';

export const WORKFLOW_INTERRUPT_EXPIRED_ERROR =
  'Interactive prompt has expired or already been submitted';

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
    };

/**
 * 会话交互断点控制面服务（chat_checkpoints）：
 * - 表中仅保留当前未完成的唯一活跃断点（存在即活跃，无 TTL 与 consumed 中间态）；
 * - 显式传入已失效或不匹配的 interruptId 时明确抛出 UserError，防止表单载荷静默降级为普通聊天文本；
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
   * 持 Redis generationLease 后解析本次请求的权威断点：
   * - 显式传入 interruptId 但断点不存在或不匹配：立即抛出明确 UserError；
   * - 省略 interruptId（外部 OpenAI API 兼容）：自动命中当前会话唯一活跃断点队首。
   */
  async resolveForResume({
    sourceType,
    sourceId,
    chatId,
    teamId,
    interruptId,
    tx
  }: ChatCheckpointScope &
    DbReadOptions & {
      teamId?: string;
      interruptId?: string;
    }): Promise<ResolveChatCheckpointResult> {
    const active = await this.findByChat({
      sourceType,
      sourceId,
      chatId,
      teamId,
      tx
    });
    const normalizedInterruptId = interruptId?.trim() || undefined;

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

  /** 落盘或原位覆盖当前会话唯一活跃断点。 */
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
  }: ChatCheckpointScope &
    DbWriteOptions & {
      teamId: string;
      aiChatItemDataId: string;
      usageId?: string;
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
