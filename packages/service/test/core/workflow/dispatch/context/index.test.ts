import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Readable } from 'node:stream';
import type { S3ChatFilePreviewUrlGetter } from '@fastgpt/service/common/s3/sources/chat';
import { axios } from '@fastgpt/service/common/api/axios';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType, UserChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { prepareWorkflowFileContext } from '@fastgpt/service/core/workflow/dispatch/context/file';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import { WorkflowMemoryContext } from '@fastgpt/service/core/workflow/dispatch/context/memory';
import {
  createWorkflowEntryNodeResponseSink,
  type WorkflowNodeResponseInput
} from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import { createWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import {
  consumeWorkflowBudgetStep,
  getWorkflowContext,
  getWorkflowDepth,
  getWorkflowFileContext,
  getWorkflowResourceContext,
  getWorkflowSandboxContext,
  isInsideToolCall,
  pushWorkflowCallFrame,
  runWithDerivedWorkflowFileContext,
  runWithContext as runWithRequiredContext
} from '@fastgpt/service/core/workflow/dispatch/context';
import {
  createTestWorkflowFileContext,
  createTestVariableContext,
  createTestRuntimeControl,
  createTestNodeResponseContext,
  runWithTestWorkflowContext as runWithContext
} from './fixtures';

const scope = {
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app-1',
  uid: 'user-1',
  chatId: 'chat-1'
};
const privateKey = 'chat/app/app-1/user-1/chat-1/report.pdf';
const createFile = (
  overrides: Partial<UserChatItemValueItemType['file']> = {}
): UserChatItemValueItemType => ({
  file: {
    type: ChatFileTypeEnum.file,
    name: 'report.pdf',
    url: '/uploading/report.pdf',
    ...overrides
  }
});
const createHistory = (file: UserChatItemValueItemType): ChatItemMiniType => ({
  obj: ChatRoleEnum.Human,
  value: [file]
});

/** 默认构建完整 Context；非法依赖只由对应边界用例显式覆盖。 */
const createWorkflowContext = async () => ({
  memoryContext: WorkflowMemoryContext.fromRecord(),
  runtimeControl: createTestRuntimeControl(),
  checkIsStopping: () => false,
  mcpClientMemory: {},
  variableContext: createTestVariableContext(),
  nodeResponseSink: createTestNodeResponseContext(),
  fileContext: await createTestWorkflowFileContext()
});

const requiredCapabilities = [
  ['memoryContext', 'Workflow memory context is unavailable'],
  ['fileContext', 'Workflow file context is unavailable'],
  ['variableContext', 'Workflow variable context is unavailable'],
  ['checkIsStopping', 'Workflow stop checker is unavailable'],
  ['nodeResponseSink', 'Workflow node response context is unavailable'],
  ['runtimeControl', 'Workflow runtime control is unavailable']
] as const;

describe('runWithContext / getWorkflowContext', () => {
  it('inherits the root sandbox across child resource contexts and isolates concurrent requests', async () => {
    const fallback = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'child-app',
      teamId: 'child-team',
      userId: 'user',
      chatId: 'chat'
    };
    expect(getWorkflowSandboxContext(fallback)).toBe(fallback);
    await Promise.all(
      ['root-a', 'root-b'].map(async (sourceId) => {
        const sandboxContext = { ...fallback, sourceId, teamId: 'root-team' };
        await runWithContext({ ...(await createWorkflowContext()), sandboxContext }, () =>
          runWithDerivedWorkflowFileContext({
            files: [],
            resourceContext: { isRoot: false, resourceMap: new Map() },
            fn: async () => {
              await Promise.resolve();
              expect(getWorkflowSandboxContext(fallback)).toBe(sandboxContext);
            }
          })
        );
      })
    );
    expect(getWorkflowSandboxContext(fallback)).toBe(fallback);
  });
  it.each(requiredCapabilities)('缺少 %s 时拒绝启动、派生和运行中读取', async (key, message) => {
    const context = await createWorkflowContext();
    const fn = vi.fn();
    expect(() => runWithRequiredContext({ ...context, [key]: undefined }, fn)).toThrow(message);
    expect(fn).not.toHaveBeenCalled();

    runWithRequiredContext(context, (parent) => {
      expect(() => parent.getChildContext({ [key]: undefined })).toThrow(message);
      expect(getWorkflowContext()).toBe(parent);
      Reflect.set(context, key, undefined);
      expect(() => getWorkflowContext()).toThrow(message);
    });
  });

  it('拒绝 publish-only 响应 Adapter 作为完整 Scope 注入', async () => {
    const context = await createWorkflowContext();
    const fn = vi.fn();
    expect(() =>
      runWithRequiredContext({ ...context, nodeResponseSink: { publish: vi.fn() } } as any, fn)
    ).toThrow('Workflow node response context is unavailable');
    expect(fn).not.toHaveBeenCalled();
  });

  it('文件数量限额未初始化时保留明确报错', async () => {
    const context = await createWorkflowContext();
    runWithRequiredContext(
      { ...context, fileContext: { limits: { maxBytesPerFile: 1024 } } as any },
      () => expect(() => getWorkflowContext()).toThrow('Workflow file context is unavailable')
    );
  });

  it('异步嵌套使用当前 Context，退出后恢复父级；零额度及共享限额原样保留', async () => {
    const context = await createWorkflowContext();
    context.fileContext = (
      await prepareWorkflowFileContext({
        query: [],
        histories: [],
        scope,
        maxFileAmount: 0,
        maxBytesPerFile: 1024
      })
    ).fileContext;
    const childFileContext = await context.fileContext.derive([]);
    expect(() => getWorkflowContext()).toThrow('Workflow context is unavailable');
    expect(getWorkflowFileContext()).toBeUndefined();
    expect(getWorkflowResourceContext()).toBeUndefined();

    await runWithRequiredContext(context, async (parent) => {
      await Promise.resolve();
      expect(getWorkflowContext()).toBe(context);
      expect(getWorkflowFileContext()).toBe(context.fileContext);
      expect(context.fileContext.limits).toEqual({ maxFileAmount: 0, maxBytesPerFile: 1024 });
      const child = parent.getChildContext({ fileContext: childFileContext });
      await runWithRequiredContext(child, async () => {
        await Promise.resolve();
        expect(getWorkflowContext()).toBe(child);
        expect(getWorkflowFileContext()).toBe(childFileContext);
        expect(childFileContext.limits).toBe(context.fileContext.limits);
      });
      expect(getWorkflowContext()).toBe(parent);
      expect(getWorkflowFileContext()).toBe(context.fileContext);
    });
    expect(() => getWorkflowContext()).toThrow('Workflow context is unavailable');
    expect(getWorkflowFileContext()).toBeUndefined();
  });
});

describe('WorkflowContext.getChildContext', () => {
  it('空覆盖只创建新 Context，继承能力引用，不激活作用域也不自动克隆变量', async () => {
    const context = await createWorkflowContext();
    const variables = createTestVariableContext({ value: 'shared' });
    const sink = createTestNodeResponseContext({ publish: vi.fn(async () => []) });
    const resourceContext = { teamId: 'team', isRoot: false, resourceMap: new Map() };
    const parent = runWithRequiredContext(
      { ...context, variableContext: variables, nodeResponseSink: sink, resourceContext },
      (current) => current
    );

    // 派生仅依赖 Context 对象，本身无需激活 ALS。
    const child = parent.getChildContext();
    expect(child).not.toBe(parent);
    expect(child.checkIsStopping).toBe(parent.checkIsStopping);
    expect(child.mcpClientMemory).toBe(parent.mcpClientMemory);
    expect(child.fileContext).toBe(parent.fileContext);
    expect(child.variableContext).toBe(variables);
    expect(child.memoryContext).toBe(parent.memoryContext);
    expect(child.nodeResponseSink).toBe(sink);
    expect(child.resourceContext).toBe(resourceContext);
    expect(child.runtimeControl).toEqual(parent.runtimeControl);
    expect(child.runtimeControl).not.toBe(parent.runtimeControl);
    expect(() => getWorkflowContext()).toThrow('Workflow context is unavailable');
    await child.variableContext.set('value', 'shared-write');
    expect(parent.variableContext.get('value')).toBe('shared-write');
  });

  it('一次覆盖多个字段，未激活前父作用域不变，可选依赖显式 undefined 清空', async () => {
    const context = await createWorkflowContext();
    const parentVariables = createTestVariableContext({ value: 'parent' });
    const childVariables = parentVariables.clone();
    const childFileContext = await context.fileContext.derive([]);
    const sink = createTestNodeResponseContext({ publish: vi.fn(async () => []) });
    const resourceContext = { teamId: 'team', isRoot: false, resourceMap: new Map() };

    await runWithRequiredContext(
      { ...context, variableContext: parentVariables, nodeResponseSink: sink, resourceContext },
      async (parent) => {
        const child = parent.getChildContext({
          fileContext: childFileContext,
          variableContext: childVariables,
          memoryContext: parent.memoryContext.fork('node:child'),
          nodeResponseSink: createTestNodeResponseContext(),
          resourceContext: undefined
        });
        expect(getWorkflowContext()).toBe(parent);
        await runWithRequiredContext(child, async (current) => {
          expect(current).toBe(child);
          expect(getWorkflowContext()).toBe(child);
          expect(current.fileContext).toBe(childFileContext);
          expect(current.variableContext).toBe(childVariables);
          expect(current.nodeResponseSink.hasOutput).toBe(false);
          expect(current.resourceContext).toBeUndefined();
          await current.variableContext.set('value', 'child');
          current.memoryContext.merge({ child: { value: 42 } });
          expect(parent.memoryContext.toRecord()).toEqual({});
        });
        expect(getWorkflowContext()).toBe(parent);
        parent.memoryContext.merge(child.memoryContext.getDelta());
        expect(parent.memoryContext.toRecord()).toEqual({ child: { value: 42 } });
        expect(parent.fileContext).toBe(context.fileContext);
        expect(parent.variableContext.get('value')).toBe('parent');
        expect(parent.nodeResponseSink).toBe(sink);
        expect(parent.resourceContext).toBe(resourceContext);
      }
    );
  });

  it('多级派生继承当前子能力，callStack 不可变隔离且共享同一请求级 budget（保留零预算）', async () => {
    const context = await createWorkflowContext();
    await runWithContext(context, async (parent) => {
      const variables = createTestVariableContext({ value: 'child' });
      const childFileContext = await parent.fileContext.derive([]);
      parent.runtimeControl.budget.remainingSteps = 0;
      const child = parent.getChildContext({
        variableContext: variables,
        fileContext: childFileContext,
        runtimeControl: {
          callStack: pushWorkflowCallFrame(parent.runtimeControl, { kind: 'tool', appId: 'sub' })
        }
      });
      const sink = createTestNodeResponseContext({ publish: vi.fn(async () => []) });
      const grandchild = child.getChildContext({
        nodeResponseSink: sink,
        runtimeControl: {
          callStack: pushWorkflowCallFrame(child.runtimeControl, { kind: 'container' })
        }
      });
      const sibling = child.getChildContext({
        nodeResponseSink: createTestNodeResponseContext()
      });
      expect(grandchild.variableContext).toBe(variables);
      expect(grandchild.fileContext).toBe(childFileContext);
      expect(grandchild.nodeResponseSink).toBe(sink);
      expect(sibling.variableContext).toBe(variables);
      expect(sibling.nodeResponseSink.hasOutput).toBe(false);
      expect(child.nodeResponseSink).toBe(parent.nodeResponseSink);
      expect(getWorkflowContext()).toBe(parent);
      expect(isInsideToolCall(parent.runtimeControl)).toBe(false);
      expect(isInsideToolCall(child.runtimeControl)).toBe(true);
      expect(isInsideToolCall(grandchild.runtimeControl)).toBe(true);
      expect(getWorkflowDepth(parent.runtimeControl)).toBe(1);
      expect(getWorkflowDepth(child.runtimeControl)).toBe(2);
      expect(getWorkflowDepth(grandchild.runtimeControl)).toBe(3);
      expect(grandchild.runtimeControl.budget).toBe(parent.runtimeControl.budget);
      expect(consumeWorkflowBudgetStep(grandchild.runtimeControl)).toBe(false);

      // 通用预算支持小数成本，余额不足 1 步时拒绝完整步扣减并保留原余额
      parent.runtimeControl.budget.remainingSteps = 1;
      expect(consumeWorkflowBudgetStep(parent.runtimeControl, 0.1)).toBe(true);
      expect(parent.runtimeControl.budget.remainingSteps).toBe(0.9);
      expect(consumeWorkflowBudgetStep(parent.runtimeControl, 1)).toBe(false);
      expect(parent.runtimeControl.budget.remainingSteps).toBe(0.9);
    });
  });

  it('并发分支独立持有变量、调用栈与响应 Scope 并共享请求预算，成功或抛错均恢复父级', async () => {
    const context = await createWorkflowContext();
    const publish = vi.fn(async (inputs: WorkflowNodeResponseInput[]) =>
      inputs.map(({ response }) => response)
    );
    const sink = createWorkflowEntryNodeResponseSink({ output: { publish } });
    const variables = createTestVariableContext({ value: 'parent' });

    await runWithRequiredContext(
      { ...context, variableContext: variables, nodeResponseSink: sink },
      async (parent) => {
        const initialSteps = parent.runtimeControl.budget.remainingSteps;
        const children = ['left', 'right'].map((value, index) =>
          parent.getChildContext({
            variableContext: createTestVariableContext({ value }),
            runtimeControl: {
              callStack: pushWorkflowCallFrame(parent.runtimeControl, { kind: 'container' })
            },
            nodeResponseSink: sink.getChildContext({
              workflowRuntimeSummary: createWorkflowRuntimeSummary(),
              defaultParentId: 'parent-' + index
            })
          })
        );
        const results = await Promise.allSettled(
          children.map((child, index) =>
            runWithRequiredContext(child, async () => {
              const control = getWorkflowContext().runtimeControl;
              consumeWorkflowBudgetStep(control, index + 1);
              await Promise.resolve();
              expect(getWorkflowContext()).toBe(child);
              expect(getWorkflowContext().fileContext).toBe(context.fileContext);
              expect(getWorkflowDepth(control)).toBe(2);
              expect(child.variableContext.get('value')).toBe(index === 0 ? 'left' : 'right');
              await child.nodeResponseSink.publish([
                {
                  response: {
                    id: 'child-' + index,
                    nodeId: 'node-' + index,
                    moduleName: 'Child',
                    moduleType: FlowNodeTypeEnum.textEditor,
                    inputTokens: index + 1
                  }
                }
              ]);
              if (index === 0) {
                await child.variableContext.set('value', 'changed');
                throw new Error('branch failed');
              }
              return child.variableContext.get('value');
            })
          )
        );
        expect(results[0]).toEqual({ status: 'rejected', reason: new Error('branch failed') });
        expect(results[1]).toEqual({ status: 'fulfilled', value: 'right' });
        expect(parent.runtimeControl.budget.remainingSteps).toBe(initialSteps - 3);
        expect(getWorkflowDepth(parent.runtimeControl)).toBe(1);
        expect(
          children.map(
            ({ nodeResponseSink }) => nodeResponseSink.workflowRuntimeSummary.llmInputTokens
          )
        ).toEqual([1, 2]);
        expect(getWorkflowContext()).toBe(parent);
        expect(parent.variableContext.get('value')).toBe('parent');
        expect(parent.nodeResponseSink).toBe(sink);
        expect(sink.workflowRuntimeSummary.llmInputTokens).toBe(0);
        expect(
          publish.mock.calls.flatMap(([inputs]) => inputs.map(({ response }) => response))
        ).toEqual([
          expect.objectContaining({ id: 'child-0', parentId: 'parent-0' }),
          expect.objectContaining({ id: 'child-1', parentId: 'parent-1' })
        ]);
      }
    );
    expect(getWorkflowFileContext()).toBeUndefined();
  });
});

describe('runWithDerivedWorkflowFileContext', () => {
  it('子流程继承同一个请求级停止检查，异步调用观察最新停止状态', async () => {
    let stopping = false;
    const checkIsStopping = () => stopping;
    const fileContext = await createTestWorkflowFileContext();
    await runWithContext(
      { checkIsStopping, mcpClientMemory: {}, fileContext, variableContext: {} as any },
      async () => {
        await runWithDerivedWorkflowFileContext({
          files: [],
          fn: async () => {
            expect(getWorkflowContext().checkIsStopping).toBe(checkIsStopping);
            expect(getWorkflowContext().checkIsStopping()).toBe(false);
            stopping = true;
            await Promise.resolve();
            expect(getWorkflowContext().checkIsStopping()).toBe(true);
          }
        });
        expect(getWorkflowContext().checkIsStopping).toBe(checkIsStopping);
      }
    );
  });

  const prepare = () =>
    prepareWorkflowFileContext({ query: [], histories: [], scope, maxFileAmount: 20 });
  let savedEnv: typeof global.systemInstanceConfig;
  beforeEach(() => {
    savedEnv = global.systemInstanceConfig;
    global.systemInstanceConfig = createDefaultInstanceConfig();
    vi.spyOn(axios, 'head').mockResolvedValue({ headers: { 'content-type': 'image/png' } });
    vi.spyOn(axios, 'get').mockResolvedValue({ headers: {}, data: Readable.from([]) });
  });
  afterEach(() => {
    global.systemInstanceConfig = savedEnv;
    vi.restoreAllMocks();
  });
  it.each(['replace', 'inherit'])('空文件 Context 中资源快照可替换或继承（%s）', async (mode) => {
    const originalResource = { isRoot: true, resourceMap: new Map() };
    const childResource = { isRoot: false, resourceMap: new Map() };
    const { fileContext } = await prepare();
    const parent = {
      checkIsStopping: () => false,
      mcpClientMemory: {},
      resourceContext: originalResource,
      fileContext
    };
    const run = () =>
      runWithDerivedWorkflowFileContext({
        files: [],
        resourceContext: mode === 'inherit' ? undefined : childResource,
        query: [{ text: { content: 'query' } }],
        histories: [createHistory({ text: { content: 'history' } })],
        fn: async ({ query, histories, filterFiles }) => {
          expect(getWorkflowResourceContext()).toBe(
            mode === 'inherit' ? originalResource : childResource
          );
          expect(query[0].text?.content).toBe('query');
          expect(histories[0].value[0]).toEqual({ text: { content: 'history' } });
          expect(filterFiles([{}])).toEqual([]);
        }
      });
    await runWithContext(parent, run);
    expect(parent.resourceContext).toBe(originalResource);
  });

  it('keeps the parent model URL when a child variable restores its private key', async () => {
    const getPreviewUrl = vi.fn().mockResolvedValue('https://files.example.com/parent-signed');
    const { fileContext } = await prepareWorkflowFileContext({
      query: [createFile({ key: privateKey })],
      histories: [],
      scope,
      maxFileAmount: 20,
      getPreviewUrl
    });
    const parentUrl = 'https://files.example.com/parent-signed';
    const sourceVariableState = {
      getFileStoreValueByRuntimeUrl: vi.fn(() => ({
        key: privateKey,
        name: 'report.pdf',
        type: ChatFileTypeEnum.file
      }))
    } as any;

    await runWithContext({ checkIsStopping: () => false, mcpClientMemory: {}, fileContext }, () =>
      runWithDerivedWorkflowFileContext({
        files: [parentUrl],
        fn: async ({ resolveInputFile }) => {
          const childState = await WorkflowVariableState.create({
            timezone: 'Asia/Shanghai',
            runningAppInfo: {
              sourceType: ChatSourceTypeEnum.app,
              sourceId: 'child-app',
              teamId: 'team-1',
              tmbId: 'tmb-1',
              name: 'child'
            },
            uid: scope.uid,
            chatId: scope.chatId,
            variablesConfig: [{ key: 'files', type: VariableInputEnum.file } as any],
            inputVariables: { files: [parentUrl] },
            sourceVariableState,
            resolveInputFile
          });

          expect(childState.get('files')).toEqual([parentUrl]);
        }
      })
    );

    expect(getPreviewUrl).toHaveBeenCalledTimes(1);
  });

  it('only suppresses child variable files explicitly truncated by the workflow limit', async () => {
    const parentUrl = 'https://files.example.com/parent-signed';
    const overflowUrl = 'https://external.example.com/overflow.pdf';
    const { fileContext } = await prepareWorkflowFileContext({
      query: [createFile({ key: privateKey })],
      histories: [],
      scope,
      maxFileAmount: 1,
      getPreviewUrl: vi.fn().mockResolvedValue(parentUrl)
    });

    await runWithContext({ checkIsStopping: () => false, mcpClientMemory: {}, fileContext }, () =>
      runWithDerivedWorkflowFileContext({
        files: [parentUrl, overflowUrl],
        fn: async ({ resolveInputFile }) => {
          await expect(
            resolveInputFile?.({
              url: overflowUrl,
              name: 'overflow.pdf',
              type: ChatFileTypeEnum.file
            })
          ).resolves.toBeUndefined();
          await expect(
            resolveInputFile?.({
              url: 'https://external.example.com/unlisted.pdf',
              name: 'unlisted.pdf',
              type: ChatFileTypeEnum.file
            })
          ).rejects.toThrow('not selected in its file context');
        }
      })
    );
  });

  it('deduplicates child inputs and keeps scoped registration stable when enforcing the file limit', async () => {
    const getPreviewUrl = vi.fn(async (key: string) => `https://files.example.com/${key}`);
    const queryFile = createFile({ key: privateKey });
    const { fileContext, query } = await prepareWorkflowFileContext({
      query: [queryFile],
      histories: [],
      scope,
      maxFileAmount: 2,
      getPreviewUrl
    });

    await runWithContext({ checkIsStopping: () => false, mcpClientMemory: {}, fileContext }, () =>
      runWithDerivedWorkflowFileContext({
        files: [query[0].file!.url, query[0].file!.url],
        fn: async ({ filterFiles }) => {
          const childContext = getWorkflowContext().fileContext;
          const register = childContext.register;
          const acceptedRef = await register({
            file: {
              url: 'https://external.example.com/accepted.pdf',
              name: 'accepted.pdf',
              type: ChatFileTypeEnum.file
            },
            source: 'interactive'
          });
          const overflowRef = await register({
            file: {
              url: 'https://external.example.com/overflow.pdf',
              name: 'overflow.pdf',
              type: ChatFileTypeEnum.file
            },
            source: 'interactive'
          });

          expect(acceptedRef).toBeDefined();
          expect(overflowRef).toBeUndefined();
          expect(getWorkflowContext().fileContext).toBe(childContext);
          expect(childContext.register).toBe(register);
          expect(childContext.resolve('https://external.example.com/accepted.pdf')).toBe(
            acceptedRef
          );
          expect(fileContext.resolve('https://external.example.com/accepted.pdf')).toBe(
            acceptedRef
          );
          expect(childContext.resolve('https://external.example.com/overflow.pdf')).toBeUndefined();
          expect(
            filterFiles([
              'https://external.example.com/accepted.pdf',
              'https://external.example.com/overflow.pdf'
            ])
          ).toEqual(['https://external.example.com/accepted.pdf']);
        }
      })
    );

    expect(getPreviewUrl).toHaveBeenCalledTimes(1);
  });

  it('filters child payload before deriving its file context', async () => {
    const queryFile = createFile({ key: undefined, url: 'https://files.example.com/query.pdf' });
    const explicitFile = 'https://files.example.com/variable.pdf';
    const historyFile = createFile({
      key: undefined,
      url: 'https://files.example.com/history.pdf'
    });
    const { fileContext } = await prepareWorkflowFileContext({
      query: [queryFile],
      histories: [createHistory(historyFile)],
      scope,
      maxFileAmount: 2,
      getPreviewUrl: vi.fn<S3ChatFilePreviewUrlGetter>()
    });

    await runWithContext({ checkIsStopping: () => false, mcpClientMemory: {}, fileContext }, () =>
      runWithDerivedWorkflowFileContext({
        query: [queryFile],
        histories: [createHistory(historyFile)],
        files: [explicitFile],
        fn: async ({ query, histories, filterFiles }) => {
          expect(query).toEqual([{ file: { ...queryFile.file, type: ChatFileTypeEnum.document } }]);
          expect(histories[0].value).toEqual([]);
          expect(filterFiles([explicitFile])).toEqual([explicitFile]);
          expect(getWorkflowFileContext()?.resolve(explicitFile)).toBeDefined();
          expect(
            getWorkflowFileContext()?.resolve('https://files.example.com/history.pdf')
          ).toBeUndefined();
        }
      })
    );
  });

  it.each([undefined, { isRoot: false, resourceMap: new Map() }])(
    '无父运行上下文时拒绝派生，资源快照不能代替文件 Context',
    async (resourceContext) => {
      const fn = vi.fn();
      await expect(
        runWithDerivedWorkflowFileContext({
          resourceContext,
          files: [],
          fn
        })
      ).rejects.toThrow('Workflow context is unavailable');
      expect(fn).not.toHaveBeenCalled();
    }
  );

  it('selects recent history files first while preserving history order', async () => {
    const oldFile = createFile({ url: 'https://files.example.com/old.pdf' });
    const recentFile = createFile({ url: 'https://files.example.com/recent.pdf' });
    const assistantHistory = {
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'answer' } }]
    } as ChatItemMiniType;
    const histories = [createHistory(oldFile), assistantHistory, createHistory(recentFile)];
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories,
      scope,
      maxFileAmount: 1,
      getPreviewUrl: vi.fn<S3ChatFilePreviewUrlGetter>()
    });

    await runWithContext({ checkIsStopping: () => false, mcpClientMemory: {}, fileContext }, () =>
      runWithDerivedWorkflowFileContext({
        histories,
        files: [],
        fn: async ({ histories: childHistories }) => {
          expect(childHistories).toHaveLength(3);
          expect(childHistories[0].value).toEqual([]);
          expect(childHistories[1]).not.toBe(assistantHistory);
          expect(childHistories[1]).toEqual(assistantHistory);
          expect(childHistories[2].value).toEqual([
            { file: { ...recentFile.file, type: ChatFileTypeEnum.document } }
          ]);
          expect(
            getWorkflowFileContext()?.resolve('https://files.example.com/old.pdf')
          ).toBeUndefined();
          expect(
            getWorkflowFileContext()?.resolve('https://files.example.com/recent.pdf')
          ).toBeDefined();
        }
      })
    );
  });

  it('does not expose parent chat or file object references to a child workflow', async () => {
    const query = [createFile({ url: 'https://files.example.com/query.pdf' })];
    const histories = [createHistory(createFile({ url: 'https://files.example.com/history.pdf' }))];
    const files = [
      {
        url: 'https://files.example.com/variable.pdf',
        name: 'variable.pdf',
        type: ChatFileTypeEnum.file
      }
    ];
    const { fileContext } = await prepareWorkflowFileContext({
      query,
      histories,
      scope,
      maxFileAmount: 3,
      getPreviewUrl: vi.fn<S3ChatFilePreviewUrlGetter>()
    });

    await runWithContext({ checkIsStopping: () => false, mcpClientMemory: {}, fileContext }, () =>
      runWithDerivedWorkflowFileContext({
        query,
        histories,
        files,
        fn: async ({ query: childQuery, histories: childHistories, filterFiles }) => {
          const childFiles = filterFiles(files);

          expect(childQuery[0]).not.toBe(query[0]);
          expect(childQuery[0].file).not.toBe(query[0].file);
          expect(childHistories[0]).not.toBe(histories[0]);
          expect(childHistories[0].value[0]).not.toBe(histories[0].value[0]);
          expect(childFiles[0]).not.toBe(files[0]);

          childQuery[0].file!.url = 'https://child.example.com/query.pdf';
          (childHistories[0].value[0] as UserChatItemValueItemType).file!.url =
            'https://child.example.com/history.pdf';
          (childFiles[0] as (typeof files)[number]).url = 'https://child.example.com/variable.pdf';
        }
      })
    );

    expect(query[0].file?.url).toBe('https://files.example.com/query.pdf');
    expect((histories[0].value[0] as UserChatItemValueItemType).file?.url).toBe(
      'https://files.example.com/history.pdf'
    );
    expect(files[0].url).toBe('https://files.example.com/variable.pdf');
  });

  it('拒绝从缺少登记能力的不完整父 Context 派生，不执行子流程', async () => {
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope,
      maxFileAmount: 1,
      getPreviewUrl: vi.fn<S3ChatFilePreviewUrlGetter>()
    });

    const fn = vi.fn();
    await expect(
      runWithContext(
        {
          checkIsStopping: () => false,
          mcpClientMemory: {},
          fileContext: { ...fileContext, register: undefined } as any
        },
        () =>
          runWithDerivedWorkflowFileContext({
            files: [],
            fn
          })
      )
    ).rejects.toThrow('Workflow file registration is unavailable');
    expect(fn).not.toHaveBeenCalled();
  });

  it('identifies and suppresses an unregistered keyed file rejected by a zero limit', async () => {
    const keyedFile = {
      key: 'chat/app/app-1/user-1/chat-1/unregistered.pdf',
      name: 'unregistered.pdf',
      type: ChatFileTypeEnum.file
    };
    const { fileContext } = await prepareWorkflowFileContext({
      query: [],
      histories: [],
      scope,
      maxFileAmount: 0,
      getPreviewUrl: vi.fn<S3ChatFilePreviewUrlGetter>()
    });

    await runWithContext({ checkIsStopping: () => false, mcpClientMemory: {}, fileContext }, () =>
      runWithDerivedWorkflowFileContext({
        files: [keyedFile],
        fn: async ({ resolveInputFile }) => {
          await expect(resolveInputFile?.(keyedFile)).resolves.toBeUndefined();
        }
      })
    );
  });

  it('normalizes child query and history using its registered classifications', async () => {
    const { fileContext } = await prepare();
    const file = createFile({ url: 'https://files.example.com/child-opaque', name: 'photo' });
    await runWithContext({ checkIsStopping: () => false, fileContext, mcpClientMemory: {} }, () =>
      runWithDerivedWorkflowFileContext({
        query: [file],
        histories: [createHistory(file)],
        files: [],
        fn: async ({ query, histories }) => {
          expect(query[0].file?.type).toBe(ChatFileTypeEnum.image);
          expect(histories[0].value[0]).toMatchObject({ file: { type: ChatFileTypeEnum.image } });
        }
      })
    );
    expect(vi.mocked(axios.head)).toHaveBeenCalledTimes(1);
    expect(fileContext.resolve(file.file!.url)).toBeUndefined();
  });
});
