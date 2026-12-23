import { createHash } from 'node:crypto';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { splitCombineToolId } from '@fastgpt/global/core/app/tool/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { WorkflowResponseItemType } from '@fastgpt/global/core/workflow/runtime/sse';

/**
 * 覆盖全部 `FlowNodeTypeEnum` 的编译期穷举节点备忘策略表（新增节点类型未显式归类时编译期直接报错）：
 * - `memoize`（12 个）：昂贵计算、外部调用、流式输出与有状态节点，完成后一律落盘备忘；
 * - `container`（6 个）：编排容器节点，自身不黑盒缓存且不重复登记在途可见流，由子作用域昂贵叶子独立备忘
 *   （存量 `<=4.10` `systemTool-*` 型 `pluginModule` 直调 `dispatchRunTool`，见下方特例判定）；
 * - `skip`（20 个 = 18 个纯内存/内存副作用节点 + 2 个交互门控节点）：原地重算或沿用 `chat_checkpoints` 物理隔离。
 */
const NODE_MEMO_POLICY_BY_TYPE = {
  // 昂贵计算 / 流式输出 / 外部调用 / 有状态循环（12 个）
  [FlowNodeTypeEnum.chatNode]: 'memoize',
  [FlowNodeTypeEnum.answerNode]: 'memoize',
  [FlowNodeTypeEnum.datasetSearchNode]: 'memoize',
  [FlowNodeTypeEnum.classifyQuestion]: 'memoize',
  [FlowNodeTypeEnum.contentExtract]: 'memoize',
  [FlowNodeTypeEnum.queryExtension]: 'memoize',
  [FlowNodeTypeEnum.readFiles]: 'memoize',
  [FlowNodeTypeEnum.code]: 'memoize',
  [FlowNodeTypeEnum.httpRequest468]: 'memoize',
  [FlowNodeTypeEnum.tool]: 'memoize',
  [FlowNodeTypeEnum.agent]: 'memoize',
  [FlowNodeTypeEnum.toolCall]: 'memoize',

  // 编排容器（6 个）：由子作用域叶子独立备忘
  [FlowNodeTypeEnum.appModule]: 'container',
  [FlowNodeTypeEnum.pluginModule]: 'container',
  [FlowNodeTypeEnum.loopRun]: 'container',
  [FlowNodeTypeEnum.parallelRun]: 'container',
  [FlowNodeTypeEnum.runApp]: 'container',
  [FlowNodeTypeEnum.loop]: 'container',

  // 纯内存 / 内存副作用控制节点（18 个）
  [FlowNodeTypeEnum.workflowStart]: 'skip',
  [FlowNodeTypeEnum.ifElseNode]: 'skip',
  [FlowNodeTypeEnum.variableUpdate]: 'skip',
  [FlowNodeTypeEnum.textEditor]: 'skip',
  [FlowNodeTypeEnum.datasetConcatNode]: 'skip',
  [FlowNodeTypeEnum.customFeedback]: 'skip',
  [FlowNodeTypeEnum.pluginInput]: 'skip',
  [FlowNodeTypeEnum.pluginOutput]: 'skip',
  [FlowNodeTypeEnum.loopRunStart]: 'skip',
  [FlowNodeTypeEnum.loopRunBreak]: 'skip',
  [FlowNodeTypeEnum.nestedStart]: 'skip',
  [FlowNodeTypeEnum.nestedEnd]: 'skip',
  [FlowNodeTypeEnum.stopTool]: 'skip',
  [FlowNodeTypeEnum.toolParams]: 'skip',
  [FlowNodeTypeEnum.emptyNode]: 'skip',
  [FlowNodeTypeEnum.globalVariable]: 'skip',
  [FlowNodeTypeEnum.comment]: 'skip',
  [FlowNodeTypeEnum.toolSet]: 'skip',

  // 人工交互门控（2 个）：沿用 chat_checkpoints 物理隔离
  [FlowNodeTypeEnum.userSelect]: 'skip',
  [FlowNodeTypeEnum.formInput]: 'skip'
} satisfies Record<FlowNodeTypeEnum, 'memoize' | 'skip' | 'container'>;

const ALL_FLOW_NODE_TYPES: readonly FlowNodeTypeEnum[] = Object.values(FlowNodeTypeEnum);

const CONTAINER_FORWARDING_NODE_TYPES: ReadonlySet<FlowNodeTypeEnum> = new Set<FlowNodeTypeEnum>(
  ALL_FLOW_NODE_TYPES.filter((nodeType) => NODE_MEMO_POLICY_BY_TYPE[nodeType] === 'container')
);

/**
 * 不写入 `chat_step_memos`、跨代续跑时原地重算或由子作用域/独立断点机制处理的节点集合（由 `NODE_MEMO_POLICY_BY_TYPE` 派生）：
 * 1. 纯内存与内存副作用节点（18 个）：如 `variableUpdate` 返回空 `data` 并原地变更 `variableContext`
 *    与其他节点的 `outputs`，直接跳过会导致下游变量状态丢失；且控制流/纯文本节点重算仅微秒级，
 *    避免在循环中产生无意义 DB 写放大；
 * 2. 编排容器节点（6 个）：自身不黑盒缓存，由派生 `scopePath` 内的昂贵叶子节点自然享受备忘短路；
 * 3. 人工交互门控节点（2 个）：沿用 `chat_checkpoints` 物理隔离，不落 `chat_step_memos`。
 */
export const SKIP_MEMO_NODE_TYPES: ReadonlySet<FlowNodeTypeEnum> = new Set<FlowNodeTypeEnum>(
  ALL_FLOW_NODE_TYPES.filter((nodeType) => NODE_MEMO_POLICY_BY_TYPE[nodeType] !== 'memoize')
);

type NodeMemoPolicyTarget =
  | FlowNodeTypeEnum
  | {
      flowNodeType: FlowNodeTypeEnum;
      pluginId?: string;
    };

const isLegacySystemToolPluginNode = (target: NodeMemoPolicyTarget): boolean => {
  if (
    typeof target !== 'string' &&
    target.flowNodeType === FlowNodeTypeEnum.pluginModule &&
    target.pluginId
  ) {
    const { source } = splitCombineToolId(target.pluginId);
    return source === AppToolSourceEnum.systemTool;
  }
  return false;
};

/**
 * 是否为把执行与可见流委托给子 `WorkflowQueue` 的编排容器节点（不含直调 `dispatchRunTool` 的存量 `systemTool-*`）：
 * 容器自身只透传子队列流帧而不负责落备忘，禁止在容器层重复登记 `inFlightVisibleStream`，由子作用域实际执行单元单次配对登记与清位。
 */
export const isContainerForwardingMemoNode = (target: NodeMemoPolicyTarget): boolean => {
  if (isLegacySystemToolPluginNode(target)) {
    return false;
  }
  const flowNodeType = typeof target === 'string' ? target : target.flowNodeType;
  return CONTAINER_FORWARDING_NODE_TYPES.has(flowNodeType);
};

/** 该节点完成后是否应写入 `chat_step_memos` 并支持 `epoch + 1` 短路重放。 */
export const shouldMemoizeNode = (target: NodeMemoPolicyTarget): boolean => {
  if (isLegacySystemToolPluginNode(target)) {
    // <=4.10 存量 systemTool-* 型 pluginModule 直调 dispatchRunTool（无子 WorkflowQueue），必须纳入节点备忘。
    return true;
  }
  const flowNodeType = typeof target === 'string' ? target : target.flowNodeType;
  return !SKIP_MEMO_NODE_TYPES.has(flowNodeType);
};

/** 跨代次 At-Least-Once 重跑自动透传给外部 HTTP 节点/工具的确定性幂等键请求头。 */
export const WORKFLOW_IDEMPOTENCY_KEY_HEADER = 'X-FastGPT-Idempotency-Key';

/** 构造画布 HTTP 节点与外部 HTTP 工具的确定性幂等键：`${runId}:${memoKey}`。 */
export const buildWorkflowIdempotencyKey = ({
  runId,
  memoKey
}: {
  runId: string;
  memoKey: string;
}): string => `${runId}:${memoKey}`;

/** 判断当前画布叶子节点是否应附带确定性 `X-FastGPT-Idempotency-Key`（严格限定直调 HTTP/工具节点，绝不向 `agent` 内部子调用继承）。 */
export const shouldAttachHttpIdempotencyKey = (target: NodeMemoPolicyTarget): boolean => {
  if (isLegacySystemToolPluginNode(target)) {
    return true;
  }
  const flowNodeType = typeof target === 'string' ? target : target.flowNodeType;
  return flowNodeType === FlowNodeTypeEnum.httpRequest468 || flowNodeType === FlowNodeTypeEnum.tool;
};

/** 若请求头中尚未显式配置同名键（大小写不敏感），附加 `X-FastGPT-Idempotency-Key`；用户/工具自定义键优先。 */
export const injectIdempotencyHeaderIfAbsent = (
  headers: Record<string, string>,
  idempotencyKey?: string
): Record<string, string> => {
  if (!idempotencyKey) return headers;
  const targetLower = WORKFLOW_IDEMPOTENCY_KEY_HEADER.toLowerCase();
  const alreadyPresent = Object.keys(headers).some((key) => key.toLowerCase() === targetLower);
  if (alreadyPresent) return headers;
  return {
    ...headers,
    [WORKFLOW_IDEMPOTENCY_KEY_HEADER]: idempotencyKey
  };
};

/** 商业工作流插件外层固定费用结算备忘的虚拟节点标识（防跨代续跑重复扣收 `ownUsagePoints`）。 */
export const COMMERCIAL_PLUGIN_OWN_FEE_MEMO_NODE_ID = '__commercial_own_fee__';

/** 构造确定性节点备忘键：`${scopePath}::${nodeId}::${activationIdx}`。 */
export const buildStepMemoKey = ({
  scopePath,
  nodeId,
  activationIdx
}: {
  scopePath: string;
  nodeId: string;
  activationIdx: number;
}): string => `${scopePath}::${nodeId}::${activationIdx}`;

/** 按 `(runId, memoKey)` 确定性派生节点详情 ID，配合 `runEpoch` 读时替换防跨代重复树。 */
export const buildDeterministicNodeResponseId = ({
  runId,
  memoKey
}: {
  runId: string;
  memoKey: string;
}): string => {
  const runPrefix = createHash('sha256').update(runId).digest('hex').slice(0, 8);
  const keyHash = createHash('sha256').update(`${runId}:${memoKey}`).digest('hex').slice(0, 16);
  return `nr_${runPrefix}_${keyHash}`;
};

/** 按 `(runId, memoKey, callId)` 确定性派生 24-hex 子 Agent 会话 ID，防跨代重跑重复写入 `chat_subagent_items`。 */
export const buildDeterministicSubagentSessionId = ({
  runId,
  memoKey,
  callId
}: {
  runId: string;
  memoKey: string;
  callId: string;
}): string =>
  createHash('sha256').update(`${runId}:${memoKey}:${callId}:subagent`).digest('hex').slice(0, 24);

const NON_VISIBLE_SSE_EVENTS = new Set<string>([
  SseResponseEventEnum.flowNodeStatus,
  SseResponseEventEnum.flowNodeResponse,
  SseResponseEventEnum.flowResponses,
  SseResponseEventEnum.chatTitle,
  SseResponseEventEnum.updateVariables,
  SseResponseEventEnum.workflowDuration,
  SseResponseEventEnum.sandboxStatus,
  SseResponseEventEnum.streamReset,
  SseResponseEventEnum.error,
  'done'
]);

const hasVisibleAnswerChunkData = (raw: unknown): boolean => {
  if (!isPlainRecord(raw)) return false;
  const choices = raw.choices;
  if (!Array.isArray(choices) || choices.length === 0) return true;
  return choices.some((choice) => {
    if (!isPlainRecord(choice)) return false;
    const delta = choice.delta;
    if (!isPlainRecord(delta)) return false;
    const hasContent = typeof delta.content === 'string' && delta.content.length > 0;
    const hasReasoning =
      typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0;
    const hasToolCalls = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
    return hasContent || hasReasoning || hasToolCalls;
  });
};

/**
 * 判断单条序列化 SSE 项（`WorkflowStreamSseItem`）是否向客户端输出了用户可见内容：
 * - `flowNodeStatus`、`flowNodeResponse`、`chatTitle`、`updateVariables`、`workflowDuration`、`sandboxStatus`、`error`、`done` 与 `[DONE]` / 空 delta `answerStop` 均不算可见流；
 * - 任何含非空正文/思考增量的 `answer`/`fastAnswer`/匿名 chunk，以及 `interactive`/`toolCall`/`toolParams`/`toolResponse`/`plan`/`subAgentEvent`/`skillCall`/`workflowBuilderVersion` 均视为可见流。
 */
export const isVisibleWorkflowStreamSseItem = (item: { event?: string; data: string }): boolean => {
  const { event, data } = item;
  if (event !== undefined && NON_VISIBLE_SSE_EVENTS.has(event)) {
    return false;
  }
  if (data === '[DONE]' || data.length === 0) {
    return false;
  }
  if (
    event === undefined ||
    event === SseResponseEventEnum.answer ||
    event === SseResponseEventEnum.fastAnswer
  ) {
    try {
      const parsed: unknown = JSON.parse(data);
      return hasVisibleAnswerChunkData(parsed);
    } catch {
      return true;
    }
  }
  return true;
};

/** 判断内存 `WorkflowResponseItemType` 是否属于用户可见流事件（供 `WorkflowQueue` 追踪在途未备忘可见流）。 */
export const isVisibleWorkflowSseEvent = (item: WorkflowResponseItemType): boolean => {
  if (typeof item.data === 'string') {
    return isVisibleWorkflowStreamSseItem({ event: item.event, data: item.data });
  }
  if (item.event !== undefined && NON_VISIBLE_SSE_EVENTS.has(item.event)) {
    return false;
  }
  if (
    item.event === SseResponseEventEnum.answer ||
    item.event === SseResponseEventEnum.fastAnswer
  ) {
    return hasVisibleAnswerChunkData(item.data);
  }
  return true;
};
