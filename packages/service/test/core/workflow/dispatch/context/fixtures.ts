import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { prepareWorkflowFileContext } from '@fastgpt/service/core/workflow/dispatch/context/file';
import {
  createWorkflowRuntimeControl,
  getWorkflowFileContext,
  getWorkflowContext,
  isInsideToolCall,
  pushWorkflowCallFrame,
  runWithContext,
  type WorkflowCallFrame,
  type WorkflowRuntimeControl
} from '@fastgpt/service/core/workflow/dispatch/context';
import type { WorkflowVariableStateLike } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import {
  createWorkflowEntryNodeResponseSink,
  type WorkflowNodeResponseContext,
  type WorkflowNodeResponseOutputLike
} from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import { createWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import type { WorkflowResponseType } from '@fastgpt/global/core/workflow/runtime/sse';
import { WorkflowMemoryContext } from '@fastgpt/service/core/workflow/dispatch/context/memory';
import type { WorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/type';
import type { WorkflowStepMemoContext } from '@fastgpt/service/core/workflow/memo/context';

type TestRuntimeControlInput = Partial<WorkflowRuntimeControl> & {
  maxRunTimes?: number;
  maxLeafConcurrency?: number;
  workflowDispatchDeep?: number;
  isToolCall?: boolean;
};

type TestWorkflowContextProps = TestRuntimeControlInput & {
  checkIsStopping?: () => boolean;
  stopSignal?: AbortSignal;
  workflowStreamResponse?: WorkflowResponseType;
  memoryContext?: WorkflowMemoryContext;
  checkpointContext?: WorkflowCheckpointContext;
  stepMemoContext?: WorkflowStepMemoContext;
  runtimeControl?: TestRuntimeControlInput;
  variableContext?: WorkflowVariableStateLike;
  nodeResponseSink?: WorkflowNodeResponseContext | WorkflowNodeResponseOutputLike;
};

/** 统一把测试夹具的旧快捷字段（workflowDispatchDeep/isToolCall/maxRunTimes）映射为 callStack + budget。 */
const resolveTestRuntimeControl = ({
  base,
  overrides = {},
  pushContainerFrame = false
}: {
  base: WorkflowRuntimeControl;
  overrides?: TestRuntimeControlInput;
  pushContainerFrame?: boolean;
}): WorkflowRuntimeControl => {
  const {
    maxRunTimes,
    maxLeafConcurrency: _maxLeafConcurrency,
    workflowDispatchDeep,
    isToolCall,
    callStack,
    budget,
    ...rest
  } = overrides;
  let nextCallStack: WorkflowCallFrame[] = callStack
    ? [...callStack]
    : workflowDispatchDeep !== undefined
      ? [
          { kind: 'root' },
          ...Array.from({ length: Math.max(0, workflowDispatchDeep) }, () => ({
            kind: 'container' as const
          }))
        ]
      : pushContainerFrame
        ? [...pushWorkflowCallFrame(base, { kind: 'container' })]
        : [...base.callStack];

  if (isToolCall === true && !isInsideToolCall({ ...base, callStack: nextCallStack })) {
    nextCallStack = [...nextCallStack, { kind: 'tool' }];
  } else if (isToolCall === false) {
    nextCallStack = nextCallStack.filter((frame) => frame.kind !== 'tool');
    if (nextCallStack.length === 0) nextCallStack = [{ kind: 'root' }];
  }

  return {
    ...base,
    ...rest,
    callStack: nextCallStack,
    budget:
      budget ??
      (maxRunTimes !== undefined ? { ...base.budget, remainingSteps: maxRunTimes } : base.budget)
  };
};

/** 测试入口统一准备运行控制；节点夹具中的旧快捷字段只在此处映射为 callStack + budget，不传给生产节点。 */
export const createTestRuntimeControl = (
  overrides: TestRuntimeControlInput = {}
): WorkflowRuntimeControl =>
  resolveTestRuntimeControl({
    base: createWorkflowRuntimeControl({
      mode: overrides.mode ?? 'test',
      maxRunTimes: overrides.maxRunTimes ?? 1000,
      ...(overrides.maxLeafConcurrency !== undefined
        ? { maxLeafConcurrency: overrides.maxLeafConcurrency }
        : {})
    }),
    overrides
  });

/** 只在测试构建处适配 publish-only 输出；生产节点必须持有完整响应 Context。 */
export const createTestNodeResponseContext = (
  sink?: WorkflowNodeResponseContext | WorkflowNodeResponseOutputLike
): WorkflowNodeResponseContext => {
  if (sink && 'getChildContext' in sink) return sink;
  return createWorkflowEntryNodeResponseSink(sink ? { output: sink } : {});
};

/** 无配置变量的同步内存 Adapter；文件/密码转换用例仍使用真实 WorkflowVariableState。 */
export const createTestVariableContext = (
  values: Record<string, unknown> = {}
): WorkflowVariableStateLike => ({
  get: (key) => values[key],
  getStoreValue: (key) => values[key],
  getFileStoreValueByRuntimeUrl: () => undefined,
  set: async (key, value) => {
    values[key] = value;
    return value;
  },
  toRuntimeRecord: () => ({ ...values }),
  toStoreRecord: () => ({ ...values }),
  clone: () => createTestVariableContext({ ...values })
});

/** 文件/资源单测不关注变量时，补齐空变量上下文；显式变量 Adapter 优先使用。 */
export const runWithTestWorkflowContext = <T>(
  value: Omit<
    Parameters<typeof runWithContext>[0],
    'variableContext' | 'nodeResponseSink' | 'runtimeControl' | 'memoryContext'
  > & {
    runtimeControl?: WorkflowRuntimeControl;
    memoryContext?: WorkflowMemoryContext;
    variableContext?: WorkflowVariableStateLike;
    nodeResponseSink?: WorkflowNodeResponseContext | WorkflowNodeResponseOutputLike;
  },
  fn: (context: ReturnType<typeof getWorkflowContext>) => T
): T => {
  // 补齐测试夹具时保留对象身份，以继续验证 ALS 存储的就是传入 Context。
  const context = Object.assign(value, {
    runtimeControl: value.runtimeControl ?? createTestRuntimeControl(),
    variableContext: value.variableContext ?? createTestVariableContext(),
    memoryContext: value.memoryContext ?? WorkflowMemoryContext.fromRecord(),
    nodeResponseSink: createTestNodeResponseContext(value.nodeResponseSink)
  });
  return runWithContext(context, fn);
};

/** 无附件用例也构建真实空登记表，避免用不完整上下文模拟节点运行。 */
export const createTestWorkflowFileContext = async () => {
  const { fileContext } = await prepareWorkflowFileContext({
    query: [],
    histories: [],
    scope: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'test-app',
      uid: 'test-user',
      chatId: 'test-chat'
    },
    maxFileAmount: 20,
    maxBytesPerFile: 1024
  });
  return fileContext;
};

/** 为单节点测试建立运行作用域；已有父作用域时保留其文件选择、额度和权限。 */
export const runInTestWorkflowContext = async <T>(
  fn: () => Promise<T>,
  variableContext?: WorkflowVariableStateLike
): Promise<T> => {
  if (getWorkflowFileContext())
    return variableContext
      ? runWithContext(getWorkflowContext().getChildContext({ variableContext }), fn)
      : fn();
  const fileContext = await createTestWorkflowFileContext();
  return runWithTestWorkflowContext(
    { checkIsStopping: () => false, mcpClientMemory: {}, fileContext, variableContext },
    fn
  );
};

/** 测试构造器携带的运行依赖只注入 Context，真正交给节点的 props 必须剥离这些字段。 */
export const runTestWorkflowDispatch = async <Props extends object, Result>(
  props: Props & TestWorkflowContextProps,
  {
    dispatch,
    newWorkflow = false
  }: {
    dispatch: (props: Props) => Result | Promise<Result>;
    newWorkflow?: boolean;
  }
): Promise<Result> => {
  const {
    checkIsStopping,
    stopSignal,
    variableContext,
    memoryContext,
    checkpointContext,
    stepMemoContext,
    workflowStreamResponse,
    nodeResponseSink,
    runtimeControl,
    mode,
    maxRunTimes,
    workflowDispatchDeep,
    isToolCall,
    leafStopGraceMs,
    ...nodeProps
  } = props;
  // 根测试运行从其历史建立基线；已有作用域时继承，显式注入的子记忆始终优先。
  const hasParentScope = Boolean(getWorkflowFileContext());
  const initialMemoryContext =
    memoryContext ??
    (hasParentScope
      ? undefined
      : WorkflowMemoryContext.fromWorkflow(
          nodeProps as Parameters<typeof WorkflowMemoryContext.fromWorkflow>[0]
        ));
  return runInTestWorkflowContext(async () => {
    // 未显式指定时继承外层输出；显式 undefined 表达当前单节点用例没有输出。
    const parentContext = getWorkflowContext();
    const responseContext =
      'nodeResponseSink' in props
        ? createTestNodeResponseContext(nodeResponseSink)
        : parentContext.nodeResponseSink;
    const parentId =
      'nodeResponseParentId' in props && typeof props.nodeResponseParentId === 'string'
        ? props.nodeResponseParentId
        : undefined;
    const childContext = parentContext.getChildContext({
      ...('checkIsStopping' in props && checkIsStopping ? { checkIsStopping } : {}),
      ...('stopSignal' in props ? { stopSignal } : {}),
      ...('workflowStreamResponse' in props ? { workflowStreamResponse } : {}),
      runtimeControl: resolveTestRuntimeControl({
        base: parentContext.runtimeControl,
        overrides: {
          ...(mode !== undefined ? { mode } : {}),
          ...(leafStopGraceMs !== undefined ? { leafStopGraceMs } : {}),
          ...(maxRunTimes !== undefined ? { maxRunTimes } : {}),
          ...(workflowDispatchDeep !== undefined ? { workflowDispatchDeep } : {}),
          ...(isToolCall !== undefined ? { isToolCall } : {}),
          ...runtimeControl
        },
        pushContainerFrame: newWorkflow && hasParentScope
      }),
      ...(variableContext ? { variableContext } : {}),
      ...(initialMemoryContext ? { memoryContext: initialMemoryContext } : {}),
      ...('checkpointContext' in props ? { checkpointContext } : {}),
      ...('stepMemoContext' in props ? { stepMemoContext } : {}),
      nodeResponseSink: newWorkflow
        ? responseContext.getChildContext({
            workflowRuntimeSummary: createWorkflowRuntimeSummary(),
            ...(parentId !== undefined ? { defaultParentId: parentId } : {})
          })
        : responseContext
    });
    return runWithContext(childContext, () => Reflect.apply(dispatch, undefined, [nodeProps]));
  });
};

/** 将纯节点调用包装为完整测试运行，变量依赖只注入 Context，不传入节点参数。 */
export const createTestWorkflowDispatch =
  <Props extends object, Result>(
    dispatch: (props: Props) => Result,
    options: { newWorkflow?: boolean } = {}
  ) =>
  (props: Props & TestWorkflowContextProps): Promise<Awaited<Result>> =>
    runTestWorkflowDispatch(props, { dispatch, newWorkflow: options.newWorkflow }) as Promise<
      Awaited<Result>
    >;

const capturedWorkflowContexts = new WeakMap<object, ReturnType<typeof getWorkflowContext>>();

/** 子运行 mock 一次捕获当次 Context 的能力引用，避免重复包装或把依赖伪装成业务 props。 */
export const captureTestWorkflowContext = <Props extends object>(props: Props): Props => {
  capturedWorkflowContexts.set(props, { ...getWorkflowContext() });
  return props;
};

/** 读取调用发生时的 Context，统一验证变量、响应 Scope 与运行控制的身份和隔离行为。 */
export const getCapturedTestWorkflowContext = (
  props: object
): ReturnType<typeof getWorkflowContext> => {
  const context = capturedWorkflowContexts.get(props);
  if (!context) throw new Error('Test workflow context was not captured');
  return context;
};
