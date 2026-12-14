import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType
} from '@fastgpt/global/core/chat/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  isLangfuseEnabled,
  prepareLangfuseSpan,
  setActiveLangfuseAttributes,
  setActiveLangfuseTraceAttributes
} from './index';
import {
  getLangfuseStepStartAttributes,
  getLangfuseTraceAttributes,
  serializeLangfuseTraceOutput,
  serializeLangfuseValue
} from './utils';

const llmNodeTypes = new Set<FlowNodeTypeEnum>([
  FlowNodeTypeEnum.chatNode,
  FlowNodeTypeEnum.agent,
  FlowNodeTypeEnum.classifyQuestion,
  FlowNodeTypeEnum.contentExtract,
  FlowNodeTypeEnum.queryExtension
]);

type WorkflowLifecycleProps = {
  isRootRuntime: boolean;
  mode: string;
};

/** 完整对话和编辑器试运行使用相同的追踪策略，单节点调试不进入运行列表。 */
export const shouldTraceWorkflow = (mode: string) =>
  (mode === 'chat' || mode === 'test') && isLangfuseEnabled();

/** 每次运行按断点沿用的 usageId 区分。未计费入口回退到该条 AI 消息的 ID。 */
export const onWorkflowStart = ({
  isRootRuntime,
  mode,
  runId,
  resume = false,
  scope,
  iterationName,
  responseId,
  ...props
}: WorkflowLifecycleProps &
  Parameters<typeof getLangfuseTraceAttributes>[0] & {
    runId?: string;
    resume?: boolean;
    scope?: string;
    iterationName?: string;
    responseId?: string;
  }) => {
  if (!shouldTraceWorkflow(mode)) {
    prepareLangfuseSpan(undefined, { kind: isRootRuntime ? 'trace' : 'observation' });
    return;
  }
  const common = {
    'langfuse.observation.metadata.app_id': props.appId,
    'langfuse.observation.metadata.appName': props.appName,
    ...(scope ? { 'langfuse.observation.metadata.scope': scope } : {}),
    ...(runId ? { 'langfuse.observation.metadata.runId': runId } : {})
  };
  if (isRootRuntime) {
    prepareLangfuseSpan(
      { ...getLangfuseTraceAttributes(props), ...common },
      { kind: 'trace', run: { id: runId, resume } }
    );
    return;
  }
  const input = serializeLangfuseValue(props.input);
  prepareLangfuseSpan(
    {
      ...common,
      'langfuse.observation.type': 'chain',
      ...(iterationName ? { 'langfuse.observation.metadata.nodeName': iterationName } : {}),
      ...(responseId ? { 'langfuse.observation.metadata.responseId': responseId } : {}),
      ...(input !== undefined ? { 'langfuse.observation.input': input } : {})
    },
    { kind: 'observation' }
  );
};

/** 在本层工作流结束时保存输出。只有根工作流写入 trace 级别的回复。 */
export const onWorkflowEnd = ({
  output,
  toolResponse,
  mode,
  isRootRuntime,
  failed
}: WorkflowLifecycleProps & {
  output: AIChatItemValueItemType[];
  toolResponse?: unknown;
  failed?: boolean;
}) => {
  if (!shouldTraceWorkflow(mode)) return;
  const value =
    !isRootRuntime && toolResponse !== undefined
      ? serializeLangfuseValue(toolResponse)
      : serializeLangfuseTraceOutput(output);
  const attributes = {
    ...(value !== undefined ? { 'langfuse.observation.output': value } : {}),
    ...(failed ? { 'langfuse.observation.level': 'ERROR' } : {})
  };
  if (isRootRuntime) {
    setActiveLangfuseTraceAttributes({
      ...attributes,
      ...(value !== undefined ? { 'langfuse.trace.output': value } : {})
    });
  } else {
    setActiveLangfuseAttributes(attributes);
  }
};

/** 在 Langfuse 私有上下文中启动节点，不把 observation 标记写入通用 OTEL span。 */
export const onWorkflowNodeStart = ({
  appId,
  nodeId,
  nodeName,
  ...lifecycleProps
}: WorkflowLifecycleProps & { appId: string; nodeId: string; nodeName?: string }) => {
  const enabled = shouldTraceWorkflow(lifecycleProps.mode);
  prepareLangfuseSpan(
    enabled ? getLangfuseStepStartAttributes({ appId, nodeId, nodeName }) : undefined,
    { kind: 'observation' }
  );
};

/** 节点入参里可能已带规范化模型名（如 agent 节点），作为 response 缺失时的兜底。 */
const getInputModelName = (input: unknown) => {
  if (!input || typeof input !== 'object') return undefined;
  const model = (input as { model?: unknown }).model;
  return typeof model === 'string' && model.trim() ? model : undefined;
};

/** generation 输出按上报契约保留的推理字段；输入与其他节点仍走默认过滤。 */
const generationOutputAllowedKeys = new Set(['reasoningText']);

/** 记录有界节点输入输出；仅模型节点附加 generation 和 token 计量。 */
export const onWorkflowNodeEnd = ({
  nodeType,
  responseId,
  failed,
  input,
  output,
  response,
  usage,
  ...lifecycleProps
}: WorkflowLifecycleProps & {
  nodeType: FlowNodeTypeEnum;
  responseId?: string;
  failed?: boolean;
  input: unknown;
  output: unknown;
  response?: Pick<ChatHistoryItemResType, 'model' | 'inputTokens' | 'outputTokens'>;
  /** 节点自身响应未带 token 时的用量兜底（如 agent 节点的子调用汇总）。 */
  usage?: { inputTokens?: number; outputTokens?: number };
}) => {
  if (!shouldTraceWorkflow(lifecycleProps.mode)) return;

  const model = response?.model ?? getInputModelName(input);
  const isGeneration = llmNodeTypes.has(nodeType) && !!model;
  // 输入始终走默认过滤；只有 generation 输出放行 reasoningText。
  const serializedInput = serializeLangfuseValue(input);
  const serializedOutput = serializeLangfuseValue(
    output ?? {},
    isGeneration ? { keepExcludedKeys: generationOutputAllowedKeys } : undefined
  );
  const attributes: Record<string, string> = {
    'langfuse.observation.metadata.nodeType': nodeType
  };
  if (responseId) attributes['langfuse.observation.metadata.responseId'] = responseId;
  if (failed) attributes['langfuse.observation.level'] = 'ERROR';
  if (serializedInput !== undefined) {
    attributes['langfuse.observation.input'] = serializedInput;
  }
  if (serializedOutput !== undefined) {
    attributes['langfuse.observation.output'] = serializedOutput;
  }
  if (isGeneration && model) {
    attributes['langfuse.observation.type'] = 'generation';
    attributes['langfuse.observation.model.name'] = String(model);
    // 优先使用节点自身响应里的 token；agent 等节点没有 response 时回退到调用方汇总的用量。
    const inputTokens =
      response?.inputTokens ?? (usage?.inputTokens ? usage.inputTokens : undefined);
    const outputTokens =
      response?.outputTokens ?? (usage?.outputTokens ? usage.outputTokens : undefined);
    const usageDetails: Record<string, number> = {};
    if (inputTokens !== null && inputTokens !== undefined) usageDetails.input = inputTokens;
    if (outputTokens !== null && outputTokens !== undefined) usageDetails.output = outputTokens;
    if (Object.keys(usageDetails).length) {
      attributes['langfuse.observation.usage_details'] = JSON.stringify(usageDetails);
    }
  }
  setActiveLangfuseAttributes(attributes);
};
