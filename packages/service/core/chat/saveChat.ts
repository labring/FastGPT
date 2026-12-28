import type { ChatPublishSourceType } from '@fastgpt/global/core/chat/publishSource/type';
import type {
  AIChatItemType,
  AIChatItemValueItemType,
  ChatSummaryType,
  UserChatItemType
} from '@fastgpt/global/core/chat/type';
import {
  ChatSourceEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum,
  isSkipSaveChatId
} from '@fastgpt/global/core/chat/constants';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { getAppChatConfig } from '@fastgpt/global/common/app/chat';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import { pushChatLog } from './pushChatLog';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError, isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession, DialectAwareRepoToken } from '@fastgpt/dal/db/types';
import { AppChatLogRepoToken } from '@fastgpt/dal/db/repos/appChatLog/repo';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import type { ChatGenerationEpochGuard } from '@fastgpt/dal/db/repos/chat/repo.type';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type {
  ChatItemInteractiveEntryPatch,
  ChatItemProjectedDTO
} from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import type { PersistedInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { getInteractiveContinuationMode } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import { ChatSourceReadSchema } from '@fastgpt/global/core/chat/schema';
import { getLogger, LogCategories } from '../../common/logger';
import {
  chatValue2RuntimePrompt,
  hasAIChatSemanticValue,
  mergeResumedAssistantValues
} from '@fastgpt/global/core/chat/adapt';
import { getErrText } from '@fastgpt/global/common/error/utils';
import {
  applyInteractiveAnswerToPersistedCard,
  extractPersistedUserInputFileKeys
} from './interactiveCard';
import type { WorkflowRuntimeSummaryType } from '../workflow/dispatch/type';
import {
  getPreparedRoundDataIds,
  stripUserContentFileUrls,
  updateChatItemInteractiveCardStatus
} from './utils/prepare';
import {
  collectPersistChatFileKeys,
  persistChatFiles,
  toChatFilePersistError
} from './utils/persistChatFiles';
import type { ChatSourceParams } from './source';
import { mergeWorkflowMemories } from '../workflow/memory/utils';
import {
  APP_SANDBOX_ENABLED_CHAT_METADATA_KEY,
  SANDBOX_USER_ID_CHAT_METADATA_KEY
} from '@fastgpt/global/core/ai/sandbox/constants';
import { getStoredChatSandboxUserId } from '../ai/sandbox/utils/id';
import { normalizeOriginIp } from '@fastgpt/global/core/app/logs/utils';
import { chatCheckpointService } from '../workflow/checkpoint/service';
import type { AnsweringInterruptInput, WorkflowSuspendResult } from '../workflow/checkpoint/type';
import { isPreparedAiItemCommitted, PREPARED_AI_INSPECTION_FIELDS } from './generationEpoch';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';

const logger = getLogger(LogCategories.MODULE.CHAT);

export type ChatSystemMetadata = {
  originIp?: string;
  [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]?: boolean;
  [SANDBOX_USER_ID_CHAT_METADATA_KEY]?: string;
};

export type Props = ChatSourceParams & {
  chatId: string;
  versionId?: string;
  teamId: string;
  tmbId: string;
  nodes: StoreNodeItemType[];
  appChatConfig?: AppChatConfigType;
  variables?: Record<string, any>;
  source: `${ChatSourceEnum}`;
  publishSource?: ChatPublishSourceType;
  sourceName?: string;
  outLinkUid?: string;
  userContent: UserChatItemType & { dataId?: string };
  aiContent: AIChatItemType & { dataId?: string };
  /** 客户端/调用方透传的自定义元数据，合并时不得覆盖服务端保留字段。 */
  metadata?: Record<string, any>;
  /** 服务端可信的系统元数据（如 originIp、调试沙盒标记），优先级高于客户端 metadata。 */
  systemMetadata?: ChatSystemMetadata;
  /** 当前 workflow 的统一摘要，包含错误、积分、引用和 LLM-only token。 */
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
  durationSeconds: number; //s
  errorMsg?: string;
  /** 本轮恢复所依赖的权威活跃断点（query 恢复走 finalizeChatRound 或 submit 恢复走 updateInteractiveChat）。 */
  activeCheckpoint?: ChatCheckpointDomainDTO;
  /** 本轮正在回答的目标中断项（单中断兼容）。 */
  answeringInterrupt?: PendingInterruptEntry;
  /** 本轮并发回答的中断列表（支持单中断与多中断按 interruptId 携带独立载荷）。 */
  answeringInterrupts?: AnsweringInterruptInput[];
  /** 本轮执行命中挂起或存在 carryover 时，由引擎返回的新断点载荷。 */
  workflowSuspendResult?: WorkflowSuspendResult;
  /** 本轮关联的 usageId，挂起时写入断点供后续续跑复用。 */
  usageId?: string;
  /** 本轮因用户主动停止而中止时为 true，同事务立即删除活跃断点并将未完成卡片置为 expired。 */
  stopped?: boolean;
  /** 可选：多代次运行 CAS 守卫（校验 chats.genRunId 与 chats.genEpoch）；失配时整轮静默放弃并不推进统计。 */
  generationGuard?: ChatGenerationEpochGuard;
  /** 可选：未启用 `generationGuard` 时在获取 `chats` 写锁后的同一事务内复核 AI 占位仍为空态，已定稿则回滚并触发 `onGenerationConflict`。 */
  onlyIfPending?: boolean;
  /** 可选：generationGuard CAS 或 `onlyIfPending` 失配时的回调通知（供 Worker 抑制后置计费/外链回调与重复写流）。 */
  onGenerationConflict?: () => void;
};

export type UpdateInteractiveChatProps = Props & {
  activeCheckpoint: ChatCheckpointDomainDTO;
  answeringInterrupt: PendingInterruptEntry;
  answeringInterrupts?: AnsweringInterruptInput[];
  shouldFinalizePreparedRound?: boolean;
};

const resolveEffectiveAnsweringInterrupts = ({
  answeringInterrupt,
  answeringInterrupts
}: {
  answeringInterrupt?: PendingInterruptEntry;
  answeringInterrupts?: AnsweringInterruptInput[];
}): AnsweringInterruptInput[] => {
  if (answeringInterrupts && answeringInterrupts.length > 0) {
    return answeringInterrupts;
  }
  if (answeringInterrupt) {
    return [{ entry: answeringInterrupt }];
  }
  return [];
};

const getActivePendingInterruptIds = ({
  stopped,
  workflowSuspendResult
}: {
  stopped?: boolean;
  workflowSuspendResult?: WorkflowSuspendResult;
}): ReadonlySet<string> =>
  stopped
    ? new Set()
    : new Set(workflowSuspendResult?.pendingInterrupts.map((entry) => entry.interruptId) ?? []);

const expirePendingInteractiveValues = (
  values?: AIChatItemValueItemType[],
  activePendingIds: ReadonlySet<string> = new Set()
): AIChatItemValueItemType[] | undefined => {
  if (
    !values?.some(
      (item) =>
        item.interactive?.status === 'pending' &&
        !activePendingIds.has(item.interactive.interruptId)
    )
  ) {
    return values;
  }
  return values.map((item) =>
    item.interactive?.status === 'pending' && !activePendingIds.has(item.interactive.interruptId)
      ? {
          ...item,
          interactive: {
            ...item.interactive,
            status: 'expired'
          }
        }
      : item
  );
};

/** 在同一事务内同步会话断点生命周期：Stop 立即物理删除并闭合卡片、新挂起原位覆写、完成立即物理删除。 */
const syncChatCheckpointInTx = async ({
  teamId,
  sourceType,
  sourceId,
  chatId,
  aiChatItemDataId,
  usageId,
  appVersionId,
  activeCheckpoint,
  answeringInterrupt,
  answeringInterrupts,
  workflowSuspendResult,
  stopped,
  tx
}: {
  teamId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  aiChatItemDataId: string;
  usageId?: string;
  appVersionId?: string;
  activeCheckpoint?: ChatCheckpointDomainDTO;
  answeringInterrupt?: PendingInterruptEntry;
  answeringInterrupts?: AnsweringInterruptInput[];
  workflowSuspendResult?: WorkflowSuspendResult;
  stopped?: boolean;
  tx: DbSession;
}) => {
  const effectiveAnswers = resolveEffectiveAnsweringInterrupts({
    answeringInterrupt,
    answeringInterrupts
  });
  const answeredInterruptIds = new Set<string>(
    effectiveAnswers.length > 0
      ? effectiveAnswers.map((item) => item.entry.interruptId)
      : activeCheckpoint?.pendingInterrupts[0]
        ? [activeCheckpoint.pendingInterrupts[0].interruptId]
        : []
  );

  // query 模式真实回答后同事务将原 AI 提问卡落盘为 submitted，确保与未提交过期卡严格区分。
  if (activeCheckpoint) {
    const queryAnsweredIds =
      effectiveAnswers.length > 0
        ? effectiveAnswers
            .filter((item) => getInteractiveContinuationMode(item.entry.prompt.type) === 'query')
            .map((item) => item.entry.interruptId)
        : activeCheckpoint.pendingInterrupts[0] &&
            getInteractiveContinuationMode(activeCheckpoint.pendingInterrupts[0].prompt.type) ===
              'query'
          ? [activeCheckpoint.pendingInterrupts[0].interruptId]
          : [];
    if (queryAnsweredIds.length > 0) {
      await updateChatItemInteractiveCardStatus({
        sourceType,
        sourceId,
        chatId,
        aiChatItemDataId: activeCheckpoint.aiChatItemDataId,
        interruptIds: queryAnsweredIds,
        fromStatus: 'pending',
        toStatus: 'submitted',
        tx
      });
    }
  }

  if (stopped) {
    if (activeCheckpoint) {
      const remainingInterruptIds = activeCheckpoint.pendingInterrupts
        .map((entry) => entry.interruptId)
        .filter((id) => !answeredInterruptIds.has(id));
      if (remainingInterruptIds.length > 0) {
        await updateChatItemInteractiveCardStatus({
          sourceType,
          sourceId,
          chatId,
          aiChatItemDataId: activeCheckpoint.aiChatItemDataId,
          interruptIds: remainingInterruptIds,
          fromStatus: 'pending',
          toStatus: 'expired',
          tx
        });
      }
    }
    await chatCheckpointService.deleteByChat({
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataId: activeCheckpoint?.aiChatItemDataId ?? aiChatItemDataId,
      tx
    });
    return;
  }

  const hasNextSuspend = Boolean(
    workflowSuspendResult && workflowSuspendResult.pendingInterrupts.length > 0
  );
  if (!activeCheckpoint && !hasNextSuspend) {
    return;
  }

  // 同一事务内校验会话仍未删除（与上方 ChatRepository 写操作串行化）；软删/硬删优先于迟到的断点写入。
  const activeChatExists = await injectRepo(ChatRepoToken).existsByScope({
    sourceType,
    sourceId,
    chatId,
    activeOnly: true,
    tx
  });
  if (!activeChatExists) {
    await chatCheckpointService.deleteByChat({ sourceType, sourceId, chatId, tx });
    return;
  }

  if (hasNextSuspend && workflowSuspendResult) {
    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId,
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataId,
      usageId: usageId ?? activeCheckpoint?.usageId,
      appVersionId: appVersionId ?? activeCheckpoint?.appVersionId,
      scopes: workflowSuspendResult.scopes,
      pendingInterrupts: workflowSuspendResult.pendingInterrupts,
      tx
    });
    return;
  }

  if (activeCheckpoint) {
    // 跨 AI 记录恢复（如 query 模式）无后续挂起时，一并收口原 AI 记录上残留的未回答 pending 卡片，防止断点已删却残留死卡。
    if (activeCheckpoint.aiChatItemDataId !== aiChatItemDataId) {
      const remainingInterruptIds = activeCheckpoint.pendingInterrupts
        .map((entry) => entry.interruptId)
        .filter((id) => !answeredInterruptIds.has(id));
      if (remainingInterruptIds.length > 0) {
        await updateChatItemInteractiveCardStatus({
          sourceType,
          sourceId,
          chatId,
          aiChatItemDataId: activeCheckpoint.aiChatItemDataId,
          interruptIds: remainingInterruptIds,
          fromStatus: 'pending',
          toStatus: 'expired',
          tx
        });
      }
    }
    await chatCheckpointService.deleteByChat({
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataId: activeCheckpoint.aiChatItemDataId,
      tx
    });
  }
};

const beforeProcess = (props: Props) => {
  // Remove url
  stripUserContentFileUrls(props.userContent);
};

const formatAiContent = ({
  aiContent,
  durationSeconds,
  errorMsg,
  workflowRuntimeSummary,
  activePendingIds
}: {
  aiContent: AIChatItemType & { dataId?: string };
  durationSeconds: number;
  errorMsg?: string;
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
  activePendingIds: ReadonlySet<string>;
}) => {
  // nodeResponse 由 runtime writer 分批持久化；saveChat 只保存 AI 消息主体。
  // 无条件按最终实际写入断点的 activePendingIds 对齐，将未落盘断点的残余 pending 卡片收口为 expired。
  const aiResponse = {
    ...aiContent,
    ...(aiContent.value
      ? { value: expirePendingInteractiveValues(aiContent.value, activePendingIds) ?? [] }
      : {})
  };
  delete aiResponse.responseData;
  const errorCount = workflowRuntimeSummary?.errorCount ?? 0;

  return {
    aiResponse: {
      ...aiResponse,
      durationSeconds,
      errorMsg,
      citeCollectionIds: workflowRuntimeSummary?.citeCollectionIds || []
    },
    errorCount
  };
};

const getChatDataLogMetrics = ({
  workflowRuntimeSummary
}: {
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
}) => {
  const now = new Date();
  const errorCount = workflowRuntimeSummary?.errorCount ?? 0;
  const totalPoints = workflowRuntimeSummary?.totalPoints ?? 0;
  const totalInputTokens = workflowRuntimeSummary?.llmInputTokens ?? 0;
  const totalOutputTokens = workflowRuntimeSummary?.llmOutputTokens ?? 0;

  return {
    errorCount,
    totalPoints,
    totalInputTokens,
    totalOutputTokens,
    now
  };
};

const pushAppChatLogRound = async ({
  teamId,
  appId,
  chatId,
  userId,
  source,
  publishSource,
  sourceName,
  durationSeconds,
  workflowRuntimeSummary
}: {
  teamId: string;
  appId: string;
  chatId: string;
  userId: string;
  source: `${ChatSourceEnum}`;
  publishSource?: ChatPublishSourceType;
  sourceName?: string;
  durationSeconds: number;
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
}) => {
  const { errorCount, totalPoints, totalInputTokens, totalOutputTokens, now } =
    getChatDataLogMetrics({ workflowRuntimeSummary });
  const parsedSource = ChatSourceReadSchema.parse(source);
  const resolvedPublishSource =
    publishSource !== undefined
      ? {
          type: publishSource.type,
          ...(publishSource.id ? { id: String(publishSource.id) } : {})
        }
      : { type: parsedSource };

  await injectRepo(AppChatLogRepoToken).recordChatRound({
    data: {
      teamId: String(teamId),
      appId: String(appId),
      chatId,
      userId,
      source: parsedSource,
      publishSource: resolvedPublishSource,
      ...(publishSource?.id && sourceName ? { sourceName } : {}),
      now,
      errorCountDelta: errorCount,
      totalPointsDelta: totalPoints,
      totalInputTokensDelta: totalInputTokens,
      totalOutputTokensDelta: totalOutputTokens,
      totalResponseTimeDelta: durationSeconds
    }
  });
};

/**
 * 读取当前 workflow 的 LLM-only token 汇总。
 *
 * Chat.summary 是跨轮次累计值，写入时使用 `$inc`；缺失 runtime summary 的兼容入口按零处理。
 */
const getRuntimeChatSummary = (summary?: WorkflowRuntimeSummaryType): ChatSummaryType => ({
  llmInputTokens: summary?.llmInputTokens ?? 0,
  llmOutputTokens: summary?.llmOutputTokens ?? 0
});

/**
 * 合并会话 metadata，隔离客户端自由结构 metadata 与服务端可信 systemMetadata。
 * 保留系统字段（originIp、调试沙盒标记）只接受 systemMetadata 或既有合法值，禁止客户端覆盖。
 */
const mergeChatMetadata = ({
  existingMetadata,
  metadata = {},
  systemMetadata,
  source
}: {
  existingMetadata?: Record<string, any>;
  metadata?: Record<string, any>;
  systemMetadata?: ChatSystemMetadata;
  source: `${ChatSourceEnum}`;
}) => {
  const {
    originIp: _clientOriginIp,
    [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: _clientSandboxEnabled,
    [SANDBOX_USER_ID_CHAT_METADATA_KEY]: _clientSandboxUserId,
    ...sanitizedClientMetadata
  } = metadata;

  const merged: Record<string, any> = {
    ...existingMetadata,
    ...sanitizedClientMetadata
  };

  // originIp 仅接受服务端 systemMetadata 或既有合法值，禁止客户端 metadata 写入或覆盖。
  const resolvedOriginIp =
    normalizeOriginIp(systemMetadata?.originIp) ?? normalizeOriginIp(existingMetadata?.originIp);
  if (resolvedOriginIp !== undefined) {
    merged.originIp = resolvedOriginIp;
  } else {
    delete merged.originIp;
  }

  // sandboxUserId 写后不可变：优先保留库中既有非空值，缺失时写入服务端权威 systemMetadata，严禁客户端伪造或覆盖。
  const resolvedSandboxUserId =
    getStoredChatSandboxUserId(existingMetadata) ?? getStoredChatSandboxUserId(systemMetadata);
  if (resolvedSandboxUserId !== undefined) {
    merged[SANDBOX_USER_ID_CHAT_METADATA_KEY] = resolvedSandboxUserId;
  } else {
    delete merged[SANDBOX_USER_ID_CHAT_METADATA_KEY];
  }

  if (source === ChatSourceEnum.test) {
    if (typeof systemMetadata?.[APP_SANDBOX_ENABLED_CHAT_METADATA_KEY] === 'boolean') {
      merged[APP_SANDBOX_ENABLED_CHAT_METADATA_KEY] =
        systemMetadata[APP_SANDBOX_ENABLED_CHAT_METADATA_KEY];
    } else if (typeof existingMetadata?.[APP_SANDBOX_ENABLED_CHAT_METADATA_KEY] !== 'boolean') {
      delete merged[APP_SANDBOX_ENABLED_CHAT_METADATA_KEY];
    }
  } else {
    delete merged[APP_SANDBOX_ENABLED_CHAT_METADATA_KEY];
  }

  return merged;
};

export type FailChatRoundOutcome =
  | { status: 'settled' }
  | { status: 'already_committed'; aiItem: ChatItemProjectedDTO }
  | { status: 'superseded' }
  | { status: 'unknown' };

class FailChatRoundAbortedError extends Error {
  readonly status: 'already_committed' | 'unknown';
  readonly aiItem?: ChatItemProjectedDTO;

  constructor(status: 'already_committed' | 'unknown', aiItem?: ChatItemProjectedDTO) {
    super(`FailChatRound aborted inside transaction: ${status}`);
    this.name = 'FailChatRoundAbortedError';
    this.status = status;
    this.aiItem = aiItem;
  }
}

class ChatRoundAlreadySettledError extends Error {
  constructor(chatId: string, aiDataId: string) {
    super(`Prepared chat round already settled (chatId=${chatId}, aiDataId=${aiDataId})`);
    this.name = 'ChatRoundAlreadySettledError';
  }
}

type FailChatRoundParams = ChatSourceParams & {
  chatId: string;
  responseChatItemId?: string;
  error: unknown;
  /** 可选：多代次运行 CAS 守卫；失配时不覆写已由新代次接管的聊天记录。 */
  generationGuard?: ChatGenerationEpochGuard;
  /** 可选：观察者防假死超时按 runId 封口本轮（置 `genFinalized: true` 阻断迟到 Stall Worker 续跑）。 */
  fenceRunId?: string;
  /** 可选：在获取 `chats` 写锁后的同一事务内复核 AI 占位仍为空态（DAL I2 原子决策）；已定稿或缺失时回滚并返回对应状态。 */
  onlyIfPending?: boolean;
  /** 可选：仅更新指定 `metadata.<key>`（如崩溃/停机中断落盘 `terminationStatus` / `terminationReason`）。 */
  metadataPatch?: Record<string, unknown>;
  /** 可选：硬崩红线中断时从已过审流中回收的部分回答内容（仅在占位为空时回填，不覆盖已有内容）。 */
  partialAiValue?: AIChatItemValueItemType[];
  /** 可选：写入 `partialAiValue` 时用于校验并转正 `submitted` `fileSelect` 附件的用户作用域（`outLinkUid || tmbId`）。 */
  uid?: string;
  /** 可选：generationGuard/fenceRunId CAS 失配时的回调通知。 */
  onGenerationConflict?: () => void;
};

/**
 * 原子认领会话多代次运行所有权（将 `chats.genEpoch` 单调推进至 `genEpoch`）：
 * 严格要求 `chats.genRunId === genRunId && genFinalized !== true && genEpoch < target`。
 */
export const claimChatGenerationEpoch = async ({
  sourceType,
  sourceId,
  chatId,
  genRunId,
  genEpoch
}: ChatSourceParams & {
  chatId: string;
  genRunId: string;
  genEpoch: number;
}): Promise<boolean> => {
  if (!chatId || isSkipSaveChatId(chatId)) return false;
  const chatRepo = injectRepo(ChatRepoToken);
  if (!chatRepo.claimGenerationEpoch) {
    throw new DbConfigurationError(
      'ChatRepository.claimGenerationEpoch is not implemented for the active database dialect'
    );
  }
  return chatRepo.claimGenerationEpoch({
    data: {
      sourceType,
      sourceId: String(sourceId),
      chatId,
      genRunId,
      genEpoch
    }
  });
};

/**
 * 完成一轮已经 prepare 的对话保存。
 *
 * preChatRound 会先创建 chat 记录和本轮 Human/AI 两条占位 chat items。workflow 真正
 * 运行结束后，这里负责把占位 item 更新为最终消息内容、补齐 chat 的标题/变量/插件输入/统计信息。
 * 运行状态由请求持有的 Redis lease 提供，保存完成后仍由请求 finally 释放。
 */
export const finalizeChatRound = async (props: Props) => {
  beforeProcess(props);

  const {
    chatId,
    versionId,
    teamId,
    tmbId,
    nodes,
    appChatConfig,
    variables,
    source,
    sourceName,
    outLinkUid,
    userContent,
    aiContent,
    durationSeconds,
    errorMsg,
    metadata = {},
    systemMetadata
  } = props;
  const runtimeChatSummary = getRuntimeChatSummary(props.workflowRuntimeSummary);
  const chatSource = {
    sourceType: props.sourceType,
    sourceId: String(props.sourceId)
  };
  const appSourceId = chatSource.sourceId;
  const chatRepo = injectRepo(ChatRepoToken);
  const chatItemRepo = injectRepo(ChatItemRepoToken);

  if (!chatId || isSkipSaveChatId(chatId)) return;

  const { welcomeText, variables: variableList } = getAppChatConfig({
    chatConfig: appChatConfig,
    isPublicFetch: false
  });
  const pluginInputs = nodes?.find(
    (node) => node.flowNodeType === FlowNodeTypeEnum.pluginInput
  )?.inputs;

  const activePendingIds = getActivePendingInterruptIds({
    stopped: props.stopped,
    workflowSuspendResult: props.workflowSuspendResult
  });
  const { aiResponse, errorCount } = formatAiContent({
    aiContent,
    durationSeconds,
    errorMsg,
    workflowRuntimeSummary: props.workflowRuntimeSummary,
    activePendingIds
  });

  const processedContent = [userContent, aiResponse];
  // dataId 来自 prepareChatRound 预创建的 Human/AI 占位 item，用它定位并补全本轮记录。
  const { humanDataId, aiDataId } = await getPreparedRoundDataIds({
    userContent,
    aiContent
  });
  const now = new Date();
  const finalizeInteractiveFileKeys = extractPersistedUserInputFileKeys({
    values: aiResponse.value,
    scope: {
      ...chatSource,
      uid: String(outLinkUid || tmbId),
      chatId
    }
  });

  // query 续跑开启新 AI_2 期间若热提交了原属 AI_1 的兄弟 submit 卡，同事务把完整 submitted 卡片回写到 AI_1
  // 并从 AI_2 去除重复项，彻底避免同一 interruptId 在 AI_1 显示 expired、在 AI_2 显示 submitted 的双态撕裂。
  const hotSubmittedPrevAiCards = new Map<string, PersistedInteractiveCard>();
  if (props.activeCheckpoint && props.activeCheckpoint.aiChatItemDataId !== aiDataId) {
    const prevAiInterruptIds = new Set(
      props.activeCheckpoint.pendingInterrupts.map((entry) => entry.interruptId)
    );
    const dedupedValues: AIChatItemValueItemType[] = [];
    for (const entry of aiResponse.value) {
      const card = !entry.displayOnly ? entry.interactive : undefined;
      if (card && card.status === 'submitted' && prevAiInterruptIds.has(card.interruptId)) {
        hotSubmittedPrevAiCards.set(card.interruptId, card);
        const { interactive: _moved, ...rest } = entry;
        if (hasAIChatSemanticValue(rest)) {
          dedupedValues.push(rest);
        }
        continue;
      }
      dedupedValues.push(entry);
    }
    if (hotSubmittedPrevAiCards.size > 0) {
      aiResponse.value = dedupedValues;
    }
  }
  const finalizeRepos: DialectAwareRepoToken[] = [
    ChatRepoToken,
    ChatItemRepoToken,
    ChatCheckpointRepoToken,
    ...(collectPersistChatFileKeys({
      contents: processedContent,
      variables,
      variableList,
      interactiveFileKeys: finalizeInteractiveFileKeys
    }).length > 0
      ? [S3TtlRepoToken]
      : [])
  ];
  let casCommitted: boolean;
  try {
    casCommitted = await runInTransaction(
      async (tx): Promise<boolean> => {
        const chat = await chatRepo.findMetadataBySourceChatId({
          ...chatSource,
          chatId,
          tx
        });

        if (!chat) {
          throw new Error(`Pending chat round chat not found: ${chatId}`);
        }

        const metadataUpdate = mergeChatMetadata({
          existingMetadata: chat.metadata,
          metadata,
          systemMetadata,
          source
        });

        // 先执行 chats 代次 CAS 更新（并获取 chats 行写锁，与 failChatRound 锁序一致、零死锁）：
        // 若已被新代次/新轮次接管（modifiedCount === 0），直接中止本事务，
        // 严禁继续写入 chat_items、文件转正、断点或事务外 app_chat_logs 统计，杜绝旧僵尸代次双写。
        const roundMatched = await chatRepo.finalizeRound({
          data: {
            ...chatSource,
            chatId,
            teamId: String(teamId),
            tmbId: String(tmbId),
            ...(versionId !== undefined ? { appVersionId: String(versionId) } : {}),
            ...(variableList !== undefined ? { variableList } : {}),
            ...(welcomeText !== undefined ? { welcomeText } : {}),
            variables: variables || {},
            ...(pluginInputs !== undefined ? { pluginInputs } : {}),
            ...(outLinkUid !== undefined ? { outLinkUid } : {}),
            metadata: metadataUpdate,
            updateTime: now,
            llmInputTokensDelta: runtimeChatSummary.llmInputTokens,
            llmOutputTokensDelta: runtimeChatSummary.llmOutputTokens,
            errorCountDelta: errorCount,
            ...(props.generationGuard ? { generationGuard: props.generationGuard } : {})
          },
          tx
        });
        if (!roundMatched) {
          if (props.generationGuard) {
            return false;
          }
          throw new Error(`Chat session not found or cleaning up: ${chatId}`);
        }

        // DAL I2 反向竞争守卫（仅在未启用 generationGuard 且显式要求 onlyIfPending 时生效，零额外开销于已适配 Mongo 热路径）：
        // 已持有 chats 写锁后同事务点查 AI 占位，若已被并发 failChatRound/另一提交定稿则抛私哨兵回滚 chats 写并抑制统计。
        if (props.onlyIfPending && !props.generationGuard) {
          const existingAiItem = await chatItemRepo.findByDataId({
            ...chatSource,
            chatId,
            dataId: aiDataId,
            obj: ChatRoleEnum.AI,
            fields: ['value', 'errorMsg', 'durationSeconds'],
            tx
          });
          if (!existingAiItem) {
            throw new Error(`Pending chat round items not found: ${chatId}`);
          }
          if (isPreparedAiItemCommitted(existingAiItem)) {
            throw new ChatRoundAlreadySettledError(chatId, aiDataId);
          }
        }

        // 这里不是新增 chat items，而是把 prepare 阶段创建的占位记录替换成最终内容。
        // obj 是 chat item 的角色标识，只用于查询定位，不在 finalize 阶段修改。
        // MongoDB Node.js 驱动不支持同一事务中的并行操作；串行更新避免 DDM 事务 staging 栈失衡。
        const humanItemId = await chatItemRepo.finalizePreparedItem({
          ...chatSource,
          chatId,
          dataId: humanDataId,
          obj: ChatRoleEnum.Human,
          data: {
            dataId: humanDataId,
            value: userContent.value,
            hideInUI: userContent.hideInUI
          },
          tx
        });
        const aiItemId = await chatItemRepo.finalizePreparedItem({
          ...chatSource,
          chatId,
          dataId: aiDataId,
          obj: ChatRoleEnum.AI,
          data: {
            dataId: aiDataId,
            value: aiResponse.value,
            memories: aiResponse.memories,
            userGoodFeedback: aiResponse.userGoodFeedback,
            userBadFeedback: aiResponse.userBadFeedback,
            customFeedbacks: aiResponse.customFeedbacks,
            adminFeedback: aiResponse.adminFeedback,
            isFeedbackRead: aiResponse.isFeedbackRead,
            durationSeconds: aiResponse.durationSeconds,
            errorMsg: aiResponse.errorMsg,
            citeCollectionIds: aiResponse.citeCollectionIds
          },
          tx
        });

        if (!humanItemId || !aiItemId) {
          throw new Error(`Pending chat round items not found: ${chatId}`);
        }

        await persistChatFiles({
          contents: processedContent,
          variables,
          variableList,
          interactiveFileKeys: finalizeInteractiveFileKeys,
          tx
        });

        if (hotSubmittedPrevAiCards.size > 0 && props.activeCheckpoint) {
          const prevAiItem = await chatItemRepo.findByDataId({
            ...chatSource,
            chatId,
            dataId: props.activeCheckpoint.aiChatItemDataId,
            obj: ChatRoleEnum.AI,
            includeDeleted: false,
            fields: ['value'],
            tx
          });
          if (prevAiItem && Array.isArray(prevAiItem.value)) {
            const updates: ChatItemInteractiveEntryPatch[] = [];
            prevAiItem.value.forEach((rawEntry, index) => {
              if (!isPlainRecord(rawEntry) || rawEntry.displayOnly) return;
              const rawCard = rawEntry.interactive;
              if (!isPlainRecord(rawCard) || typeof rawCard.interruptId !== 'string') return;
              const submittedCard = hotSubmittedPrevAiCards.get(rawCard.interruptId);
              if (submittedCard) {
                updates.push({ index, interactive: submittedCard });
              }
            });
            if (updates.length > 0) {
              await chatItemRepo.patchValueInteractiveEntries({
                id: prevAiItem._id,
                updates,
                tx
              });
            }
          }
        }

        await syncChatCheckpointInTx({
          teamId: String(teamId),
          sourceType: chatSource.sourceType,
          sourceId: chatSource.sourceId,
          chatId,
          aiChatItemDataId: aiDataId,
          usageId: props.usageId,
          appVersionId: versionId !== undefined ? String(versionId) : undefined,
          activeCheckpoint: props.activeCheckpoint,
          answeringInterrupt: props.answeringInterrupt,
          answeringInterrupts: props.answeringInterrupts,
          workflowSuspendResult: props.workflowSuspendResult,
          stopped: props.stopped,
          tx
        });

        if (chatSource.sourceType === ChatSourceTypeEnum.app) {
          pushChatLog({
            chatId,
            chatItemIdHuman: humanItemId,
            chatItemIdAi: aiItemId,
            appId: appSourceId
          });
        }
        return true;
      },
      { repos: finalizeRepos }
    );
  } catch (error) {
    if (error instanceof ChatRoundAlreadySettledError) {
      logger.warn('Skipped chat round finalization because prepared AI item is already settled', {
        ...chatSource,
        chatId,
        aiDataId
      });
      props.onGenerationConflict?.();
      return;
    }
    throw toChatFilePersistError(error);
  }

  if (props.generationGuard && !casCommitted) {
    logger.warn('Skipped chat round finalization due to stale generation epoch CAS mismatch', {
      ...chatSource,
      chatId,
      generationGuard: props.generationGuard
    });
    props.onGenerationConflict?.();
    return;
  }

  // App 统计日志不是主链路强依赖，失败只记录日志，不影响 chat item 和 chat 主数据保存。
  if (chatSource.sourceType === ChatSourceTypeEnum.app) {
    try {
      await pushAppChatLogRound({
        teamId: String(teamId),
        appId: String(appSourceId),
        chatId,
        userId: String(outLinkUid || tmbId),
        source,
        publishSource: props.publishSource,
        sourceName,
        durationSeconds,
        workflowRuntimeSummary: props.workflowRuntimeSummary
      });
    } catch (error) {
      logger.error('Failed to push chat log', { chatId, error });
    }
  }
};

export const failChatRound = async (
  params: FailChatRoundParams
): Promise<FailChatRoundOutcome | undefined> => {
  const { chatId, responseChatItemId, error } = params;
  const chatSource = {
    sourceType: params.sourceType,
    sourceId: String(params.sourceId)
  };

  if (!chatId || isSkipSaveChatId(chatId)) {
    return params.onlyIfPending ? { status: 'unknown' } : undefined;
  }
  if (params.onlyIfPending && !responseChatItemId) {
    return { status: 'unknown' };
  }

  try {
    const now = new Date();
    const errorMsg = getErrText(error);
    const chatRepo = injectRepo(ChatRepoToken);
    const chatItemRepo = injectRepo(ChatItemRepoToken);

    const hasStrictGuard = Boolean(params.generationGuard || params.fenceRunId);
    const interactiveFileKeys =
      responseChatItemId && params.partialAiValue?.length && params.uid
        ? extractPersistedUserInputFileKeys({
            values: params.partialAiValue,
            scope: {
              ...chatSource,
              uid: String(params.uid),
              chatId
            }
          })
        : [];
    const failRepos: DialectAwareRepoToken[] = [
      ChatRepoToken,
      ChatItemRepoToken,
      ...(interactiveFileKeys.length > 0 ? [S3TtlRepoToken] : [])
    ];
    const outcome = await runInTransaction(
      async (tx): Promise<FailChatRoundOutcome> => {
        // 先写 chats 锁住会话行（与 finalizeChatRound 锁序一致，零死锁），
        // 再在同一事务内复核 AI 占位状态，保证 MongoDB 与 OceanBase (RC/RR) 下线性可串行化。
        const roundMatched = await chatRepo.markRoundFailed({
          ...chatSource,
          chatId,
          updateTime: now,
          ...(params.generationGuard ? { generationGuard: params.generationGuard } : {}),
          ...(params.fenceRunId ? { fenceRunId: params.fenceRunId } : {}),
          ...(params.metadataPatch ? { metadataPatch: params.metadataPatch } : {}),
          tx
        });
        if (!roundMatched) {
          return { status: hasStrictGuard ? 'superseded' : 'unknown' };
        }

        if (params.onlyIfPending) {
          if (!responseChatItemId) {
            throw new FailChatRoundAbortedError('unknown');
          }
          const aiItem = await chatItemRepo.findByDataId({
            ...chatSource,
            chatId,
            dataId: responseChatItemId,
            obj: ChatRoleEnum.AI,
            fields: PREPARED_AI_INSPECTION_FIELDS,
            tx
          });
          if (!aiItem) {
            throw new FailChatRoundAbortedError('unknown');
          }
          if (isPreparedAiItemCommitted(aiItem)) {
            throw new FailChatRoundAbortedError('already_committed', aiItem);
          }
        }

        if (responseChatItemId) {
          await chatItemRepo.setAiErrorMsg({
            ...chatSource,
            chatId,
            dataId: responseChatItemId,
            errorMsg,
            ...(params.partialAiValue?.length ? { partialValue: params.partialAiValue } : {}),
            tx
          });
        }
        if (interactiveFileKeys.length > 0) {
          await persistChatFiles({
            contents: [],
            interactiveFileKeys,
            tx
          });
        }
        return { status: 'settled' };
      },
      { repos: failRepos }
    );

    if (hasStrictGuard && outcome.status === 'superseded') {
      logger.warn('Skipped failChatRound due to stale generation epoch CAS mismatch', {
        ...chatSource,
        chatId,
        generationGuard: params.generationGuard,
        fenceRunId: params.fenceRunId
      });
      params.onGenerationConflict?.();
    }
    return outcome;
  } catch (saveError) {
    if (saveError instanceof FailChatRoundAbortedError) {
      return saveError.status === 'already_committed' && saveError.aiItem
        ? { status: 'already_committed', aiItem: saveError.aiItem }
        : { status: 'unknown' };
    }
    if (isDbTransactionOutcomeUnknownError(saveError)) {
      throw saveError;
    }
    logger.error('Failed to mark chat round as error', { chatId, error: saveError });
    return { status: 'unknown' };
  }
};

/**
 * 保存交互回复：
 * - query 模式（agentAsk / workflowBuilderPreview）：委托 finalizeChatRound 完成新 Human/AI 轮次，
 *   同事务将原 AI 提问卡落盘为 submitted，并立即物理删除原断点（或在本轮再次挂起时原位覆写新活跃断点）；
 * - submit 模式（userSelect / userInput / paymentPause）：按 activeCheckpoint.aiChatItemDataId
 *   （deleteTime: null）与 answeringInterrupt.interruptId 精确更新卡片、合并续跑结果，
 *   并同事务物理删除已完成断点或原位覆写新挂起断点。
 */
export const updateInteractiveChat = async ({
  activeCheckpoint,
  answeringInterrupt,
  answeringInterrupts,
  shouldFinalizePreparedRound = false,
  ...props
}: UpdateInteractiveChatProps) => {
  beforeProcess(props);

  const {
    teamId,
    chatId,
    appChatConfig,
    userContent,
    aiContent,
    variables,
    durationSeconds,
    errorMsg
  } = props;
  const runtimeChatSummary = getRuntimeChatSummary(props.workflowRuntimeSummary);
  const chatSource = {
    sourceType: props.sourceType,
    sourceId: String(props.sourceId)
  };
  const appSourceId = chatSource.sourceId;
  if (!chatId || isSkipSaveChatId(chatId)) return;

  const effectiveAnswers = resolveEffectiveAnsweringInterrupts({
    answeringInterrupt,
    answeringInterrupts
  });

  if (getInteractiveContinuationMode(answeringInterrupt.prompt.type) === 'query') {
    if (!shouldFinalizePreparedRound) {
      throw new Error('Prepared chat round is required for interactive query');
    }

    return finalizeChatRound({
      ...props,
      activeCheckpoint,
      answeringInterrupt,
      answeringInterrupts: effectiveAnswers
    });
  }

  const { variables: variableList } = getAppChatConfig({
    chatConfig: appChatConfig,
    isPublicFetch: false
  });

  const { text: userInteractiveVal } = chatValue2RuntimePrompt(userContent.value);
  const chatItemRepo = injectRepo(ChatItemRepoToken);

  const chatItem = await chatItemRepo.findActiveAiForInteractiveUpdate({
    ...chatSource,
    chatId,
    dataId: activeCheckpoint.aiChatItemDataId
  });
  if (!chatItem || chatItem.obj !== ChatRoleEnum.AI) return;

  const parsedUserInteractiveVal = (() => {
    try {
      return JSON.parse(userInteractiveVal);
    } catch {
      return userInteractiveVal;
    }
  })();
  const activePendingIds = getActivePendingInterruptIds({
    stopped: props.stopped,
    workflowSuspendResult: props.workflowSuspendResult
  });
  const { aiResponse, errorCount } = formatAiContent({
    aiContent,
    durationSeconds,
    errorMsg,
    workflowRuntimeSummary: props.workflowRuntimeSummary,
    activePendingIds
  });
  let nextValue = [...(chatItem.value as AIChatItemValueItemType[])];
  /*
    在原来 chat_items 上按 interruptId 精确更新每个本次回答的交互卡片：
    1. 更新或移除对应的扁平 ClientInteractiveCard（支持单中断及并行多中断同时落盘）；
    2. 合并续跑产出的 assistant value、memories、citations 与耗时；
    3. 同事务提交 chatItem、chat、文件转正与工作流断点收口。
  */
  for (const { entry, payload } of effectiveAnswers) {
    const targetIndex = nextValue.findIndex(
      (item) => item.interactive?.interruptId === entry.interruptId
    );

    if (entry.prompt.type === 'paymentPause') {
      if (targetIndex !== -1) {
        const { interactive: _removed, ...rest } = nextValue[targetIndex];
        if (hasAIChatSemanticValue(rest)) {
          nextValue[targetIndex] = rest;
        } else {
          nextValue.splice(targetIndex, 1);
        }
      }
      continue;
    }

    if (targetIndex === -1) continue;
    const existingCard = nextValue[targetIndex].interactive;
    if (!existingCard) continue;

    if (existingCard.type === 'userSelect' || existingCard.type === 'userInput') {
      nextValue[targetIndex] = {
        ...nextValue[targetIndex],
        interactive: applyInteractiveAnswerToPersistedCard({
          card: existingCard,
          payload,
          fallbackText: userInteractiveVal,
          fallbackRecord: isPlainRecord(parsedUserInteractiveVal)
            ? parsedUserInteractiveVal
            : undefined
        })
      };
    }
  }

  let nextCustomFeedbacks: string[] | undefined;
  let nextCiteCollectionIds: string[] | undefined;
  let nextMemories: Record<string, unknown> | undefined;
  let nextDurationSeconds: number;

  // Update current items
  {
    if (aiContent.customFeedbacks) {
      nextCustomFeedbacks = chatItem.customFeedbacks
        ? [...chatItem.customFeedbacks, ...aiContent.customFeedbacks]
        : aiContent.customFeedbacks;
    }
    if (aiResponse.value) {
      nextValue = mergeResumedAssistantValues({
        existing: nextValue,
        incoming: aiResponse.value
      });
    }
    nextValue = expirePendingInteractiveValues(nextValue, activePendingIds) ?? nextValue;
    if (aiResponse.citeCollectionIds) {
      nextCiteCollectionIds = chatItem.citeCollectionIds
        ? [...chatItem.citeCollectionIds, ...aiResponse.citeCollectionIds]
        : aiResponse.citeCollectionIds;
    }

    if (aiContent.memories) {
      nextMemories = mergeWorkflowMemories({
        baseline: chatItem.memories,
        entries: aiContent.memories,
        rootSource: chatSource
      });
    }

    nextDurationSeconds = chatItem.durationSeconds
      ? +(chatItem.durationSeconds + durationSeconds).toFixed(2)
      : durationSeconds;
  }

  const interactiveFileKeys = extractPersistedUserInputFileKeys({
    values: nextValue,
    scope: {
      ...chatSource,
      uid: String(props.outLinkUid || props.tmbId),
      chatId
    }
  });
  const interactiveRepos: DialectAwareRepoToken[] = [
    ChatRepoToken,
    ChatItemRepoToken,
    ChatCheckpointRepoToken,
    ...(collectPersistChatFileKeys({
      contents: [aiContent],
      variables,
      variableList,
      interactiveFileKeys
    }).length > 0
      ? [S3TtlRepoToken]
      : [])
  ];

  let casCommitted: boolean;
  try {
    casCommitted = await runInTransaction(
      async (tx): Promise<boolean> => {
        // 先执行 chats 代次 CAS 更新：若失配则整笔事务直接返回，绝不覆写 chat_items、文件或断点，也绝不推进 app_chat_logs。
        const roundMatched = await injectRepo(ChatRepoToken).updateInteractiveRound({
          data: {
            ...chatSource,
            chatId,
            ...(variables !== undefined ? { variables } : {}),
            ...(props.source === ChatSourceEnum.test &&
            typeof props.systemMetadata?.[APP_SANDBOX_ENABLED_CHAT_METADATA_KEY] === 'boolean'
              ? {
                  appSandboxEnabled: props.systemMetadata[APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]
                }
              : {}),
            updateTime: new Date(),
            llmInputTokensDelta: runtimeChatSummary.llmInputTokens,
            llmOutputTokensDelta: runtimeChatSummary.llmOutputTokens,
            errorCountDelta: errorCount,
            ...(props.generationGuard ? { generationGuard: props.generationGuard } : {})
          },
          tx
        });
        if (!roundMatched) {
          if (props.generationGuard) {
            return false;
          }
          throw new Error(`Chat session not found or cleaning up: ${chatId}`);
        }

        const updated = await chatItemRepo.updateInteractiveAiItem({
          id: chatItem._id,
          expectedVersion: chatItem.version,
          data: {
            value: nextValue,
            durationSeconds: nextDurationSeconds,
            ...(nextCustomFeedbacks !== undefined ? { customFeedbacks: nextCustomFeedbacks } : {}),
            ...(nextCiteCollectionIds !== undefined
              ? { citeCollectionIds: nextCiteCollectionIds }
              : {}),
            ...(nextMemories !== undefined ? { memories: nextMemories } : {})
          },
          tx
        });
        if (!updated) {
          // chatItem 在事务外读取，抛普通 Error 立即回滚中止，避免误判为瞬态写冲突触发无效重试。
          throw new Error(
            `Interactive chat item version conflict or deleted: ${chatItem._id} (expectedVersion=${String(chatItem.version)})`
          );
        }

        await persistChatFiles({
          // submit 交互续跑仅更新 AI 卡片（不落库 Human 消息），仅从已落盘且归属当前会话的 fileSelect 表单字段提取待转正文件。
          contents: [aiContent],
          variables,
          variableList,
          interactiveFileKeys,
          tx
        });

        await syncChatCheckpointInTx({
          teamId: String(teamId),
          sourceType: chatSource.sourceType,
          sourceId: chatSource.sourceId,
          chatId,
          aiChatItemDataId: activeCheckpoint.aiChatItemDataId,
          usageId: props.usageId,
          appVersionId: props.versionId !== undefined ? String(props.versionId) : undefined,
          activeCheckpoint,
          answeringInterrupt,
          answeringInterrupts: effectiveAnswers,
          workflowSuspendResult: props.workflowSuspendResult,
          stopped: props.stopped,
          tx
        });
        return true;
      },
      { repos: interactiveRepos }
    );
  } catch (error) {
    throw toChatFilePersistError(error);
  }

  if (props.generationGuard && !casCommitted) {
    logger.warn('Skipped interactive chat update due to stale generation epoch CAS mismatch', {
      ...chatSource,
      chatId,
      generationGuard: props.generationGuard
    });
    props.onGenerationConflict?.();
    return;
  }

  // Push app chat data logs
  if (chatSource.sourceType !== ChatSourceTypeEnum.app) {
    return;
  }

  try {
    const { errorCount, totalPoints, totalInputTokens, totalOutputTokens, now } =
      getChatDataLogMetrics({
        workflowRuntimeSummary: props.workflowRuntimeSummary
      });

    await injectRepo(AppChatLogRepoToken).incrementActiveBucketMetrics({
      data: {
        teamId: String(teamId),
        appId: String(appSourceId),
        chatId,
        now,
        errorCountDelta: errorCount,
        totalPointsDelta: totalPoints,
        totalInputTokensDelta: totalInputTokens,
        totalOutputTokensDelta: totalOutputTokens,
        totalResponseTimeDelta: durationSeconds
      }
    });
  } catch (error) {
    logger.error('Failed to update interactive chat log', { chatId, error });
  }
};
