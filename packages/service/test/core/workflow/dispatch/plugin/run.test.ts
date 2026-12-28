import {
  createTestWorkflowDispatch,
  captureTestWorkflowContext,
  getCapturedTestWorkflowContext,
  runWithTestWorkflowContext as runWithContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import {
  createNodeSummary,
  summarizeRuntimeNodeResponses
} from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { ChatFileTypeEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { prepareWorkflowFileContext } from '@fastgpt/service/core/workflow/dispatch/context/file';
import { getWorkflowFileContext } from '@fastgpt/service/core/workflow/dispatch/context';

const runWorkflowMock = vi.fn();
const getSystemToolWorkflowRuntimeMock = vi.fn();
const computedAppToolUsageMock = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  runWorkflow: (args: any) => runWorkflowMock(captureTestWorkflowContext(args))
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: () => ({
      getSystemToolWorkflowRuntime: getSystemToolWorkflowRuntimeMock
    })
  }
}));

vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getUserChatInfo: vi.fn().mockResolvedValue({ externalProvider: undefined })
}));

vi.mock('@fastgpt/service/core/app/tool/runtime/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/app/tool/runtime/utils')>()),
  computedAppToolUsage: computedAppToolUsageMock
}));

vi.mock('@fastgpt/service/core/app/tool/workflowTool/utils', () => ({
  serverGetWorkflowToolRunUserQuery: vi.fn().mockReturnValue({ value: [{ text: { content: '' } }] })
}));

import { dispatchRunPlugin as dispatchRunPluginWithoutContext } from '@fastgpt/service/core/workflow/dispatch/plugin/run';

const dispatchRunPlugin = createTestWorkflowDispatch(dispatchRunPluginWithoutContext);
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';

const createVariableState = () =>
  WorkflowVariableState.create({
    timezone: 'Asia/Shanghai',
    runningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app',
      name: 'app',
      teamId: 'team',
      tmbId: 'member'
    },
    uid: 'user',
    chatId: 'chat',
    responseChatItemId: 'response',
    histories: [],
    variablesConfig: []
  });

describe('dispatchRunPlugin', () => {
  beforeEach(() => {
    runWorkflowMock.mockReset();
    getSystemToolWorkflowRuntimeMock.mockReset();
    computedAppToolUsageMock.mockReset().mockResolvedValue(1);
  });

  it('returns its own resource-load exception in rawError', async () => {
    const error = new Error('Plugin resource unavailable');
    getSystemToolWorkflowRuntimeMock.mockRejectedValueOnce(error);

    const result = await dispatchRunPlugin({
      node: { pluginId: 'commercial-system-workflow' },
      query: [],
      params: {}
    } as any);

    expect(result.rawError).toBe(error);
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe(error.message);
    expect(runWorkflowMock).not.toHaveBeenCalled();
  });

  it.each([
    { stream: true, forbidStream: false, expectedStream: true },
    { stream: true, forbidStream: true, expectedStream: false },
    { stream: false, forbidStream: false, expectedStream: false }
  ])(
    'honors parent stream=$stream and child forbidStream=$forbidStream',
    async ({ stream, forbidStream, expectedStream }) => {
      const workflowStreamResponse = vi.fn();
      const nodeSummary = createNodeSummary();
      const event = workflowSseEvent.answerDelta('child chunk');
      getSystemToolWorkflowRuntimeMock.mockResolvedValue({
        id: 'commercial-system-workflow',
        name: 'Stream test',
        avatar: '',
        nodes: [],
        edges: [],
        chatConfig: { variables: [] },
        currentCost: 0
      });
      runWorkflowMock.mockImplementation(async (props) => {
        if (props.stream) getCapturedTestWorkflowContext(props).workflowStreamResponse?.(event);
        return {
          flowUsages: [],
          assistantResponses: [{ text: { content: 'child chunk' } }],
          runTimes: 1,
          workflowRuntimeSummary: {
            ...summarizeRuntimeNodeResponses(undefined, []),
            llmInputTokens: 23,
            llmOutputTokens: 8
          }
        };
      });
      const result = await dispatchRunPlugin({
        node: {
          nodeId: 'toolNode',
          name: 'Tool',
          avatar: '',
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          pluginId: 'commercial-system-workflow',
          inputs: [],
          outputs: []
        },
        runningAppInfo: { id: 'app', name: 'app', teamId: 'team', tmbId: 'member' },
        query: [],
        params: { [NodeInputKeyEnum.forbidStream]: forbidStream },
        histories: [],
        timezone: 'Asia/Shanghai',
        uid: 'user',
        chatId: 'chat',
        responseChatItemId: 'response',
        variableContext: await createVariableState(),
        usagePush: vi.fn(),
        runtimeNodes: [],
        runtimeNodesMap: new Map(),
        runtimeEdges: [],
        nodeSummary,
        stream,
        workflowStreamResponse: stream ? workflowStreamResponse : undefined
      } as any);
      expect(nodeSummary).toMatchObject({
        llmInputTokens: 23,
        llmOutputTokens: 8
      });
      expect(result.responseData).not.toHaveProperty('inputTokens');
      expect(runWorkflowMock).toHaveBeenCalledWith(
        expect.objectContaining({
          stream: expectedStream
        })
      );
      if (expectedStream) expect(workflowStreamResponse).toHaveBeenCalledWith(event);
      else expect(workflowStreamResponse).not.toHaveBeenCalled();
      expect(
        getCapturedTestWorkflowContext(runWorkflowMock.mock.calls[0][0]).workflowStreamResponse
      ).toBe(expectedStream ? workflowStreamResponse : undefined);
    }
  );

  it.each(['child failed', undefined])(
    'propagates child execution failure and marks billing as failed with errorText=%s',
    async (errorText) => {
      getSystemToolWorkflowRuntimeMock.mockResolvedValue({
        id: 'commercial-system-workflow',
        name: 'System Workflow',
        avatar: '',
        nodes: [],
        edges: [],
        chatConfig: { variables: [] },
        currentCost: 10,
        hasTokenFee: true
      });
      const runtimeSummary = summarizeRuntimeNodeResponses(undefined, [
        {
          id: 'failedResponse',
          nodeId: 'failedNode',
          moduleName: 'Failed node',
          moduleType: FlowNodeTypeEnum.chatNode,
          errorText: 'child failed'
        }
      ]);
      runtimeSummary.errorText = errorText;
      runWorkflowMock.mockResolvedValue({
        flowUsages: [{ moduleName: 'Failed child usage', totalPoints: 3 }],
        workflowRuntimeSummary: runtimeSummary
      });

      const result = await dispatchRunPlugin({
        node: {
          nodeId: 'toolNode',
          name: 'Tool',
          avatar: '',
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          pluginId: 'commercial-system-workflow',
          inputs: [],
          outputs: []
        },
        runningAppInfo: {
          id: 'app',
          name: 'app',
          teamId: 'team',
          tmbId: 'member'
        },
        query: [],
        params: {},
        histories: [],
        timezone: 'Asia/Shanghai',
        uid: 'user',
        chatId: 'chat',
        responseChatItemId: 'response',
        variableContext: await createVariableState(),
        usagePush: vi.fn(),
        runtimeNodes: [],
        runtimeNodesMap: new Map(),
        runtimeEdges: [],
        nodeSummary: createNodeSummary()
      } as any);

      expect(computedAppToolUsageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          error: true
        })
      );
      const expectedError = errorText ?? 'Run workflow tool failed';
      expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe(expectedError);
      expect(result[DispatchNodeResponseKeyEnum.nodeResponse]?.errorText).toBe(expectedError);
      expect(result[DispatchNodeResponseKeyEnum.toolResponse]).toEqual({ error: expectedError });
      expect(Object.hasOwn(result, 'rawError')).toBe(false);
    }
  );

  it('keeps business failure output separate from the original exception', async () => {
    getSystemToolWorkflowRuntimeMock.mockResolvedValue({
      id: 'commercial-system-workflow',
      name: 'System Workflow',
      avatar: 'system-avatar',
      nodes: [],
      edges: [],
      chatConfig: { variables: [] },
      currentCost: 10,
      hasTokenFee: true
    });
    runWorkflowMock.mockResolvedValue({
      flowUsages: [{ moduleName: 'Child usage', totalPoints: 3 }],
      workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, [
        {
          id: 'pluginOutputResponse',
          nodeId: 'pluginOutput',
          moduleName: 'Output',
          moduleType: FlowNodeTypeEnum.pluginOutput,
          pluginOutput: { error: 'upstream unavailable' }
        }
      ])
    });

    const result = await dispatchRunPlugin({
      node: {
        nodeId: 'toolNode',
        name: 'Tool',
        avatar: '',
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        pluginId: 'commercial-system-workflow',
        inputs: [],
        outputs: []
      },
      runningAppInfo: {
        id: 'app',
        name: 'app',
        teamId: 'team',
        tmbId: 'member'
      },
      query: [],
      params: {},
      histories: [],
      timezone: 'Asia/Shanghai',
      uid: 'user',
      chatId: 'chat',
      responseChatItemId: 'response',
      variableContext: await createVariableState(),
      usagePush: vi.fn(),
      runtimeNodes: [],
      runtimeNodesMap: new Map(),
      runtimeEdges: [],
      nodeSummary: createNodeSummary()
    } as any);

    expect(computedAppToolUsageMock).toHaveBeenCalledWith(expect.objectContaining({ error: true }));
    expect(Object.hasOwn(result, 'rawError')).toBe(false);
    expect(result.error).toMatchObject({
      [NodeOutputKeyEnum.errorText]: 'upstream unavailable'
    });
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
      errorText: 'upstream unavailable'
    });
    expect(result[DispatchNodeResponseKeyEnum.toolResponse]).toMatchObject({
      error: 'upstream unavailable'
    });
  });

  it('系统级 workflow tool 在 Context 中收紧 child 响应策略，不通过 props 传递 sink', async () => {
    getSystemToolWorkflowRuntimeMock.mockResolvedValue({
      id: 'commercial-system-workflow',
      name: 'System Workflow',
      avatar: 'system-avatar',
      nodes: [
        {
          nodeId: 'pluginInput',
          name: 'Input',
          avatar: '',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          showStatus: false,
          isEntry: true,
          inputs: [
            {
              key: 'code',
              renderTypeList: ['password']
            },
            {
              key: 'query',
              defaultValue: 'default query',
              renderTypeList: ['input']
            },
            {
              key: 'internal',
              defaultValue: 'internal default',
              renderTypeList: ['hidden']
            }
          ],
          outputs: []
        },
        {
          nodeId: 'pluginOutput',
          name: 'Output',
          avatar: '',
          flowNodeType: FlowNodeTypeEnum.pluginOutput,
          showStatus: false,
          isEntry: false,
          inputs: [{ key: 'result', isToolOutput: true }],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: {
        variables: [
          {
            key: 'counter',
            label: 'counter',
            type: VariableInputEnum.numberInput,
            valueType: WorkflowIOValueTypeEnum.number,
            defaultValue: 0,
            description: ''
          }
        ]
      },
      currentCost: 0,
      associatedPluginId: 'associated-app'
    });
    runWorkflowMock.mockResolvedValue({
      flowUsages: [],
      debugResponse: {},
      workflowInteractiveResponse: undefined,
      [DispatchNodeResponseKeyEnum.assistantResponses]: [],
      [DispatchNodeResponseKeyEnum.runTimes]: 1,
      [DispatchNodeResponseKeyEnum.toolResponse]: {},
      [DispatchNodeResponseKeyEnum.newVariables]: {},
      workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, [
        {
          id: 'pluginOutputResponse',
          nodeId: 'pluginOutput',
          moduleName: 'Output',
          moduleType: FlowNodeTypeEnum.pluginOutput,
          pluginOutput: { result: 'ok' }
        }
      ])
    });
    const nodeResponseSink = { publish: vi.fn() } as any;
    const nodeSummary = createNodeSummary();

    const result = await dispatchRunPlugin({
      node: {
        nodeId: 'toolNode',
        name: 'Tool',
        avatar: '',
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        pluginId: 'commercial-system-workflow',
        inputs: [],
        outputs: []
      },
      runningAppInfo: {
        id: 'app',
        name: 'app',
        teamId: 'team',
        tmbId: 'member'
      },
      query: [{ text: { content: '' } }],
      params: { code: '123456', internal: 'external value' },
      histories: [],
      timezone: 'Asia/Shanghai',
      uid: 'user',
      chatId: 'chat',
      responseChatItemId: 'response',
      variableContext: await createVariableState(),
      nodeResponseSink,
      usagePush: vi.fn(),
      runtimeNodes: [],
      runtimeNodesMap: new Map(),
      runtimeEdges: [],
      nodeSummary
    } as any);

    expect(runWorkflowMock).toHaveBeenCalledTimes(1);
    const childWorkflowProps = runWorkflowMock.mock.calls[0][0];
    expect(childWorkflowProps).not.toHaveProperty('nodeResponseSink');
    expect(getCapturedTestWorkflowContext(childWorkflowProps).nodeResponseSink).toEqual(
      expect.objectContaining({ publish: expect.any(Function) })
    );
    expect(getCapturedTestWorkflowContext(childWorkflowProps).nodeResponseSink).not.toBe(
      nodeResponseSink
    );
    expect(childWorkflowProps.runtimeNodes[0].inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'code', value: '123456' }),
        expect.objectContaining({ key: 'internal', value: 'internal default' })
      ])
    );
    expect(childWorkflowProps.chatConfig.variables).toHaveLength(1);
    expect(getCapturedTestWorkflowContext(childWorkflowProps).variableContext.get('counter')).toBe(
      0
    );
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
      moduleLogo: 'system-avatar',
      toolInput: { code: '1***6' },
      childResponseCount: 1
    });
    expect(nodeSummary).toMatchObject({ llmInputTokens: 0, llmOutputTokens: 0 });
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBeUndefined();
  });

  it('Workflow Tool child context only inherits selected files from the parent context', async () => {
    const selectedKey = 'chat/app/app-1/user-1/chat-1/selected.pdf';
    const defaultKey = 'chat/app/app-1/user-1/chat-1/default.pdf';
    const unselectedKey = 'chat/app/app-1/user-1/chat-1/unselected.pdf';
    const selectedUrl = 'https://files.example.com/selected';
    const defaultUrl = 'https://files.example.com/default';
    const unselectedUrl = 'https://files.example.com/unselected';
    const previewUrls = new Map([
      [selectedKey, selectedUrl],
      [defaultKey, defaultUrl],
      [unselectedKey, unselectedUrl]
    ]);
    const getPreviewUrl = vi.fn(async (key: string) => previewUrls.get(key)!);
    const selectedFile = {
      file: {
        key: selectedKey,
        name: 'selected.pdf',
        type: ChatFileTypeEnum.file,
        url: ''
      }
    };
    const unselectedFile = {
      file: {
        key: unselectedKey,
        name: 'unselected.pdf',
        type: ChatFileTypeEnum.file,
        url: ''
      }
    };
    const defaultFile = {
      file: {
        key: defaultKey,
        name: 'default.pdf',
        type: ChatFileTypeEnum.file,
        url: ''
      }
    };
    const { fileContext } = await prepareWorkflowFileContext({
      query: [selectedFile, defaultFile, unselectedFile],
      histories: [],
      scope: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        uid: 'user-1',
        chatId: 'chat-1'
      },
      maxFileAmount: 20,
      getPreviewUrl
    });

    getSystemToolWorkflowRuntimeMock.mockResolvedValue({
      id: 'workflow-tool',
      name: 'Workflow Tool',
      avatar: '',
      nodes: [
        {
          nodeId: 'pluginInput',
          name: 'Input',
          avatar: '',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          showStatus: false,
          isEntry: true,
          inputs: [
            {
              key: 'upload',
              value: [],
              renderTypeList: [FlowNodeInputTypeEnum.fileSelect]
            }
          ],
          outputs: []
        },
        {
          nodeId: 'pluginOutput',
          name: 'Output',
          avatar: '',
          flowNodeType: FlowNodeTypeEnum.pluginOutput,
          showStatus: false,
          isEntry: false,
          inputs: [{ key: 'result', isToolOutput: true }],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: {
        variables: [
          {
            key: 'defaultFiles',
            label: 'defaultFiles',
            type: VariableInputEnum.file,
            valueType: WorkflowIOValueTypeEnum.arrayString,
            defaultValue: [
              {
                key: defaultKey,
                name: 'default.pdf',
                type: ChatFileTypeEnum.file
              }
            ],
            description: ''
          }
        ]
      },
      currentCost: 0
    });
    runWorkflowMock.mockImplementationOnce(async () => {
      const childContext = getWorkflowFileContext();
      expect(childContext?.resolve(selectedUrl)?.source).toEqual({
        type: 'chatObject',
        objectKey: selectedKey
      });
      expect(childContext?.resolve(defaultUrl)?.source).toEqual({
        type: 'chatObject',
        objectKey: defaultKey
      });
      expect(childContext?.resolve(unselectedUrl)).toBeUndefined();
      expect(
        getCapturedTestWorkflowContext(runWorkflowMock.mock.calls[0]?.[0]).variableContext.get(
          'defaultFiles'
        )
      ).toEqual([defaultUrl]);

      return {
        flowUsages: [],
        assistantResponses: [],
        runTimes: 1,
        system_memories: undefined,
        workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, [
          {
            id: 'pluginOutputResponse',
            nodeId: 'pluginOutput',
            moduleName: 'Output',
            moduleType: FlowNodeTypeEnum.pluginOutput,
            pluginOutput: { result: 'ok' }
          }
        ])
      };
    });

    const variableState = await createVariableState();

    await runWithContext({ checkIsStopping: () => false, mcpClientMemory: {}, fileContext }, () =>
      dispatchRunPlugin({
        node: {
          nodeId: 'toolNode',
          name: 'Tool',
          avatar: '',
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          pluginId: 'workflow-tool',
          inputs: [],
          outputs: []
        },
        runningAppInfo: {
          id: 'app-1',
          name: 'app',
          teamId: 'team',
          tmbId: 'member'
        },
        query: [],
        params: { upload: [selectedUrl] },
        histories: [],
        timezone: 'Asia/Shanghai',
        uid: 'user-1',
        chatId: 'chat-1',
        responseChatItemId: 'response',
        variableContext: variableState,
        usagePush: vi.fn(),
        runtimeNodes: [],
        runtimeNodesMap: new Map(),
        runtimeEdges: []
      } as any)
    );

    expect(getPreviewUrl).toHaveBeenCalledTimes(3);

    // 插件跨应用环路拦截：祖先调用栈已含目标插件 appId 时直接返回错误且不执行子流程
    runWorkflowMock.mockClear();
    getSystemToolWorkflowRuntimeMock.mockResolvedValueOnce({
      id: 'commercial-workflow-tool',
      name: 'Workflow Tool',
      avatar: '',
      nodes: [],
      edges: [],
      chatConfig: {},
      currentCost: 0
    });
    const cycleRes = await dispatchRunPlugin({
      node: {
        nodeId: 'toolNode',
        name: 'Tool',
        avatar: '',
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        pluginId: 'commercial-workflow-tool',
        inputs: [],
        outputs: []
      },
      runningAppInfo: { id: 'app-1', name: 'app', teamId: 'team', tmbId: 'member' },
      query: [],
      params: {},
      histories: [],
      timezone: 'Asia/Shanghai',
      uid: 'user-1',
      chatId: 'chat-1',
      responseChatItemId: 'response',
      variableContext: variableState,
      usagePush: vi.fn(),
      runtimeNodes: [],
      runtimeNodesMap: new Map(),
      runtimeEdges: [],
      runtimeControl: { callStack: [{ kind: 'root', appId: 'commercial-workflow-tool' }] }
    } as any);
    expect(cycleRes.error?.[NodeOutputKeyEnum.errorText]).toContain(
      'Recursive workflow invocation'
    );
    expect(runWorkflowMock).not.toHaveBeenCalled();
  });

  it('omits empty toolInput in nodeResponse while preserving empty pluginOutput object', async () => {
    getSystemToolWorkflowRuntimeMock.mockResolvedValueOnce({
      id: 'commercial-workflow-tool',
      name: 'Workflow Tool',
      avatar: 'plugin.svg',
      nodes: [],
      edges: [],
      chatConfig: { variables: [] },
      currentCost: 0
    });
    runWorkflowMock.mockResolvedValueOnce({
      flowUsages: [],
      assistantResponses: [],
      runTimes: 1,
      workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, [
        {
          id: 'pluginOutputResponse',
          nodeId: 'pluginOutputNode',
          moduleName: 'Plugin Output',
          moduleType: FlowNodeTypeEnum.pluginOutput,
          pluginOutput: {}
        }
      ])
    });

    const result = await dispatchRunPlugin({
      node: {
        nodeId: 'toolNode',
        name: 'Tool',
        avatar: '',
        flowNodeType: FlowNodeTypeEnum.pluginModule,
        pluginId: 'commercial-workflow-tool',
        inputs: [],
        outputs: []
      },
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        name: 'app',
        teamId: 'team',
        tmbId: 'member'
      },
      runningUserInfo: {
        username: 'user-1',
        teamName: 'team',
        memberName: 'member',
        contact: '',
        teamId: 'team',
        tmbId: 'member'
      },
      externalProvider: {},
      stream: false,
      query: [],
      params: {},
      histories: [],
      timezone: 'Asia/Shanghai',
      uid: 'user-1',
      chatId: 'chat-1',
      responseChatItemId: 'response',
      variableContext: await createVariableState(),
      usagePush: vi.fn(),
      runtimeNodes: [],
      runtimeNodesMap: new Map(),
      runtimeEdges: [],
      nodeSummary: createNodeSummary()
    });

    const nodeResponse = result[DispatchNodeResponseKeyEnum.nodeResponse];
    expect(nodeResponse).toBeDefined();
    expect('toolInput' in (nodeResponse ?? {})).toBe(false);
    expect(nodeResponse?.pluginOutput).toEqual({});
  });

  it.each([
    { label: 'omitted', params: {}, expectedQuery: 'default query' },
    { label: 'explicit null', params: { query: null }, expectedQuery: 'default query' },
    { label: 'explicit undefined', params: { query: undefined }, expectedQuery: 'default query' },
    { label: 'explicit empty string', params: { query: '' }, expectedQuery: '' },
    { label: 'explicit value', params: { query: 'custom query' }, expectedQuery: 'custom query' }
  ])(
    'preserves baseline defaultValue fallback semantics for non-password plugin input ($label)',
    async ({ params, expectedQuery }) => {
      getSystemToolWorkflowRuntimeMock.mockResolvedValueOnce({
        id: 'commercial-workflow-tool',
        name: 'Workflow Tool',
        avatar: '',
        nodes: [
          {
            nodeId: 'pluginInput',
            name: 'Input',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.pluginInput,
            showStatus: false,
            isEntry: true,
            inputs: [
              {
                key: 'query',
                defaultValue: 'default query',
                renderTypeList: ['input']
              }
            ],
            outputs: []
          },
          {
            nodeId: 'pluginOutput',
            name: 'Output',
            avatar: '',
            flowNodeType: FlowNodeTypeEnum.pluginOutput,
            showStatus: false,
            isEntry: false,
            inputs: [],
            outputs: []
          }
        ],
        edges: [],
        chatConfig: { variables: [] },
        currentCost: 0
      });
      runWorkflowMock.mockResolvedValueOnce({
        flowUsages: [],
        assistantResponses: [],
        runTimes: 1,
        workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, [])
      });

      await dispatchRunPlugin({
        node: {
          nodeId: 'toolNode',
          name: 'Tool',
          avatar: '',
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          pluginId: 'commercial-workflow-tool',
          inputs: [],
          outputs: []
        },
        runningAppInfo: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'app-1',
          name: 'app',
          teamId: 'team',
          tmbId: 'member'
        },
        runningUserInfo: {
          username: 'user-1',
          teamName: 'team',
          memberName: 'member',
          contact: '',
          teamId: 'team',
          tmbId: 'member'
        },
        externalProvider: {},
        stream: false,
        query: [],
        params,
        histories: [],
        timezone: 'Asia/Shanghai',
        uid: 'user-1',
        chatId: 'chat-1',
        responseChatItemId: 'response',
        variableContext: await createVariableState(),
        usagePush: vi.fn(),
        runtimeNodes: [],
        runtimeNodesMap: new Map(),
        runtimeEdges: [],
        nodeSummary: createNodeSummary()
      });

      const childInputs = runWorkflowMock.mock.calls.at(-1)?.[0]?.runtimeNodes?.[0]?.inputs;
      expect(childInputs).toEqual([
        expect.objectContaining({ key: 'query', value: expectedQuery })
      ]);
    }
  );
});
