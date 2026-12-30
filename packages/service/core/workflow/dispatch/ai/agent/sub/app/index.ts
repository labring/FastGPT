import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { decryptSecretValue } from '../../../../../../../common/secret/utils';
import { maskSecretValue } from '../../../../utils/maskSecretValue';
import z from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  isDbTransactionOutcomeUnknownError,
  isDbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatSubagentItemRepoToken } from '@fastgpt/dal/db/repos/chatSubagentItem/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { getS3ChatResponseOffloadSource } from '../../../../../../../common/s3/sources/chatResponseOffload';
import { offloadSubagentRunPayload } from '../../../../../../chat/offload';
import { appData2FlowNodeIO } from '@fastgpt/global/common/app/workflow';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { filterWorkflowToolInputVariables } from '@fastgpt/global/core/app/tool/workflowTool/utils';
import {
  chatValue2RuntimePrompt,
  mergeResumedAssistantValues,
  runtimePrompt2ChatsValue,
  wrapSubAgentToolMessage
} from '@fastgpt/global/core/chat/adapt';
import { ChatSourceTypeEnum, type SubAgentRunStatus } from '@fastgpt/global/core/chat/constants';
import {
  AIChatItemValueSchema,
  type AIChatItemValueItemType,
  type SubAgentToolRefType
} from '@fastgpt/global/core/chat/type';
import { MODERATION_BLOCKED_REPLACE_TEXT } from '@fastgpt/global/core/plugin/moderation/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  SUB_AGENT_INNER_SSE_EVENT_SET,
  workflowSseEvent,
  type SubAgentInnerSseEventEnum,
  type SubAgentInnerSsePayloadMap,
  type WorkflowResponseType
} from '@fastgpt/global/core/workflow/runtime/sse';
import { loadChildWorkflowWithResource } from '../../../../../resource/service';
import { ChildWorkflowCheckpointStateSchema, executeChildWorkflow } from '../../../../child/runApp';
import {
  getWorkflowContext,
  getWorkflowSandboxContext,
  hasAppCycle,
  pushWorkflowCallFrame,
  type WorkflowExecutionBudget
} from '../../../../context';
import {
  loadPluginWorkflowTool,
  runPluginWorkflow,
  settlePluginWorkflowResult
} from '../../../../plugin/run';
import type { RunWorkflowProps } from '../../../../type';
import { runtimeSummaryToNodeSummary } from '../../../../utils/summary';
import { getOptionalToolInput } from '../../../../utils/toolInput';
import { buildDeterministicSubagentSessionId } from '../../../../../memo/policy';
import type { DispatchSubAppResponse, SubAppDispatchBaseProps } from '../../type';
import {
  extractSubAgentFinalAnswer,
  loadSubAgentPriorHistories,
  resolveSubAgentSessionForRun
} from './session';

type DispatchPluginProps = SubAppDispatchBaseProps & {
  app: {
    name: string;
    avatar?: string;
    id: string;
    // Agent 工具固定版本需要与 schema 加载阶段保持一致。
    version?: string;
    /** 系统 Workflow Tool 的 commercial id；存在时跳过用户态 App 鉴权。 */
    systemToolId?: string;
  };
};

/** Agent 工具分发插件工作流（个人插件与商业版系统工具），固定禁流并复用 `runPluginWorkflow` + `settlePluginWorkflowResult`。 */
export const dispatchPlugin = async (
  props: DispatchPluginProps
): Promise<DispatchSubAppResponse> => {
  const { runningAppInfo, runningUserInfo, app, customAppVariables, ...data } = props;

  const isCommercial = Boolean(app.systemToolId);
  const { workflowTool, resourceContext, externalProviderTmbId } = await loadPluginWorkflowTool({
    source: isCommercial ? AppToolSourceEnum.commercial : AppToolSourceEnum.personal,
    appId: app.id,
    pluginId: app.systemToolId ?? app.id,
    version: app.version,
    tmbId: runningUserInfo.tmbId,
    hasVerifiedMember: runningUserInfo.hasVerifiedMember,
    isAnonymousVisitor: runningUserInfo.isAnonymousVisitor,
    lang: data.lang
  });

  const {
    assistantResponses = [],
    flowUsages,
    workflowSuspendResult,
    runtimeSummary,
    isSuspended,
    childrenPoints,
    outputFilterMap,
    workflowToolVariables
  } = await runPluginWorkflow({
    ...data,
    runningAppInfo,
    runningUserInfo,
    workflowTool,
    workflowToolResourceContext: resourceContext,
    rawVariables: customAppVariables,
    externalProviderTmbId: externalProviderTmbId ?? runningAppInfo.tmbId,
    histories: [],
    stream: false,
    forbidStream: true,
    isToolCall: true,
    memoryScopeSegment: `app:${workflowTool.id}`,
    shouldStoreChildNodeResponses: true,
    mergeMemoryToParent: true
  });

  const hasModerationBlock = Boolean(runtimeSummary.hasModerationBlock);
  const {
    pluginOutput,
    pluginOutputError,
    filteredPluginOutput,
    errorText: errorMessage,
    usagePoints,
    ownUsagePoints,
    summaryChildPoints
  } = await settlePluginWorkflowResult({
    workflowTool,
    isCommercial,
    runtimeSummary,
    flowUsages,
    childrenPoints,
    outputFilterMap,
    isSuspended,
    isToolModerationBlocked: hasModerationBlock,
    treatMissingOutputAsError: true
  });

  const response = hasModerationBlock
    ? MODERATION_BLOCKED_REPLACE_TEXT
    : filteredPluginOutput
      ? JSON.stringify(
          pluginOutputError
            ? { ...filteredPluginOutput, error: pluginOutputError }
            : filteredPluginOutput
        )
      : isSuspended
        ? chatValue2RuntimePrompt(assistantResponses).text
        : 'Run workflow tool failed';

  const runtimeNodeSummary = runtimeSummaryToNodeSummary(
    isCommercial
      ? {
          ...runtimeSummary,
          // System workflow internals are invisible to the caller and must not affect its
          // user-facing LLM token summary.
          llmInputTokens: 0,
          llmOutputTokens: 0
        }
      : runtimeSummary
  );
  const nodeSummary = (() => {
    const summary = { ...runtimeNodeSummary };
    delete summary.totalPoints;
    if (summaryChildPoints) summary.totalPoints = summaryChildPoints;
    return Object.keys(summary).length > 0 ? summary : undefined;
  })();

  return {
    response,
    ...(errorMessage ? { errorMessage } : {}),
    usages: isCommercial ? [{ moduleName: app.name, totalPoints: usagePoints }] : flowUsages,
    nodeSummary,
    interactive: workflowSuspendResult?.pendingInterrupts,
    nodeResponse: {
      moduleType: FlowNodeTypeEnum.pluginModule,
      moduleName: app.name,
      moduleLogo: app.avatar,
      totalPoints: ownUsagePoints,
      ...getOptionalToolInput(workflowToolVariables),
      toolRes: hasModerationBlock ? MODERATION_BLOCKED_REPLACE_TEXT : pluginOutput || {},
      childResponseCount: runtimeSummary.childResponseCount,
      ...(errorMessage ? { errorText: errorMessage } : {})
    }
  };
};

type SubAgentStreamScope = {
  stream: WorkflowResponseType;
  close: () => void;
};

/**
 * 为嵌套子 Agent / 子工作流工具创建单点隔离流式包装器：
 * - 严格 7 事件白名单，拦截 flowNodeStatus / error / updateVariables / interactive / flowNodeResponse / [DONE]；
 * - 内层已包装的 `subAgentEvent` 直接扁平透传，绝不二次套壳；
 * - 内置 `closed` 闸门，工具退出后立即封口拦截迟到帧。
 */
export const createSubAgentStreamScope = ({
  parentStream,
  toolCallPath
}: {
  parentStream: WorkflowResponseType;
  toolCallPath: readonly string[];
}): SubAgentStreamScope => {
  let closed = false;
  const pathCopy = [...toolCallPath];

  const stream: WorkflowResponseType = (eventItem) => {
    if (closed || typeof eventItem.data === 'string' || !eventItem.event) return;

    // 多层嵌套子 Agent 已包装好的信封直接扁平透传，避免重复套壳。
    if (eventItem.event === SseResponseEventEnum.subAgentEvent) {
      parentStream(eventItem);
      return;
    }

    if (!SUB_AGENT_INNER_SSE_EVENT_SET.has(eventItem.event)) return;

    const innerEvent = eventItem.event as SubAgentInnerSseEventEnum;
    // 子流程内部若包含旧 ToolCall 节点，剥离其 displayOnly 标记，保证子信封内层结构纯净。
    const data =
      innerEvent === SseResponseEventEnum.toolCall && 'displayOnly' in eventItem.data
        ? ({ tool: eventItem.data.tool } as SubAgentInnerSsePayloadMap[typeof innerEvent])
        : (eventItem.data as SubAgentInnerSsePayloadMap[typeof innerEvent]);

    parentStream(
      workflowSseEvent.subAgentEvent({
        toolCallPath: pathCopy,
        event: innerEvent,
        ...(eventItem.id ? { responseValueId: eventItem.id } : {}),
        data
      })
    );
  };

  return {
    stream,
    close: () => {
      closed = true;
    }
  };
};

const SubAgentCheckpointStateSchema = ChildWorkflowCheckpointStateSchema.extend({
  subSessionId: z.string().min(1).optional(),
  runSeq: z.number().int().min(1).optional(),
  parentRunSeq: z.number().int().min(1).optional(),
  accumulatedSteps: z.array(AIChatItemValueSchema).optional()
});

/** 同请求内并发重复续跑同一 `resumeAgentId` 的轻量占用表（随请求 `budget` 自动回收）。 */
const activeResumeSessionsByBudget = new WeakMap<WorkflowExecutionBudget, Set<string>>();

type DispatchSubAgentToolProps = SubAppDispatchBaseProps & {
  callId: string;
  stream?: boolean;
  app: {
    name: string;
    avatar?: string;
    id: string;
    version?: string;
  };
  userChatInput: string;
  resumeAgentId?: string;
};

/**
 * Tool 模式子应用 / 子 Agent 统一执行编排器：
 * - 环路与同请求并发重复 `resumeAgentId` 前置校验（步数与全局深度统一由共享 `budget.remainingSteps` 与 `runWorkflow` 栈深兜底）；
 * - 非商业 Tool 子 Agent 放开实时流，经 `createSubAgentStreamScope` 单信封推流并显式 `emit: false` 阻断 `flowNodeResponse` 泄露；
 * - `chatAgent` 隔离 `WorkflowMemoryContext.fromRecord({})`，暂停中间态留驻 `chat_checkpoints`，仅在终态一次性写入 `chat_subagent_items` 单文档。
 */
export const dispatchSubAgentTool = async (
  props: DispatchSubAgentToolProps
): Promise<DispatchSubAppResponse> => {
  const {
    callId,
    app,
    customAppVariables,
    userChatInput,
    resumeAgentId,
    stream: parentStreamEnabled,
    ...data
  } = props;
  const parentContext = getWorkflowContext();
  const parentCheckpointContext = parentContext.checkpointContext;
  const isResumingChild = Boolean(parentCheckpointContext?.isOnResumePath());
  const restoredState = isResumingChild
    ? parentCheckpointContext?.readNodeState(SubAgentCheckpointStateSchema)
    : undefined;
  const isPaymentPauseResume = Boolean(parentCheckpointContext?.hasPaymentPauseInScope());
  const normalizedResumeId = resumeAgentId?.trim() || undefined;

  const buildNodeResponse = (
    toolRes: string,
    toolInput: Record<string, any>,
    childResponseCount?: number
  ): NonNullable<DispatchSubAppResponse['nodeResponse']> => ({
    moduleType: FlowNodeTypeEnum.appModule,
    moduleName: app.name,
    moduleLogo: app.avatar,
    totalPoints: 0,
    ...getOptionalToolInput(toolInput),
    toolRes,
    ...(childResponseCount !== undefined ? { childResponseCount } : {})
  });
  const reject = (
    message: string,
    // 前置拒绝时还没有子应用的字段定义，不能把未分类的自定义变量写入详情。
    variables?: Record<string, unknown>
  ): DispatchSubAppResponse => ({
    response: message,
    errorMessage: message,
    usages: [],
    nodeResponse: buildNodeResponse(message, { userChatInput, ...variables })
  });

  // 1. 前置护栏校验（非断点恢复路径校验跨 App 环路与同请求并发重复续跑）
  let acquiredResumeKey: string | undefined;
  const budget = parentContext.runtimeControl.budget;
  const releaseResumeLock = (key?: string) => {
    if (key) activeResumeSessionsByBudget.get(budget)?.delete(key);
  };
  if (!isResumingChild) {
    if (hasAppCycle(parentContext.runtimeControl, app.id)) {
      return reject(
        `Sub-agent invocation rejected: recursive call cycle detected for app "${app.name}" (${app.id}).`
      );
    }
    if (normalizedResumeId && parentContext.runtimeControl.persistSubagent) {
      const key = normalizedResumeId.toLowerCase();
      const active = activeResumeSessionsByBudget.get(budget) ?? new Set<string>();
      if (active.has(key)) {
        return reject(
          `[Sub-agent busy] Sub-agent "${normalizedResumeId}" is already executing in this request. Wait for the active call to finish or omit resumeAgentId to start a new sub-agent.`,
          { resumeAgentId: normalizedResumeId }
        );
      }
      active.add(key);
      activeResumeSessionsByBudget.set(budget, active);
      acquiredResumeKey = key;
    }
  }

  try {
    // 2. 加载目标子应用并解析输入变量/文件
    const { appData, childVersion, resourceContext } = await loadChildWorkflowWithResource({
      appId: app.id,
      versionId: app.version,
      tmbId: data.runningUserInfo.tmbId,
      hasVerifiedMember: data.runningUserInfo.hasVerifiedMember,
      isAnonymousVisitor: data.runningUserInfo.isAnonymousVisitor,
      type: 'tool'
    });
    const isChatAgent = appData.type === AppTypeEnum.chatAgent;
    const targetAppId = String(appData._id);

    const resolvedVariables = filterWorkflowToolInputVariables({
      inputs: appData2FlowNodeIO({ chatConfig: childVersion.chatConfig, isChatAgent }).inputs,
      variables: customAppVariables
    });
    const { fileUrlList, ...childrenAppVariables } = resolvedVariables;
    const resolvedInputFiles = Array.isArray(fileUrlList)
      ? await parentContext.fileContext.prepareFiles({
          files: fileUrlList.map((url: string) => ({ url }))
        })
      : [];
    const freshQuery = runtimePrompt2ChatsValue({ files: resolvedInputFiles, text: userChatInput });
    const theQuery = isResumingChild && !isPaymentPauseResume ? data.query : freshQuery;
    const toolInput: Record<string, unknown> = {
      userChatInput,
      ...resolvedVariables,
      ...(normalizedResumeId ? { resumeAgentId: normalizedResumeId } : {})
    };

    for (const { key, type } of childVersion.chatConfig?.variables ?? []) {
      if (type !== VariableInputEnum.password || !Object.hasOwn(resolvedVariables, key)) continue;
      toolInput[key] = maskSecretValue(decryptSecretValue(resolvedVariables[key]));
    }

    const rootContext = getWorkflowSandboxContext({
      sourceType: data.runningAppInfo.sourceType,
      sourceId: data.runningAppInfo.sourceId,
      teamId: data.runningAppInfo.teamId,
      userId: data.uid,
      chatId: data.chatId,
      responseChatItemId: data.responseChatItemId
    });
    const subAgentScope =
      isChatAgent &&
      parentContext.runtimeControl.persistSubagent &&
      rootContext.chatId &&
      rootContext.responseChatItemId
        ? { ...rootContext, responseChatItemId: rootContext.responseChatItemId }
        : undefined;

    let subSessionId = restoredState?.subSessionId;
    let runSeq = restoredState?.runSeq;
    let parentRunSeq = restoredState?.parentRunSeq;
    let inputHistories: RunWorkflowProps['histories'] = [];

    const execIdentity =
      parentContext.stepExecutionIdentity ??
      (parentContext.stepMemoContext
        ? {
            runId: parentContext.stepMemoContext.runId,
            epoch: parentContext.stepMemoContext.epoch,
            memoKey: parentContext.stepMemoContext.scopePath
          }
        : undefined);
    const parentToolCallPath = parentContext.runtimeControl.toolCallPath;
    const deterministicSubSessionId =
      !normalizedResumeId && execIdentity
        ? buildDeterministicSubagentSessionId({
            runId: execIdentity.runId,
            memoKey:
              parentToolCallPath && parentToolCallPath.length > 0
                ? `${execIdentity.memoKey}/${parentToolCallPath.join('/')}::subagent`
                : `${execIdentity.memoKey}::subagent`,
            callId
          })
        : undefined;

    if (isChatAgent && !isResumingChild) {
      if (subAgentScope) {
        const sessionRes = await resolveSubAgentSessionForRun({
          scope: subAgentScope,
          targetAppId,
          resumeAgentId: normalizedResumeId,
          deterministicSubSessionId
        });
        if (!sessionRes.ok) {
          return reject(sessionRes.errorMessage, toolInput);
        }
        subSessionId = sessionRes.subSessionId;
        runSeq = sessionRes.runSeq;
        parentRunSeq = sessionRes.parentRunSeq;
        inputHistories = sessionRes.histories;
      } else if (normalizedResumeId) {
        return reject(
          'Sub-agent resumeAgentId is unavailable in non-persistent mode (debug/evaluation/no-history). Omit resumeAgentId to run statelessly.',
          toolInput
        );
      }
    } else if (isPaymentPauseResume && subAgentScope && subSessionId && (runSeq ?? 0) > 1) {
      // 续跑轮在子 AgentNode 写入断点前触发 paymentPause 时，充值恢复需重建 runSeq < N 的有效因果链历史。
      inputHistories = await loadSubAgentPriorHistories({
        scope: subAgentScope,
        targetAppId,
        subSessionId,
        beforeRunSeq: runSeq!,
        parentRunSeq
      });
    }

    const mergeSteps = (incoming: AIChatItemValueItemType[]) =>
      isResumingChild
        ? mergeResumedAssistantValues({
            existing: restoredState?.accumulatedSteps ?? [],
            incoming
          })
        : incoming;

    const toolCallPath = [...(parentContext.runtimeControl.toolCallPath ?? []), callId];
    const subStreamScope =
      parentStreamEnabled && parentContext.workflowStreamResponse
        ? createSubAgentStreamScope({
            parentStream: parentContext.workflowStreamResponse,
            toolCallPath
          })
        : undefined;

    let workflowResult: Awaited<ReturnType<typeof executeChildWorkflow>>;
    try {
      workflowResult = await executeChildWorkflow({
        ...data,
        childRunningAppInfo: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: targetAppId,
          teamId: String(appData.teamId),
          tmbId: String(appData.tmbId),
          name: appData.name,
          isChildApp: true
        },
        childVersion,
        resourceContext,
        query: theQuery,
        histories: inputHistories,
        inputVariables: childrenAppVariables,
        // chatAgent 记忆完全归属 chat_subagent_items，彻底隔离父 chatitems.memories；普通 workflow 维持 app:${id} 记忆。
        memoryScope: isChatAgent ? { isolated: true } : { segment: `app:${targetAppId}` },
        restoredCheckpointState: restoredState,
        stream: Boolean(parentStreamEnabled && subStreamScope),
        workflowStreamResponse: subStreamScope?.stream,
        runtimeControlOverrides: {
          callStack: pushWorkflowCallFrame(parentContext.runtimeControl, {
            kind: 'tool',
            appId: targetAppId
          }),
          toolCallPath
        },
        // 显式关闭子流程的 flowNodeResponse SSE 发射（仍保持 record: true 写详情库），阻断脱敏漏网。
        nodeResponseScopeOverrides: { emit: false },
        getCheckpointExtraState: (result) => {
          const accumulatedSteps = mergeSteps(result.assistantResponses);
          return {
            ...(subSessionId ? { subSessionId } : {}),
            ...(runSeq !== undefined ? { runSeq } : {}),
            ...(parentRunSeq !== undefined ? { parentRunSeq } : {}),
            ...(isChatAgent && accumulatedSteps.length > 0 ? { accumulatedSteps } : {})
          };
        }
      });
    } finally {
      subStreamScope?.close();
    }

    if (!isChatAgent) {
      parentContext.memoryContext.merge(workflowResult.system_memories);
    }

    const { runtimeSummary, isSuspended, isStopping: isStopped } = workflowResult;

    // 3. 挂起路径：暂停态全量步骤留驻 chat_checkpoints，零子表写入、不发 runningRef。
    if (isSuspended) {
      return {
        response: '',
        usages: workflowResult.flowUsages,
        nodeSummary: runtimeSummaryToNodeSummary(runtimeSummary),
        interactive: workflowResult.workflowSuspendResult?.pendingInterrupts,
        nodeResponse: buildNodeResponse('', toolInput, runtimeSummary.childResponseCount)
      };
    }

    // 4. 终态路径（completed / failed / stopped）：单次纯追加落盘 1-run-1-doc。
    const mergedSteps = mergeSteps(workflowResult.assistantResponses);
    const hasModerationBlock = Boolean(runtimeSummary.hasModerationBlock);
    const hasError = !hasModerationBlock && runtimeSummary.errorCount > 0;
    const status: SubAgentRunStatus = isStopped ? 'stopped' : hasError ? 'failed' : 'completed';

    const finalText = hasModerationBlock
      ? MODERATION_BLOCKED_REPLACE_TEXT
      : (() => {
          if (isChatAgent) {
            const extracted = extractSubAgentFinalAnswer(mergedSteps, status);
            if (hasError) {
              const errorReason = runtimeSummary.errorText || 'Run workflow failed';
              return extracted ? `${extracted}\n\n[Sub-agent error]: ${errorReason}` : errorReason;
            }
            return (
              extracted ||
              (typeof workflowResult.toolResponse === 'string' ? workflowResult.toolResponse : '')
            );
          }
          return chatValue2RuntimePrompt(workflowResult.assistantResponses).text;
        })();

    // 单点收口句柄：将终态落盘与同请求续跑占用统一延续至父层审核裁决完成，成功/拒绝/停止/异常出口幂等释放。
    const canPersistRun = Boolean(
      !hasModerationBlock && subAgentScope && subSessionId && runSeq !== undefined
    );
    const moderationText = canPersistRun
      ? Array.from(
          new Set(
            [
              ...mergedSteps.flatMap((step) => [
                step.reasoning?.content?.trim(),
                step.text?.content?.trim()
              ]),
              finalText.trim()
            ].filter((item): item is string => Boolean(item))
          )
        ).join('\n\n')
      : undefined;

    let settled = false;
    const settleResumeKey = canPersistRun ? acquiredResumeKey : undefined;
    if (canPersistRun) acquiredResumeKey = undefined;
    const settleAfterModeration: DispatchSubAppResponse['settleAfterModeration'] = canPersistRun
      ? async (shouldCommit: boolean) => {
          if (settled) return;
          settled = true;
          try {
            if (!shouldCommit) return;
            const rowId = createEntityId();
            const subagentRepo = injectRepo(ChatSubagentItemRepoToken);
            const chatRepo = injectRepo(ChatRepoToken);
            const supportsOffload =
              typeof subagentRepo.deleteBySourceWithOffloadKeys === 'function' &&
              typeof chatRepo.touchActiveRoundForPersist === 'function';
            const offloaded = supportsOffload
              ? await offloadSubagentRunPayload({
                  rowId,
                  sourceType: subAgentScope!.sourceType,
                  sourceId: subAgentScope!.sourceId,
                  input: freshQuery,
                  steps: mergedSteps
                })
              : { input: freshQuery, steps: mergedSteps, offloadKey: undefined };
            const runData = {
              _id: rowId,
              teamId: subAgentScope!.teamId,
              subSessionId: subSessionId!,
              targetAppId,
              rootSourceType: subAgentScope!.sourceType,
              rootSourceId: subAgentScope!.sourceId,
              rootChatId: subAgentScope!.chatId,
              rootChatItemDataId: subAgentScope!.responseChatItemId,
              runSeq: runSeq!,
              // 线性续跑（parentRunSeq === runSeq - 1）省略落盘，仅在回退分叉时持久化 parentRunSeq。
              ...(parentRunSeq !== undefined && parentRunSeq !== runSeq! - 1
                ? { parentRunSeq }
                : {}),
              status,
              input: offloaded.input,
              steps: offloaded.steps,
              ...(offloaded.offloadKey ? { offloadKey: offloaded.offloadKey } : {})
            };
            const needParentGuard =
              Boolean(offloaded.offloadKey) ||
              (Boolean(parentContext.runtimeControl.guardParentChat) &&
                typeof chatRepo.touchActiveRoundForPersist === 'function');
            if (needParentGuard) {
              const offloadKey = offloaded.offloadKey;
              await runInTransaction(
                async (tx) => {
                  const active = await chatRepo.touchActiveRoundForPersist!({
                    sourceType: subAgentScope!.sourceType,
                    sourceId: subAgentScope!.sourceId,
                    chatId: subAgentScope!.chatId,
                    ...(execIdentity
                      ? {
                          generationGuard: {
                            genRunId: execIdentity.runId,
                            genEpoch: execIdentity.epoch
                          }
                        }
                      : {}),
                    tx
                  });
                  if (!active) return;
                  await subagentRepo.insertRun({ run: runData, tx });
                  if (offloadKey) {
                    await getS3ChatResponseOffloadSource().confirmPersisted({
                      keys: [offloadKey],
                      tx
                    });
                  }
                },
                {
                  repos: offloadKey
                    ? [ChatRepoToken, ChatSubagentItemRepoToken, S3TtlRepoToken]
                    : [ChatRepoToken, ChatSubagentItemRepoToken]
                }
              );
            } else {
              await subagentRepo.insertRun({ run: runData });
            }
          } catch (error) {
            if (isDbTransactionOutcomeUnknownError(error)) throw error;
            if (isDbUniqueConflictError(error)) {
              // 跨代次续跑（epoch > 1）使用确定性 subSessionId 首次落盘（runSeq === 1）时，
              // 唯一键冲突说明前一代已落盘同一子 Agent 记录，幂等跳过；并发续跑（runSeq > 1）或其他冲突仍正常报错。
              if (deterministicSubSessionId && (execIdentity?.epoch ?? 1) > 1 && runSeq === 1) {
                return;
              }
              const conflict = reject(
                `[Sub-agent busy] Sub-agent "${subSessionId}" completed concurrently. Retry or omit resumeAgentId to start a new sub-agent.`,
                toolInput
              );
              return {
                response: conflict.response,
                errorMessage: conflict.errorMessage,
                nodeResponse: conflict.nodeResponse
              };
            }
            throw error;
          } finally {
            releaseResumeLock(settleResumeKey);
          }
        }
      : undefined;

    const subAgentRef: SubAgentToolRefType | undefined = canPersistRun
      ? { subSessionId: subSessionId!, runSeq: runSeq!, status }
      : undefined;

    const subNodeSummary = runtimeSummaryToNodeSummary(runtimeSummary);
    // 终态落盘依赖父层工具审核统一门控：避免子流程内层工具曾标记 hasToolResultModerated 时跳过父层对最终组装回复的审核。
    if (canPersistRun && subNodeSummary) {
      delete subNodeSummary.hasToolResultModerated;
    }

    return {
      response: finalText,
      ...(hasError ? { errorMessage: runtimeSummary.errorText || 'Run workflow failed' } : {}),
      usages: workflowResult.flowUsages,
      nodeSummary: subNodeSummary,
      ...(subAgentRef
        ? {
            subAgentRef,
            formatModelResponse: (compressedText: string) =>
              wrapSubAgentToolMessage(compressedText, subAgentRef)
          }
        : {}),
      ...(moderationText !== undefined ? { moderationText } : {}),
      ...(settleAfterModeration ? { settleAfterModeration } : {}),
      nodeResponse: buildNodeResponse(finalText, toolInput, runtimeSummary.childResponseCount)
    };
  } finally {
    releaseResumeLock(acquiredResumeKey);
  }
};
