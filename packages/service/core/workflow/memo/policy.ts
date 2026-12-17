import { createHash } from 'node:crypto';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { splitCombineToolId } from '@fastgpt/global/core/app/tool/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { WorkflowResponseItemType } from '@fastgpt/global/core/workflow/runtime/sse';

/**
 * 阶段二全量 38 个 `FlowNodeTypeEnum` 节点备忘与安全闸门分类（严格对齐设计文档 §2.2）：
 * - `A`: 纯内存轻逻辑（18 个），不写备忘，重放时毫秒级原地重算；
 * - `B1`: 昂贵幂等纯计算/只读节点（4 个），默认写备忘，入参漂移时安全重算；
 * - `B2_readonly`: 只读/无状态外部叶子（`readFiles`、`code`），成功写备忘，入参漂移时安全重算；
 * - `B2_streamable`: 流式输出叶子（`chatNode`、`answerNode`），未吐可见流时可写备忘，已吐可见流由 `hasEmittedVisibleStream` 拦截重放；
 * - `B2_external_write`: 外部写副作用叶子（`httpRequest468`、`tool`/MCP），进入前递增 `inFlightNonIdempotentWrite`，成功后先落备忘再清计数，入参漂移绝不盲目重放；
 * - `B2_stateful_loop`: 有状态沙箱/多轮工具循环（`agent`、`toolCall`），进入前递增 `inFlightNonIdempotentWrite`，整体成功完成后才可跳过，中途绝不重放；
 * - `S`: 编排容器（6 个），自身不黑盒缓存，由派生 `scopePath` 内叶子自然享受备忘短路；
 * - `C`: 人工交互门控（2 个），沿用 `chat_checkpoints` 物理隔离，不写备忘。
 */
export type NodeMemoCategory =
  | 'A'
  | 'B1'
  | 'B2_readonly'
  | 'B2_streamable'
  | 'B2_external_write'
  | 'B2_stateful_loop'
  | 'S'
  | 'C';

export const NODE_MEMO_CATEGORY_MAP: Record<FlowNodeTypeEnum, NodeMemoCategory> = {
  // A 类：纯内存轻逻辑（18 个）
  [FlowNodeTypeEnum.workflowStart]: 'A',
  [FlowNodeTypeEnum.ifElseNode]: 'A',
  [FlowNodeTypeEnum.variableUpdate]: 'A',
  [FlowNodeTypeEnum.textEditor]: 'A',
  [FlowNodeTypeEnum.datasetConcatNode]: 'A',
  [FlowNodeTypeEnum.customFeedback]: 'A',
  [FlowNodeTypeEnum.pluginInput]: 'A',
  [FlowNodeTypeEnum.pluginOutput]: 'A',
  [FlowNodeTypeEnum.loopRunStart]: 'A',
  [FlowNodeTypeEnum.loopRunBreak]: 'A',
  [FlowNodeTypeEnum.nestedStart]: 'A',
  [FlowNodeTypeEnum.nestedEnd]: 'A',
  [FlowNodeTypeEnum.stopTool]: 'A',
  [FlowNodeTypeEnum.toolParams]: 'A',
  [FlowNodeTypeEnum.emptyNode]: 'A',
  [FlowNodeTypeEnum.globalVariable]: 'A',
  [FlowNodeTypeEnum.comment]: 'A',
  [FlowNodeTypeEnum.toolSet]: 'A',

  // B1 类：昂贵且幂等的纯计算/只读节点（4 个）
  [FlowNodeTypeEnum.datasetSearchNode]: 'B1',
  [FlowNodeTypeEnum.classifyQuestion]: 'B1',
  [FlowNodeTypeEnum.contentExtract]: 'B1',
  [FlowNodeTypeEnum.queryExtension]: 'B1',

  // B2 类：流式输出 / 有状态 Agent / 外部写副作用 / 只读外部叶子（8 个）
  [FlowNodeTypeEnum.readFiles]: 'B2_readonly',
  [FlowNodeTypeEnum.code]: 'B2_readonly',
  [FlowNodeTypeEnum.chatNode]: 'B2_streamable',
  [FlowNodeTypeEnum.answerNode]: 'B2_streamable',
  [FlowNodeTypeEnum.httpRequest468]: 'B2_external_write',
  [FlowNodeTypeEnum.tool]: 'B2_external_write',
  [FlowNodeTypeEnum.agent]: 'B2_stateful_loop',
  [FlowNodeTypeEnum.toolCall]: 'B2_stateful_loop',

  // S 类：编排容器（6 个）
  [FlowNodeTypeEnum.appModule]: 'S',
  [FlowNodeTypeEnum.pluginModule]: 'S',
  [FlowNodeTypeEnum.loopRun]: 'S',
  [FlowNodeTypeEnum.parallelRun]: 'S',
  [FlowNodeTypeEnum.runApp]: 'S',
  [FlowNodeTypeEnum.loop]: 'S',

  // C 类：人工交互门控（2 个）
  [FlowNodeTypeEnum.userSelect]: 'C',
  [FlowNodeTypeEnum.formInput]: 'C'
};

export type NodeMemoPolicyTarget =
  | FlowNodeTypeEnum
  | {
      flowNodeType: FlowNodeTypeEnum;
      pluginId?: string;
    };

/**
 * 解析节点实例的备忘与安全闸门分类：
 * - `<=4.10` 存量 `systemTool-*` 型 `pluginModule` 直调 `dispatchRunTool`（无子 WorkflowQueue），
 *   必须归入 `B2_external_write` 纳入双闸门与备忘，避免跨代二次执行外部工具并重复扣费。
 */
const resolveNodeMemoCategory = (target: NodeMemoPolicyTarget): NodeMemoCategory => {
  if (typeof target !== 'string') {
    if (target.flowNodeType === FlowNodeTypeEnum.pluginModule && target.pluginId) {
      const { source } = splitCombineToolId(target.pluginId);
      if (source === AppToolSourceEnum.systemTool) {
        return 'B2_external_write';
      }
    }
    return NODE_MEMO_CATEGORY_MAP[target.flowNodeType];
  }
  return NODE_MEMO_CATEGORY_MAP[target];
};

/** 该节点完成后是否应写入 `chat_step_memos` 并支持 `epoch + 1` 短路重放。 */
export const shouldMemoizeNode = (target: NodeMemoPolicyTarget): boolean => {
  const category = resolveNodeMemoCategory(target);
  return (
    category === 'B1' ||
    category === 'B2_readonly' ||
    category === 'B2_streamable' ||
    category === 'B2_external_write' ||
    category === 'B2_stateful_loop'
  );
};

/** 该节点进入执行前是否必须递增 `inFlightNonIdempotentWrite` 红线闸门。 */
export const shouldTrackInFlightNonIdempotentWrite = (target: NodeMemoPolicyTarget): boolean => {
  const category = resolveNodeMemoCategory(target);
  return category === 'B2_external_write' || category === 'B2_stateful_loop';
};

/** `inputDigest` 发生漂移时是否允许安全丢弃旧备忘并重新计算（外部写/有状态循环必须 fail-closed）。 */
export const canRecomputeOnInputDigestDrift = (target: NodeMemoPolicyTarget): boolean => {
  const category = resolveNodeMemoCategory(target);
  return category === 'B1' || category === 'B2_readonly' || category === 'B2_streamable';
};

/** 外部写/有状态循环在 `epoch + 1` 恢复期检测到入参漂移或溢出载荷缺失时的安全拦截异常。 */
export class StepMemoInputDriftError extends Error {
  readonly memoKey: string;
  readonly flowNodeType: FlowNodeTypeEnum;

  constructor({
    memoKey,
    flowNodeType,
    message
  }: {
    memoKey: string;
    flowNodeType: FlowNodeTypeEnum;
    message?: string;
  }) {
    super(
      message ??
        `Non-idempotent workflow node (${flowNodeType}) input digest drifted during recovery (${memoKey}); refusing to replay external side effect`
    );
    this.name = 'StepMemoInputDriftError';
    this.memoKey = memoKey;
    this.flowNodeType = flowNodeType;
  }
}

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

/** 构造当前 `runId` 专属的确定性节点详情 ID 前缀，与上一交互暂停轮次的 `priorPaused.nodeResponseId` 严格隔离。 */
export const buildRunNodeResponseIdPrefix = (runId: string): string =>
  `nr_${createHash('sha256').update(runId).digest('hex').slice(0, 8)}_`;

/** 按 `(runId, memoKey)` 确定性派生节点详情 ID，防跨代续跑在 `chat_item_responses` 中产生重复树。 */
export const buildDeterministicNodeResponseId = ({
  runId,
  memoKey
}: {
  runId: string;
  memoKey: string;
}): string =>
  `${buildRunNodeResponseIdPrefix(runId)}${createHash('sha256').update(`${runId}:${memoKey}`).digest('hex').slice(0, 16)}`;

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

const isPlainObjectRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 递归规范化节点入参：
 * 1. 对象键按字典序稳定排序，过滤 `undefined` 与函数；
 * 2. 对携带 `key` / `objectKey` 的私有文件引用剥离会随时间轮换的临时预签名 `url`；
 * 3. 通过可选 `normalizeString`（如 `fileContext.getIdentity`）将裸预签名 URL 字符串还原为稳定 `chat:<objectKey>` 身份，
 *    避免跨代重签 S3 URL 误判入参漂移；
 * 4. 处理 `Date` / `Buffer` / `Uint8Array` / `Map` / `Set` 及循环引用防御。
 */
const canonicalizeValue = (
  value: unknown,
  seen: WeakSet<object>,
  normalizeString?: (raw: string) => string
): unknown => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return normalizeString ? normalizeString(value) : value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;

  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `buf:${value.toString('base64')}`;
  if (value instanceof Uint8Array) return `u8:${Buffer.from(value).toString('base64')}`;

  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => canonicalizeValue(item, seen, normalizeString));
      }
      if (value instanceof Set) {
        return Array.from(value, (item) => canonicalizeValue(item, seen, normalizeString));
      }
      if (value instanceof Map) {
        return Array.from(value.entries())
          .map(([k, v]) => [String(k), canonicalizeValue(v, seen, normalizeString)] as const)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      }
      if (isPlainObjectRecord(value)) {
        const hasStableObjectKey =
          (typeof value.key === 'string' && value.key.length > 0) ||
          (typeof value.objectKey === 'string' && value.objectKey.length > 0);
        const sortedKeys = Object.keys(value).sort();
        const result: Record<string, unknown> = {};
        for (const key of sortedKeys) {
          if (hasStableObjectKey && key === 'url') continue;
          const rawField = value[key];
          if (
            rawField === undefined ||
            typeof rawField === 'function' ||
            typeof rawField === 'symbol'
          ) {
            continue;
          }
          result[key] = canonicalizeValue(rawField, seen, normalizeString);
        }
        return result;
      }
      return String(value);
    } finally {
      seen.delete(value);
    }
  }
  return undefined;
};

/** 计算节点入参的规范化 SHA-256 摘要（用于备忘命中校验与条件分支漂移检测）。 */
export const computeNodeInputDigest = ({
  flowNodeType,
  nodeId,
  params,
  normalizeString
}: {
  flowNodeType: FlowNodeTypeEnum;
  nodeId: string;
  params: Record<string, unknown>;
  /** 可选字符串归一化器（如传入 `url => fileContext.getIdentity(url) ?? url` 将裸预签名文件 URL 还原为稳定身份）。 */
  normalizeString?: (raw: string) => string;
}): string => {
  const canonical = canonicalizeValue(
    { flowNodeType, nodeId, params },
    new WeakSet(),
    normalizeString
  );
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
};

const NON_VISIBLE_SSE_EVENTS = new Set<string>([
  SseResponseEventEnum.flowNodeStatus,
  SseResponseEventEnum.flowNodeResponse,
  SseResponseEventEnum.flowResponses,
  SseResponseEventEnum.chatTitle,
  SseResponseEventEnum.updateVariables,
  SseResponseEventEnum.workflowDuration,
  SseResponseEventEnum.sandboxStatus,
  SseResponseEventEnum.error,
  'done'
]);

const hasVisibleAnswerChunkData = (raw: unknown): boolean => {
  if (!isPlainObjectRecord(raw)) return false;
  const choices = raw.choices;
  if (!Array.isArray(choices) || choices.length === 0) return true;
  return choices.some((choice) => {
    if (!isPlainObjectRecord(choice)) return false;
    const delta = choice.delta;
    if (!isPlainObjectRecord(delta)) return false;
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

/** 判断内存 `WorkflowResponseItemType` 是否属于用户可见流事件（供 `WorkflowQueue` 判定节点是否已吐流）。 */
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
