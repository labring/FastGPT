import json5 from 'json5';
import type { AIChatItemValueItemType } from '../../../core/chat/type';
import type { RuntimeNodeItemType } from './type';
import { createChatCompletionDeltaResponse } from '../../ai/llm/utils';
import { NodeInputKeyEnum, NodeOutputKeyEnum, WorkflowIOValueTypeEnum } from '../constants';
import { FlowNodeTypeEnum } from '../node/constant';
import type { PersistedInteractiveCard } from '../template/system/interactive/type';
import type { RuntimeEdgeItemType, StoreEdgeItemType } from '../type/edge';
import type { StoreNodeItemType } from '../type/node';
import { parseSecretValue } from '../../../common/secret/utils';

/**
 * 统一判断 Agent Ask 类型，供运行时交互及结构化用户输入共用，并保留调用方的具体类型。
 */
export const isAgentAskInteractive = <T extends { type: string }>(
  interactive: T | null | undefined
): interactive is T & { type: 'agentAsk' } => interactive?.type === 'agentAsk';

/**
 * 识别通过新建 user 消息回答的 Ask 交互，统一 Agent Ask 和工作流方案确认的公共行为。
 */
export const isAskInteractive = <T extends { type: string }>(
  interactive: T | null | undefined
): interactive is T & { type: 'agentAsk' | 'workflowBuilderPreview' } =>
  isAgentAskInteractive(interactive) || interactive?.type === 'workflowBuilderPreview';

export const getMaxHistoryLimitFromNodes = (nodes: StoreNodeItemType[]): number => {
  // Agent 的恢复来源是完整 ChatItem；Mongo limit=0 表示不裁剪，模型侧仍按最新 checkpoint 压缩。
  if (
    nodes.some(
      (node) =>
        node.flowNodeType === FlowNodeTypeEnum.agent ||
        node.flowNodeType === FlowNodeTypeEnum.toolCall
    )
  )
    return 0;
  let limit = 10;
  nodes.forEach((node) => {
    node.inputs.forEach((input) => {
      if (
        (input.key === NodeInputKeyEnum.history ||
          input.key === NodeInputKeyEnum.historyMaxAmount) &&
        typeof input.value === 'number'
      ) {
        limit = Math.max(limit, input.value);
      }
    });
  });

  return limit * 2;
};

/** 按目标 workflow 类型转换运行时值；只有密码输入会保留合法 secret wrapper。 */
export const valueTypeFormat = ({
  value,
  valueType,
  isSecretInput = false
}: {
  value: any;
  valueType?: WorkflowIOValueTypeEnum;
  isSecretInput?: boolean;
}) => {
  const isObjectString = (value: any) => {
    if (typeof value === 'string' && value !== 'false' && value !== 'true') {
      const trimmedValue = value.trim();
      const isJsonString =
        (trimmedValue.startsWith('{') && trimmedValue.endsWith('}')) ||
        (trimmedValue.startsWith('[') && trimmedValue.endsWith(']'));
      return isJsonString;
    }
    return false;
  };

  // Handle null/undefined, return default value by type
  if (value === undefined || value === null) return value;
  if (!valueType || valueType === WorkflowIOValueTypeEnum.any) return value;

  // `{ value }` 也可能是普通业务对象；仅密码输入按密钥 wrapper 透传。
  if (isSecretInput && valueType === WorkflowIOValueTypeEnum.string) {
    const secretValue = parseSecretValue(value);
    if (secretValue) return secretValue;
  }

  // 2. 如果值已经符合目标类型，直接返回
  if (
    (valueType === WorkflowIOValueTypeEnum.string && typeof value === 'string') ||
    (valueType === WorkflowIOValueTypeEnum.number && typeof value === 'number') ||
    (valueType === WorkflowIOValueTypeEnum.boolean && typeof value === 'boolean') ||
    (valueType?.startsWith('array') && Array.isArray(value)) ||
    (valueType === WorkflowIOValueTypeEnum.object && typeof value === 'object') ||
    (valueType === WorkflowIOValueTypeEnum.chatHistory &&
      (Array.isArray(value) || typeof value === 'number')) ||
    (valueType === WorkflowIOValueTypeEnum.datasetQuote && Array.isArray(value)) ||
    (valueType === WorkflowIOValueTypeEnum.selectDataset && Array.isArray(value)) ||
    (valueType === WorkflowIOValueTypeEnum.selectApp && typeof value === 'object')
  ) {
    return value;
  }

  // 4. 按目标类型，进行格式转化
  // 4.1 基本类型转换
  if (valueType === WorkflowIOValueTypeEnum.string) {
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }
  if (valueType === WorkflowIOValueTypeEnum.number) {
    if (value === '') return null;
    return Number(value);
  }
  if (valueType === WorkflowIOValueTypeEnum.boolean) {
    // 统一使用 JS 原生 Boolean 语义（非空字符串为 true），与 formatVariableValByType 保持一致
    return Boolean(value);
  }

  // 4.3 字符串转对象
  if (valueType === WorkflowIOValueTypeEnum.object) {
    if (isObjectString(value)) {
      const trimmedValue = value.trim();
      try {
        return json5.parse(trimmedValue);
      } catch {}
    }
    return {};
  }

  // 4.4 数组类型(这里 value 不是数组类型)（TODO: 嵌套数据类型转化）
  if (valueType?.startsWith('array')) {
    if (isObjectString(value)) {
      try {
        const parsed = json5.parse(value);
        // 单个对象的 JSON 字符串与其他非数组值一样包成单元素数组，
        // 否则数组类型的输入拿到的是对象，循环/并行节点会报「不是数组」
        return Array.isArray(parsed) ? parsed : [parsed];
      } catch {}
    }
    return [value];
  }

  // 4.5 特殊类型处理
  if (
    [
      WorkflowIOValueTypeEnum.datasetQuote,
      WorkflowIOValueTypeEnum.selectDataset,
      WorkflowIOValueTypeEnum.selectApp
    ].includes(valueType as any)
  ) {
    if (isObjectString(value)) {
      try {
        return json5.parse(value);
      } catch {}
    }
    return [];
  }

  // Invalid history type
  if (valueType === WorkflowIOValueTypeEnum.chatHistory) {
    if (isObjectString(value)) {
      try {
        return json5.parse(value);
      } catch {}
    }
    return [];
  }

  // 5. 默认返回原值
  return value;
};

export const storeEdges2RuntimeEdges = (edges: StoreEdgeItemType[]): RuntimeEdgeItemType[] => {
  return edges?.map((edge) => ({ ...edge, status: 'waiting' })) || [];
};

export const getWorkflowEntryNodeIds = (nodes: (StoreNodeItemType | RuntimeNodeItemType)[]) => {
  const entries = nodes.filter(
    (node) =>
      node.flowNodeType === FlowNodeTypeEnum.workflowStart ||
      node.flowNodeType === FlowNodeTypeEnum.pluginInput
  );
  // 无显式入口的旧工具仍以 tool 为入口。局部执行和断点由调用方提供入口，不走整图推导。
  return (
    entries.length ? entries : nodes.filter((node) => node.flowNodeType === FlowNodeTypeEnum.tool)
  ).map((node) => node.nodeId);
};

export const filterWorkflowEdges = (edges: RuntimeEdgeItemType[]) => {
  return edges.filter(
    (edge) =>
      edge.sourceHandle !== NodeOutputKeyEnum.selectedTools &&
      edge.targetHandle !== NodeOutputKeyEnum.selectedTools
  );
};

export const formatVariableValByType = (val: any, valueType?: WorkflowIOValueTypeEnum) => {
  if (!valueType) return val;
  if (val === undefined || val === null) return;
  // Value type check, If valueType invalid, return undefined
  if (valueType.startsWith('array') && !Array.isArray(val)) return undefined;
  if (valueType === WorkflowIOValueTypeEnum.boolean) return Boolean(val);
  if (valueType === WorkflowIOValueTypeEnum.number) return Number(val);
  if (valueType === WorkflowIOValueTypeEnum.string) {
    return typeof val === 'object' ? JSON.stringify(val) : String(val);
  }
  if (
    [
      WorkflowIOValueTypeEnum.object,
      WorkflowIOValueTypeEnum.datasetQuote,
      WorkflowIOValueTypeEnum.selectApp,
      WorkflowIOValueTypeEnum.selectDataset
    ].includes(valueType) &&
    typeof val !== 'object'
  )
    return undefined;

  return val;
};

export const textAdaptGptResponse = ({
  text,
  reasoning_content,
  model = '',
  finish_reason = null,
  extraData = {}
}: {
  model?: string;
  text?: string | null;
  reasoning_content?: string | null;
  finish_reason?: null | 'stop';
  extraData?: object;
}) => {
  return createChatCompletionDeltaResponse({
    text,
    reasoningContent: reasoning_content,
    model,
    finishReason: finish_reason,
    extraData
  });
};

/**
 * 将扁平 PersistedInteractiveCard 挂载到 AI 消息的 values 列表：
 * - 对直调（!card.parentToolCallId）的 agentAsk / workflowBuilderPreview，
 *   按 params.toolCallId 定位既有模型响应分组并以浅拷贝原位替换，
 *   完整保留 group.modelResponseId 与同轮 reasoning / 并行 tool_calls 的分组归属；
 * - 其余交互（userSelect / userInput / paymentPause / 子工具透传交互）直接追加在末尾。
 */
export const attachClientInteractiveCard = (
  values: AIChatItemValueItemType[],
  card: PersistedInteractiveCard
): void => {
  // 按 interruptId 原位去重，防止早推卡与静止收口或多轮部分续跑重复挂载同一卡片。
  const sameInterruptIndex = values.findIndex(
    (value) => value.interactive?.interruptId === card.interruptId
  );
  if (sameInterruptIndex !== -1) {
    const existingCard = values[sameInterruptIndex]?.interactive;
    // 与 mergeResumedAssistantValues 对齐：禁止 pending 覆盖已处于非 pending 终态的同 interruptId 卡片。
    if (existingCard && existingCard.status !== 'pending' && card.status === 'pending') {
      return;
    }
    values[sameInterruptIndex] = {
      ...values[sameInterruptIndex],
      interactive: card
    };
    return;
  }
  if (!card.parentToolCallId && isAskInteractive(card)) {
    const toolCallId = card.params.toolCallId;
    if (toolCallId) {
      const isEligibleSlot = (value: AIChatItemValueItemType): boolean => {
        if (value.displayOnly) return false;
        if (!value.interactive) {
          // 排除已承载同 toolCallId 普通工具调用的分组，防止滚动升级遗留无 parentModelResponseId 的旧 Ask 误挂进普通工具组。
          return (
            Boolean(value.toolCallIds?.includes(toolCallId)) &&
            !value.tools?.some((tool) => tool.id === toolCallId) &&
            value.tool?.id !== toolCallId
          );
        }
        // 仅允许替换同 toolCallId 的临时 pending 占位卡（interruptId === toolCallId），
        // 严禁覆盖已挂载其他正式 interruptId 或已终态的兄弟分支卡片。
        return (
          !value.interactive.parentToolCallId &&
          value.interactive.type === card.type &&
          value.interactive.params.toolCallId === toolCallId &&
          value.interactive.status === 'pending' &&
          value.interactive.interruptId === toolCallId
        );
      };
      const targetModelResponseId = card.parentModelResponseId;
      let existingIndex = -1;
      if (targetModelResponseId) {
        existingIndex = values.findIndex(
          (value) => value.modelResponseId === targetModelResponseId && isEligibleSlot(value)
        );
        if (existingIndex === -1) {
          existingIndex = values.findIndex(
            (value) => !value.modelResponseId && isEligibleSlot(value)
          );
        }
      } else {
        existingIndex = values.findIndex(isEligibleSlot);
      }
      if (existingIndex !== -1) {
        // 避免原地修改可能被其他结构共享引用的 value 条目。
        values[existingIndex] = {
          ...values[existingIndex],
          interactive: card
        };
        return;
      }
    }
  }
  values.push({ interactive: card });
};
