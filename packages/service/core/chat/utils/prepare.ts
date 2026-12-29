import { randomUUID } from 'node:crypto';
import type { ChatPublishSourceType } from '@fastgpt/global/core/chat/publishSource/type';
import {
  updateChatPublishSource,
  type PublishSourceOwnershipState
} from '../publishSource/service';
import { supportsChatGenerationEpoch } from '../generationEpoch';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { UserError } from '@fastgpt/global/common/error/utils';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum,
  isSkipSaveChatId,
  NO_RECORD_CHAT_ID
} from '@fastgpt/global/core/chat/constants';
import {
  ChatEntryModerationError,
  ChatGeneratingConflictError,
  createChatFileExpiredError
} from '@fastgpt/global/core/chat/error';
import type { AIChatItemType, UserChatItemType } from '@fastgpt/global/core/chat/type';
import { isModerationBlockErrorMessage } from '@fastgpt/global/core/plugin/moderation/constants';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { S3TtlClaimedForDeletionError } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import type { WorkflowRunEntryModerationState } from '@fastgpt/dal/redis/workflow/runPayload';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import type {
  PendingInterruptEntry,
  WorkflowInterruptAnswerItem
} from '@fastgpt/global/core/workflow/checkpoint/type';
import type { AnsweringInterruptInput } from '../../workflow/checkpoint/type';
import { getInteractiveContinuationMode } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import type { InteractiveCardStatus } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { validateChatRoundDataIds } from './dataIdValidation';
import { canWriteGeneratedTitle, syncGeneratedChatTitleFromUserContent } from '../title';
import type { ChatSourceParams } from '../source';
import {
  getChatGenerationLeaseState,
  tryStartChatGenerationLease,
  type ChatGenerationLeaseRecovery
} from '../generationLease';
import { createChatStopController, delAgentRuntimeStopSign } from '../stop';
import { checkEntryModeration, markEntryModerationChecked } from '../../plugin/moderation/entry';
import { collectPersistChatFileKeys, persistChatFiles } from './persistChatFiles';
import { buildTailInteractiveSealPatches, formatInterruptAnswersText } from '../interactiveCard';
import {
  WORKFLOW_INTERRUPT_EXPIRED_ERROR,
  chatCheckpointService
} from '../../workflow/checkpoint/service';
import { getAppPublishedVersionId } from '../../app/version/controller';

const resolvePreChatRoundChatId = (chatId?: string) =>
  chatId === NO_RECORD_CHAT_ID ? chatId : chatId || getNanoid(24);

/**
 * 清理用户消息里的文件临时 URL，只保留 file key 参与持久化。
 *
 * 文件已经通过 key 持久化，URL 可能带 TTL 或签名信息，写入 chat item 会导致历史记录中保存
 * 过期访问地址。
 */
export const stripUserContentFileUrls = (userContent: UserChatItemType & { dataId?: string }) => {
  userContent.value.forEach((item) => {
    if (item.file?.key) {
      item.file.url = '';
    }
  });
};

export type EnsurePendingChatRoundParams = ChatSourceParams & {
  chatId: string;
  teamId: string;
  tmbId: string;
  userContent: UserChatItemType & { dataId?: string };
  responseChatItemId: string;
};

export type PrepareChatRoundParams = ChatSourceParams & {
  chatId: string;
  teamId: string;
  tmbId: string;
  source: `${ChatSourceEnum}`;
  publishSource?: ChatPublishSourceType;
  sourceName?: string;
  outLinkUid?: string;
  userContent: UserChatItemType & { dataId?: string };
  responseChatItemId: string;
  /** 新开普通轮次时同事务清理任何陈旧断点。 */
  clearStaleCheckpoint?: boolean;
  /** query 模式续跑在创建新 Human/AI 占位时原子消费的原活跃断点，避免执行抛错或进程崩溃留下悬挂断点。 */
  consumedQueryCheckpoint?: {
    aiChatItemDataId: string;
    answeredInterruptId: string;
    remainingInterruptIds: string[];
  };
};

export type PrepareChatRoundResult = {
  shouldGenerateTitle: boolean;
};

export type PreChatRoundParams = Omit<
  PrepareChatRoundParams,
  'chatId' | 'responseChatItemId' | 'clearStaleCheckpoint' | 'consumedQueryCheckpoint'
> & {
  chatId?: string;
  responseChatItemId?: string;
  /** 可选：客户端显式提交的目标中断 ID；过期或不匹配时抛 UserError，不静默降级。 */
  interruptId?: string;
  /** 可选：客户端显式提交的多中断回答列表（按 interruptId 精确路由每张卡载荷）。 */
  interruptAnswers?: WorkflowInterruptAnswerItem[];
  /** 可选：当前发布版本 ID；若断点记录了 appVersionId 且不一致则拒绝陈年断点恢复。 */
  appVersionId?: string;
  /** 可选：是否从持久化断点表解析活跃交互断点，默认 true；单轮无交互入口可传 false 跳过点查。 */
  resolveInteractiveCheckpoint?: boolean;
  /** 可选：持锁解析断点后、执行任何持久化消费/写入前的业务语义校验；抛错时释放租约并保留原断点。 */
  validateResolvedCheckpoint?: (resolved: {
    activeCheckpoint?: ChatCheckpointDomainDTO;
    answeringInterrupt?: PendingInterruptEntry;
    answeringInterrupts?: AnsweringInterruptInput[];
  }) => void;
  variables?: Record<string, any>;
  requestId?: string;
  fixedTitle?: string;
  /** Chat Test 调试本轮节点沙盒开关；仅在 test 来源 preChat 建/改会话时同步落库。 */
  appSandboxEnabled?: boolean;
  /** 固定标题语言；无请求上下文的入口缺省并由标题模块回退 zh-CN。 */
  locale?: localeType;
  /** 可选：将首轮自动标题生成延后至 Worker 侧统一入流（防 HTTP/Worker 双写交错）。 */
  deferTitleGeneration?: boolean;
  /** 可选：显式指定本轮运行 ID（如定时触发按 slotTime 派生的确定性 runId）；缺省自动生成 UUID。 */
  runId?: string;
  /** 可选：当前请求是否为流式响应（默认 true；非流式传 false 使租约不暴露空流 runId，/resume 等释租回读 DB）。 */
  stream?: boolean;
};

export type PreChatRoundResult = {
  publishSource?: ChatPublishSourceType;
  chatId: string;
  responseChatItemId: string;
  /** 本次工作流运行的唯一 ID（随生成租约绑定，供实时流与 /api/core/chat/resume 精准寻址）。 */
  runId?: string;
  /** 本次运行的 epoch 序号（阶段一固定为 1）。 */
  epoch?: number;
  /** 标记 preChatRound 已在 chats 中预锚定 `{ genRunId, genEpoch: 0, genFinalized: false }`。 */
  chatEpochArmed?: boolean;
  /** 本轮生成租约 token，供流恢复镜像绑定同一轮次；不持久化。 */
  generationToken?: string;
  /** 请求退出时释放独立续租；不持久化或向 workflow 传递租约身份。 */
  releaseGenerationLease?: () => Promise<void>;
  /** CAS 释放本端初始租约并返回是否确实归属本端释放（Worker 已接管时返回 false）。 */
  releaseGenerationLeaseIfOwned?: () => Promise<boolean>;
  /** HTTP 入队成功后将租约续租/释放权移交 Worker（停止本端续租定时器但不删除 Redis 键）。 */
  handoffGenerationLease?: () => void;
  /** 读取当前租约完整序列化值，用于写入 `wf:input:{runId}` 交由 Worker CAS 接管。 */
  getGenerationLeaseValue?: () => string;
  /** 读取当前租约最新的 409 恢复目标载荷。 */
  getGenerationLeaseRecovery?: () => ChatGenerationLeaseRecovery | undefined;
  /** 仅当本端持租续租 CAS 明确返回 false（明确失租）时中止，供本机降级直跑阻断迟到落库。 */
  generationLeaseLostSignal?: AbortSignal;
  /** 入口审核已完成状态，供跨进程 Worker 透传跳过重复 Entry Guard。 */
  entryModerationChecked?: WorkflowRunEntryModerationState;
  /** 是否需要生成首轮会话标题（当 `deferTitleGeneration=true` 时交由 Worker 执行并入流）。 */
  shouldGenerateTitle?: boolean;
  shouldPersistChatRound: boolean;
  shouldFinalizePreparedRound: boolean;
  /** 入口审核等待期间已被主动停止，本轮未写入任何持久化记录且租约已释放。 */
  stopped?: boolean;
  titleGeneration?: Promise<string | undefined>;
  /** 持锁后从 chat_checkpoints 解析出的权威活跃断点（仅恢复轮次返回）。 */
  activeCheckpoint?: ChatCheckpointDomainDTO;
  /** 本轮正在回答的队首或指定待处理中断项（仅恢复轮次返回）。 */
  answeringInterrupt?: PendingInterruptEntry;
  /** 本轮正在并发回答的中断列表（仅恢复轮次返回，与 answeringInterrupt 对齐）。 */
  answeringInterrupts?: AnsweringInterruptInput[];
};

/**
 * 读取预创建 Human/AI chat items 的 dataId。
 *
 * 新运行要求 prepare 阶段已经为本轮 Human/AI 创建同一个 dataId；缺失说明调用方绕过了
 * preChatRound 或传入内容被错误覆盖，应直接失败，避免后续误写新记录。
 */
export const getPreparedRoundDataIds = ({
  userContent,
  aiContent
}: {
  userContent: UserChatItemType & { dataId?: string };
  aiContent: AIChatItemType & { dataId?: string };
}) => {
  if (!userContent.dataId) {
    throw new Error('Pending chat round human dataId is missing');
  }
  if (!aiContent.dataId) {
    throw new Error('Pending chat round ai dataId is missing');
  }

  return {
    humanDataId: userContent.dataId,
    aiDataId: aiContent.dataId
  };
};

/**
 * 预创建一轮可保存的 Human/AI chat items。
 *
 * 这里使用严格 create，不再使用 upsert。调用方必须先确认 AI dataId 未被使用；
 * Human 和 AI 使用同一个 roundDataId，便于客户端与服务端用一轮消息 ID 对齐。
 */
export const prepareChatRound = async (
  params: PrepareChatRoundParams
): Promise<PrepareChatRoundResult> => {
  const { chatId, teamId, tmbId, responseChatItemId } = params;
  const chatSource = {
    sourceType: params.sourceType,
    sourceId: String(params.sourceId)
  };

  if (isSkipSaveChatId(chatId)) {
    return {
      shouldGenerateTitle: false
    };
  }

  params.userContent.dataId = responseChatItemId;
  const userPayload: UserChatItemType & { dataId: string; obj: typeof ChatRoleEnum.Human } = {
    ...params.userContent,
    value: params.userContent.value.map((item) => ({
      ...item,
      ...(item.file?.key ? { file: { ...item.file, url: '' } } : {})
    })),
    dataId: responseChatItemId,
    obj: ChatRoleEnum.Human
  };

  const aiPlaceholder: AIChatItemType & { dataId: string } = {
    dataId: responseChatItemId,
    obj: ChatRoleEnum.AI,
    value: []
  };

  let shouldGenerateTitle = false;
  const chatItemRepo = injectRepo(ChatItemRepoToken);

  const chatRepo = injectRepo(ChatRepoToken);
  const roundRepos: DialectAwareRepoToken[] = [
    ChatRepoToken,
    ChatItemRepoToken,
    ChatCheckpointRepoToken,
    ...(collectPersistChatFileKeys({ contents: [userPayload] }).length > 0 ? [S3TtlRepoToken] : [])
  ];

  await runInTransaction(
    async (tx) => {
      const previousChat = await chatRepo.findTitleStateBySourceChatId({
        ...chatSource,
        chatId,
        tx
      });
      if (!previousChat) throw new Error(`Chat was not initialized by preChatRound: ${chatId}`);

      shouldGenerateTitle = canWriteGeneratedTitle(previousChat);

      if (params.consumedQueryCheckpoint) {
        const { aiChatItemDataId, answeredInterruptId, remainingInterruptIds } =
          params.consumedQueryCheckpoint;
        // query 模式单条原子 DB CAS 消费原断点：若审核窗口软删或并发双消已令断点失效，立即抛错回滚事务，不建占位。
        const deletedCount = await chatCheckpointService.deleteByChat({
          ...chatSource,
          chatId,
          aiChatItemDataId,
          interruptId: answeredInterruptId,
          tx
        });
        if (deletedCount === 0) {
          throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
        }
        await updateChatItemInteractiveCardStatus({
          ...chatSource,
          chatId,
          aiChatItemDataId,
          interruptIds: [answeredInterruptId],
          fromStatus: 'pending',
          toStatus: 'submitted',
          tx
        });
        if (remainingInterruptIds.length > 0) {
          await updateChatItemInteractiveCardStatus({
            ...chatSource,
            chatId,
            aiChatItemDataId,
            interruptIds: remainingInterruptIds,
            fromStatus: 'pending',
            toStatus: 'expired',
            tx
          });
        }
      } else {
        await sealLegacyTailInteractiveInTx({
          ...chatSource,
          chatId,
          tx,
          expirePendingCards: Boolean(params.clearStaleCheckpoint)
        });

        if (params.clearStaleCheckpoint) {
          await chatCheckpointService.deleteByChat({
            ...chatSource,
            chatId,
            tx
          });
        }
      }

      await chatItemRepo.createMany({
        items: [
          {
            teamId: String(teamId),
            tmbId: String(tmbId),
            chatId,
            ...chatSource,
            ...userPayload
          },
          {
            teamId: String(teamId),
            tmbId: String(tmbId),
            chatId,
            ...chatSource,
            ...aiPlaceholder
          }
        ],
        tx
      });

      // Human 消息已在此事务内首次持久化，必须同事务转正其携带的附件：
      // 若附件已被 Cron 认领待删则中止提交，避免后续工作流执行期/失败后留下指向已删对象的消息引用。
      await persistChatFiles({
        contents: [userPayload],
        tx
      });
    },
    { repos: roundRepos }
  );

  return {
    shouldGenerateTitle
  };
};

/**
 * 追加新普通轮次或取消活跃交互前仅投影交互子字段定格尾部升级前无 status 旧卡（并清理损坏非对象值），
 * 按下标更新以保留兄弟字段并避免大字段回传；返回本次实际由 `pending` 置为 `expired` 的非展示型 `interruptId` 列表。
 */
export const sealLegacyTailInteractiveInTx = async ({
  sourceType,
  sourceId,
  chatId,
  tx,
  expirePendingCards = false
}: ChatSourceParams & {
  chatId: string;
  tx?: DbSession;
  expirePendingCards?: boolean;
}): Promise<string[]> => {
  const chatItemRepo = injectRepo(ChatItemRepoToken);
  const tailItem = await chatItemRepo.findLatestActiveInteractiveTail({
    sourceType,
    sourceId: String(sourceId),
    chatId,
    tx
  });
  if (!tailItem) return [];

  const updates = buildTailInteractiveSealPatches({
    tailItem,
    expireOpenCards: false,
    expirePendingCards
  });
  if (updates.length === 0) return [];

  const patched = await chatItemRepo.patchValueInteractiveEntries({
    id: tailItem._id,
    updates,
    tx
  });
  if (!patched) return [];

  const expiredIds = new Set<string>();
  for (const patch of updates) {
    if (patch.interactive?.status !== 'expired') continue;
    const rawEntry = tailItem.value?.[patch.index];
    if (
      !isPlainRecord(rawEntry) ||
      rawEntry.displayOnly ||
      !isPlainRecord(rawEntry.interactive) ||
      rawEntry.interactive.status !== 'pending'
    ) {
      continue;
    }
    expiredIds.add(patch.interactive.interruptId);
  }
  return Array.from(expiredIds);
};

/** 按 aiChatItemDataId 与 interruptIds 原子更新持久化交互卡片状态（支持事务 tx，免整条消息读写）。 */
export const updateChatItemInteractiveCardStatus = async ({
  sourceType,
  sourceId,
  chatId,
  aiChatItemDataId,
  interruptIds,
  fromStatus,
  toStatus,
  tx
}: ChatSourceParams & {
  chatId: string;
  aiChatItemDataId: string;
  interruptIds: readonly string[];
  fromStatus: InteractiveCardStatus;
  toStatus: InteractiveCardStatus;
  tx?: DbSession;
}) => {
  if (interruptIds.length === 0) return;
  await injectRepo(ChatItemRepoToken).updateInteractiveCardStatus({
    sourceType,
    sourceId: String(sourceId),
    chatId,
    aiChatItemDataId,
    interruptIds,
    fromStatus,
    toStatus,
    tx
  });
};

/**
 * 原子回滚尚未开跑的 `query` 交互续跑预创建轮次（`prepareChatRound` 消费断点的严格逆操作）：
 * 当入队失败、护栏 ① 排队超时 503 或 `v1` 开跑前主动断连导致本轮从未执行时，
 * 同事务软删未使用的空白 Human/AI 占位、恢复原交互卡片 `'pending'` 状态并重建原断点，
 * 确保客户端携带原 `interruptId` 重试时可无缝续跑而不命中断点过期错误。
 */
export const rollbackUnstartedQueryInteractiveRound = async ({
  sourceType,
  sourceId,
  chatId,
  responseChatItemId,
  activeCheckpoint,
  answeringInterrupt,
  fenceRunId
}: ChatSourceParams & {
  chatId: string;
  responseChatItemId: string;
  activeCheckpoint: ChatCheckpointDomainDTO;
  answeringInterrupt: PendingInterruptEntry;
  fenceRunId?: string;
}): Promise<boolean> => {
  if (isSkipSaveChatId(chatId)) return false;

  const chatSource = {
    sourceType,
    sourceId: String(sourceId)
  };
  const chatItemRepo = injectRepo(ChatItemRepoToken);
  const remainingInterruptIds = activeCheckpoint.pendingInterrupts
    .map((entry) => entry.interruptId)
    .filter((id) => id !== answeringInterrupt.interruptId);

  return runInTransaction(
    async (tx): Promise<boolean> => {
      // 安全守卫（串行事务读）：
      // 1. 预创建的 AI 占位仍完全空白（未开跑）；
      // 2. 会话尚未产生新断点；
      // 3. 当前会话最新未删除消息仍为本轮 responseChatItemId（防后续 B 轮普通预写启动后被迟到回滚干扰）。
      const aiPlaceholder = await chatItemRepo.findByDataId({
        ...chatSource,
        chatId,
        dataId: responseChatItemId,
        obj: ChatRoleEnum.AI,
        fields: ['value', 'errorMsg'],
        tx
      });
      const existingCheckpoint = await chatCheckpointService.findByChat({
        ...chatSource,
        chatId,
        tx
      });
      const [latestActiveItem] = await chatItemRepo.listByChat({
        ...chatSource,
        chatId,
        includeDeleted: false,
        fields: ['dataId'],
        sortDirection: 'desc',
        limit: 1,
        tx
      });
      const value = Array.isArray(aiPlaceholder?.value) ? aiPlaceholder.value : [];
      if (
        !aiPlaceholder ||
        value.length > 0 ||
        Boolean(aiPlaceholder.errorMsg) ||
        existingCheckpoint ||
        latestActiveItem?.dataId !== responseChatItemId
      ) {
        return false;
      }

      // 首次修改前先做 chats 围栏条件写：若新轮次已预写 genRunId 或本轮已封口，整笔跳过绝不篡改占位/卡片/断点。
      const roundMatched = await injectRepo(ChatRepoToken).markRoundFailed({
        ...chatSource,
        chatId,
        ...(fenceRunId ? { fenceRunId } : {}),
        tx
      });
      if (fenceRunId && !roundMatched) {
        return false;
      }

      // 将确认未开跑的 Human/AI 占位原位改名至归档 dataId 后再软删，释放原始 responseChatItemId 供客户端原样重试
      // （确保 findExistingDataId 与 finalizePreparedItem 均只命中新重试记录，同时保留正常消息防重保护）。
      const archivedDataId = `__cancelled_${responseChatItemId}_${getNanoid(8)}`;
      await chatItemRepo.finalizePreparedItem({
        ...chatSource,
        chatId,
        dataId: responseChatItemId,
        obj: ChatRoleEnum.Human,
        data: { dataId: archivedDataId },
        tx
      });
      await chatItemRepo.finalizePreparedItem({
        ...chatSource,
        chatId,
        dataId: responseChatItemId,
        obj: ChatRoleEnum.AI,
        data: { dataId: archivedDataId },
        tx
      });
      await chatItemRepo.softDeleteByDataIds({
        ...chatSource,
        chatId,
        dataIds: [archivedDataId],
        tx
      });

      await updateChatItemInteractiveCardStatus({
        ...chatSource,
        chatId,
        aiChatItemDataId: activeCheckpoint.aiChatItemDataId,
        interruptIds: [answeringInterrupt.interruptId],
        fromStatus: 'submitted',
        toStatus: 'pending',
        tx
      });

      if (remainingInterruptIds.length > 0) {
        await updateChatItemInteractiveCardStatus({
          ...chatSource,
          chatId,
          aiChatItemDataId: activeCheckpoint.aiChatItemDataId,
          interruptIds: remainingInterruptIds,
          fromStatus: 'expired',
          toStatus: 'pending',
          tx
        });
      }

      await chatCheckpointService.saveSuspendedCheckpoint({
        teamId: activeCheckpoint.teamId,
        ...chatSource,
        chatId,
        aiChatItemDataId: activeCheckpoint.aiChatItemDataId,
        usageId: activeCheckpoint.usageId,
        appVersionId: activeCheckpoint.appVersionId,
        scopes: activeCheckpoint.scopes,
        pendingInterrupts: activeCheckpoint.pendingInterrupts,
        tx
      });

      return true;
    },
    { repos: [ChatRepoToken, ChatItemRepoToken, ChatCheckpointRepoToken] }
  );
};

/**
 * 业务入口进入 workflow 前的唯一准备方法。
 *
 * 先抢占 Redis 生成租约，持锁后再从 chat_checkpoints 解析权威活跃断点：
 * - 显式传入已失效或不匹配的 interruptId 时立即抛 UserError 并释放租约，绝不静默降级为普通对话；
 * - submit 续跑先校验承载 AI 消息（deleteTime: null）存在，再通过租约句柄原子更新 recovery 为 reusePreviousAi；
 * - query 续跑与普通新轮次预创建 Human/AI 占位记录，准备失败立即释放已获取的租约。
 */
export const preChatRound = async (params: PreChatRoundParams): Promise<PreChatRoundResult> => {
  const chatId = resolvePreChatRoundChatId(params.chatId);
  const responseChatItemId = params.responseChatItemId || getNanoid(24);
  const shouldPersistChatRound = !isSkipSaveChatId(chatId);
  const shouldResolveCheckpoint = params.resolveInteractiveCheckpoint ?? true;

  const runEntryModerationWithStop = async ({
    moderationResponseChatItemId,
    runId,
    answeringInterrupts,
    isSubmitResume = false
  }: {
    moderationResponseChatItemId: string;
    runId?: string;
    answeringInterrupts?: readonly AnsweringInterruptInput[];
    isSubmitResume?: boolean;
  }): Promise<{ stopped: boolean }> => {
    const entryStopController = await createChatStopController({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatId,
      ...(runId ? { runId } : {})
    });
    let stopped = false;
    try {
      // 当本轮以结构化 interruptAnswers 恢复时，确保整批全部答卷（剔除密码字段避免明文/密文外发审核）均纳入入口审核。
      const structuredItems = answeringInterrupts?.filter((item) => item.isStructuredAnswer);
      const structuredAnswerText =
        structuredItems && structuredItems.length > 0
          ? formatInterruptAnswersText(structuredItems, { omitPasswordFields: true })
          : params.interruptAnswers && params.interruptAnswers.length > 0
            ? formatInterruptAnswersText(params.interruptAnswers)
            : '';
      const moderationQuery = (() => {
        // submit 续跑的权威输入即结构化答卷（不落库新 Human 文本）：直接剥离原始 text 项，仅保留非 text 项 + 脱敏后的答卷文本，
        // 避免私有文件 URL 脱敏或 v1/v2 messages 格式差异导致明文密码泄入审核。
        if (isSubmitResume && structuredItems && structuredItems.length > 0) {
          const nonTextValues = params.userContent.value.filter((item) => !item.text);
          return structuredAnswerText
            ? [...nonTextValues, { text: { content: structuredAnswerText } }]
            : nonTextValues;
        }
        if (!structuredAnswerText) return params.userContent.value;
        const alreadyCovered = params.userContent.value.some(
          (item) => item.text?.content === structuredAnswerText
        );
        return alreadyCovered
          ? params.userContent.value
          : [...params.userContent.value, { text: { content: structuredAnswerText } }];
      })();
      try {
        await checkEntryModeration({
          query: moderationQuery,
          variables: params.variables,
          signal: entryStopController.stopSignal,
          context: {
            teamId: params.teamId,
            tmbId: params.tmbId,
            appId: params.sourceId,
            chatId,
            responseChatItemId: moderationResponseChatItemId,
            requestId: params.requestId
          }
        });
      } catch (error) {
        if (error instanceof UserError && isModerationBlockErrorMessage(error.message)) {
          throw new ChatEntryModerationError(error.message);
        }
        throw error;
      }

      stopped = entryStopController.checkIsStopping();
      if (!stopped) {
        markEntryModerationChecked({
          chatId,
          responseChatItemId: moderationResponseChatItemId,
          variablesChecked: params.variables !== undefined
        });
      }
      return { stopped };
    } finally {
      if (stopped) {
        // 入口审核阶段已被主动停止，不再进入执行阶段；释锁前立即清理本轮停止标记，避免污染下一轮。
        await entryStopController.cleanup();
      } else {
        // 审核通过时仅关闭当前监听器，保留紧邻写入的停止标记供下游执行阶段读取。
        entryStopController.dispose();
      }
    }
  };

  if (!shouldPersistChatRound) {
    if (
      params.interruptId?.trim() ||
      (params.interruptAnswers && params.interruptAnswers.length > 0)
    ) {
      throw new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR);
    }
    const runId = params.runId || randomUUID();
    const epoch = 1;
    // 不落库的入口没有 lease，先在入口审核前重置上一轮遗留信号，再监听本轮审核期间的停止请求。
    await delAgentRuntimeStopSign({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatId
    });
    const { stopped } = await runEntryModerationWithStop({
      moderationResponseChatItemId: responseChatItemId,
      runId
    });
    return {
      chatId,
      responseChatItemId,
      runId,
      epoch,
      entryModerationChecked: {
        queryChecked: !stopped,
        variablesChecked: !stopped && params.variables !== undefined
      },
      shouldPersistChatRound: false,
      shouldFinalizePreparedRound: false,
      ...(stopped ? { stopped: true } : {})
    };
  }

  // 1. 先抢占生成租约并按快照清理上一轮遗留停止标记，持锁后再读取权威断点。
  const runId = params.runId || randomUUID();
  const epoch = 1;
  const generationToken = randomUUID();
  const isExplicitInterruptResume = Boolean(
    params.interruptId?.trim() || (params.interruptAnswers && params.interruptAnswers.length > 0)
  );
  let lease: Awaited<ReturnType<typeof tryStartChatGenerationLease>>;
  try {
    lease = await tryStartChatGenerationLease({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatId,
      responseChatItemId,
      leaseToken: generationToken,
      runId,
      epoch,
      streamResumeEnabled: params.stream ?? true,
      // 显式交互恢复依赖生成租约互斥：Redis 异常时严禁降级为空句柄绕过在途运行。
      fallbackOnError: !isExplicitInterruptResume
    });
  } catch (error) {
    if (error instanceof ChatGeneratingConflictError) {
      throw error;
    }
    throw ChatErrEnum.chatIsGenerating;
  }
  if (!lease) throw ChatErrEnum.chatIsGenerating;
  if (isExplicitInterruptResume && (!lease.getLeaseValue() || lease.leaseLostSignal.aborted)) {
    await lease.releaseIfOwned().catch(() => undefined);
    throw ChatErrEnum.chatIsGenerating;
  }

  const hasConfirmedLease = lease.getLeaseValue().length > 0;
  // 返回三态租约归属：确认持租（owned）、已失租或被他轮占用（lost）、Redis 降级未能确认（unconfirmed）。
  // 即使获取阶段降级（hasConfirmedLease=false），仍主动查一次 Redis：若 Redis 已恢复并显示他轮持租即判 lost，
  // 否则返回 unconfirmed，禁止覆盖 Mongo 中另一轮未终结的活跃锚点。
  const verifyLeaseOwnership = async (): Promise<PublishSourceOwnershipState> => {
    if (lease.leaseLostSignal.aborted) return 'lost';
    try {
      const state = await getChatGenerationLeaseState({
        sourceType: params.sourceType,
        sourceId: params.sourceId,
        chatId,
        fallbackOnError: false
      });
      if (
        state.status === ChatGenerateStatusEnum.generating &&
        state.token === generationToken &&
        (state.runId === undefined || state.runId === runId)
      ) {
        return 'owned';
      }
      if (state.status === ChatGenerateStatusEnum.generating) {
        return 'lost';
      }
      return hasConfirmedLease ? 'lost' : 'unconfirmed';
    } catch {
      return hasConfirmedLease ? 'lost' : 'unconfirmed';
    }
  };

  try {
    const isLeaseConfirmed = () => Boolean(lease.getLeaseValue() && !lease.leaseLostSignal.aborted);
    const resolvedCheckpoint = shouldResolveCheckpoint
      ? await chatCheckpointService.resolveForResume({
          sourceType: params.sourceType,
          sourceId: params.sourceId,
          chatId,
          teamId: params.teamId,
          interruptId: params.interruptId,
          interruptAnswers: params.interruptAnswers,
          appVersionId: params.appVersionId,
          resolveAuthoritativeAppVersionId:
            params.sourceType === ChatSourceTypeEnum.app && params.source !== ChatSourceEnum.test
              ? () => getAppPublishedVersionId({ appId: String(params.sourceId) })
              : undefined,
          // 仅当本轮已确认抢占到全新真实 Redis 生成租约时，先清理原已死 Worker 遗留的孤儿 activeRun；
          // 期间失租或发现新 Worker 已接管写入 activeRun 一律 Fail-Closed 抛 409，绝不透传残留 activeRun。
          onStaleActiveRun: isLeaseConfirmed()
            ? async (staleCheckpoint) => {
                if (lease.leaseLostSignal.aborted) throw ChatErrEnum.chatIsGenerating;
                const staleRunId = staleCheckpoint.activeRun?.runId;
                const checkpointRepo = injectRepo(ChatCheckpointRepoToken);
                if (!staleRunId || !checkpointRepo.clearActiveRun) return staleCheckpoint;
                const ckptScope = {
                  sourceType: params.sourceType,
                  sourceId: String(params.sourceId),
                  chatId
                };
                await checkpointRepo.clearActiveRun({ ...ckptScope, runId: staleRunId });
                let nextCheckpoint = await chatCheckpointService.findByChat({
                  ...ckptScope,
                  teamId: params.teamId
                });
                if (
                  nextCheckpoint &&
                  !nextCheckpoint.activeRun &&
                  nextCheckpoint.pendingInterrupts.length === 0 &&
                  !lease.leaseLostSignal.aborted
                ) {
                  const deleted = await chatCheckpointService.deleteByChat({
                    ...ckptScope,
                    version: nextCheckpoint.version ?? 0,
                    requireNoActiveRun: true
                  });
                  nextCheckpoint =
                    deleted > 0
                      ? null
                      : await chatCheckpointService.findByChat({
                          ...ckptScope,
                          teamId: params.teamId
                        });
                }
                if (lease.leaseLostSignal.aborted || nextCheckpoint?.activeRun) {
                  throw ChatErrEnum.chatIsGenerating;
                }
                return nextCheckpoint;
              }
            : undefined,
          // 持租期间确认断点落后于权威发布版本时，仅按该旧断点精确身份（aiChatItemDataId + appVersionId + version + activeRun:null）
          // 条件作废旧断点与旧卡片，绝不删改并发新版本轮次的断点或热运行状态。
          onVersionMismatch: async (staleCheckpoint) => {
            if (
              staleCheckpoint.activeRun ||
              !lease.getLeaseValue() ||
              lease.leaseLostSignal.aborted
            ) {
              return;
            }
            await runInTransaction(
              async (tx) => {
                if (lease.leaseLostSignal.aborted) return;
                const deletedCount = await chatCheckpointService.deleteByChat({
                  sourceType: params.sourceType,
                  sourceId: params.sourceId,
                  chatId,
                  aiChatItemDataId: staleCheckpoint.aiChatItemDataId,
                  ...(staleCheckpoint.pendingInterrupts[0]?.interruptId
                    ? { interruptId: staleCheckpoint.pendingInterrupts[0].interruptId }
                    : {}),
                  appVersionId: staleCheckpoint.appVersionId,
                  version: staleCheckpoint.version ?? 0,
                  requireNoActiveRun: true,
                  tx
                });
                if (deletedCount === 0) return;
                await updateChatItemInteractiveCardStatus({
                  sourceType: params.sourceType,
                  sourceId: params.sourceId,
                  chatId,
                  aiChatItemDataId: staleCheckpoint.aiChatItemDataId,
                  interruptIds: staleCheckpoint.pendingInterrupts.map((entry) => entry.interruptId),
                  fromStatus: 'pending',
                  toStatus: 'expired',
                  tx
                });
              },
              { repos: [ChatCheckpointRepoToken, ChatItemRepoToken] }
            );
          }
        })
      : ({ kind: 'none' } as const);

    // 异步解析期间失租立即 Fail-Closed；隐式断点恢复或命中在途 activeRun 外壳时同样必须确认持有有效租约。
    if (lease.leaseLostSignal.aborted) {
      throw ChatErrEnum.chatIsGenerating;
    }
    if (!isLeaseConfirmed()) {
      if (resolvedCheckpoint.kind === 'resume') {
        throw ChatErrEnum.chatIsGenerating;
      }
      if (shouldResolveCheckpoint) {
        const activeRun =
          (await injectRepo(ChatCheckpointRepoToken).findActiveRunByChat?.({
            sourceType: params.sourceType,
            sourceId: String(params.sourceId),
            chatId,
            teamId: params.teamId
          })) ?? null;
        if (activeRun) {
          throw ChatErrEnum.chatIsGenerating;
        }
      }
    }

    if (resolvedCheckpoint.kind === 'resume' && resolvedCheckpoint.answeringInterrupts.length > 1) {
      const hasQueryMode = resolvedCheckpoint.answeringInterrupts.some(
        (item) => getInteractiveContinuationMode(item.entry.prompt.type) === 'query'
      );
      if (hasQueryMode) {
        throw new UserError('Query-mode interactive prompts must be answered individually');
      }
    }

    params.validateResolvedCheckpoint?.(
      resolvedCheckpoint.kind === 'resume'
        ? {
            activeCheckpoint: resolvedCheckpoint.checkpoint,
            answeringInterrupt: resolvedCheckpoint.answeringInterrupt,
            answeringInterrupts: resolvedCheckpoint.answeringInterrupts
          }
        : {}
    );

    /** 入口审核期间收到主动停止时，在释放租约前同事务将未答卡片置为 expired 并删除断点，不落库未审输入。 */
    const closeStoppedCheckpointInTx = async () => {
      if (resolvedCheckpoint.kind !== 'resume') return;
      const { checkpoint } = resolvedCheckpoint;
      await runInTransaction(
        async (tx) => {
          const deletedCount = await chatCheckpointService.deleteByChat({
            sourceType: params.sourceType,
            sourceId: params.sourceId,
            chatId,
            aiChatItemDataId: checkpoint.aiChatItemDataId,
            tx
          });
          if (deletedCount === 0) return;
          await updateChatItemInteractiveCardStatus({
            sourceType: params.sourceType,
            sourceId: params.sourceId,
            chatId,
            aiChatItemDataId: checkpoint.aiChatItemDataId,
            interruptIds: checkpoint.pendingInterrupts.map((entry) => entry.interruptId),
            fromStatus: 'pending',
            toStatus: 'expired',
            tx
          });
        },
        { repos: [ChatCheckpointRepoToken, ChatItemRepoToken] }
      );
    };

    if (
      resolvedCheckpoint.kind === 'resume' &&
      getInteractiveContinuationMode(resolvedCheckpoint.answeringInterrupt.prompt.type) === 'submit'
    ) {
      const { checkpoint, answeringInterrupt, answeringInterrupts } = resolvedCheckpoint;
      const previousAiItem = await injectRepo(ChatItemRepoToken).findActiveRefByDataId({
        sourceType: params.sourceType,
        sourceId: String(params.sourceId),
        chatId,
        dataId: checkpoint.aiChatItemDataId,
        obj: ChatRoleEnum.AI
      });

      if (!previousAiItem?.dataId) {
        throw new Error(`Interactive continue chat item not found: ${chatId}`);
      }

      // 原子将本轮租约 recovery 切为 reusePreviousAi，保持 409 冲突恢复目标与后续续租/释放 token 一致。
      const recoveryUpdated = await lease.updateRecovery({ reusePreviousAi: true });
      if (!recoveryUpdated || lease.leaseLostSignal.aborted) {
        throw ChatErrEnum.chatIsGenerating;
      }

      const { stopped: stoppedDuringEntryModeration } = await runEntryModerationWithStop({
        moderationResponseChatItemId: previousAiItem.dataId,
        runId,
        answeringInterrupts,
        isSubmitResume: true
      });
      if (stoppedDuringEntryModeration) {
        await closeStoppedCheckpointInTx();
        await lease.release();
        return {
          chatId,
          responseChatItemId: previousAiItem.dataId,
          runId,
          epoch,
          shouldPersistChatRound: false,
          shouldFinalizePreparedRound: false,
          stopped: true
        };
      }

      const chatEpochArmed = supportsChatGenerationEpoch();
      // 交互续跑复用原 AI，先确认记录有效，再在 preChat 中记录本次来源（支持代次 CAS 时同步预锚定 genRunId）。
      const publishSource = await updateChatPublishSource({
        ...params,
        chatId,
        ...(chatEpochArmed ? { genRunId: runId, verifyOwnership: verifyLeaseOwnership } : {})
      });

      return {
        chatId,
        responseChatItemId: previousAiItem.dataId,
        runId,
        epoch,
        chatEpochArmed,
        generationToken,
        releaseGenerationLease: lease.release,
        releaseGenerationLeaseIfOwned: lease.releaseIfOwned,
        handoffGenerationLease: lease.handoff,
        getGenerationLeaseValue: lease.getLeaseValue,
        getGenerationLeaseRecovery: lease.getRecovery,
        generationLeaseLostSignal: lease.leaseLostSignal,
        entryModerationChecked: {
          queryChecked: true,
          variablesChecked: params.variables !== undefined
        },
        shouldGenerateTitle: false,
        publishSource,
        shouldPersistChatRound: true,
        shouldFinalizePreparedRound: false,
        activeCheckpoint: checkpoint,
        answeringInterrupt,
        answeringInterrupts
      };
    }

    const { stopped: stoppedDuringEntryModeration } = await runEntryModerationWithStop({
      moderationResponseChatItemId: responseChatItemId,
      runId,
      answeringInterrupts:
        resolvedCheckpoint.kind === 'resume' ? resolvedCheckpoint.answeringInterrupts : undefined
    });
    if (stoppedDuringEntryModeration) {
      await closeStoppedCheckpointInTx();
      await lease.release();
      return {
        chatId,
        responseChatItemId,
        shouldPersistChatRound: false,
        shouldFinalizePreparedRound: false,
        stopped: true
      };
    }

    await validateChatRoundDataIds({
      sourceType: params.sourceType,
      sourceId: params.sourceId,
      chatId,
      userContent: params.userContent,
      responseChatItemId
    });

    const chatEpochArmed = supportsChatGenerationEpoch();
    const publishSource = await updateChatPublishSource({
      ...params,
      chatId,
      ...(chatEpochArmed ? { genRunId: runId, verifyOwnership: verifyLeaseOwnership } : {})
    });

    const preparedChatRound = await prepareChatRound({
      ...params,
      chatId,
      responseChatItemId,
      ...(resolvedCheckpoint.kind === 'resume'
        ? {
            consumedQueryCheckpoint: {
              aiChatItemDataId: resolvedCheckpoint.checkpoint.aiChatItemDataId,
              answeredInterruptId: resolvedCheckpoint.answeringInterrupt.interruptId,
              remainingInterruptIds: resolvedCheckpoint.checkpoint.pendingInterrupts
                .map((entry) => entry.interruptId)
                .filter((id) => id !== resolvedCheckpoint.answeringInterrupt.interruptId)
            }
          }
        : {
            clearStaleCheckpoint: true
          })
    });

    const titleGeneration = (() => {
      if (params.deferTitleGeneration || !preparedChatRound.shouldGenerateTitle) return;

      return syncGeneratedChatTitleFromUserContent({
        sourceType: params.sourceType,
        sourceId: params.sourceId,
        chatId,
        teamId: params.teamId,
        userContent: params.userContent,
        shouldGenerateTitle: preparedChatRound.shouldGenerateTitle,
        fixedTitle: params.fixedTitle,
        locale: params.locale
      });
    })();

    return {
      chatId,
      responseChatItemId,
      runId,
      epoch,
      chatEpochArmed,
      generationToken,
      releaseGenerationLease: lease.release,
      releaseGenerationLeaseIfOwned: lease.releaseIfOwned,
      handoffGenerationLease: lease.handoff,
      getGenerationLeaseValue: lease.getLeaseValue,
      getGenerationLeaseRecovery: lease.getRecovery,
      generationLeaseLostSignal: lease.leaseLostSignal,
      entryModerationChecked: {
        queryChecked: true,
        variablesChecked: params.variables !== undefined
      },
      shouldGenerateTitle: preparedChatRound.shouldGenerateTitle,
      publishSource,
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true,
      titleGeneration,
      ...(resolvedCheckpoint.kind === 'resume'
        ? {
            activeCheckpoint: resolvedCheckpoint.checkpoint,
            answeringInterrupt: resolvedCheckpoint.answeringInterrupt,
            answeringInterrupts: resolvedCheckpoint.answeringInterrupts
          }
        : {})
    };
  } catch (error) {
    // DAL I3：事务提交结果未知（如 OceanBase 6225）时绝不释放租约，移交交由 TTL 保护并发核验窗口。
    if (isDbTransactionOutcomeUnknownError(error)) {
      lease.handoff();
    } else {
      await lease.release();
    }
    // 附件已在定时回收窗口被认领待删时，对外收敛为可读的附件过期重传提示。
    if (
      error instanceof S3TtlClaimedForDeletionError ||
      (typeof error === 'object' &&
        error !== null &&
        'name' in error &&
        error.name === 'S3TtlClaimedForDeletionError')
    ) {
      throw createChatFileExpiredError(error);
    }
    throw error;
  }
};
