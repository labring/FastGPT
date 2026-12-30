import z from 'zod';
import { isUnrecoverableWorkflowPersistenceError } from '../../../../chat/nodeResponseStorage';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { AgentAskInteractiveSchema, AgentPlanSchema } from '@fastgpt/global/core/ai/agent/type';
import type { ReasoningEffort } from '@fastgpt/global/core/ai/llm/type';
import type {
  AppFormEditFormType,
  SelectedAgentSkillItemType
} from '@fastgpt/global/core/app/formEdit/type';
import type { AgentToolType } from '@fastgpt/global/core/app/tool/type';
import { mergeResumedAssistantValues } from '@fastgpt/global/core/chat/adapt';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  ChatItemMiniSchema,
  type AIChatItemValueItemType,
  type ChatHistoryItemResType,
  type ChatItemMiniType
} from '@fastgpt/global/core/chat/type';
import {
  PendingInterruptEntrySchema,
  type PendingInterruptEntry
} from '@fastgpt/global/core/workflow/checkpoint/type';
import { encodeScopeSegment } from '@fastgpt/global/core/workflow/checkpoint/utils';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { getLogger, LogCategories } from '../../../../../common/logger';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../../types/runtime';
import {
  isScopePathWithin,
  ROOT_WORKFLOW_SCOPE_PATH,
  sortPendingInterrupts
} from '../../../checkpoint/context';
import { useUserContext } from './adapter/userContext';
import { getAgentDatasetParams, getSubapps, type RuntimePromptRefMeta } from './sub/utils';

import { buildDefaultAgentSystemPrompt } from '../../../../ai/llm/agentLoop/interface';
import {
  assertSandboxAvailable,
  resolveAppSandboxAvailability
} from '../../../../ai/sandbox/application/availability';
import {
  getWorkflowContext,
  getWorkflowSandboxContext,
  isInsideToolCall,
  isWorkflowStopping,
  runWithContext
} from '../../context';
import { loadWorkflowModelResource } from '../../../resource/service';
import { stripNodeSummaryErrorFields } from '../../utils/summary';
import { getDispatchModerationContext } from '../../utils/runtime';
import {
  buildAgentLoopCoreFinalAssistantOutput,
  buildAgentLoopCoreInput,
  readAgentLoopCoreActivePlan,
  resolvePausedToolOwnershipFromValues,
  runAgentLoopCoreWithSummary
} from '../agentLoopCore/interface';
import {
  buildAgentLoopCoreRequestMessages,
  filterAgentLoopCoreHistoryTools
} from '../agentLoopCore/application/context/messages';
import { ensureWorkflowSandboxReadyForUse } from '../sandbox';
import { SubAppIds, getSystemToolInfo } from '@fastgpt/global/core/workflow/node/agent/constants';
import { AGENT_SANDBOX_TOOLSET_ID } from '@fastgpt/global/core/ai/sandbox/tools';
import {
  AgentPromptRefRegistry,
  refFromBuiltin,
  refFromSkill,
  type AgentPromptRefEntry
} from '@fastgpt/global/core/workflow/node/agent/promptRef/registry';
import { createWorkflowAgentLoopRuntime } from './adapter/runtime';
import { createAgentNodeResponseCollector } from './nodeResponseCollector';
import { ensureAgentSandboxRuntime } from './sub/sandbox/prepare';
import { createAgentSubAppLookup } from './utils';
import { SUB_AGENT_SYSTEM_PROMPT_EXTENSION } from './sub/app/session';
import { checkModelContextModeration } from '../../../../plugin/moderation/modelInput';
import { MODERATION_BLOCKED_ERROR_MESSAGE } from '@fastgpt/global/core/plugin/moderation/constants';

export type DispatchAgentModuleProps = ModuleDispatchProps<{
  [NodeInputKeyEnum.userChatInput]: string;

  [NodeInputKeyEnum.aiChatVision]?: boolean;
  [NodeInputKeyEnum.aiChatAudio]?: boolean;
  [NodeInputKeyEnum.aiChatVideo]?: boolean;
  [NodeInputKeyEnum.aiChatExtractFiles]?: boolean;
  [NodeInputKeyEnum.aiChatMaxToken]?: number;
  [NodeInputKeyEnum.aiChatIsResponseText]?: boolean;
  [NodeInputKeyEnum.aiChatReasoning]?: boolean;
  [NodeInputKeyEnum.aiChatReasoningEffort]?: ReasoningEffort;
  [NodeInputKeyEnum.fileUrlList]?: string[];
  [NodeInputKeyEnum.aiModelId]?: string;
  [NodeInputKeyEnum.aiSystemPrompt]: string;

  [NodeInputKeyEnum.selectedTools]?: AgentToolType[];
  [NodeInputKeyEnum.skills]?: SelectedAgentSkillItemType[];
  [NodeInputKeyEnum.editSkillId]?: string;

  [NodeInputKeyEnum.datasetParams]?: AppFormEditFormType['dataset'];
  [NodeInputKeyEnum.datasetSelectList]?: AppFormEditFormType['dataset']['datasets'];
  [NodeInputKeyEnum.datasetSimilarity]?: number;
  [NodeInputKeyEnum.datasetMaxTokens]?: number;
  [NodeInputKeyEnum.datasetSearchMode]?: AppFormEditFormType['dataset']['searchMode'];
  [NodeInputKeyEnum.datasetSearchEmbeddingWeight]?: number;
  [NodeInputKeyEnum.datasetSearchUsingReRank]?: boolean;
  [NodeInputKeyEnum.datasetSearchRerankModelId]?: string;
  [NodeInputKeyEnum.datasetSearchRerankWeight]?: number;
  [NodeInputKeyEnum.datasetSearchRerankCandidateNum]?: number;
  [NodeInputKeyEnum.datasetSearchUsingExtensionQuery]?: boolean;
  [NodeInputKeyEnum.datasetSearchExtensionModelId]?: string;
  [NodeInputKeyEnum.datasetSearchExtensionBg]?: string;
  [NodeInputKeyEnum.collectionFilterMatch]?: string;
  [NodeInputKeyEnum.authTmbId]?: boolean;
  [NodeInputKeyEnum.useAgentSandbox]?: boolean;
  [NodeInputKeyEnum.sandboxEntrypoint]?: string;
}>;

type Response = DispatchNodeResultType<{
  [NodeOutputKeyEnum.answerText]: string;
}>;

const AgentQueuedPausedToolSchema = z.object({
  toolCallId: z.string().min(1),
  modelResponseId: z.string().min(1).optional(),
  functionName: z.string().min(1).optional(),
  interrupts: z.array(PendingInterruptEntrySchema)
});
type AgentQueuedPausedTool = z.infer<typeof AgentQueuedPausedToolSchema>;

const AgentCheckpointStateSchema = z.object({
  transcript: z.array(ChatItemMiniSchema),
  activePlan: AgentPlanSchema.optional(),
  pauseReason: strictEnum(['agentAsk', 'tool'], {
    reason: 'Agent checkpoint pause reason discriminator'
  }),
  originalUserChatInput: z.string().optional(),
  queuedPausedTools: z.array(AgentQueuedPausedToolSchema).optional(),
  childMemories: z.record(z.string(), z.any()).optional()
});

/**
 * Agent 节点入口。
 * 负责准备历史、文件、工具和能力插件，通过 checkpointContext 维护节点级交互恢复状态（支持并行多工具暂停排队），
 * 然后把实际循环执行交给统一 agentLoop 入口。
 */
export const dispatchRunAgent = async (props: DispatchAgentModuleProps): Promise<Response> => {
  const {
    node: { nodeId, inputs },
    lang,
    histories,
    query,
    runningAppInfo,
    runningUserInfo,
    agentSandboxPrepareActions,
    usagePush,
    chatId,
    uid,
    responseChatItemId,
    timezone,
    params: {
      systemPrompt = '',
      userChatInput,
      agent_selectedTools: selectedTools = [],
      skills: selectedSkills = [],
      editSkillId,
      useAgentSandbox = false,
      sandboxEntrypoint,
      modelId,
      isResponseAnswerText = true,
      aiChatReasoning
    }
  } = props;
  const datasetParams = getAgentDatasetParams(props.params);
  // 简易模式（对话 Agent 表单转化出的单节点工作流）固定携带 agent_datasetParams，
  // Skill 调试模式固定使用 skillEdit sourceType 或 editSkillId；这两类入口保持内部步骤平铺在顶层，
  // 仅工作流画布上的 Agent 节点生成外层 Agent 根响应并收纳内部步骤。
  const isSimpleChatAgent = Boolean(
    props.params[NodeInputKeyEnum.datasetParams] ||
    inputs.some((input) => input.key === NodeInputKeyEnum.datasetParams)
  );
  const shouldWrapNodeResponses =
    runningAppInfo.sourceType !== ChatSourceTypeEnum.skillEdit &&
    !editSkillId &&
    !isSimpleChatAgent;

  // assistantResponses 贯穿整轮 dispatch；Agent 内部 nodeResponse 由 sink 逐条发布。
  const assistantResponses: AIChatItemValueItemType[] = [];
  const nodeResponseCollector = createAgentNodeResponseCollector({
    nodeResponseSink: getWorkflowContext().nodeResponseSink,
    nodeResponseParentId: shouldWrapNodeResponses ? props.nodeResponseParentId : undefined
  });
  // 简易模式下主模型、工具和压缩响应平铺在当前层；工作流模式下未显式携带 parentId 的步骤统一挂在当前 Agent 节点响应下。
  const appendAgentNodeResponse = (response: ChatHistoryItemResType) =>
    nodeResponseCollector.appendNodeResponse(response);
  const agentModel = await loadWorkflowModelResource({
    appTeamId: runningAppInfo.teamId,
    userInfo: runningUserInfo,
    modelId
  });
  props.params.aiChatVision = !!(props.params.aiChatVision && agentModel.config.vision);
  props.params.aiChatAudio = !!(props.params.aiChatAudio && agentModel.config.audio);
  props.params.aiChatVideo = !!(props.params.aiChatVideo && agentModel.config.video);
  if (props.params.aiChatExtractFiles !== undefined) {
    props.params.aiChatExtractFiles = !!(
      props.params.aiChatExtractFiles &&
      (props.params.aiChatVision || props.params.aiChatAudio || props.params.aiChatVideo)
    );
  }

  const skillIds = editSkillId ? [editSkillId] : selectedSkills.map(({ skillId }) => skillId);
  const hasSandboxRuntimeDependency = !!editSkillId || skillIds.length > 0;
  const sandboxRequested = hasSandboxRuntimeDependency || !!useAgentSandbox;
  const memoryContext = getWorkflowContext().memoryContext;
  const sandboxContext = getWorkflowSandboxContext({
    sourceType: runningAppInfo.sourceType,
    sourceId: runningAppInfo.sourceId,
    teamId: runningAppInfo.teamId,
    userId: uid,
    chatId
  });
  const { sourceType: sandboxSourceType, sourceId: sandboxSourceId } = sandboxContext;
  const isAppChat = sandboxSourceType === ChatSourceTypeEnum.app;
  const appSandboxAvailability = isAppChat
    ? await resolveAppSandboxAvailability({
        appEnabled: !!useAgentSandbox,
        teamId: sandboxContext.teamId
      })
    : undefined;
  const effectiveUseAgentSandbox = isAppChat
    ? appSandboxAvailability?.available === true
    : sandboxRequested;
  const effectiveSkillIds = effectiveUseAgentSandbox ? skillIds : [];
  const effectiveSelectedSkills = effectiveUseAgentSandbox ? selectedSkills : [];
  const effectiveSandboxEntrypoint =
    effectiveUseAgentSandbox && useAgentSandbox ? sandboxEntrypoint : undefined;

  // 初始化对话框输入的文件
  const fileUrlInput = inputs.find((item) => item.key === NodeInputKeyEnum.fileUrlList);
  const parseHistoryFiles = !!fileUrlInput?.value?.length;
  const fileLinks = parseHistoryFiles ? props.params.fileUrlList : undefined;

  const workflowContext = getWorkflowContext();
  const checkpointContext = workflowContext.checkpointContext;
  const restoredState = checkpointContext?.readNodeState(AgentCheckpointStateSchema);
  const isResumingAgent = Boolean(restoredState);
  const effectiveUserChatInput = restoredState?.originalUserChatInput ?? userChatInput;

  const agentMemoryContext = memoryContext.fork(`node:${nodeId}`, {
    hasInteractiveResume: isResumingAgent
  });
  if (restoredState?.childMemories) {
    agentMemoryContext.merge(restoredState.childMemories);
  }
  const restoredMessages = restoredState?.transcript;

  // 若上一轮因并行工具批次暂停了多个工具，收集 answeringInterrupts 命中的全部待恢复工具（支持批量同轮消费），其余留在队列中。
  const resumedToolSelection = (() => {
    if (restoredState?.pauseReason !== 'tool') {
      return {
        matchedTargets: [] as AgentQueuedPausedTool[],
        remainingQueuedPausedTools: [] as AgentQueuedPausedTool[]
      };
    }
    const ownerScopePath = checkpointContext?.scopePath;
    const isInAgentScope = (entry: PendingInterruptEntry) =>
      !ownerScopePath || !entry.scopePath || isScopePathWithin(entry.scopePath, ownerScopePath);
    const answeringEntries = checkpointContext
      ? Array.from(checkpointContext.answeringInterrupts.values())
          .filter((item) => !item.consumed && isInAgentScope(item.entry))
          .map((item) => item.entry)
      : [];
    // 若上游欠费暂停重签了子中断 interruptId（未重进 Agent 节点），按权威 initialPendingInterrupts 同步最新 ID，
    // 先限定候选在当前 Agent 完整作用域或其子路径内，防止并行兄弟 Agent 复用同 call_0 造成跨分支错配与误派发。
    const authoritativeInterrupts = (checkpointContext?.initialPendingInterrupts ?? []).filter(
      isInAgentScope
    );
    const matchesToolScope = (
      entry: PendingInterruptEntry,
      toolCallId: string,
      toolScope: string
    ) => {
      if (!isInAgentScope(entry)) return false;
      if (isScopePathWithin(entry.scopePath, toolScope)) return true;
      return (
        (!ownerScopePath || !entry.scopePath || entry.scopePath === ownerScopePath) &&
        entry.parentToolCallId === toolCallId
      );
    };
    const queued = (restoredState.queuedPausedTools ?? []).flatMap((item) => {
      if (!checkpointContext || authoritativeInterrupts.length === 0) return [item];
      const toolScope = `${checkpointContext.scopePath}/${encodeScopeSegment(item.toolCallId)}`;
      const synced = authoritativeInterrupts.filter((entry) =>
        matchesToolScope(entry, item.toolCallId, toolScope)
      );
      if (synced.length === 0) {
        return answeringEntries.some((entry) => matchesToolScope(entry, item.toolCallId, toolScope))
          ? [item]
          : [];
      }
      return [
        {
          ...item,
          interrupts: synced.map((entry) => ({ ...entry, parentToolCallId: item.toolCallId }))
        }
      ];
    });
    const matched =
      answeringEntries.length > 0
        ? queued.filter((item) =>
            answeringEntries.some((answering) => {
              if (item.interrupts.some((entry) => entry.interruptId === answering.interruptId)) {
                return true;
              }
              if (!checkpointContext) return false;
              const toolScope = `${checkpointContext.scopePath}/${encodeScopeSegment(item.toolCallId)}`;
              return matchesToolScope(answering, item.toolCallId, toolScope);
            })
          )
        : [];
    const targets = matched.length > 0 ? matched : queued.slice(0, 1);
    const targetIdSet = new Set(targets.map((item) => item.toolCallId));
    return {
      matchedTargets: targets,
      remainingQueuedPausedTools: queued.filter((item) => !targetIdSet.has(item.toolCallId))
    };
  })();

  const getRestoredAssistantResponses = (messages?: ChatItemMiniType[]) => {
    if (!messages?.length) return [];

    // fastAgent 仅在首次进入节点（!isResumingAgent）时写入 inputContext；
    // 最后一个携带 inputContext 的 AI 消息即本次节点运行的首个暂停轮次起点。
    const startIndex = messages.findLastIndex(
      (item) =>
        item.obj === ChatRoleEnum.AI &&
        item.value.some((value) => !value.displayOnly && value.inputContext !== undefined)
    );
    if (startIndex < 0) return [];

    return messages
      .slice(startIndex)
      .flatMap((item) => (item.obj === ChatRoleEnum.AI ? item.value : []));
  };
  const buildAgentMemories = () => {
    const merged = agentMemoryContext.getDelta();
    return Object.keys(merged).length > 0 ? merged : undefined;
  };
  const buildAgentNodeResponse = ({
    textOutput,
    errorText
  }: {
    textOutput?: string;
    errorText?: string;
  } = {}) => {
    if (!shouldWrapNodeResponses) return undefined;

    const { childResponseCount } = nodeResponseCollector.getWorkflowRuntimeSummary();

    return {
      model: agentModel.name,
      query: effectiveUserChatInput,
      ...(textOutput ? { textOutput } : {}),
      ...(childResponseCount !== undefined ? { childResponseCount } : {}),
      ...(errorText !== undefined ? { errorText } : {})
    };
  };
  /**
   * 统一构造 Agent 节点错误返回。
   *
   * 仅工作流包裹模式生成外层 Agent nodeResponse；平铺模式（对话 Agent / Skill 调试）不预构造
   * responseData，交由 WorkflowQueue 按当前层是否已发布错误响应决定是否兜底合成。
   */
  const buildAgentErrorResult = ({
    rawError,
    errorText,
    textOutput,
    outputAssistantResponses = assistantResponses,
    memories = buildAgentMemories()
  }: {
    rawError: unknown;
    errorText: string;
    textOutput?: string;
    outputAssistantResponses?: AIChatItemValueItemType[];
    memories?: Record<string, any>;
  }): Response => {
    const errorNodeResponse = buildAgentNodeResponse({ textOutput, errorText });

    return {
      rawError,
      error: { [NodeOutputKeyEnum.errorText]: errorText },
      ...(textOutput !== undefined
        ? {
            data: {
              [NodeOutputKeyEnum.answerText]: textOutput
            }
          }
        : {}),
      [DispatchNodeResponseKeyEnum.toolResponse]: {
        error: errorText
      },
      [DispatchNodeResponseKeyEnum.memories]: memories,
      [DispatchNodeResponseKeyEnum.assistantResponses]: isResponseAnswerText
        ? outputAssistantResponses
        : undefined,
      ...(errorNodeResponse
        ? { [DispatchNodeResponseKeyEnum.nodeResponse]: errorNodeResponse }
        : {})
    };
  };
  try {
    if (!isAppChat && sandboxRequested) {
      await assertSandboxAvailable(sandboxContext.teamId);
    }

    const { fileContext } = getWorkflowContext();
    const userContext = await useUserContext({
      histories: restoredMessages ? [] : histories,
      currentFiles: fileLinks,
      currentUserInput: effectiveUserChatInput,
      currentQuery: query,
      currentDataId: responseChatItemId,
      parseHistoryFiles,
      selectedDataset: datasetParams?.datasets,
      authTmbId: datasetParams?.authTmbId,
      tmbId: runningUserInfo.tmbId,
      hasVerifiedMember: runningUserInfo.hasVerifiedMember,
      isAnonymousVisitor: runningUserInfo.isAnonymousVisitor,
      timezone,
      maxFileAmount: fileContext.limits.maxFileAmount
    });

    // 初始化 sandbox：初始化、注入 skills、files。命中 Version 快照的 Skill 由快照授权，未命中的检查运行人权限。
    const prepareRuntime = (runtimeOptions?: {
      onUpgrade?: () => void;
      onUpgradeComplete?: () => void;
    }) =>
      ensureAgentSandboxRuntime({
        sourceType: sandboxSourceType,
        sourceId: sandboxSourceId,
        userId: sandboxContext.userId,
        chatId: sandboxContext.chatId,
        tmbId: runningUserInfo.tmbId,
        hasVerifiedMember: runningUserInfo.hasVerifiedMember,
        isAnonymousVisitor: runningUserInfo.isAnonymousVisitor,
        needSandboxRuntime: effectiveUseAgentSandbox,
        sandboxEntrypoint: effectiveSandboxEntrypoint,
        sandboxEntrypointScope: `${runningAppInfo.sourceType}:${runningAppInfo.sourceId}:node:${nodeId}`,
        skillIds: effectiveSkillIds,
        selectedSkills: effectiveSelectedSkills,
        editSkillId,
        prepareActions: agentSandboxPrepareActions,
        currentFiles: userContext.currentFiles,
        onUpgrade: runtimeOptions?.onUpgrade,
        onUpgradeComplete: runtimeOptions?.onUpgradeComplete
      });
    const { sandboxClient, currentWorkingDirectory, skillInfos } = effectiveUseAgentSandbox
      ? await ensureWorkflowSandboxReadyForUse({
          sourceType: sandboxSourceType,
          sourceId: sandboxSourceId,
          userId: sandboxContext.userId,
          isChildApp:
            Boolean(runningAppInfo.isChildApp) || runningAppInfo.sourceId !== sandboxSourceId,
          prepareRuntime
        })
      : await prepareRuntime();

    // 获取请求上下文
    const { rewrittenHistories, currentUserMessage } = await userContext.getCurrentMessages({
      skillInfos,
      currentWorkingDirectory
    });
    const baseHistories = restoredMessages ?? rewrittenHistories;

    // 转化成请求的 messages
    // 交互恢复时，agentAsk 的 query 经 ChatItem 重建为对应 tool response；子工具交互则由
    // childrenInteractiveParams 接续，不能把用户回复重复作为新的 user message 追加。
    const requestMessages =
      restoredState?.pauseReason === 'agentAsk'
        ? [...baseHistories, { ...currentUserMessage, value: query }]
        : restoredState?.pauseReason === 'tool'
          ? baseHistories
          : [...baseHistories, currentUserMessage];
    // 汇总用户选择工具和知识库 runtime tool。
    // plan/ask/sandbox/readFile 由 agentLoop provider 根据 systemTools 注入，不混入业务 completionTools。
    const {
      completionTools: agentCompletionTools,
      subAppsMap: agentSubAppsMap,
      promptToolRefEntries
    } = await getSubapps({
      tools: selectedTools,
      tmbId: runningUserInfo.tmbId,
      hasVerifiedMember: runningUserInfo.hasVerifiedMember,
      isAnonymousVisitor: runningUserInfo.isAnonymousVisitor,
      lang
    });
    const loopMessages = buildAgentLoopCoreRequestMessages({ messages: requestMessages });
    const { getSubAppInfo, getSubApp } = createAgentSubAppLookup({
      subAppsMap: agentSubAppsMap,
      lang
    });
    // 2. 创建 workflow adapter，获取本轮真正暴露给模型的 systemTools，确保内置引用注册与实际工具目录同源。
    // 通用 agent loop 不感知 workflow；工具执行、SSE、usage、nodeResponse 都通过 runtime 参数回调进来。
    const toolContext = getWorkflowContext().getChildContext({ memoryContext: agentMemoryContext });
    const { runtime, artifacts } = runWithContext(toolContext, () =>
      createWorkflowAgentLoopRuntime({
        context: {
          ...props,
          params: {
            ...props.params,
            userChatInput: effectiveUserChatInput
          },
          modelData: agentModel,
          getSubAppInfo,
          getSubApp,
          completionTools: agentCompletionTools,
          currentFiles: userContext.currentFiles,
          sandboxClient
        },
        usagePush,
        assistantResponses,
        appendNodeResponse: appendAgentNodeResponse,
        onToolResult: (result) => {
          props.nodeSummary.mergeNodeSummary(stripNodeSummaryErrorFields(result.nodeSummary));
        }
      })
    );
    // 统一注册 Tools + 已授权部署的 Skills + runtime 实际启用的 Builtins，一步完成 V2/旧格式双读解析。
    const selectedSkillSourceMap = new Map(
      effectiveSelectedSkills
        .filter((skill) => !skill.error && skill.source)
        .map((skill) => [skill.skillId, skill.source])
    );
    const seenSkillIds = new Set<string>();
    const runtimeSkillEntries: AgentPromptRefEntry<RuntimePromptRefMeta>[] = [];
    skillInfos.forEach((info) => {
      if (!info.appId || seenSkillIds.has(info.appId)) return;
      seenSkillIds.add(info.appId);
      const authoritativeSource = info.appSource ?? selectedSkillSourceMap.get(info.appId);
      const { ref, sourceInferred } = refFromSkill({
        skillId: info.appId,
        source: authoritativeSource
      });
      const displayName = info.appName || info.name;
      if (!displayName) return;
      runtimeSkillEntries.push({
        ref,
        displayName,
        sourceInferred,
        meta: {}
      });
    });

    const runtimeBuiltinEntries: AgentPromptRefEntry<RuntimePromptRefMeta>[] = [
      ...(runtime.systemTools?.datasetSearch?.enabled ? [SubAppIds.datasetSearch] : []),
      ...(runtime.systemTools?.readFile?.enabled ? [SubAppIds.readFiles] : []),
      ...(runtime.systemTools?.sandbox?.enabled ? [AGENT_SANDBOX_TOOLSET_ID] : [])
    ].flatMap((builtinId) => {
      const displayName =
        getSubAppInfo(builtinId).name || getSystemToolInfo(builtinId, lang)?.name || '';
      if (!displayName) return [];
      return [
        {
          ref: refFromBuiltin(builtinId),
          displayName,
          meta: {}
        }
      ];
    });

    const runtimeRefRegistry = AgentPromptRefRegistry.create([
      ...promptToolRefEntries,
      ...runtimeSkillEntries,
      ...runtimeBuiltinEntries
    ]);
    const displayNameCount = new Map<string, number>();
    runtimeRefRegistry.entries().forEach((entry) => {
      displayNameCount.set(entry.displayName, (displayNameCount.get(entry.displayName) ?? 0) + 1);
    });
    // 历史里的 system 只作为外部噪音过滤；最终 systemPrompt 在创建 runtime 后按实际工具能力构建。
    // PromptEditor 保存的是引用键，进入主 Agent 前转换为具体名称；同名不同源工具附带函数名消歧。
    const formattedUserSystemPrompt = runtimeRefRegistry.renderForModel({
      text: systemPrompt,
      formatResolved: (entry) => {
        if ((displayNameCount.get(entry.displayName) ?? 0) > 1) {
          const modelToolNames = entry.meta.modelToolNames?.filter(Boolean) ?? [];
          if (modelToolNames.length > 0) {
            return `{{${entry.displayName} (${modelToolNames.join(', ')})}}`;
          }
          return `{{${entry.displayName} (${entry.canonicalKey})}}`;
        }
        return `{{${entry.displayName}}}`;
      },
      onAmbiguous: (rawKey, candidates) => {
        getLogger(LogCategories.MODULE.AI.AGENT).warn('[Agent] ambiguous prompt ref', {
          rawKey,
          candidates: candidates.map((item) => item.canonicalKey)
        });
      }
    });

    const activePlan =
      restoredState?.activePlan ??
      readAgentLoopCoreActivePlan({
        histories: restoredMessages ?? histories
      });
    const previousAssistantResponses =
      isResumingAgent && restoredMessages ? getRestoredAssistantResponses(restoredMessages) : [];

    // 锚点 2：对发给 AI 的本轮初始上下文（跳过历史消息）进行一次统一拦截，违规直接节点报错
    const hasCurrentTurnUserMessage = !isResumingAgent || restoredState?.pauseReason === 'agentAsk';
    const contextCheck = await checkModelContextModeration({
      messages: loopMessages,
      systemPrompt: formattedUserSystemPrompt,
      includeLastUserMessage: hasCurrentTurnUserMessage,
      context: getDispatchModerationContext(props),
      signal: workflowContext.stopSignal
    });
    if (contextCheck.aborted || isWorkflowStopping(workflowContext)) {
      return {};
    }
    if (contextCheck.isBlocked) {
      checkpointContext?.clearScope();
      const errorText = contextCheck.blockErrorMessage ?? MODERATION_BLOCKED_ERROR_MESSAGE;
      return buildAgentErrorResult({
        rawError: errorText,
        errorText
      });
    }

    const agentSystemPrompt = buildDefaultAgentSystemPrompt({
      systemPromptExtension: isInsideToolCall(workflowContext.runtimeControl)
        ? SUB_AGENT_SYSTEM_PROMPT_EXTENSION
        : undefined,
      userSystemPrompt: formattedUserSystemPrompt,
      sandboxEnabled: Boolean(runtime.systemTools?.sandbox?.enabled)
    });

    // 3. 运行主 loop：若批量提交同时命中多个同 Agent 暂停子工具，则在同一轮依次推进每个目标工具，
    // 仅在最后一个工具完成且无重挂起/残余暂停工具时继续触发 LLM，彻底杜绝答卷丢失与 DB 脑裂。
    const toolTargetsToRun: Array<AgentQueuedPausedTool | undefined> =
      resumedToolSelection.matchedTargets.length > 0
        ? resumedToolSelection.matchedTargets
        : [undefined];

    let currentRequestMessages = requestMessages;
    let currentLoopMessages = loopMessages;
    let currentActivePlan = activePlan;
    const rePausedToolsFromBatch: AgentQueuedPausedTool[] = [];
    let coreResult!: Awaited<
      ReturnType<typeof runAgentLoopCoreWithSummary<PendingInterruptEntry[]>>
    >['result'];
    let outputSummary!: Awaited<
      ReturnType<typeof runAgentLoopCoreWithSummary<PendingInterruptEntry[]>>
    >['summary'];
    let directAskFromBatch:
      | {
          data: z.infer<typeof AgentAskInteractiveSchema>;
          modelResponseId?: string;
        }
      | undefined;

    for (let stepIndex = 0; stepIndex < toolTargetsToRun.length; stepIndex += 1) {
      const stepStartIdx = assistantResponses.length;
      const targetTool = toolTargetsToRun[stepIndex];
      const hasRemainingAfterThis =
        stepIndex < toolTargetsToRun.length - 1 ||
        rePausedToolsFromBatch.length > 0 ||
        resumedToolSelection.remainingQueuedPausedTools.length > 0;
      const targetOwnershipFallback =
        targetTool && (!targetTool.modelResponseId || !targetTool.functionName)
          ? resolvePausedToolOwnershipFromValues(previousAssistantResponses, targetTool.toolCallId)
          : undefined;
      const targetModelResponseId =
        targetTool?.modelResponseId ?? targetOwnershipFallback?.modelResponseId;
      const targetFunctionName = targetTool?.functionName ?? targetOwnershipFallback?.functionName;
      const childrenInteractiveParams = targetTool
        ? {
            toolCallId: targetTool.toolCallId,
            ...(targetModelResponseId ? { modelResponseId: targetModelResponseId } : {}),
            ...(targetFunctionName ? { functionName: targetFunctionName } : {}),
            hasRemainingPausedTools: hasRemainingAfterThis
          }
        : undefined;

      const stepRun = await runAgentLoopCoreWithSummary<PendingInterruptEntry[]>({
        runtime,
        input: buildAgentLoopCoreInput({
          messages: filterAgentLoopCoreHistoryTools(currentLoopMessages, runtime),
          systemPrompt: agentSystemPrompt,
          activePlan: currentActivePlan,
          childrenInteractiveParams
        }),
        assistantResponses: {
          persistInputContext: !isResumingAgent && stepIndex === 0,
          // Workflow Agent 的文本、普通工具和 plan/ask 元事件由 core 按事件统一维护。
          eventTarget: assistantResponses,
          showReasoning: aiChatReasoning !== false,
          getEventToolInfo: (name) => {
            const subApp = getSubAppInfo(name);
            return {
              name: subApp.name || name,
              avatar: subApp.avatar
            };
          },
          metaEventNames: {
            setPlanToolName: artifacts.setPlanToolName,
            updatePlanToolName: artifacts.updatePlanToolName,
            askToolName: artifacts.askToolName
          }
        }
      });

      coreResult = stepRun.result;
      outputSummary = stepRun.summary;
      currentActivePlan = coreResult.activePlan ?? currentActivePlan;

      if (coreResult.status === 'error' || isWorkflowStopping(workflowContext)) {
        break;
      }

      if (outputSummary.status === 'interactive' && coreResult.pause) {
        const pausedToolsList = coreResult.pause.pausedTools ?? [
          {
            toolCallId: coreResult.pause.toolCallId,
            ...(coreResult.pause.modelResponseId
              ? { modelResponseId: coreResult.pause.modelResponseId }
              : {}),
            ...(coreResult.pause.functionName
              ? { functionName: coreResult.pause.functionName }
              : {}),
            interactive: coreResult.pause.interactive
          }
        ];
        let matchedDirectAsk:
          | {
              data: z.infer<typeof AgentAskInteractiveSchema>;
              modelResponseId?: string;
            }
          | undefined;
        for (const item of pausedToolsList) {
          const parsed = AgentAskInteractiveSchema.safeParse(item.interactive);
          if (parsed.success) {
            const directModelResponseId =
              item.modelResponseId ??
              coreResult.pause.modelResponseId ??
              resolvePausedToolOwnershipFromValues(
                assistantResponses,
                parsed.data.params.toolCallId
              ).modelResponseId;
            matchedDirectAsk = {
              data: parsed.data,
              ...(directModelResponseId ? { modelResponseId: directModelResponseId } : {})
            };
            break;
          }
        }
        if (matchedDirectAsk) {
          directAskFromBatch = matchedDirectAsk;
          break;
        }
        for (const pausedTool of pausedToolsList) {
          const parsedEntries = PendingInterruptEntrySchema.array().safeParse(
            pausedTool.interactive
          );
          if (!parsedEntries.success || parsedEntries.data.length === 0) continue;
          const fallbackOwnership =
            !pausedTool.modelResponseId || !pausedTool.functionName
              ? resolvePausedToolOwnershipFromValues(assistantResponses, pausedTool.toolCallId)
              : undefined;
          const modelResponseId =
            pausedTool.modelResponseId ??
            (pausedToolsList.length === 1 ? coreResult.pause.modelResponseId : undefined) ??
            fallbackOwnership?.modelResponseId;
          const functionName =
            pausedTool.functionName ??
            (pausedToolsList.length === 1 ? coreResult.pause.functionName : undefined) ??
            fallbackOwnership?.functionName;
          rePausedToolsFromBatch.push({
            toolCallId: pausedTool.toolCallId,
            ...(modelResponseId ? { modelResponseId } : {}),
            ...(functionName ? { functionName } : {}),
            interrupts: parsedEntries.data.map((entry) => ({
              ...entry,
              parentToolCallId: pausedTool.toolCallId
            }))
          });
        }
      }

      // 将本步新增的工具回执增量合入 currentRequestMessages 末尾 AI 消息，供同批次下一个工具及后续 LLM 消费。
      if (stepIndex < toolTargetsToRun.length - 1) {
        const lastAiIdx = currentRequestMessages.findLastIndex(
          (item) => item.obj === ChatRoleEnum.AI
        );
        if (lastAiIdx >= 0) {
          const lastAi = currentRequestMessages[lastAiIdx];
          if (lastAi.obj === ChatRoleEnum.AI) {
            currentRequestMessages = [
              ...currentRequestMessages.slice(0, lastAiIdx),
              {
                ...lastAi,
                value: mergeResumedAssistantValues({
                  existing: lastAi.value,
                  incoming: assistantResponses.slice(stepStartIdx)
                })
              },
              ...currentRequestMessages.slice(lastAiIdx + 1)
            ];
            currentLoopMessages = buildAgentLoopCoreRequestMessages({
              messages: currentRequestMessages
            });
          }
        }
      }
    }

    // 4. 输出归一化。
    // 失败错误统一经 nodeResponse.errorText（触发前端错误卡片）与工作流 error 分支暴露，
    // 不再把错误文本混入普通答复正文，与 AI 对话节点保持一致；失败前已流出的正文仍保留在 assistantResponses 中。
    const finalOutput = buildAgentLoopCoreFinalAssistantOutput({
      assistantResponses: outputSummary.assistantResponses,
      previousAssistantResponses,
      finalText: coreResult.status === 'error' ? undefined : outputSummary.finalText,
      reasoningText: outputSummary.reasoningText,
      hideReason: aiChatReasoning === false
    });
    const outputAssistantResponses = finalOutput.assistantResponses;
    const agentMemories = buildAgentMemories();

    if (
      coreResult.status === 'error' &&
      isUnrecoverableWorkflowPersistenceError(coreResult.error)
    ) {
      throw coreResult.error;
    }

    await nodeResponseCollector.flush();

    // 4.1 暂停或尚有同批次未恢复的兄弟暂停工具：将私有状态写入 checkpointContext.nodeState，向上仅返回轻量 PendingInterruptEntry[]。
    const allQueuedPausedTools: AgentQueuedPausedTool[] = [
      ...rePausedToolsFromBatch,
      ...resumedToolSelection.remainingQueuedPausedTools
    ];
    const hasInteractivePause = Boolean(directAskFromBatch) || rePausedToolsFromBatch.length > 0;
    const hasCarryoverPausedTools =
      !hasInteractivePause &&
      coreResult.status === 'done' &&
      resumedToolSelection.remainingQueuedPausedTools.length > 0;

    if (
      !isWorkflowStopping(workflowContext) &&
      coreResult.status !== 'error' &&
      (hasInteractivePause || hasCarryoverPausedTools)
    ) {
      // 子工具恢复后若再次暂停或仍有兄弟暂停工具，先将本轮工具回执合入末尾 AI 消息再落盘 transcript，
      // 防止二次暂停留下未合并的独立 AI 条目导致后续 chats2GPTMessages 回放串写。
      const lastAiIdx =
        restoredState?.pauseReason === 'tool'
          ? requestMessages.findLastIndex((item) => item.obj === ChatRoleEnum.AI)
          : -1;
      const lastAiMsg = lastAiIdx >= 0 ? requestMessages[lastAiIdx] : undefined;
      const nextTranscript: ChatItemMiniType[] =
        lastAiMsg?.obj === ChatRoleEnum.AI
          ? [
              ...requestMessages.slice(0, lastAiIdx),
              {
                ...lastAiMsg,
                value: mergeResumedAssistantValues({
                  existing: lastAiMsg.value,
                  incoming: outputAssistantResponses
                })
              },
              ...requestMessages.slice(lastAiIdx + 1)
            ]
          : [
              ...requestMessages,
              {
                dataId: responseChatItemId,
                obj: ChatRoleEnum.AI,
                value: outputAssistantResponses
              }
            ];
      const nextActivePlan =
        currentActivePlan ??
        readAgentLoopCoreActivePlan({ histories: nextTranscript }) ??
        activePlan;
      const interactiveNodeResponse = buildAgentNodeResponse({
        textOutput: finalOutput.answerText
      });

      if (directAskFromBatch) {
        const askInterrupt: PendingInterruptEntry = {
          interruptId: getNanoid(),
          scopePath:
            checkpointContext?.scopePath ??
            `${ROOT_WORKFLOW_SCOPE_PATH}/${encodeScopeSegment(nodeId)}`,
          priority: 1,
          rootEntryNodeId: nodeId,
          sourceNodeId: nodeId,
          ...(props.node.name ? { nodeName: props.node.name } : {}),
          ...(directAskFromBatch.modelResponseId
            ? { parentModelResponseId: directAskFromBatch.modelResponseId }
            : {}),
          prompt: directAskFromBatch.data
        };
        checkpointContext?.writeNodeState({
          transcript: nextTranscript,
          ...(nextActivePlan ? { activePlan: nextActivePlan } : {}),
          pauseReason: 'agentAsk',
          originalUserChatInput: effectiveUserChatInput,
          ...(agentMemories ? { childMemories: agentMemories } : {})
        });
        return {
          [DispatchNodeResponseKeyEnum.assistantResponses]: isResponseAnswerText
            ? outputAssistantResponses
            : undefined,
          [DispatchNodeResponseKeyEnum.memories]: agentMemories,
          ...(interactiveNodeResponse
            ? { [DispatchNodeResponseKeyEnum.nodeResponse]: interactiveNodeResponse }
            : {}),
          [DispatchNodeResponseKeyEnum.interactive]: {
            type: 'suspended',
            pendingInterrupts: [askInterrupt]
          }
        };
      }

      const pendingInterrupts = sortPendingInterrupts(
        allQueuedPausedTools.flatMap((item) => item.interrupts)
      );

      if (pendingInterrupts.length > 0) {
        checkpointContext?.writeNodeState({
          transcript: nextTranscript,
          ...(nextActivePlan ? { activePlan: nextActivePlan } : {}),
          pauseReason: 'tool',
          originalUserChatInput: effectiveUserChatInput,
          queuedPausedTools: allQueuedPausedTools,
          ...(agentMemories ? { childMemories: agentMemories } : {})
        });
        return {
          [DispatchNodeResponseKeyEnum.assistantResponses]: isResponseAnswerText
            ? outputAssistantResponses
            : undefined,
          [DispatchNodeResponseKeyEnum.memories]: agentMemories,
          ...(interactiveNodeResponse
            ? { [DispatchNodeResponseKeyEnum.nodeResponse]: interactiveNodeResponse }
            : {}),
          [DispatchNodeResponseKeyEnum.interactive]: {
            type: 'suspended',
            pendingInterrupts
          }
        };
      }
    }

    if (!isWorkflowStopping(workflowContext)) {
      checkpointContext?.clearScope();
    }

    // 异常与错误分支输出必须同时返回，空错误文本也不能让节点走成功分支。
    if (coreResult.status === 'error') {
      if (isUnrecoverableWorkflowPersistenceError(coreResult.error)) throw coreResult.error;
      return buildAgentErrorResult({
        rawError: coreResult.error,
        errorText: outputSummary.errorText ?? '',
        textOutput: finalOutput.answerText,
        outputAssistantResponses: finalOutput.assistantResponses,
        memories: agentMemories
      });
    }

    const doneNodeResponse = buildAgentNodeResponse({
      textOutput: finalOutput.answerText
    });

    return {
      data: {
        [NodeOutputKeyEnum.answerText]: finalOutput.answerText
      },
      [DispatchNodeResponseKeyEnum.toolResponse]: finalOutput.answerText,
      [DispatchNodeResponseKeyEnum.memories]: agentMemories,
      [DispatchNodeResponseKeyEnum.assistantResponses]: isResponseAnswerText
        ? finalOutput.assistantResponses
        : undefined,
      ...(doneNodeResponse ? { [DispatchNodeResponseKeyEnum.nodeResponse]: doneNodeResponse } : {})
    };
  } catch (error) {
    if (isUnrecoverableWorkflowPersistenceError(error)) {
      await nodeResponseCollector.flush().catch(() => undefined);
      throw error;
    }
    // dispatch 层兜底：异常时清理当前节点的暂停恢复状态；内部详情已经由 sink 发布。
    if (!isWorkflowStopping(workflowContext)) {
      checkpointContext?.clearScope();
    }
    getLogger(LogCategories.MODULE.AI.AGENT).error(`[Agent] dispatchRunAgent caught error`, {
      error
    });
    return buildAgentErrorResult({
      rawError: error,
      errorText: getErrText(error)
    });
  } finally {
    await nodeResponseCollector.flush().catch(() => undefined);
  }
};
