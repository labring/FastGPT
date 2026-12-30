import { chargeLabels, UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { InvokeProcessor, prepareSystemToolInvoke } from '@fastgpt/service/support/invoke/invoke';
import {
  createTestWorkflowDispatch,
  captureTestWorkflowContext,
  getCapturedTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  DispatchNodeResponseKeyEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { WorkflowVariableState } from '../../../../../core/workflow/dispatch/context/variables';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import { createNodeSummary } from '../../../../../core/workflow/dispatch/utils/summary';

const mocks = vi.hoisted(() => ({
  runWorkflow: vi.fn(),
  loadChildWorkflowWithResource: vi.fn(),
  getUserChatInfo: vi.fn()
}));

vi.mock('../../../../../core/workflow/dispatch/index', () => ({
  runWorkflow: (args: any) => mocks.runWorkflow(captureTestWorkflowContext(args))
}));

vi.mock('../../../../../core/workflow/resource/service', () => ({
  loadChildWorkflowWithResource: (args: any) => mocks.loadChildWorkflowWithResource(args)
}));

vi.mock('../../../../../support/user/team/utils', () => ({
  getUserChatInfo: (args: any) => mocks.getUserChatInfo(args)
}));

import { dispatchRunAppNode as dispatchRunAppNodeWithoutContext } from '../../../../../core/workflow/dispatch/child/runApp';

const dispatchRunAppNode = createTestWorkflowDispatch(dispatchRunAppNodeWithoutContext);

const createParentVariableState = () =>
  WorkflowVariableState.create({
    timezone: 'Asia/Shanghai',
    runningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'parent-app',
      teamId: 'parent-team',
      tmbId: 'parent-owner-tmb',
      name: 'parent-app'
    },
    uid: 'caller-uid',
    chatId: 'chat-1',
    variablesConfig: [],
    inputVariables: {}
  });

describe('dispatchRunAppNode', () => {
  const childId = '68ad85a7463006c963799a05';

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUserChatInfo.mockResolvedValue({ externalProvider: undefined });
    mocks.loadChildWorkflowWithResource.mockResolvedValue({
      appData: {
        _id: childId,
        name: 'Child App',
        avatar: 'child-avatar',
        teamId: 'child-team-id',
        tmbId: 'child-owner-tmb'
      },
      childVersion: {
        nodes: [],
        edges: [],
        chatConfig: { variables: [] },
        resources: []
      },
      resourceContext: {}
    });
    mocks.runWorkflow.mockResolvedValue({
      flowUsages: [{ moduleName: 'Child App', totalPoints: 10 }],
      assistantResponses: [{ type: 'text', text: { content: 'child output' } }],
      runTimes: 1,
      workflowInteractiveResponse: undefined,
      system_memories: [],
      customFeedbacks: [],
      workflowRuntimeSummary: {
        responseIds: [],
        finishedNodeIds: [],
        childResponseCount: 1
      }
    });
  });

  it('should pass runningUserInfo from caller down to child workflow instead of replacing with child owner', async () => {
    const parentVariableState = await createParentVariableState();
    const usagePush = vi.fn();

    const callerUserInfo = {
      username: 'caller-user',
      teamName: 'Caller Team',
      memberName: 'Caller Member',
      contact: '',
      teamId: 'caller-team-id',
      tmbId: 'caller-tmb-id'
    };

    const props: any = {
      runningAppInfo: {
        id: 'parent-app',
        teamId: 'parent-team-id',
        tmbId: 'parent-owner-tmb',
        name: 'Parent App'
      },
      runningUserInfo: callerUserInfo,
      histories: [],
      query: [{ type: 'text', text: { content: 'hello' } }],
      node: {
        pluginId: childId.toUpperCase(),
        version: 'v1'
      },
      params: {
        userChatInput: 'hello to child'
      },
      variableContext: parentVariableState,
      timezone: 'Asia/Shanghai',
      uid: 'caller-uid',
      chatId: 'chat-1',
      responseChatItemId: 'resp-1',
      usagePush,
      nodeSummary: createNodeSummary()
    };

    const result = await dispatchRunAppNode(props);
    // 验证资源加载时使用当前运行用户身份
    expect(mocks.loadChildWorkflowWithResource).toHaveBeenCalledWith({
      appId: childId.toUpperCase(),
      versionId: 'v1',
      tmbId: 'caller-tmb-id',
      type: 'agent'
    });

    // 验证派发子工作流时透传当前运行用户身份
    expect(mocks.runWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        runningUserInfo: callerUserInfo,
        runningAppInfo: expect.objectContaining({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: childId,
          teamId: 'child-team-id',
          tmbId: 'child-owner-tmb',
          isChildApp: true
        })
      })
    );

    expect(result.data?.[NodeOutputKeyEnum.answerText]).toBe('child output');
    expect(usagePush).toHaveBeenCalledWith([
      {
        appId: childId,
        itemType: UsageItemTypeEnum.appCall,
        summaryId: expect.any(String),
        moduleName: 'Child App',
        totalPoints: 10
      }
    ]);
  });

  it('keeps streaming and child assistant responses when a child app contains ToolCall output', async () => {
    const workflowStreamResponse = vi.fn();
    const childAssistantResponses = [
      { text: { content: 'direct child answer' } },
      {
        tools: [
          {
            id: 'call_nested',
            toolName: 'Nested search',
            toolAvatar: 'nested-avatar',
            functionName: 'nested_search',
            params: '{"q":"nested"}',
            response: 'nested result'
          }
        ]
      }
    ];
    mocks.runWorkflow.mockImplementationOnce(async (args: any) => {
      expect(args.stream).toBe(true);
      expect(args).not.toHaveProperty('workflowStreamResponse');
      expect(getCapturedTestWorkflowContext(args).workflowStreamResponse).toBe(
        workflowStreamResponse
      );
      getCapturedTestWorkflowContext(args).workflowStreamResponse?.({
        event: SseResponseEventEnum.toolResponse,
        data: 'nested tool delta'
      });
      return {
        flowUsages: [{ moduleName: 'Child App', totalPoints: 10 }],
        assistantResponses: childAssistantResponses,
        runTimes: 1,
        workflowInteractiveResponse: undefined,
        system_memories: [],
        customFeedbacks: [],
        workflowRuntimeSummary: {
          responseIds: [],
          finishedNodeIds: [],
          childResponseCount: 1
        }
      };
    });

    const parentVariableState = await createParentVariableState();
    const result = await dispatchRunAppNode({
      runningAppInfo: {
        id: 'parent-app',
        teamId: 'parent-team',
        tmbId: 'parent-owner-tmb',
        name: 'Parent App'
      },
      runningUserInfo: {
        username: 'caller-user',
        teamName: 'Caller Team',
        memberName: 'Caller Member',
        contact: '',
        teamId: 'caller-team-id',
        tmbId: 'caller-tmb-id'
      },
      histories: [],
      query: [{ type: 'text', text: { content: 'hello' } }],
      node: { pluginId: 'child-app-id', version: 'v1' },
      params: { userChatInput: 'hello to child' },
      variableContext: parentVariableState,
      timezone: 'Asia/Shanghai',
      uid: 'caller-uid',
      chatId: 'chat-1',
      responseChatItemId: 'resp-1',
      stream: true,
      workflowStreamResponse,
      usagePush: vi.fn(),
      nodeSummary: createNodeSummary()
    } as any);

    expect(result.assistantResponses).toEqual(childAssistantResponses);
    expect(result.data?.[NodeOutputKeyEnum.answerText]).toBe('direct child answer');
    expect(workflowStreamResponse).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'toolResponse', data: 'nested tool delta' })
    );
    expect(mocks.runWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: true,
        runningAppInfo: expect.objectContaining({ isChildApp: true })
      })
    );
  });

  it('only disables child streaming when forbidStream is explicitly enabled', async () => {
    const workflowStreamResponse = vi.fn();
    const parentVariableState = await createParentVariableState();

    await dispatchRunAppNode({
      runningAppInfo: {
        id: 'parent-app',
        teamId: 'parent-team',
        tmbId: 'parent-owner-tmb',
        name: 'Parent App'
      },
      runningUserInfo: { teamId: 'caller-team-id', tmbId: 'caller-tmb-id' },
      histories: [],
      query: [{ type: 'text', text: { content: 'hello' } }],
      node: { pluginId: 'child-app-id', version: 'v1' },
      params: { userChatInput: 'hello to child', system_forbid_stream: true },
      variableContext: parentVariableState,
      timezone: 'Asia/Shanghai',
      uid: 'caller-uid',
      chatId: 'chat-1',
      responseChatItemId: 'resp-1',
      stream: true,
      workflowStreamResponse,
      usagePush: vi.fn(),
      nodeSummary: createNodeSummary()
    } as any);

    expect(mocks.runWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        stream: false
      })
    );
    expect(workflowStreamResponse).not.toHaveBeenCalled();
    expect(
      getCapturedTestWorkflowContext(mocks.runWorkflow.mock.calls[0][0]).workflowStreamResponse
    ).toBeUndefined();
  });

  it('should return error when input is empty', async () => {
    const parentVariableState = await createParentVariableState();
    const props: any = {
      runningAppInfo: { id: 'app', teamId: 't', tmbId: 'owner', name: 'App' },
      runningUserInfo: { tmbId: 'caller' },
      histories: [],
      query: [],
      node: { pluginId: 'child-app-id', version: 'v1' },
      params: { userChatInput: '' },
      variableContext: parentVariableState,
      usagePush: vi.fn()
    };

    const result = await dispatchRunAppNode(props);
    expect(result.error?.[NodeOutputKeyEnum.errorText]).toBe('Input is empty');
    expect(mocks.runWorkflow).not.toHaveBeenCalled();
  });

  it('does not return Input is empty error when resuming child interactive', async () => {
    const parentVariableState = await createParentVariableState();
    const answeringInterrupt = {
      interruptId: 'int_select_node',
      scopePath: 'root/child',
      rootEntryNodeId: 'child-node',
      sourceNodeId: 'select_node',
      priority: 1 as const,
      prompt: {
        type: 'userSelect' as const,
        params: { description: 'Choose', userSelectOptions: [] }
      }
    };
    const checkpointContext = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: {},
        pendingInterrupts: [answeringInterrupt]
      },
      answeringInterrupt
    });
    const props: any = {
      runningAppInfo: { id: 'app', teamId: 't', tmbId: 'owner', name: 'App' },
      runningUserInfo: { tmbId: 'caller' },
      histories: [],
      query: [{ type: 'text', text: { content: '{"selection":"Confirm"}' } }],
      node: { pluginId: 'child-app-id', version: 'v1' },
      params: { userChatInput: '' },
      checkpointContext,
      variableContext: parentVariableState,
      usagePush: vi.fn(),
      nodeSummary: createNodeSummary()
    };

    const result = await dispatchRunAppNode(props);
    expect(result.error).toBeUndefined();
    expect(mocks.runWorkflow).toHaveBeenCalledTimes(1);
    const childCtx = getCapturedTestWorkflowContext(mocks.runWorkflow.mock.calls[0][0]);
    expect(childCtx.checkpointContext?.scopePath).toBe('root/child');
    expect(childCtx.checkpointContext?.isOnResumePath()).toBe(true);
    expect(result.data?.[NodeOutputKeyEnum.history]).toEqual([
      {
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: 'child output' } }]
      }
    ]);
  });

  it('checkpoint 暂停恢复保留普通变量与显式清空值，不复用原始子应用入参', async () => {
    const parent = await createParentVariableState();
    await parent.set('a', 'parent');
    const resource = await mocks.loadChildWorkflowWithResource();
    resource.appData.name = '';
    resource.childVersion.chatConfig.variables = [
      { key: 'a', label: 'displayed', type: 'input', valueType: 'string', defaultValue: 'A0' },
      {
        key: 'clearMe',
        label: 'originalLabel',
        type: 'input',
        valueType: 'string',
        defaultValue: 'fallback'
      }
    ];
    mocks.loadChildWorkflowWithResource.mockResolvedValue(resource);
    const completed = await mocks.runWorkflow();
    mocks.runWorkflow.mockClear();
    const formInterrupt = {
      interruptId: 'int_form',
      scopePath: 'root/child',
      rootEntryNodeId: 'child-node',
      sourceNodeId: 'Form',
      priority: 1 as const,
      prompt: {
        type: 'userInput' as const,
        params: { description: '', inputForm: [] }
      }
    };
    mocks.runWorkflow.mockImplementationOnce(async (args: any) => {
      const child = getCapturedTestWorkflowContext(args).variableContext;
      expect(child.get('a')).toBe('original');
      await child.set('a', 'checkpoint');
      expect(child.get('clearMe')).toBe('before-clear');
      await child.set('clearMe', undefined);
      expect(child.get('clearMe')).toBeUndefined();
      return {
        ...completed,
        workflowSuspendResult: {
          scopes: {},
          pendingInterrupts: [formInterrupt]
        }
      };
    });
    const pauseCheckpointContext = createWorkflowCheckpointContext();
    const props: any = {
      runningAppInfo: {
        sourceType: 'app',
        sourceId: 'parent-app',
        teamId: 'team',
        tmbId: 'owner',
        name: 'Parent'
      },
      runningUserInfo: { teamId: 'team', tmbId: 'caller' },
      node: { nodeId: 'child-node', pluginId: 'child-app-id' },
      params: {
        userChatInput: 'original question',
        displayed: 'original',
        originalLabel: 'before-clear'
      },
      query: [{ text: { content: 'original question' } }],
      histories: [],
      variableContext: parent,
      checkpointContext: pauseCheckpointContext,
      timezone: 'Asia/Shanghai',
      uid: 'caller',
      chatId: 'checkpoint-chat',
      usageId: '68ad85a7463006c963799a06',
      usagePush: vi.fn(),
      nodeSummary: createNodeSummary()
    };
    const paused = await dispatchRunAppNode(props);
    expect(paused.error).toBeUndefined();
    expect(paused[DispatchNodeResponseKeyEnum.interactive]).toEqual({
      type: 'suspended',
      pendingInterrupts: [formInterrupt]
    });
    expect(parent.get('a')).toBe('parent');

    // 经 JSON 序列化反序列化模拟数据库持久化和恢复；不约束编码格式，只验收恢复结果。
    const persistedScopes = JSON.parse(JSON.stringify(pauseCheckpointContext.snapshotScopes()));
    const resumeCheckpointContext = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: persistedScopes,
        pendingInterrupts: [formInterrupt]
      },
      answeringInterrupt: formInterrupt
    });

    const resumedVariables = vi.fn();
    mocks.runWorkflow.mockImplementationOnce(async (args: any) => {
      const variables = getCapturedTestWorkflowContext(args).variableContext;
      resumedVariables(variables.get('a'), variables.get('clearMe'));
      expect(args.query).toEqual([{ text: { content: '{"value":"RESUME"}' } }]);
      return completed;
    });
    const resumed = await dispatchRunAppNode({
      ...props,
      histories: [],
      query: [{ text: { content: '{"value":"RESUME"}' } }],
      checkpointContext: resumeCheckpointContext
    });
    expect(resumed.error).toBeUndefined();
    expect(resumeCheckpointContext.snapshotScopes().root).toBeUndefined();
    expect(mocks.runWorkflow).toHaveBeenCalledTimes(2);
    expect(parent.get('a')).toBe('parent');
    expect(resumedVariables).toHaveBeenCalledExactlyOnceWith('checkpoint', undefined);
    expect(props.usagePush).toHaveBeenCalledTimes(2);
    const [[[before]], [[after]]] = props.usagePush.mock.calls;
    expect(before.summaryId).toBeDefined();
    expect(after.summaryId).toBe(before.summaryId);
    for (const [child] of mocks.runWorkflow.mock.calls) {
      const { invokeToken } = await prepareSystemToolInvoke({
        appId: child.runningAppInfo.sourceId,
        teamId: child.runningUserInfo.teamId,
        tmbId: child.runningUserInfo.tmbId,
        chatId: child.chatId,
        uId: child.uid,
        usageId: child.usageId,
        toolId: 'systemTool-search',
        permissions: ['model:invoke'],
        rawToolInput: {},
        parentCharge: getCapturedTestWorkflowContext(child).parentCharge
      });
      const session = InvokeProcessor.getInstanceFromToken(invokeToken).getModelInvokeSession();
      expect(session.parentCharge).toEqual({
        itemType: UsageItemTypeEnum.appCall,
        appId: childId,
        moduleName: chargeLabels.appCall,
        summaryId: before.summaryId
      });
    }
  });

  it('propagates full histories, toolResponse text, and sandbox usage for nested chatAgent', async () => {
    const parentVariableState = await createParentVariableState();
    const nodeSummary = createNodeSummary();
    const histories = [
      { obj: ChatRoleEnum.Human, value: [{ text: { content: 'q1' } }] },
      { obj: ChatRoleEnum.AI, value: [{ text: { content: 'a1' } }] }
    ];

    mocks.loadChildWorkflowWithResource.mockResolvedValueOnce({
      appData: {
        _id: 'child-chat-agent-id',
        type: AppTypeEnum.chatAgent,
        name: 'Child ChatAgent',
        avatar: 'agent-avatar',
        teamId: 'child-team-id',
        tmbId: 'child-owner-tmb'
      },
      childVersion: { nodes: [], edges: [], chatConfig: { variables: [] }, resources: [] },
      resourceContext: {}
    });
    mocks.runWorkflow.mockResolvedValueOnce({
      flowUsages: [{ moduleName: 'Child ChatAgent', totalPoints: 5 }],
      assistantResponses: [{ text: { content: 'resumed turn bubble' } }],
      toolResponse: 'before ask | resumed turn bubble',
      runTimes: 1,
      workflowInteractiveResponse: undefined,
      system_memories: [],
      customFeedbacks: [],
      workflowRuntimeSummary: {
        responseIds: [],
        finishedNodeIds: [],
        childResponseCount: 1
      }
    });

    const result = await dispatchRunAppNode({
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'middle-app-id',
        teamId: 'parent-team',
        tmbId: 'parent-owner-tmb',
        name: 'Middle App'
      },
      runningUserInfo: { teamId: 'caller-team-id', tmbId: 'caller-tmb-id' },
      histories,
      query: [{ type: 'text', text: { content: 'hello' } }],
      node: { nodeId: 'nested_agent_node', pluginId: 'child-chat-agent-id', version: 'v1' },
      params: { userChatInput: 'hello to child' },
      variableState: parentVariableState,
      timezone: 'Asia/Shanghai',
      uid: 'caller-uid',
      chatId: 'chat-1',
      responseChatItemId: 'resp-1',
      usagePush: vi.fn(),
      nodeSummary
    } as any);

    const callArgs = mocks.runWorkflow.mock.calls[0][0];
    expect(callArgs.histories).toEqual(histories);
    expect(result.data?.[NodeOutputKeyEnum.answerText]).toBe('before ask | resumed turn bubble');
    expect(result[DispatchNodeResponseKeyEnum.toolResponse]).toBe(
      'before ask | resumed turn bubble'
    );
    expect(result.assistantResponses).toEqual([{ text: { content: 'resumed turn bubble' } }]);

    // 跨应用环路拦截（画布子应用入口）：祖先调用栈已含目标 appId 时直接报错且不启动子流程
    mocks.runWorkflow.mockClear();
    mocks.loadChildWorkflowWithResource.mockResolvedValueOnce({
      appData: {
        _id: 'child-chat-agent-id',
        name: 'Child ChatAgent',
        type: AppTypeEnum.chatAgent,
        avatar: 'agent-avatar',
        teamId: 'child-team-id',
        tmbId: 'child-owner-tmb'
      },
      childVersion: { nodes: [], edges: [], chatConfig: { variables: [] }, resources: [] },
      resourceContext: {}
    });
    const cycleRes = await dispatchRunAppNode({
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'middle-app-id',
        teamId: 'parent-team',
        tmbId: 'parent-owner-tmb',
        name: 'Middle App'
      },
      runningUserInfo: { teamId: 'caller-team-id', tmbId: 'caller-tmb-id' },
      histories: [],
      query: [{ type: 'text', text: { content: 'loop' } }],
      node: { nodeId: 'nested_agent_node', pluginId: 'child-chat-agent-id', version: 'v1' },
      params: { userChatInput: 'loop' },
      variableState: parentVariableState,
      timezone: 'Asia/Shanghai',
      uid: 'caller-uid',
      chatId: 'chat-1',
      responseChatItemId: 'resp-1',
      usagePush: vi.fn(),
      nodeSummary,
      runtimeControl: {
        callStack: [
          { kind: 'root', appId: 'child-chat-agent-id' },
          { kind: 'workflow', appId: 'middle-app-id' }
        ]
      }
    } as any);
    expect(cycleRes.error?.[NodeOutputKeyEnum.errorText]).toContain(
      'Recursive workflow invocation'
    );
    expect(mocks.runWorkflow).not.toHaveBeenCalled();
  });
});
