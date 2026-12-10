import type { ChatPublishSourceType } from '@fastgpt/global/core/chat/publishSource/type';
import type {
  AIChatItemType,
  AIChatItemValueItemType,
  ChatSummaryType,
  ToolModuleResponseItemType,
  UserChatItemType
} from '@fastgpt/global/core/chat/type';
import {
  ChatSourceEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { bridgeDbSessionToClientSession } from '../../common/mongo/sessionRun';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import { getAppChatConfig } from '@fastgpt/global/common/app/chat';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import { pushChatLog } from './pushChatLog';
import {
  FlowNodeTypeEnum,
  FlowNodeInputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { AppChatLogRepoToken } from '@fastgpt/dal/db/repos/appChatLog/repo';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ChatCheckpointDomainDTO } from '@fastgpt/dal/db/repos/chatCheckpoint/repo.type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import { getInteractiveContinuationMode } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import { ChatSourceSchema } from '@fastgpt/global/core/chat/schema';
import { getLogger, LogCategories } from '../../common/logger';
import {
  chatValue2RuntimePrompt,
  compactAssistantPlanSnapshots,
  hasAIChatSemanticValue,
  hideInternalOnlyAIChatValue
} from '@fastgpt/global/core/chat/adapt';
import { encryptSecretValue, anyValueDecrypt } from '../../common/secret/utils';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { normalizeChatFileStoreValues } from './fileStoreValue';
import type { WorkflowRuntimeSummaryType } from '../workflow/dispatch/type';
import {
  getPreparedRoundDataIds,
  isSkipSaveChatId,
  sealLegacyTailInteractiveInTx,
  stripUserContentFileUrls,
  updateChatItemInteractiveCardStatus
} from './utils/prepare';
import { persistChatFiles } from './utils/persistChatFiles';
import type { ChatSourceParams } from './source';
import { mergeWorkflowMemories } from '../workflow/memory/utils';
import { APP_SANDBOX_ENABLED_CHAT_METADATA_KEY } from '@fastgpt/global/core/ai/sandbox/constants';
import { normalizeOriginIp } from '@fastgpt/global/core/app/logs/utils';
import { chatCheckpointService } from '../workflow/checkpoint/service';
import type { WorkflowSuspendResult } from '../workflow/checkpoint/type';

const logger = getLogger(LogCategories.MODULE.CHAT);

export type ChatSystemMetadata = {
  originIp?: string;
  [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]?: boolean;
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
  /** 本轮正在回答的目标中断项。 */
  answeringInterrupt?: PendingInterruptEntry;
  /** 本轮执行命中挂起或存在 carryover 时，由引擎返回的新断点载荷。 */
  workflowSuspendResult?: WorkflowSuspendResult;
  /** 本轮关联的 usageId，挂起时写入断点供后续续跑复用。 */
  usageId?: string;
  /** 本轮因用户主动停止而中止时为 true，同事务立即删除活跃断点并将未完成卡片置为 expired。 */
  stopped?: boolean;
};

export type UpdateInteractiveChatProps = Props & {
  activeCheckpoint: ChatCheckpointDomainDTO;
  answeringInterrupt: PendingInterruptEntry;
  shouldFinalizePreparedRound?: boolean;
};

const expirePendingInteractiveValues = (
  values?: AIChatItemValueItemType[]
): AIChatItemValueItemType[] | undefined => {
  if (!values?.some((item) => item.interactive?.status === 'pending')) {
    return values;
  }
  return values.map((item) =>
    item.interactive?.status === 'pending'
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
  activeCheckpoint,
  answeringInterrupt,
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
  activeCheckpoint?: ChatCheckpointDomainDTO;
  answeringInterrupt?: PendingInterruptEntry;
  workflowSuspendResult?: WorkflowSuspendResult;
  stopped?: boolean;
  tx: DbSession;
}) => {
  const answeredPromptType =
    answeringInterrupt?.prompt.type ?? activeCheckpoint?.pendingInterrupts[0]?.prompt.type;
  const answeredMode = answeredPromptType
    ? getInteractiveContinuationMode(answeredPromptType)
    : undefined;
  const answeredInterruptId =
    answeringInterrupt?.interruptId ?? activeCheckpoint?.pendingInterrupts[0]?.interruptId;

  // query 模式真实回答后同事务将原 AI 提问卡落盘为 submitted，确保与未提交过期卡严格区分。
  if (activeCheckpoint && answeredMode === 'query' && answeredInterruptId) {
    await updateChatItemInteractiveCardStatus({
      sourceType,
      sourceId,
      chatId,
      aiChatItemDataId: activeCheckpoint.aiChatItemDataId,
      interruptIds: [answeredInterruptId],
      fromStatus: 'pending',
      toStatus: 'submitted',
      tx
    });
  }

  if (stopped) {
    if (activeCheckpoint) {
      const remainingInterruptIds = activeCheckpoint.pendingInterrupts
        .map((entry) => entry.interruptId)
        .filter((id) => id !== answeredInterruptId);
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
      scopes: workflowSuspendResult.scopes,
      pendingInterrupts: workflowSuspendResult.pendingInterrupts,
      tx
    });
    return;
  }

  if (activeCheckpoint) {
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
  stopped
}: {
  aiContent: AIChatItemType & { dataId?: string };
  durationSeconds: number;
  errorMsg?: string;
  workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
  stopped?: boolean;
}) => {
  // nodeResponse 由 runtime writer 分批持久化；saveChat 只保存 AI 消息主体。
  const aiResponse = {
    ...aiContent,
    ...(stopped && aiContent.value
      ? { value: expirePendingInteractiveValues(aiContent.value) ?? [] }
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
  const parsedSource = ChatSourceSchema.parse(source);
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
    ...sanitizedClientMetadata
  } = metadata;

  const merged: Record<string, any> = {
    ...existingMetadata,
    ...sanitizedClientMetadata
  };

  // originIp 优先取服务端 systemMetadata；传入 systemMetadata 时忽略客户端 originIp，
  // 未传 systemMetadata 时仅兼容合法字符串（用于滚动升级期尚未迁移的 pro 等内部调用方）。
  const resolvedOriginIp = (() => {
    const systemOriginIp = normalizeOriginIp(systemMetadata?.originIp);
    if (systemOriginIp !== undefined) return systemOriginIp;
    if (systemMetadata === undefined) {
      const legacyOriginIp = normalizeOriginIp(_clientOriginIp);
      if (legacyOriginIp !== undefined) return legacyOriginIp;
    }
    return normalizeOriginIp(existingMetadata?.originIp);
  })();
  if (resolvedOriginIp !== undefined) {
    merged.originIp = resolvedOriginIp;
  } else {
    delete merged.originIp;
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

type FailChatRoundParams = ChatSourceParams & {
  chatId: string;
  responseChatItemId?: string;
  error: unknown;
};

/**
 * 完成一轮已经 prepare 的对话保存。
 *
 * preChatRound 会先创建 chat 记录和本轮 Human/AI 两条占位 chat items。workflow 真正
 * 运行结束后，这里负责把占位 item 更新为最终消息内容、补齐 chat 的标题/变量/插件输入/统计信息。
 * 运行状态由请求持有的 Redis lease 提供，保存完成后仍由请求 finally 释放。
 *
 * 这个方法只处理“已经预创建”的新运行轮次；未接入 prepare 的旧兼容路径仍由
 * pushChatRecords 单独处理。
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

  if (isSkipSaveChatId(chatId)) return;

  const { welcomeText, variables: variableList } = getAppChatConfig({
    chatConfig: appChatConfig,
    isPublicFetch: false
  });
  const pluginInputs = nodes?.find(
    (node) => node.flowNodeType === FlowNodeTypeEnum.pluginInput
  )?.inputs;

  const { aiResponse, errorCount } = formatAiContent({
    aiContent,
    durationSeconds,
    errorMsg,
    workflowRuntimeSummary: props.workflowRuntimeSummary,
    stopped: props.stopped
  });

  const processedContent = [userContent, aiResponse];
  // dataId 来自 prepareChatRound 预创建的 Human/AI 占位 item，用它定位并补全本轮记录。
  const { humanDataId, aiDataId } = await getPreparedRoundDataIds({
    userContent,
    aiContent
  });
  const now = new Date();

  await runInTransaction(
    async (tx) => {
      const session = bridgeDbSessionToClientSession(tx, 'main');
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

      // chat 记录在 prepare 阶段已经存在，这里补齐运行结果相关的会话级字段并释放 generating 状态。
      await chatRepo.finalizeRound({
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
          errorCountDelta: errorCount
        },
        tx
      });

      await persistChatFiles({
        contents: processedContent,
        variables,
        variableList,
        session: session!
      });

      await syncChatCheckpointInTx({
        teamId: String(teamId),
        sourceType: chatSource.sourceType,
        sourceId: chatSource.sourceId,
        chatId,
        aiChatItemDataId: aiDataId,
        usageId: props.usageId,
        activeCheckpoint: props.activeCheckpoint,
        answeringInterrupt: props.answeringInterrupt,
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
    },
    { dialect: 'mongo' }
  );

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

export const failChatRound = async (params: FailChatRoundParams) => {
  const { chatId, responseChatItemId, error } = params;
  const chatSource = {
    sourceType: params.sourceType,
    sourceId: String(params.sourceId)
  };

  if (isSkipSaveChatId(chatId)) return;

  try {
    const now = new Date();
    const errorMsg = getErrText(error);
    const chatRepo = injectRepo(ChatRepoToken);
    const chatItemRepo = injectRepo(ChatItemRepoToken);

    await runInTransaction(
      async (tx) => {
        await chatRepo.markRoundFailed({
          ...chatSource,
          chatId,
          updateTime: now,
          tx
        });

        if (responseChatItemId) {
          await chatItemRepo.setAiErrorMsg({
            ...chatSource,
            chatId,
            dataId: responseChatItemId,
            errorMsg,
            tx
          });
        }
      },
      { repos: [ChatRepoToken, ChatItemRepoToken] }
    );
  } catch (saveError) {
    logger.error('Failed to mark chat round as error', { chatId, error: saveError });
  }
};

export const pushChatRecords = async (props: Props) => {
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
    workflowRuntimeSummary,
    metadata = {},
    systemMetadata
  } = props;
  const runtimeChatSummary = getRuntimeChatSummary(workflowRuntimeSummary);
  const chatSource = {
    sourceType: props.sourceType,
    sourceId: String(props.sourceId)
  };
  const appSourceId = chatSource.sourceId;

  if (!chatId || isSkipSaveChatId(chatId)) return;

  try {
    const chatRepo = injectRepo(ChatRepoToken);
    const chat = await chatRepo.findMetadataBySourceChatId({
      ...chatSource,
      chatId
    });

    const metadataUpdate = mergeChatMetadata({
      existingMetadata: chat?.metadata,
      metadata,
      systemMetadata,
      source
    });

    const { welcomeText, variables: variableList } = getAppChatConfig({
      chatConfig: appChatConfig,
      isPublicFetch: false
    });
    const pluginInputs = nodes?.find(
      (node) => node.flowNodeType === FlowNodeTypeEnum.pluginInput
    )?.inputs;

    // Format save chat content: Remove quote q/a
    const { aiResponse, errorCount } = formatAiContent({
      aiContent,
      durationSeconds,
      errorMsg,
      workflowRuntimeSummary,
      stopped: props.stopped
    });
    const processedContent = [userContent, aiResponse];

    const chatItemRepo = injectRepo(ChatItemRepoToken);

    await runInTransaction(
      async (tx) => {
        const session = bridgeDbSessionToClientSession(tx, 'main');
        await sealLegacyTailInteractiveInTx({
          ...chatSource,
          chatId,
          tx
        });
        const [{ _id: chatItemIdHuman }, { _id: chatItemIdAi }] = await chatItemRepo.createMany({
          items: [
            {
              chatId,
              teamId: String(teamId),
              tmbId: String(tmbId),
              sourceType: chatSource.sourceType,
              sourceId: String(chatSource.sourceId),
              dataId: userContent.dataId,
              obj: userContent.obj,
              value: userContent.value,
              hideInUI: userContent.hideInUI
            },
            {
              chatId,
              teamId: String(teamId),
              tmbId: String(tmbId),
              sourceType: chatSource.sourceType,
              sourceId: String(chatSource.sourceId),
              dataId: aiResponse.dataId,
              obj: aiResponse.obj,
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
            }
          ],
          tx
        });

        const now = new Date();
        await chatRepo.upsertPushRound({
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
            now,
            llmInputTokensDelta: runtimeChatSummary.llmInputTokens,
            llmOutputTokensDelta: runtimeChatSummary.llmOutputTokens,
            errorCountDelta: errorCount
          },
          tx
        });

        await persistChatFiles({
          contents: processedContent,
          variables,
          variableList,
          session: session!
        });

        await syncChatCheckpointInTx({
          teamId: String(teamId),
          sourceType: chatSource.sourceType,
          sourceId: chatSource.sourceId,
          chatId,
          aiChatItemDataId: aiResponse.dataId || String(chatItemIdAi),
          usageId: props.usageId,
          activeCheckpoint: props.activeCheckpoint,
          answeringInterrupt: props.answeringInterrupt,
          workflowSuspendResult: props.workflowSuspendResult,
          stopped: props.stopped,
          tx
        });

        if (chatSource.sourceType === ChatSourceTypeEnum.app) {
          pushChatLog({
            chatId,
            chatItemIdHuman: String(chatItemIdHuman),
            chatItemIdAi: String(chatItemIdAi),
            appId: appSourceId
          });
        }
      },
      { dialect: 'mongo' }
    );

    // Create app chat data log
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
          workflowRuntimeSummary
        });
      } catch (error) {
        logger.error('Failed to push chat log', { chatId, error });
      }
    }
  } catch (error) {
    logger.error('Failed to update chat history', { chatId, error });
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

  if (getInteractiveContinuationMode(answeringInterrupt.prompt.type) === 'query') {
    if (!shouldFinalizePreparedRound) {
      throw new Error('Prepared chat round is required for interactive query');
    }

    return finalizeChatRound({
      ...props,
      activeCheckpoint,
      answeringInterrupt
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
  const { aiResponse, errorCount } = formatAiContent({
    aiContent,
    durationSeconds,
    errorMsg,
    workflowRuntimeSummary: props.workflowRuntimeSummary,
    stopped: props.stopped
  });
  let nextValue = [...(chatItem.value as AIChatItemValueItemType[])];

  /** child interactive 恢复时按 toolCallId 回填上一轮的 tool response。 */
  const mergeExistingAssistantResponses = (
    value: AIChatItemValueItemType[]
  ): AIChatItemValueItemType[] => {
    const updateExistingTool = (incomingTool: ToolModuleResponseItemType) => {
      if (!incomingTool.id) return false;

      for (const item of nextValue) {
        const existingTool = item.tools?.find((tool) => tool.id === incomingTool.id);
        if (existingTool) {
          existingTool.response = incomingTool.response;
          existingTool.content = incomingTool.content ?? existingTool.content;
          existingTool.toolName = existingTool.toolName || incomingTool.toolName;
          existingTool.toolAvatar = existingTool.toolAvatar || incomingTool.toolAvatar;
          existingTool.functionName = existingTool.functionName || incomingTool.functionName;
          existingTool.params = existingTool.params || incomingTool.params;
          return true;
        }

        if (item.tool?.id === incomingTool.id) {
          item.tool.response = incomingTool.response;
          item.tool.content = incomingTool.content ?? item.tool.content;
          item.tool.toolName = item.tool.toolName || incomingTool.toolName;
          item.tool.toolAvatar = item.tool.toolAvatar || incomingTool.toolAvatar;
          item.tool.functionName = item.tool.functionName || incomingTool.functionName;
          item.tool.params = item.tool.params || incomingTool.params;
          return true;
        }
      }

      return false;
    };

    return value.flatMap((item) => {
      if (!item.tools?.length) return [item];

      const unmergedTools = item.tools.filter((tool) => !updateExistingTool(tool));
      if (unmergedTools.length === item.tools.length) return [item];

      const { tools: _removedTools, ...rest } = item;
      const mergedItem: AIChatItemValueItemType = unmergedTools.length
        ? { ...rest, tools: unmergedTools }
        : rest;
      if (unmergedTools.length === 0 && !hasAIChatSemanticValue(mergedItem)) return [];

      return [hideInternalOnlyAIChatValue(mergedItem)];
    });
  };

  /*
    在原来 chat_items 上按 interruptId 精确更新：
    1. 更新或移除对应的扁平 ClientInteractiveCard（不依赖最后一项下标，彻底消除 paymentPause pop 崩溃）；
    2. 合并续跑产出的 assistant value、memories、citations 与耗时；
    3. 同事务提交 chatItem、chat、文件转正与工作流断点收口。
  */
  {
    const targetIndex = nextValue.findIndex(
      (item) => item.interactive?.interruptId === answeringInterrupt.interruptId
    );

    if (answeringInterrupt.prompt.type === 'paymentPause') {
      if (targetIndex !== -1) {
        const { interactive: _removed, ...rest } = nextValue[targetIndex];
        if (hasAIChatSemanticValue(rest)) {
          nextValue[targetIndex] = rest;
        } else {
          nextValue.splice(targetIndex, 1);
        }
      }
    } else if (targetIndex !== -1) {
      const existingCard = nextValue[targetIndex].interactive;
      if (existingCard?.type === 'userSelect') {
        nextValue[targetIndex] = {
          ...nextValue[targetIndex],
          interactive: {
            ...existingCard,
            status: 'submitted',
            params: {
              ...existingCard.params,
              userSelectedVal: userInteractiveVal
            }
          }
        };
      } else if (existingCard?.type === 'userInput') {
        const nextInputForm =
          typeof parsedUserInteractiveVal === 'object' && parsedUserInteractiveVal !== null
            ? existingCard.params.inputForm.map((item) => {
                const itemValue = parsedUserInteractiveVal[item.key];
                if (itemValue === undefined) return item;

                // 如果是密码类型，加密后存储
                if (item.type === FlowNodeInputTypeEnum.password) {
                  const decryptedVal = anyValueDecrypt(itemValue);
                  if (typeof decryptedVal === 'string') {
                    return {
                      ...item,
                      value: encryptSecretValue({ value: decryptedVal })
                    };
                  }
                  return {
                    ...item,
                    value: itemValue
                  };
                }

                if (item.type === FlowNodeInputTypeEnum.fileSelect) {
                  return {
                    ...item,
                    value: normalizeChatFileStoreValues(itemValue)
                  };
                }

                return {
                  ...item,
                  value: itemValue
                };
              })
            : existingCard.params.inputForm;

        nextValue[targetIndex] = {
          ...nextValue[targetIndex],
          interactive: {
            ...existingCard,
            status: 'submitted',
            params: {
              ...existingCard.params,
              inputForm: nextInputForm
            }
          }
        };
      }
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
      const mergedAiContentValue = mergeExistingAssistantResponses(aiResponse.value);
      nextValue = compactAssistantPlanSnapshots([...nextValue, ...mergedAiContentValue]);
    }
    if (props.stopped) {
      nextValue = expirePendingInteractiveValues(nextValue) ?? nextValue;
    }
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

  await runInTransaction(
    async (tx) => {
      const session = bridgeDbSessionToClientSession(tx, 'main');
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
      // 更新交互式工作流节点后的 chat 会话变量与沙箱元数据。
      await injectRepo(ChatRepoToken).updateInteractiveRound({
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
          errorCountDelta: errorCount
        },
        tx
      });

      await persistChatFiles({
        contents: [userContent, aiContent],
        variables,
        variableList,
        session: session!
      });

      await syncChatCheckpointInTx({
        teamId: String(teamId),
        sourceType: chatSource.sourceType,
        sourceId: chatSource.sourceId,
        chatId,
        aiChatItemDataId: activeCheckpoint.aiChatItemDataId,
        usageId: props.usageId,
        activeCheckpoint,
        answeringInterrupt,
        workflowSuspendResult: props.workflowSuspendResult,
        stopped: props.stopped,
        tx
      });
    },
    { dialect: 'mongo' }
  );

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
