import { chargeLabels, UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  createTestWorkflowDispatch,
  captureTestWorkflowContext,
  createTestWorkflowFileContext,
  getCapturedTestWorkflowContext,
  runWithTestWorkflowContext as runWithContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import { summarizeRuntimeNodeResponses } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { prepareWorkflowFileContext } from '@fastgpt/service/core/workflow/dispatch/context/file';
import {
  getWorkflowFileContext,
  hasAppCycle,
  isInsideToolCall
} from '@fastgpt/service/core/workflow/dispatch/context';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';

const mocks = vi.hoisted(() => ({
  runWorkflow: vi.fn(),
  authAppByTmbId: vi.fn(),
  getAppVersionById: vi.fn(),
  serverGetWorkflowToolRunUserQuery: vi.fn(),
  getSystemToolWorkflowRuntime: vi.fn()
}));

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  runWorkflow: (args: any) => mocks.runWorkflow(captureTestWorkflowContext(args))
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: mocks.authAppByTmbId
}));

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppVersionById: mocks.getAppVersionById,
  getAppPublishedWorkflowMap: vi.fn(async () => new Map())
}));

vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getUserChatInfo: vi.fn().mockResolvedValue({ externalProvider: undefined })
}));

vi.mock('@fastgpt/service/core/app/tool/workflowTool/utils', () => ({
  serverGetWorkflowToolRunUserQuery: (args: any) => mocks.serverGetWorkflowToolRunUserQuery(args)
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: () => ({
      getSystemToolWorkflowRuntime: mocks.getSystemToolWorkflowRuntime
    })
  }
}));

import {
  dispatchPlugin as dispatchPluginWithoutContext,
  dispatchSubAgentTool as dispatchSubAgentToolWithoutContext
} from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/app';

const dispatchApp = createTestWorkflowDispatch(dispatchSubAgentToolWithoutContext);
const dispatchPlugin = createTestWorkflowDispatch(dispatchPluginWithoutContext);

const createVariableState = () =>
  WorkflowVariableState.create({
    timezone: 'Asia/Shanghai',
    runningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'parent-app',
      teamId: 'team',
      tmbId: 'member',
      name: 'parent'
    },
    uid: 'user',
    chatId: 'chat',
    responseChatItemId: 'response',
    histories: [],
    variablesConfig: []
  });

describe('agent sub app dispatchPlugin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.serverGetWorkflowToolRunUserQuery.mockReturnValue({ value: [] });
    mocks.runWorkflow.mockResolvedValue({
      flowUsages: [],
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
  });

  const dispatchSystemWorkflow = async () =>
    dispatchPlugin({
      app: {
        id: 'associated-app',
        name: 'System Workflow',
        systemToolId: 'commercial-system-workflow'
      },
      runningAppInfo: {
        sourceType: 'app',
        sourceId: 'parent-app',
        teamId: 'team',
        tmbId: 'member',
        name: 'parent'
      },
      runningUserInfo: {
        teamId: 'team',
        tmbId: 'member'
      },
      customAppVariables: {},
      userChatInput: '',
      timezone: 'Asia/Shanghai',
      uid: 'user',
      chatId: 'chat',
      responseChatItemId: 'response',
      histories: [],
      variableContext: await createVariableState(),

      maxRunTimes: 20,
      workflowDispatchDeep: 0,
      stream: true
    } as any);

  it('keeps Agent V2 child workflow execution non-streaming', async () => {
    mocks.getSystemToolWorkflowRuntime.mockResolvedValue({
      id: 'commercial-system-workflow',
      name: 'System Workflow',
      avatar: '',
      nodes: [],
      edges: [],
      chatConfig: { variables: [] },
      currentCost: 0
    });
    await dispatchSystemWorkflow();
    const childProps = mocks.runWorkflow.mock.calls[0][0];
    const childControl = getCapturedTestWorkflowContext(childProps).runtimeControl;
    expect(childControl.mode).toBe('test');
    expect(childControl.budget.remainingSteps).toBe(20);
    expect(isInsideToolCall(childControl)).toBe(true);
    expect(hasAppCycle(childControl, 'commercial-system-workflow')).toBe(true);
    for (const key of ['mode', 'maxRunTimes', 'workflowDispatchDeep', 'isToolCall']) {
      expect(childProps).not.toHaveProperty(key);
    }
    expect(mocks.runWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: false
      })
    );
    expect(childProps).not.toHaveProperty('workflowStreamResponse');
    expect(getCapturedTestWorkflowContext(childProps).workflowStreamResponse).toBeUndefined();
  });

  it('does not expose system workflow LLM tokens to the parent agent summary', async () => {
    mocks.getSystemToolWorkflowRuntime.mockResolvedValue({
      id: 'commercial-system-workflow',
      name: 'System Workflow',
      avatar: '',
      nodes: [],
      edges: [],
      chatConfig: { variables: [] },
      currentCost: 0
    });
    mocks.runWorkflow.mockResolvedValue({
      flowUsages: [],
      workflowRuntimeSummary: {
        ...summarizeRuntimeNodeResponses(undefined, []),
        llmInputTokens: 20,
        llmOutputTokens: 5
      }
    });

    const result = await dispatchSystemWorkflow();

    expect(result.nodeSummary).toBeUndefined();
  });

  it('initializes workflow tool variables from child chatConfig', async () => {
    mocks.authAppByTmbId.mockResolvedValue({
      app: {
        _id: 'child-app',
        name: 'Child Workflow Tool',
        teamId: 'child-team',
        tmbId: 'child-member'
      }
    });
    mocks.getAppVersionById.mockResolvedValue({
      resources: [],
      nodes: [
        {
          nodeId: 'pluginInput',
          name: 'Input',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: [
            {
              key: 'query',
              defaultValue: 'default query',
              renderTypeList: []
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
          flowNodeType: FlowNodeTypeEnum.pluginOutput,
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
      }
    });

    await dispatchPlugin({
      app: {
        id: 'child-app',
        name: 'Child Workflow Tool',
        version: 'plugin-fixed-version'
      },
      runningAppInfo: {
        sourceType: 'app',
        sourceId: 'parent-app',
        teamId: 'team',
        tmbId: 'member',
        name: 'parent'
      },
      runningUserInfo: {
        teamId: 'team',
        tmbId: 'member'
      },
      customAppVariables: {
        query: 'hello',
        internal: 'external value'
      },
      userChatInput: '',
      timezone: 'Asia/Shanghai',
      uid: 'user',
      chatId: 'chat',
      responseChatItemId: 'response',
      histories: [],
      variableContext: await createVariableState(),

      maxRunTimes: 20,
      workflowDispatchDeep: 0
    } as any);

    expect(mocks.runWorkflow).toHaveBeenCalledTimes(1);
    expect(mocks.getAppVersionById).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: 'child-app',
        versionId: 'plugin-fixed-version'
      })
    );
    expect(
      getCapturedTestWorkflowContext(mocks.runWorkflow.mock.calls[0][0]).variableContext.get(
        'counter'
      )
    ).toBe(0);
    expect(mocks.serverGetWorkflowToolRunUserQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        variables: expect.objectContaining({
          counter: 0,
          query: 'hello'
        }),
        pluginInputs: [expect.objectContaining({ key: 'query' })]
      })
    );
    expect(mocks.serverGetWorkflowToolRunUserQuery.mock.calls[0][0].pluginInputs).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ key: 'internal' })])
    );
    expect(mocks.runWorkflow.mock.calls[0][0].runtimeNodes[0].inputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'internal', value: 'internal default' })
      ])
    );
  });

  it.each([
    {
      hasTokenFee: true,
      expectedPoints: 13,
      title: 'call cost and child usage'
    },
    {
      hasTokenFee: false,
      expectedPoints: 10,
      title: 'call cost only'
    }
  ])('charges system workflow $title', async ({ hasTokenFee, expectedPoints }) => {
    mocks.authAppByTmbId.mockRejectedValue(new Error('unAuthApp'));
    mocks.getSystemToolWorkflowRuntime.mockResolvedValue({
      id: 'commercial-system-workflow',
      name: 'System Workflow',
      nodes: [],
      edges: [],
      currentCost: 10,
      systemKeyCost: 100,
      hasTokenFee,
      chatConfig: {
        variables: []
      }
    });
    mocks.runWorkflow.mockResolvedValueOnce({
      flowUsages: [
        {
          moduleName: 'Child token/tool usage',
          totalPoints: 3,
          inputTokens: 27,
          modelId: 'model',
          itemType: UsageItemTypeEnum.chat
        }
      ],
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

    const result = await dispatchSystemWorkflow();

    expect(mocks.getSystemToolWorkflowRuntime).toHaveBeenCalledWith({
      pluginId: 'commercial-system-workflow',
      version: undefined
    });
    expect(mocks.authAppByTmbId).not.toHaveBeenCalled();
    expect(mocks.getAppVersionById).not.toHaveBeenCalled();
    expect(mocks.runWorkflow).toHaveBeenCalledTimes(1);
    expect(result.errorMessage).toBeUndefined();
    expect(result.usages).toEqual([
      {
        itemType: UsageItemTypeEnum.toolCall,
        toolId: 'commercial-system-workflow',
        moduleName: 'System Workflow',
        totalPoints: expectedPoints,
        inputTokens: 27,
        modelId: 'model',
        summaryId: expect.any(String)
      }
    ]);
    expect(result.nodeResponse?.totalPoints).toBe(10);
    expect(result.nodeSummary?.totalPoints).toBe(hasTokenFee ? 3 : undefined);
  });

  it('keeps the outer callback target when an unnamed nested tool waives token fees', async () => {
    const outer = {
      itemType: UsageItemTypeEnum.appCall as const,
      appId: createEntityId(),
      summaryId: createEntityId(),
      moduleName: 'Outer'
    };
    mocks.getSystemToolWorkflowRuntime.mockResolvedValue({
      id: 'commercial-system-workflow',
      name: '',
      nodes: [],
      edges: [],
      currentCost: 10,
      hasTokenFee: false
    });
    const result = await runWithContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: await createTestWorkflowFileContext(),
        parentCharge: outer
      },
      dispatchSystemWorkflow
    );
    const { parentCharge } = getCapturedTestWorkflowContext(mocks.runWorkflow.mock.calls[0][0]);
    expect(parentCharge).toEqual({ ...outer, waivePoints: true });
    expect(result.usages).toEqual([
      {
        itemType: UsageItemTypeEnum.toolCall,
        toolId: 'commercial-system-workflow',
        moduleName: chargeLabels.toolCall,
        summaryId: expect.any(String),
        totalPoints: 10
      }
    ]);
    expect(result.usages?.[0].summaryId).not.toBe(outer.summaryId);
  });

  it('does not charge a system workflow when its child run fails', async () => {
    mocks.getSystemToolWorkflowRuntime.mockResolvedValue({
      id: 'commercial-system-workflow',
      name: 'System Workflow',
      nodes: [],
      edges: [],
      currentCost: 10,
      hasTokenFee: true,
      chatConfig: { variables: [] }
    });
    mocks.runWorkflow.mockResolvedValueOnce({
      flowUsages: [{ moduleName: 'Failed child usage', totalPoints: 3 }],
      workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, [
        {
          id: 'failedResponse',
          nodeId: 'failedNode',
          moduleName: 'Failed node',
          moduleType: FlowNodeTypeEnum.chatNode,
          errorText: 'child failed'
        }
      ])
    });

    const result = await dispatchSystemWorkflow();

    expect(result.errorMessage).toBe('child failed');
    expect(result.usages).toEqual([
      {
        moduleName: 'System Workflow',
        summaryId: expect.any(String),
        itemType: UsageItemTypeEnum.toolCall,
        toolId: 'commercial-system-workflow',
        totalPoints: 0
      }
    ]);
  });

  it('treats pluginOutput.error as a failed tool response', async () => {
    mocks.getSystemToolWorkflowRuntime.mockResolvedValue({
      id: 'commercial-system-workflow',
      name: 'System Workflow',
      nodes: [],
      edges: [],
      currentCost: 10,
      hasTokenFee: true,
      chatConfig: { variables: [] }
    });
    mocks.runWorkflow.mockResolvedValueOnce({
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

    const result = await dispatchSystemWorkflow();

    expect(result.errorMessage).toBe('upstream unavailable');
    expect(result.usages).toEqual([
      {
        moduleName: 'System Workflow',
        summaryId: expect.any(String),
        itemType: UsageItemTypeEnum.toolCall,
        toolId: 'commercial-system-workflow',
        totalPoints: 0
      }
    ]);
    expect(result.nodeResponse).toMatchObject({
      toolRes: { error: 'upstream unavailable' },
      errorText: 'upstream unavailable'
    });
  });

  it('inherits child workflow tool default file variables from the parent context', async () => {
    const defaultKey = 'chat/app/parent-app/user/chat/default.pdf';
    const defaultUrl = 'https://files.example.com/default';
    const defaultFile = {
      key: defaultKey,
      name: 'default.pdf',
      type: ChatFileTypeEnum.file
    };
    const { fileContext } = await prepareWorkflowFileContext({
      query: [{ file: { ...defaultFile, url: '' } }],
      histories: [],
      scope: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'parent-app',
        uid: 'user',
        chatId: 'chat'
      },
      maxFileAmount: 20,
      getPreviewUrl: vi.fn().mockResolvedValue(defaultUrl)
    });
    mocks.authAppByTmbId.mockResolvedValue({
      app: {
        _id: 'child-app',
        name: 'Child Workflow Tool',
        teamId: 'child-team',
        tmbId: 'child-member'
      }
    });
    mocks.getAppVersionById.mockResolvedValue({
      resources: [],
      nodes: [
        {
          nodeId: 'pluginInput',
          name: 'Input',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: [],
          outputs: []
        },
        {
          nodeId: 'pluginOutput',
          name: 'Output',
          flowNodeType: FlowNodeTypeEnum.pluginOutput,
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
            defaultValue: [defaultFile],
            description: ''
          }
        ]
      }
    });
    mocks.runWorkflow.mockImplementationOnce(async (props) => {
      expect(getWorkflowFileContext()?.resolve(defaultUrl)?.source).toEqual({
        type: 'chatObject',
        objectKey: defaultKey
      });
      expect(getCapturedTestWorkflowContext(props).variableContext.get('defaultFiles')).toEqual([
        defaultUrl
      ]);
      return {
        flowUsages: [],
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
      dispatchPlugin({
        app: { id: 'child-app', name: 'Child Workflow Tool' },
        runningAppInfo: {
          sourceType: 'app',
          sourceId: 'parent-app',
          teamId: 'team',
          tmbId: 'member',
          name: 'parent'
        },
        runningUserInfo: { teamId: 'team', tmbId: 'member' },
        customAppVariables: {},
        userChatInput: '',
        timezone: 'Asia/Shanghai',
        uid: 'user',
        chatId: 'chat',
        responseChatItemId: 'response',
        histories: [],
        variableContext: variableState,

        maxRunTimes: 20,
        workflowDispatchDeep: 0
      } as any)
    );
  });

  it('returns plugin child interactive state and restores child variables from checkpointContext on resume', async () => {
    const previousInterrupt = {
      interruptId: 'int_select_1',
      scopePath: 'root/child',
      rootEntryNodeId: 'select_1',
      sourceNodeId: 'select_1',
      priority: 1 as const,
      prompt: {
        type: 'userSelect' as const,
        params: { description: 'Choose', userSelectOptions: [] }
      }
    };
    const nextInterrupt = {
      interruptId: 'int_input_2',
      scopePath: 'root/child',
      rootEntryNodeId: 'input_2',
      sourceNodeId: 'input_2',
      priority: 1 as const,
      prompt: {
        type: 'userInput' as const,
        params: { description: 'Fill', inputForm: [] }
      }
    };
    const checkpointContext = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: {
          root: {
            nodeState: {
              childVariables: { counter: 41 }
            }
          }
        },
        pendingInterrupts: [previousInterrupt]
      },
      answeringInterrupt: previousInterrupt
    });
    mocks.authAppByTmbId.mockResolvedValue({
      app: {
        _id: 'child-plugin',
        name: 'Child Plugin',
        teamId: 'child-team',
        tmbId: 'child-member'
      }
    });
    mocks.getAppVersionById.mockResolvedValue({
      resources: [],
      nodes: [
        {
          nodeId: 'select_1',
          name: 'Input',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: [],
          outputs: [{ key: 'result', value: 'initial' }]
        }
      ],
      edges: [
        { source: 'before', sourceHandle: 'output', target: 'select_1', targetHandle: 'input' }
      ],
      chatConfig: {
        variables: [
          {
            key: 'counter',
            type: VariableInputEnum.numberInput,
            valueType: WorkflowIOValueTypeEnum.number,
            defaultValue: 0
          }
        ]
      }
    });
    mocks.runWorkflow.mockImplementationOnce(async (args: any) => {
      const captured = getCapturedTestWorkflowContext(args);
      expect(captured.checkpointContext?.scopePath).toBe('root/child');
      expect(captured.checkpointContext?.isOnResumePath()).toBe(true);
      const state = captured.variableContext;
      expect(state.get('counter')).toBe(41);
      await state.set('counter', 42);
      return {
        assistantResponses: [{ text: { content: 'waiting for plugin input' } }],
        flowUsages: [],
        workflowRuntimeSummary: undefined,
        workflowSuspendResult: {
          scopes: {},
          pendingInterrupts: [nextInterrupt]
        }
      };
    });

    const result = await dispatchPlugin({
      app: {
        id: 'child-plugin',
        name: 'Child Plugin'
      },
      runningAppInfo: {
        sourceType: 'app',
        sourceId: 'parent-app',
        teamId: 'team',
        tmbId: 'member',
        name: 'parent'
      },
      runningUserInfo: {
        teamId: 'team',
        tmbId: 'member'
      },
      customAppVariables: {},
      userChatInput: '',
      timezone: 'Asia/Shanghai',
      uid: 'user',
      chatId: 'chat',
      responseChatItemId: 'response',
      variableContext: await createVariableState(),
      checkpointContext,
      maxRunTimes: 20,
      workflowDispatchDeep: 0,
      query: [{ text: { content: '{"selection":"Confirm"}' } }]
    } as any);

    expect(mocks.runWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        query: [{ text: { content: '{"selection":"Confirm"}' } }],
        runtimeNodes: [
          expect.objectContaining({
            nodeId: 'select_1',
            isEntry: false
          })
        ]
      })
    );
    expect(result).toMatchObject({
      response: 'waiting for plugin input',
      interactive: [nextInterrupt]
    });
    expect('assistantMessages' in result).toBe(false);
    expect(checkpointContext.snapshotScopes().root?.nodeState).toMatchObject({
      childVariables: { counter: 42 }
    });
  });

  it('omits empty toolInput in dispatchPlugin nodeResponse while preserving empty toolRes object', async () => {
    mocks.serverGetWorkflowToolRunUserQuery.mockReturnValueOnce({ value: [] });
    mocks.getSystemToolWorkflowRuntime.mockResolvedValueOnce({
      id: 'commercial-child-plugin',
      name: 'Child Plugin',
      avatar: 'logo.svg',
      nodes: [],
      edges: [],
      chatConfig: {},
      currentCost: 0
    });
    mocks.runWorkflow.mockResolvedValueOnce({
      assistantResponses: [],
      flowUsages: [],
      workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, [
        {
          id: 'pluginOutputResponse',
          nodeId: 'pluginOutputNode',
          moduleName: 'Output',
          moduleType: FlowNodeTypeEnum.pluginOutput,
          pluginOutput: {}
        }
      ])
    });

    const result = await dispatchPlugin({
      app: {
        id: 'associated-app',
        name: 'Child Plugin',
        avatar: 'logo.svg',
        systemToolId: 'commercial-child-plugin'
      },
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'parent-app',
        teamId: 'team',
        tmbId: 'member',
        name: 'parent'
      },
      runningUserInfo: {
        username: 'user',
        teamName: 'team',
        memberName: 'member',
        contact: '',
        teamId: 'team',
        tmbId: 'member'
      },
      externalProvider: {},
      customAppVariables: {},
      timezone: 'Asia/Shanghai',
      uid: 'user',
      chatId: 'chat',
      responseChatItemId: 'response',
      variableContext: await createVariableState(),
      maxRunTimes: 20,
      workflowDispatchDeep: 0,
      query: []
    });

    expect(result.errorMessage).toBeUndefined();
    expect(result.response).toBe('{}');
    expect(result.nodeResponse).toBeDefined();
    expect('toolInput' in (result.nodeResponse ?? {})).toBe(false);
    expect(result.nodeResponse?.toolRes).toEqual({});
  });
});

describe('agent sub app dispatchApp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authAppByTmbId.mockResolvedValue({
      app: {
        _id: 'child-app',
        name: 'Child App',
        teamId: 'child-team',
        tmbId: 'child-member'
      }
    });
    mocks.getAppVersionById.mockResolvedValue({
      resources: [],
      nodes: [],
      edges: [],
      chatConfig: {
        variables: []
      }
    });
  });

  it('returns child response and interactive state without child transcript messages', async () => {
    const previousInterrupt = {
      interruptId: 'int_select_1',
      scopePath: 'root/child',
      rootEntryNodeId: 'select_1',
      sourceNodeId: 'select_1',
      priority: 1 as const,
      prompt: {
        type: 'userSelect' as const,
        params: { description: 'Choose', userSelectOptions: [] }
      }
    };
    const nextInterrupt = {
      interruptId: 'int_input_2',
      scopePath: 'root/child',
      rootEntryNodeId: 'input_2',
      sourceNodeId: 'input_2',
      priority: 1 as const,
      prompt: {
        type: 'userInput' as const,
        params: { description: 'Fill', inputForm: [] }
      }
    };
    const checkpointContext = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: {},
        pendingInterrupts: [previousInterrupt]
      },
      answeringInterrupt: previousInterrupt
    });
    mocks.getAppVersionById.mockResolvedValue({
      resources: [],
      nodes: [
        {
          nodeId: 'select_1',
          name: 'Input',
          flowNodeType: FlowNodeTypeEnum.chatNode,
          inputs: [],
          outputs: [{ key: 'result', value: 'initial' }]
        }
      ],
      edges: [
        { source: 'before', sourceHandle: 'output', target: 'select_1', targetHandle: 'input' }
      ],
      chatConfig: { variables: [] }
    });
    mocks.runWorkflow.mockResolvedValue({
      assistantResponses: [
        { text: { content: 'child answer' } },
        {
          tools: [
            {
              id: 'call_nested',
              toolName: 'Nested tool',
              toolAvatar: '',
              functionName: 'nested_tool',
              params: '{}',
              response: 'nested result'
            }
          ]
        }
      ],
      flowUsages: [],
      workflowRuntimeSummary: undefined,
      workflowSuspendResult: {
        scopes: {},
        pendingInterrupts: [nextInterrupt]
      }
    });

    const result = await dispatchApp({
      callId: 'call_child_1',
      app: {
        id: 'child-app',
        name: 'Child App',
        version: 'app-fixed-version'
      },
      runningAppInfo: {
        sourceType: 'app',
        sourceId: 'parent-app',
        teamId: 'team',
        tmbId: 'member',
        name: 'parent'
      },
      runningUserInfo: {
        teamId: 'team',
        tmbId: 'member'
      },
      customAppVariables: {},
      userChatInput: 'hello',
      timezone: 'Asia/Shanghai',
      uid: 'user',
      chatId: 'chat',
      responseChatItemId: 'response',
      variableContext: await createVariableState(),
      checkpointContext,
      maxRunTimes: 20,
      workflowDispatchDeep: 0,
      query: [{ text: { content: '{"ces ":"33"}' } }]
    } as any);

    const callArgs = mocks.runWorkflow.mock.calls[0][0];
    expect(getCapturedTestWorkflowContext(callArgs).checkpointContext?.scopePath).toBe(
      'root/child'
    );
    expect(getCapturedTestWorkflowContext(callArgs).checkpointContext?.isOnResumePath()).toBe(true);
    expect(mocks.runWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        query: [{ text: { content: '{"ces ":"33"}' } }],
        runtimeNodes: [
          expect.objectContaining({
            nodeId: 'select_1',
            isEntry: false
          })
        ]
      })
    );
    expect(mocks.getAppVersionById).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: 'child-app',
        versionId: 'app-fixed-version'
      })
    );
    expect(result.response).toBe('');
    expect(result.nodeResponse).toMatchObject({
      moduleType: FlowNodeTypeEnum.appModule,
      toolRes: ''
    });
    expect('assistantMessages' in result).toBe(false);
    expect(result.interactive).toEqual([nextInterrupt]);
  });

  it('does not allow workflow tool arguments to override internal variables', async () => {
    mocks.getAppVersionById.mockResolvedValue({
      resources: [],
      nodes: [],
      edges: [],
      chatConfig: {
        variables: [
          {
            key: 'code',
            label: 'code',
            type: VariableInputEnum.password,
            valueType: WorkflowIOValueTypeEnum.string,
            description: ''
          },
          {
            key: 'internal',
            label: 'Internal',
            type: VariableInputEnum.internal,
            valueType: WorkflowIOValueTypeEnum.string,
            defaultValue: 'internal default'
          }
        ]
      }
    });
    mocks.runWorkflow.mockResolvedValue({
      assistantResponses: [],
      flowUsages: [],
      workflowRuntimeSummary: undefined
    });

    const result = await dispatchApp({
      callId: 'call_child_2',
      app: {
        id: 'child-app',
        name: 'Child App'
      },
      runningAppInfo: {
        sourceType: 'app',
        sourceId: 'parent-app',
        teamId: 'team',
        tmbId: 'member',
        name: 'parent'
      },
      runningUserInfo: {
        teamId: 'team',
        tmbId: 'member'
      },
      customAppVariables: {
        code: '123456',
        internal: 'external value'
      },
      userChatInput: 'hello',
      timezone: 'Asia/Shanghai',
      uid: 'user',
      chatId: 'chat',
      responseChatItemId: 'response',
      variableContext: await createVariableState(),

      maxRunTimes: 20,
      workflowDispatchDeep: 0
    } as any);

    expect(result.nodeResponse?.toolInput).toMatchObject({ code: '1***6', userChatInput: 'hello' });
    expect(
      getCapturedTestWorkflowContext(mocks.runWorkflow.mock.calls[0][0]).variableContext.get('code')
    ).toBe('123456');
    expect(
      getCapturedTestWorkflowContext(mocks.runWorkflow.mock.calls[0][0]).variableContext.get(
        'internal'
      )
    ).toBe('internal default');
  });

  it('forwards fileUrlList into child query and runs child workflow in tool-call scope', async () => {
    const fileUrl = 'https://files.example.com/input.pdf';
    mocks.getAppVersionById.mockResolvedValue({
      resources: [],
      nodes: [],
      edges: [],
      chatConfig: { fileSelectConfig: { canSelectFile: true }, variables: [] }
    });
    mocks.runWorkflow.mockResolvedValue({
      assistantResponses: [{ text: { content: 'final child agent answer' } }],
      flowUsages: [],
      workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, [])
    });

    const result = await dispatchApp({
      callId: 'call_child_3',
      app: { id: 'child-app', name: 'Child ChatAgent' },
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'middle-app',
        teamId: 'team',
        tmbId: 'member',
        name: 'Middle'
      },
      runningUserInfo: { teamId: 'team', tmbId: 'member' },
      customAppVariables: { fileUrlList: [fileUrl] },
      userChatInput: 'analyze this file',
      timezone: 'Asia/Shanghai',
      uid: 'user',
      chatId: 'chat',
      responseChatItemId: 'response',
      variableState: await createVariableState(),
      checkIsStopping: vi.fn(() => false),
      maxRunTimes: 20,
      workflowDispatchDeep: 0
    } as any);

    const callArgs = mocks.runWorkflow.mock.calls[0][0];
    expect(callArgs.query).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: expect.objectContaining({ url: fileUrl }) }),
        expect.objectContaining({ text: { content: 'analyze this file' } })
      ])
    );
    expect(isInsideToolCall(getCapturedTestWorkflowContext(callArgs).runtimeControl)).toBe(true);
    expect(result.response).toBe('final child agent answer');
  });
});

describe('Agent nested workflow memory isolation', () => {
  it.each(['app', 'plugin'] as const)(
    'isolates the shared descendant of two cloned %s tools across calls and reloads',
    async (type) => {
      const { WorkflowMemoryContext } =
        await import('@fastgpt/service/core/workflow/dispatch/context/memory');
      const rootSource = { sourceType: ChatSourceTypeEnum.app, sourceId: 'parent-app' };
      let rootState = WorkflowMemoryContext.fromRecord({}, { rootSource });
      let agentState = rootState.fork('node:agent1');
      const descendantSource = { sourceType: ChatSourceTypeEnum.app, sourceId: 'shared-plugin' };
      const seen: Array<{ appId: string; previous: unknown; key: string }> = [];

      mocks.authAppByTmbId.mockImplementation(async ({ appId }: { appId: string }) => ({
        app: { _id: appId, name: appId, teamId: 'team', tmbId: 'member' }
      }));
      mocks.getAppVersionById.mockResolvedValue({
        resources: [],
        nodes: [],
        edges: [],
        chatConfig: { variables: [] }
      });
      mocks.serverGetWorkflowToolRunUserQuery.mockReturnValue({ value: [] });
      mocks.runWorkflow.mockImplementation(async (args: any) => {
        const descendantState =
          getCapturedTestWorkflowContext(args).memoryContext.fork('node:shared_plugin_node');
        const key = descendantState.getNodeMemoryKey({
          runningAppInfo: descendantSource,
          nodeId: 'extract_1'
        });
        seen.push({
          appId: args.runningAppInfo.sourceId,
          previous: descendantState.readNodeMemory({
            runningAppInfo: descendantSource,
            nodeId: 'extract_1'
          }),
          key
        });
        descendantState.merge({ [key]: { origin: args.runningAppInfo.sourceId } });
        return {
          assistantResponses: [],
          flowUsages: [],
          system_memories: descendantState.getDelta(),
          workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, [
            {
              id: 'output',
              nodeId: 'output',
              moduleType: FlowNodeTypeEnum.pluginOutput,
              moduleName: 'Output',
              pluginOutput: { result: 'ok' }
            }
          ])
        };
      });

      /** 经过真实的子应用/插件入口，模拟其内部相同节点挂载同一个插件。 */
      const callTool = async (id: string) => {
        const props = {
          app: { id, name: id },
          memoryContext: agentState,
          runningAppInfo: { ...rootSource, teamId: 'team', tmbId: 'member', name: 'Parent' },
          runningUserInfo: {
            teamId: 'team',
            tmbId: 'member',
            username: 'user',
            teamName: 'Team',
            memberName: 'Member',
            contact: ''
          },
          customAppVariables: {},
          userChatInput: 'hello',
          timezone: 'Asia/Shanghai',
          uid: 'user',
          chatId: 'chat',
          responseChatItemId: 'response',
          variableState: await createVariableState(),
          checkIsStopping: () => false,
          maxRunTimes: 20,
          workflowDispatchDeep: 0,
          mode: 'chat' as const,
          externalProvider: {},
          query: []
        };
        return type === 'app'
          ? dispatchApp({ ...props, callId: `call_${id}` })
          : dispatchPlugin(props);
      };

      await Promise.all([callTool('clone_A'), callTool('clone_B')]);
      expect(seen.map(({ previous }) => previous)).toEqual([undefined, undefined]);
      expect(new Set(seen.map(({ key }) => key)).size).toBe(2);
      expect(Object.keys(agentState.getDelta())).toHaveLength(2);

      rootState.merge(agentState.getDelta());
      rootState = WorkflowMemoryContext.fromHistories(
        [{ obj: ChatRoleEnum.AI, value: [], memories: rootState.toRecord() }],
        { rootSource }
      );
      agentState = rootState.fork('node:agent1');
      await callTool('clone_B');
      await callTool('clone_A');
      expect(seen.slice(2)).toMatchObject([
        { appId: 'clone_B', previous: { origin: 'clone_B' } },
        { appId: 'clone_A', previous: { origin: 'clone_A' } }
      ]);
    }
  );
});
