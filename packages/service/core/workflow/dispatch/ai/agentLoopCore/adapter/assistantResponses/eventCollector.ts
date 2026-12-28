import {
  SubAgentToolRefSchema,
  type AIChatItemValueItemType,
  type ToolModuleResponseItemType
} from '@fastgpt/global/core/chat/type';
import type { AgentLoopEvent } from '../../../../../../ai/llm/agentLoop/domain/event';
import type { AgentLoopCoreToolDisplayInfo } from '../../domain/toolInfo';
type AgentLoopCoreAssistantMetaEventNames = {
  setPlanToolName?: string;
  updatePlanToolName?: string;
  askToolName?: string;
};
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { hasVisibleAIChatValueContent } from '@fastgpt/global/core/chat/adapt';
import { AgentAskInteractiveSchema } from '@fastgpt/global/core/ai/agent/type';
import { isInlineImageDataUri } from '@fastgpt/global/common/file/image/utils';
import { ChatCompletionToolMessageContentPartSchema } from '@fastgpt/global/core/ai/llm/type';
import { WorkflowBuilderPreviewInteractiveSchema } from '@fastgpt/global/core/workflow/builder/type';

// 记录用于恢复的工具图片时保留小型内联图片；超过上限的 base64 仍参与当前请求，
// 但不写入 ChatItem，避免单条 MongoDB 文档超过 16MB。
const MAX_PERSISTED_INLINE_TOOL_IMAGE_BYTES = 4 * 1024 * 1024;

const getPersistedToolContent = (content: unknown) => {
  const parsed = ChatCompletionToolMessageContentPartSchema.array().safeParse(content);
  if (!parsed.success) return;

  let inlineImageBytes = 0;
  const parts = parsed.data.filter((part) => {
    if (part.type === 'text') return true;

    const url = part.image_url.url;
    if (!isInlineImageDataUri(url)) return true;
    if (inlineImageBytes + url.length > MAX_PERSISTED_INLINE_TOOL_IMAGE_BYTES) return false;
    inlineImageBytes += url.length;
    return true;
  });

  return parts.length ? parts : undefined;
};

export type CreateAgentLoopCoreAssistantEventCollectorParams = {
  assistantResponses?: AIChatItemValueItemType[];
  showReasoning?: boolean;
  getToolInfo?: (name: string) => AgentLoopCoreToolDisplayInfo | undefined;
  metaEventNames?: AgentLoopCoreAssistantMetaEventNames;
};

/**
 * 按模型响应维护唯一 value。调用 ID 显式关联所属响应，执行完成顺序不影响工具顺序。
 * 子工具展示输出不属于父模型 transcript；隐藏工具仍完整保留调用和实际消费的结果。
 */
export const createAgentLoopCoreAssistantEventCollector = ({
  assistantResponses = [],
  showReasoning = true,
  getToolInfo,
  metaEventNames = {}
}: CreateAgentLoopCoreAssistantEventCollectorParams = {}) => {
  let current: AIChatItemValueItemType | undefined;
  const groupsByResponse = new Map<string, AIChatItemValueItemType>();
  const groupsByCall = new Map<string, AIChatItemValueItemType>();
  const groupsByCallObject = new WeakMap<object, AIChatItemValueItemType>();
  const completedRequests = new Set<string>();
  const checkpoints = new Set<string>();
  const groupStates = new WeakMap<
    AIChatItemValueItemType,
    {
      completedCalls: Set<string>;
      interactiveCallIds: Set<string>;
      childValues: Map<string, AIChatItemValueItemType[]>;
    }
  >();

  const getGroupState = (group: AIChatItemValueItemType) => {
    let state = groupStates.get(group);
    if (!state) {
      state = {
        completedCalls: new Set<string>(),
        interactiveCallIds: new Set<string>(),
        childValues: new Map<string, AIChatItemValueItemType[]>()
      };
      groupStates.set(group, state);
    }
    return state;
  };

  const resolveCallGroup = (
    call: { id: string } & object,
    fallbackToCurrent = true
  ): AIChatItemValueItemType =>
    groupsByCallObject.get(call) ??
    groupsByCall.get(call.id) ??
    (fallbackToCurrent ? ensureCurrent() : createGroup());

  const createGroup = (responseId = getNanoid()) => {
    const group: AIChatItemValueItemType = { modelResponseId: responseId };
    assistantResponses.push(group);
    groupsByResponse.set(responseId, group);
    return group;
  };
  const ensureCurrent = () => (current ??= createGroup());
  const createTool = (call: {
    id: string;
    function: { name: string; arguments: string };
  }): ToolModuleResponseItemType => {
    const info = getToolInfo?.(call.function.name);
    return {
      id: call.id,
      functionName: call.function.name,
      params: call.function.arguments,
      toolName: info?.name ?? call.function.name,
      toolAvatar: info?.avatar ?? ''
    };
  };
  const ensureTool = (call: Parameters<typeof createTool>[0], group = resolveCallGroup(call)) => {
    groupsByCall.set(call.id, group);
    groupsByCallObject.set(call, group);
    group.tools ??= [];
    let tool = group.tools.find((tool) => tool.id === call.id);
    if (!tool) {
      tool = createTool(call);
      group.tools.push(tool);
    }
    group.toolCallIds ??= [];
    if (!group.toolCallIds.includes(call.id)) group.toolCallIds.push(call.id);
    return { group, tool };
  };
  /** 只有整个 value 都是隐藏工具时隐藏气泡；混合正文或计划仍按原样展示。 */
  const refreshVisibility = (group: AIChatItemValueItemType) => {
    // Mixed 字段落库前必须收敛为 boolean。
    group.hideInUI = Boolean(!hasVisibleAIChatValueContent(group) && group.tools?.length);
  };
  const emitEvent = (event: AgentLoopEvent) => {
    switch (event.type) {
      case 'user_message':
        assistantResponses.push({
          userMessage: { content: event.content, source: event.source },
          hideInUI: true
        });
        current = undefined;
        return;
      case 'llm_request_start':
        current = createGroup(event.responseId);
        return;
      case 'answer_delta': {
        const group = ensureCurrent();
        group.text = { content: (group.text?.content ?? '') + event.text };
        refreshVisibility(group);
        return;
      }
      case 'reasoning_delta': {
        const group = ensureCurrent();
        group.reasoning = { content: (group.reasoning?.content ?? '') + event.text };
        if (!showReasoning) group.hideReason = true;
        refreshVisibility(group);
        return;
      }
      case 'llm_request_end': {
        const key = event.responseId ?? event.requestId;
        if (completedRequests.has(key)) return;
        completedRequests.add(key);
        const group = event.responseId
          ? (groupsByResponse.get(event.responseId) ?? createGroup(event.responseId))
          : ensureCurrent();
        const content =
          event.assistantMessage?.role === 'assistant'
            ? event.assistantMessage.content
            : event.answerText;
        if (typeof content === 'string') group.text = { content };
        if (event.reasoningText !== undefined) group.reasoning = { content: event.reasoningText };
        if (!showReasoning && group.reasoning) group.hideReason = true;
        const calls = event.toolCalls ?? [];
        if (calls.length) {
          calls.forEach((call) => {
            const { tool } = ensureTool(call, group);
            Object.assign(tool, createTool(call));
          });
          group.toolCallIds = calls.map((call) => call.id);
          group.tools = group.toolCallIds.flatMap(
            (id) => group.tools?.filter((tool) => tool.id === id) ?? []
          );
        } else if (group.tools?.length) {
          // 流式阶段产生的临时工具卡片未进入最终确认的 toolCalls（如 close/error/content_filter/abnormal_close 丢弃），
          // 清理无执行结果的临时卡片，保留已有 response 的工具记录。
          group.tools = group.tools.filter((tool) => tool.response !== undefined);
          if (group.tools.length) {
            group.toolCallIds = group.tools.map((tool) => tool.id);
          } else {
            delete group.tools;
            delete group.toolCallIds;
          }
        }
        refreshVisibility(group);
        current = undefined;
        return;
      }
      case 'tool_call':
        // 流式期间（current 存在）始终归属当前活跃响应，避免跨步复用 call_0 时被旧组劫持；
        // 若 llm_request_end 已结束（current 为空）后才收到 tool_call，则回落到该调用既有的响应组。
        ensureTool(event.call, current ?? resolveCallGroup(event.call));
        return;
      case 'tool_params': {
        const targetGroup = current ?? groupsByCall.get(event.callId);
        const tool = targetGroup?.tools?.find((tool) => tool.id === event.callId);
        if (tool) tool.params += event.argsDelta;
        return;
      }
      case 'tool_activity': {
        const targetGroup = current ?? groupsByCall.get(event.callId) ?? ensureCurrent();
        const { tool } = ensureTool(
          {
            id: event.callId,
            function: { name: event.toolName, arguments: '' }
          },
          targetGroup
        );
        tool.hideDetails = true;
        if (event.status === 'done') tool.response = '';
        return;
      }
      case 'tool_run_end': {
        const content = getPersistedToolContent(event.content);
        const parsedSubAgentRef =
          event.subAgentRef !== undefined
            ? SubAgentToolRefSchema.safeParse(event.subAgentRef)
            : undefined;
        const subAgentRef = parsedSubAgentRef?.success ? parsedSubAgentRef.data : undefined;
        if (event.resumed) {
          const functionName = event.call.function.name || undefined;
          assistantResponses.push({
            ...(event.modelResponseId ? { modelResponseId: event.modelResponseId } : {}),
            toolResponses: [
              {
                id: event.call.id,
                ...(functionName ? { functionName } : {}),
                response: event.response,
                ...(content?.length ? { content } : {}),
                ...(subAgentRef ? { subAgentRef } : {})
              }
            ],
            hideInUI: true
          });
          assistantResponses.push(
            ...(event.assistantResponses ?? []).map((value) => {
              const { interactive: _omitInteractive, ...rest } = value;
              return { ...rest, displayOnly: true };
            })
          );
          return;
        }
        const targetGroup = resolveCallGroup(event.call);
        const state = getGroupState(targetGroup);
        // 有效 Ask/Preview 由 interactive 唯一保存，等待占位不再写第二份 tool；按响应组隔离去重，支持跨步复用 call_0。
        if (
          state.interactiveCallIds.has(event.call.id) ||
          state.completedCalls.has(event.call.id)
        ) {
          return;
        }
        state.completedCalls.add(event.call.id);
        const { group, tool } = ensureTool(event.call, targetGroup);
        tool.params = event.call.function.arguments;
        tool.response = event.response;
        if (content?.length) tool.content = content;
        if (subAgentRef) tool.subAgentRef = subAgentRef;
        if (event.hideInUI) tool.hideInUI = true;
        if (event.internalOnly) tool.internalOnly = true;
        refreshVisibility(group);

        // 展示输出按调用顺序插入，但永远不参与父模型恢复；按响应组隔离，避免跨步复用 call_0 相互覆盖。
        const previousChildren = new Set(
          (group.toolCallIds ?? []).flatMap((id) => state.childValues.get(id) ?? [])
        );
        if (event.assistantResponses?.length)
          state.childValues.set(
            event.call.id,
            event.assistantResponses.map((value) => {
              const { interactive: _omitInteractive, ...rest } = value;
              return { ...rest, displayOnly: true };
            })
          );
        for (let index = assistantResponses.length - 1; index >= 0; index--) {
          if (previousChildren.has(assistantResponses[index])) assistantResponses.splice(index, 1);
        }
        assistantResponses.splice(
          assistantResponses.indexOf(group) + 1,
          0,
          ...(group.toolCallIds ?? []).flatMap((id) => state.childValues.get(id) ?? [])
        );
        return;
      }
      case 'tool_interactive': {
        // 只接管当前模型直接产生的交互；子工作流包装保留其父工具记录。
        const ask = AgentAskInteractiveSchema.safeParse(event.interactive);
        const preview = WorkflowBuilderPreviewInteractiveSchema.safeParse(event.interactive);
        const interactive = ask.success ? ask.data : preview.success ? preview.data : undefined;
        if (!interactive || interactive.params.toolCallId !== event.call.id) return;
        const group = resolveCallGroup(event.call);
        getGroupState(group).interactiveCallIds.add(event.call.id);
        group.tools = group.tools?.filter((tool) => tool.id !== event.call.id);
        if (!group.tools?.length) delete group.tools;
        group.interactive = {
          ...interactive,
          interruptId: interactive.params.toolCallId,
          status: 'pending',
          ...(group.modelResponseId ? { parentModelResponseId: group.modelResponseId } : {})
        };
        group.toolCallIds ??= [event.call.id];
        refreshVisibility(group);
        return;
      }
      case 'plan_operation': {
        const group = event.id ? (groupsByCall.get(event.id) ?? ensureCurrent()) : ensureCurrent();
        if (event.success) {
          if (group.plan && group.plan.planId !== event.plan.planId) {
            assistantResponses.splice(assistantResponses.indexOf(group), 0, { plan: group.plan });
          }
          group.plan = event.plan;
        }
        // 旧事件未提供 request-end 调用时仍按显式 call ID 补齐，不猜测相邻工具。
        if (event.id) {
          const { tool } = ensureTool(
            {
              id: event.id,
              function: {
                name:
                  event.operation === 'set_plan'
                    ? (metaEventNames.setPlanToolName ?? 'set_plan')
                    : (metaEventNames.updatePlanToolName ?? 'update_plan'),
                arguments: event.params ?? ''
              }
            },
            group
          );
          tool.response = event.message;
          tool.hideInUI = true;
        }
        refreshVisibility(group);
        return;
      }
      case 'after_message_compress': {
        if (!event.contextCheckpoint || checkpoints.has(event.contextCheckpoint)) return;
        checkpoints.add(event.contextCheckpoint);
        // 同一轮若出现多次 checkpoint，仅保留最新检查点的热尾快照，控制 MongoDB 单文档体积。
        assistantResponses.forEach((value) => {
          if (value.contextCheckpointTail) {
            delete value.contextCheckpointTail;
          }
        });
        const checkpointItem: AIChatItemValueItemType = {
          contextCheckpoint: event.contextCheckpoint,
          ...(event.contextCheckpointTail?.length
            ? { contextCheckpointTail: event.contextCheckpointTail }
            : {}),
          hideInUI: true
        };
        // L4 静默溢出重试发生在 llm_request_start 与 llm_request_end 之间（同一 responseId 尚未产出任何内容）：
        // 仅当 current 是未产出任何内容的活跃空组时，将 checkpoint 插在 current 之前并保留 current，
        // 避免重试流式 delta 新建第二个可见块而 llm_request_end 又回填首个组造成重复正文；
        // 若 current 已有内容，则 checkpoint 落在其后并开启新组。
        const isEmptyPendingGroup = (group: AIChatItemValueItemType) =>
          !hasVisibleAIChatValueContent(group) &&
          !group.reasoning?.content &&
          !group.tools?.length &&
          !group.toolResponses?.length &&
          !group.plan &&
          !group.interactive;
        if (current && isEmptyPendingGroup(current)) {
          const currentIndex = assistantResponses.indexOf(current);
          if (currentIndex >= 0) {
            assistantResponses.splice(currentIndex, 0, checkpointItem);
            return;
          }
        }
        assistantResponses.push(checkpointItem);
        current = undefined;
        return;
      }
      case 'after_context_prune': {
        if (!event.prunedToolCalls || Object.keys(event.prunedToolCalls).length === 0) return;
        const existingPrune = assistantResponses.find(
          (value) => !value.displayOnly && value.contextPrunedToolCalls
        );
        if (existingPrune?.contextPrunedToolCalls) {
          existingPrune.contextPrunedToolCalls = {
            ...existingPrune.contextPrunedToolCalls,
            ...event.prunedToolCalls
          };
        } else {
          assistantResponses.push({
            contextPrunedToolCalls: { ...event.prunedToolCalls },
            hideInUI: true
          });
        }
        return;
      }
    }
  };
  return { assistantResponses, emitEvent };
};
