import z from 'zod';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { mergeResumedAssistantValues } from '@fastgpt/global/core/chat/adapt';
import { ChatItemMiniSchema, type ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { DispatchNodeResultType } from '../../../types/runtime';
import {
  assertSandboxAvailable,
  resolveAppSandboxAvailability
} from '../../../../ai/sandbox/application/availability';
import {
  buildSandboxInputFileScopeKey,
  getSandboxInputFileNameAllocation
} from '../../../../ai/sandbox/utils';
import { getRunningSandboxId } from '../../../../ai/sandbox/utils/id';
import { withAgentSandboxLease } from '../../../../ai/sandbox/application/runtime/entrypoint';
import { prepareSandboxToolRuntime } from '../../../../ai/sandbox/application/toolCall';
import {
  getWorkflowContext,
  getWorkflowSandboxContext,
  isWorkflowStopping,
  runWithContext
} from '../../context';
import { loadWorkflowModelResource } from '../../../resource/service';
import { getAgentLoopHistories, getNodeErrResponse } from '../../utils';
import { getDispatchModerationContext } from '../../utils/runtime';
import { buildAgentLoopCoreRequestMessages } from '../agentLoopCore/application/context/messages';
import { createAgentLoopCoreToolCallNodeResponse } from '../agentLoopCore/adapter/nodeResponse/toolCallNodeResponse';
import {
  getAgentLoopCorePersistedTextOutput,
  resolvePausedToolOwnershipFromTranscript
} from '../agentLoopCore/application/output/assistantResponses';
import { ensureWorkflowSandboxReadyForUse } from '../sandbox';
import { useToolMessages } from './hooks/useToolMessages';
import { useToolNodeList } from './hooks/useToolNodeList';
import { runToolCall } from './toolCall';
import { type DispatchToolModuleProps } from './type';
import { checkModelContextModeration } from '../../../../plugin/moderation/modelInput';
import { MODERATION_BLOCKED_ERROR_MESSAGE } from '@fastgpt/global/core/plugin/moderation/constants';

type Response = DispatchNodeResultType<{
  [NodeOutputKeyEnum.answerText]: string;
}>;

const ToolCallCheckpointStateSchema = z.object({
  transcript: z.array(ChatItemMiniSchema),
  toolCallId: z.string().min(1),
  modelResponseId: z.string().min(1).optional(),
  functionName: z.string().min(1).optional(),
  childMemories: z.record(z.string(), z.any()).optional()
});

/**
 * 执行 ToolCall 节点，并在 checkpoint nodeState 中持久化独立 transcript（解决 isResponseAnswerText=false 与子应用内恢复丢失上下文）。
 */
export const dispatchRunTools = async (props: DispatchToolModuleProps): Promise<Response> => {
  const {
    node: { nodeId, inputs },
    runtimeNodes,
    runtimeEdges,
    histories,
    chatConfig,
    runningAppInfo,
    runningUserInfo,
    responseChatItemId,
    params: {
      modelId,
      systemPrompt,
      userChatInput,
      history = 6,
      fileUrlList: rawFileLinks,
      aiChatVision,
      aiChatAudio,
      aiChatVideo,
      aiChatReasoning,
      isResponseAnswerText = true,
      useAgentSandbox,
      sandboxEntrypoint
    }
  } = props;

  const workflowContext = getWorkflowContext();
  const checkpointContext = workflowContext.checkpointContext;
  const restoredState = checkpointContext?.readNodeState(ToolCallCheckpointStateSchema);
  const isInteractiveResume = Boolean(restoredState);

  const sandboxContext = getWorkflowSandboxContext({
    sourceType: runningAppInfo.sourceType,
    sourceId: runningAppInfo.sourceId,
    teamId: runningAppInfo.teamId,
    userId: props.uid,
    chatId: props.chatId
  });
  const { sourceType: sandboxSourceType, sourceId: sandboxSourceId } = sandboxContext;
  const isAppChat = sandboxSourceType === ChatSourceTypeEnum.app;
  const appSandboxAvailability = isAppChat
    ? await resolveAppSandboxAvailability({
        appEnabled: !!useAgentSandbox,
        teamId: sandboxContext.teamId
      })
    : undefined;
  const useSandbox = isAppChat ? appSandboxAvailability?.available === true : !!useAgentSandbox;

  try {
    if (!isAppChat && useAgentSandbox) {
      await assertSandboxAvailable(sandboxContext.teamId);
    }
    const toolModel = await loadWorkflowModelResource({
      appTeamId: runningAppInfo.teamId,
      userInfo: runningUserInfo,
      modelId
    });
    const useVision = aiChatVision && toolModel.config.vision;
    const useAudio = aiChatAudio && toolModel.config.audio;
    const useVideo = aiChatVideo && toolModel.config.video;
    const chatHistories = restoredState?.transcript ?? getAgentLoopHistories(history, histories);
    const fileUrlInput = inputs.find((item) => item.key === NodeInputKeyEnum.fileUrlList);
    const parseHistoryFiles = !!fileUrlInput?.value?.length;
    const fileLinks = parseHistoryFiles ? rawFileLinks : undefined;

    props.params.aiChatVision = aiChatVision && toolModel.config.vision;
    props.params.aiChatAudio = useAudio;
    props.params.aiChatVideo = useVideo;
    props.params.aiChatReasoning = aiChatReasoning && toolModel.config.reasoning;
    props.params.fileUrlList = fileLinks;
    props.params.useAgentSandbox = useSandbox;
    props.params.sandboxEntrypoint = useSandbox ? sandboxEntrypoint : undefined;

    const toolNodes = useToolNodeList({
      nodeId,
      runtimeNodes,
      runtimeEdges
    });

    const { messages, currentInputFiles } = await useToolMessages({
      defaultSystemPrompt: toolModel.config.defaultSystemChatPrompt,
      systemPrompt,
      chatHistories,
      responseChatItemId,
      userChatInput,
      fileLinks,
      parseHistoryFiles,
      isInteractiveResume,
      chatConfig,
      useSandbox
    });

    const adaptMessages = buildAgentLoopCoreRequestMessages({
      messages,
      removeSystemMessages: false
    });

    // 锚点 2：对发给 AI 的本轮初始上下文（跳过历史消息）进行一次统一拦截，违规直接节点报错
    const contextCheck = await checkModelContextModeration({
      messages: adaptMessages,
      includeLastUserMessage: !isInteractiveResume,
      context: getDispatchModerationContext(props),
      signal: workflowContext.stopSignal
    });
    if (contextCheck.aborted || isWorkflowStopping(workflowContext)) {
      return {};
    }
    if (contextCheck.isBlocked) {
      checkpointContext?.clearScope();
      return getNodeErrResponse({
        error: contextCheck.blockErrorMessage || MODERATION_BLOCKED_ERROR_MESSAGE
      });
    }

    // 初始化沙盒
    const workflowSandboxContext = getWorkflowContext().sandboxContext;
    const inputFileAllocation = workflowSandboxContext
      ? getSandboxInputFileNameAllocation({
          scopeKey: buildSandboxInputFileScopeKey(workflowSandboxContext),
          contextOwner: workflowSandboxContext
        })
      : undefined;
    const sandboxClient = useSandbox
      ? await ensureWorkflowSandboxReadyForUse({
          sourceType: sandboxSourceType,
          sourceId: sandboxSourceId,
          userId: sandboxContext.userId,
          isChildApp:
            Boolean(runningAppInfo.isChildApp) || runningAppInfo.sourceId !== sandboxSourceId,
          prepareRuntime: ({ onUpgrade, onUpgradeComplete }) =>
            withAgentSandboxLease({
              sandboxId: getRunningSandboxId({
                sourceType: sandboxSourceType,
                sourceId: sandboxSourceId,
                userId: sandboxContext.userId
              }),
              fn: async (lease) => {
                lease?.assertValid();
                return await prepareSandboxToolRuntime({
                  sourceType: sandboxSourceType,
                  sourceId: sandboxSourceId,
                  userId: sandboxContext.userId,
                  chatId: sandboxContext.chatId,
                  readInputFile: (url) => getWorkflowContext().fileContext.readBuffer({ url }),
                  files: currentInputFiles.map((file) => ({
                    path: file.sandboxPath!,
                    url: file.url
                  })),
                  allocation: inputFileAllocation,
                  sandboxEntrypoint,
                  sandboxEntrypointScope: `${runningAppInfo.sourceType}:${runningAppInfo.sourceId}:node:${nodeId}`,
                  onUpgrade,
                  onUpgradeComplete
                });
              }
            })
        })
      : undefined;

    const toolCallMemoryContext = getWorkflowContext().memoryContext.fork(`node:${nodeId}`, {
      history,
      histories: chatHistories,
      hasInteractiveResume: isInteractiveResume
    });
    if (restoredState?.childMemories) {
      toolCallMemoryContext.merge(restoredState.childMemories);
    }

    const {
      pausedToolCallId,
      pausedModelResponseId,
      pausedFunctionName,
      toolWorkflowPendingInterrupts,
      toolRunTimes: runTimes,
      toolCallInputTokens,
      toolCallOutputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      toolCallTotalPoints,
      completeMessages = [], // 实际发送给模型的消息，只保留文本用于预览。
      assistantResponses = [], // FastGPT 持久化到 assistant.value 的响应。
      finish_reason,
      error,
      requestIds,
      firstTokenTime
    } = await (async () => {
      const toolContext = getWorkflowContext().getChildContext({
        memoryContext: toolCallMemoryContext
      });
      return runWithContext(toolContext, () =>
        runToolCall({
          ...props,
          currentInputFiles,
          sandboxClient,
          runtimeNodes,
          runtimeEdges,
          toolNodes,
          toolModel,
          messages: adaptMessages,
          childrenInteractiveParams: restoredState
            ? (() => {
                const fallback =
                  !restoredState.modelResponseId || !restoredState.functionName
                    ? resolvePausedToolOwnershipFromTranscript(
                        restoredState.transcript,
                        restoredState.toolCallId
                      )
                    : undefined;
                const modelResponseId = restoredState.modelResponseId ?? fallback?.modelResponseId;
                const functionName = restoredState.functionName ?? fallback?.functionName;
                return {
                  toolCallId: restoredState.toolCallId,
                  ...(modelResponseId ? { modelResponseId } : {}),
                  ...(functionName ? { functionName } : {})
                };
              })()
            : undefined
        })
      );
    })();
    const toolMemories = toolCallMemoryContext.getDelta();
    const systemMemories = Object.keys(toolMemories).length > 0 ? toolMemories : undefined;
    const modelName = toolModel.name;
    const modelTotalPoints = toolCallTotalPoints;
    const nodeResponse = createAgentLoopCoreToolCallNodeResponse({
      totalPoints: modelTotalPoints,
      toolCallInputTokens,
      toolCallOutputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      modelName,
      query: userChatInput,
      completeMessages,
      useVision,
      finishReason: finish_reason || 'stop',
      requestIds,
      firstTokenTime
    });

    if (error) {
      if (isDbTransactionOutcomeUnknownError(error)) throw error;
      if (!isWorkflowStopping(workflowContext)) {
        checkpointContext?.clearScope();
      }
      return {
        ...getNodeErrResponse({
          error,
          [DispatchNodeResponseKeyEnum.nodeResponse]: nodeResponse,
          [DispatchNodeResponseKeyEnum.runTimes]: runTimes,
          [DispatchNodeResponseKeyEnum.memories]: systemMemories
        }),
        [DispatchNodeResponseKeyEnum.assistantResponses]: isResponseAnswerText
          ? assistantResponses
          : undefined
      };
    }

    if (toolWorkflowPendingInterrupts?.length && pausedToolCallId) {
      const lastAiIdx = isInteractiveResume
        ? messages.findLastIndex((item) => item.obj === ChatRoleEnum.AI)
        : -1;
      const lastAiMsg = lastAiIdx >= 0 ? messages[lastAiIdx] : undefined;
      const nextTranscript: ChatItemMiniType[] =
        lastAiMsg?.obj === ChatRoleEnum.AI
          ? [
              ...messages.slice(0, lastAiIdx),
              {
                ...lastAiMsg,
                value: mergeResumedAssistantValues({
                  existing: lastAiMsg.value,
                  incoming: assistantResponses
                })
              },
              ...messages.slice(lastAiIdx + 1)
            ]
          : [
              ...messages,
              {
                dataId: responseChatItemId,
                obj: ChatRoleEnum.AI,
                value: assistantResponses
              }
            ];
      checkpointContext?.writeNodeState({
        transcript: nextTranscript,
        toolCallId: pausedToolCallId,
        ...(pausedModelResponseId ? { modelResponseId: pausedModelResponseId } : {}),
        ...(pausedFunctionName ? { functionName: pausedFunctionName } : {}),
        ...(systemMemories ? { childMemories: systemMemories } : {})
      });
      return {
        [DispatchNodeResponseKeyEnum.runTimes]: runTimes,
        [DispatchNodeResponseKeyEnum.assistantResponses]: isResponseAnswerText
          ? assistantResponses
          : undefined,
        [DispatchNodeResponseKeyEnum.memories]: systemMemories,
        [DispatchNodeResponseKeyEnum.nodeResponse]: nodeResponse,
        [DispatchNodeResponseKeyEnum.interactive]: {
          type: 'suspended',
          pendingInterrupts: toolWorkflowPendingInterrupts
        }
      };
    }

    if (!isWorkflowStopping(workflowContext)) {
      checkpointContext?.clearScope();
    }

    const answerText = getAgentLoopCorePersistedTextOutput(assistantResponses);

    return {
      data: {
        [NodeOutputKeyEnum.answerText]: answerText
      },
      [DispatchNodeResponseKeyEnum.toolResponse]: answerText,
      [DispatchNodeResponseKeyEnum.runTimes]: runTimes,
      [DispatchNodeResponseKeyEnum.assistantResponses]: isResponseAnswerText
        ? assistantResponses
        : undefined,
      [DispatchNodeResponseKeyEnum.memories]: systemMemories,
      [DispatchNodeResponseKeyEnum.nodeResponse]: nodeResponse
    };
  } catch (error) {
    if (isDbTransactionOutcomeUnknownError(error)) throw error;
    if (!isWorkflowStopping(workflowContext)) {
      checkpointContext?.clearScope();
    }
    return getNodeErrResponse({ error });
  }
};
