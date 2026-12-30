import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import {
  createTestWorkflowDispatch,
  captureTestWorkflowContext,
  getCapturedTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  WorkflowIOValueTypeEnum,
  VariableInputEnum
} from '@fastgpt/global/core/workflow/constants';
import { WorkflowVariableState } from '../../../../../core/workflow/dispatch/context/variables';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import {
  createNodeSummary,
  summarizeRuntimeNodeResponses
} from '../../../../../core/workflow/dispatch/utils/summary';

const runWorkflowMock = vi.fn();
const authAppByTmbIdMock = vi.fn();
const getUserChatInfoMock = vi.fn();
const getAppVersionByIdMock = vi.fn();

vi.mock('../../../../../core/workflow/dispatch/index', () => ({
  runWorkflow: (args: any) => runWorkflowMock(captureTestWorkflowContext(args))
}));

vi.mock('../../../../../support/permission/app/auth', () => ({
  authAppByTmbId: (...args: any[]) => authAppByTmbIdMock(...args)
}));

vi.mock('../../../../../support/user/team/utils', () => ({
  getUserChatInfo: (...args: any[]) => getUserChatInfoMock(...args)
}));

vi.mock('../../../../../core/app/version/controller', () => ({
  getAppVersionById: (...args: any[]) => getAppVersionByIdMock(...args),
  getAppPublishedWorkflowMap: vi.fn(async () => new Map())
}));

import { dispatchAppRequest as dispatchAppRequestWithoutContext } from '../../../../../core/workflow/dispatch/abandoned/runApp';
const dispatchAppRequest = createTestWorkflowDispatch(dispatchAppRequestWithoutContext);

const createParentVariableState = () =>
  WorkflowVariableState.create({
    timezone: 'Asia/Shanghai',
    runningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'parent-app',
      teamId: 'team',
      tmbId: 'parent-tmb',
      name: 'parent'
    },
    uid: 'uid',
    chatId: 'chat',
    variablesConfig: [
      {
        key: 'shared',
        type: VariableInputEnum.input,
        valueType: WorkflowIOValueTypeEnum.string
      } as any
    ],
    inputVariables: {
      shared: 'parent-value'
    }
  });

describe('abandoned dispatchAppRequest', () => {
  it('should run child app with an isolated variable state', async () => {
    const parentVariableState = await createParentVariableState();
    const usagePush = vi.fn();
    let childInitialValue: unknown;

    authAppByTmbIdMock.mockResolvedValue({
      app: {
        _id: 'child-app',
        name: 'child',
        avatar: '',
        teamId: 'team',
        tmbId: 'child-tmb',
        modules: [],
        edges: []
      }
    });
    getUserChatInfoMock.mockResolvedValue({
      externalProvider: {
        externalWorkflowVariables: {}
      }
    });
    getAppVersionByIdMock.mockResolvedValue({
      versionId: '',
      versionName: 'child',
      nodes: [],
      edges: [],
      chatConfig: {
        variables: [
          {
            key: 'shared',
            type: VariableInputEnum.input,
            valueType: WorkflowIOValueTypeEnum.string
          }
        ]
      },
      resources: []
    });
    runWorkflowMock.mockImplementation(async (args: any) => {
      expect(getCapturedTestWorkflowContext(args).checkpointContext?.isOnResumePath()).toBe(false);
      expect(args.query).toEqual(
        expect.arrayContaining([expect.objectContaining({ text: { content: 'hello' } })])
      );
      childInitialValue = getCapturedTestWorkflowContext(args).variableContext.get('shared');
      await getCapturedTestWorkflowContext(args).variableContext.set('shared', 'child-value');
      return {
        flowResponses: [],
        flowUsages: [
          {
            moduleName: 'child model',
            totalPoints: 5
          }
        ],
        assistantResponses: [],
        system_memories: [],
        workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, [
          {
            id: 'child-root',
            moduleType: FlowNodeTypeEnum.chatNode,
            totalPoints: 2,
            childTotalPoints: 3,
            childResponseCount: 1
          } as any
        ])
      };
    });

    const parentInterrupt = {
      interruptId: 'parent-int',
      scopePath: 'root/parent-input',
      rootEntryNodeId: 'parent-input',
      sourceNodeId: 'parent-input',
      priority: 1 as const,
      prompt: {
        type: 'userInput' as const,
        params: { description: '', inputForm: [] }
      }
    };
    const parentCheckpointContext = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: {},
        pendingInterrupts: [parentInterrupt]
      },
      answeringInterrupt: parentInterrupt
    });
    const nodeSummary = createNodeSummary();
    const result = await dispatchAppRequest({
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'parent-app',
        teamId: 'team',
        tmbId: 'parent-tmb',
        name: 'parent'
      },
      runningUserInfo: {
        tmbId: 'parent-tmb',
        teamId: 'team'
      },
      workflowStreamResponse: vi.fn(),
      histories: [],
      query: [{ text: { content: 'parent selection' } }],
      checkpointContext: parentCheckpointContext,
      variableContext: parentVariableState,
      params: {
        [NodeInputKeyEnum.userChatInput]: 'hello',
        app: {
          id: 'child-app'
        }
      },
      timezone: 'Asia/Shanghai',
      uid: 'uid',
      chatId: 'chat',
      responseChatItemId: 'response',
      usagePush,
      nodeSummary,
      chatConfig: {
        variables: []
      }
    } as any);

    const childVariableState = getCapturedTestWorkflowContext(
      runWorkflowMock.mock.calls[0][0]
    ).variableContext;

    expect(childVariableState).not.toBe(parentVariableState);
    expect(childInitialValue).toBe('parent-value');
    expect(childVariableState.get('shared')).toBe('child-value');
    expect(parentVariableState.get('shared')).toBe('parent-value');
    expect(usagePush).toHaveBeenCalledWith([
      {
        moduleName: 'child',
        appId: 'child-app',
        itemType: UsageItemTypeEnum.appCall,
        summaryId: expect.any(String),
        totalPoints: 5
      }
    ]);
    expect(result.responseData?.totalPoints).toBeUndefined();
    expect(nodeSummary.totalPoints).toBe(5);
  });
});
