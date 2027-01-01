import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPClient } from '@fastgpt/service/core/app/mcp';
import * as secretUtils from '@fastgpt/service/common/secret/utils';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { WorkflowStopSignalCache } from '@fastgpt/dal/redis/caches/workflowStopSignal';
import { WorkflowNodeResponseWriter } from '@fastgpt/service/core/chat/nodeResponseStorage';
import { setAgentRuntimeStop, shouldWorkflowStop } from '@fastgpt/service/core/chat/stop';
import {
  ChatFileTypeEnum,
  ChatSourceTypeEnum,
  ChatRoleEnum,
  NO_RECORD_CHAT_ID
} from '@fastgpt/global/core/chat/constants';
import type {
  ChatItemMiniType,
  HistoricalChatItemType,
  UserChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import * as chatS3SourceModule from '@fastgpt/service/common/s3/sources/chat';
import { s3DownloadAliasService } from '@fastgpt/service/common/s3/accessLink/downloadAlias/aliasService';
import {
  createTestWorkflowDispatch,
  createTestVariableContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import {
  WorkflowContext,
  getWorkflowContext,
  getWorkflowFileContext
} from '@fastgpt/service/core/workflow/dispatch/context';
import * as WorkflowNodeResponse from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import * as Tracing from '@fastgpt/service/common/tracing';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  FlowNodeTypeEnum,
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import {
  dispatchWorkFlow,
  runWorkflow as runWorkflowWithoutContext
} from '@fastgpt/service/core/workflow/dispatch/index';
import { WorkflowQueue } from '@fastgpt/service/core/workflow/dispatch/queue';
import {
  createRuntimeReferenceGraph,
  getWorkflowNodeRunParams
} from '@fastgpt/service/core/workflow/dispatch/utils/runtime';
import { createClientAbortTracker } from '@fastgpt/service/core/workflow/dispatch/utils/clientAbort';
import {
  getWorkflowResponseWrite,
  getNodeErrResponse
} from '@fastgpt/service/core/workflow/dispatch/utils';
import { createNode, createEdge } from '../utils';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  VARIABLE_NODE_ID,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import type { WorkflowVariableStateLike } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import {
  DispatchNodeResponseKeyEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import {
  MODERATION_BLOCKED_ERROR_MESSAGE,
  MODERATION_BLOCKED_REPLACE_TEXT
} from '@fastgpt/global/core/plugin/moderation/constants';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';
import { getWorkflowMaxRunTimes } from '@fastgpt/service/core/workflow/constants';
import { getUser } from '@test/datas/users';
import { getRunningUserInfoByTmbId } from '@fastgpt/service/support/user/team/utils';
import { initWorkflowSseResponse } from '@fastgpt/service/core/workflow/dispatch/context/streamResponse';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';

const runWorkflow = createTestWorkflowDispatch(runWorkflowWithoutContext, { newWorkflow: true });

const waitWithTimeout = async <T>(promise: Promise<T>, timeoutMs: number, label: string) => {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
};

describe('runWorkflow instance execution budget', () => {
  it.each([0, 1, 3])(
    'executes only %i sequential text nodes for that instance budget',
    async (budget) => {
      const previousConfig = global.systemInstanceConfig;
      const balanceCheck = vi.spyOn(teamLimit, 'checkTeamAIPoints').mockResolvedValue(undefined);
      const nodes = ['first', 'second', 'third'].map((id, index) => ({
        ...createNode(id, FlowNodeTypeEnum.textEditor),
        isEntry: index === 0,
        inputs: [
          {
            key: NodeInputKeyEnum.textareaInput,
            renderTypeList: [FlowNodeInputTypeEnum.textarea],
            valueType: WorkflowIOValueTypeEnum.string,
            value: id
          }
        ],
        outputs: [
          {
            id: NodeOutputKeyEnum.text,
            key: NodeOutputKeyEnum.text,
            type: FlowNodeOutputTypeEnum.static,
            valueType: WorkflowIOValueTypeEnum.string,
            value: undefined
          }
        ]
      }));

      try {
        global.systemInstanceConfig = resolveSystemInstanceConfig({
          performance: { workflow: { maxRunTimes: budget } }
        });

        const result = await runWorkflow({
          apiVersion: 'v2',
          mode: 'chat',
          runningAppInfo: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: '507f1f77bcf86cd799439012',
            name: 'Execution budget test',
            teamId: '507f1f77bcf86cd799439013'
          },
          runningUserInfo: {
            teamId: '507f1f77bcf86cd799439013',
            tmbId: '507f1f77bcf86cd799439014'
          },
          uid: 'execution-budget-test',
          lang: 'zh-CN',
          histories: [],
          query: [],
          variables: {},
          chatConfig: {},
          runtimeNodes: nodes,
          runtimeEdges: [
            createEdge({ source: 'first', target: 'second' }),
            createEdge({ source: 'second', target: 'third' })
          ],
          externalProvider: {},
          workflowDispatchDeep: 0,
          maxRunTimes: getWorkflowMaxRunTimes(),
          stream: false,
          responseDetail: true,
          responseAllData: true,
          checkIsStopping: () => false
        } as any);

        expect(result.runTimes).toBe(budget);
        expect(result.workflowRuntimeSummary.finishedNodeIds).toEqual(
          nodes.slice(0, budget).map((node) => node.nodeId)
        );
        expect(nodes.map((node) => node.outputs[0].value)).toEqual(
          nodes.map((node, index) => (index < budget ? node.nodeId : undefined))
        );
        expect(balanceCheck).toHaveBeenCalledTimes(budget);
      } finally {
        global.systemInstanceConfig = previousConfig;
        balanceCheck.mockRestore();
      }
    }
  );
});
describe('dispatchWorkFlow SSE initialization guard', () => {
  it('rejects stream responses when SSE was not initialized before dispatch', async () => {
    const res = new EventEmitter() as any;
    Object.assign(res, {
      closed: false,
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      setHeader: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      end: vi.fn()
    });
    const workflowStreamResponse = getWorkflowResponseWrite({
      res,
      detail: true,
      streamResponse: true
    });

    await expect(
      dispatchWorkFlow({
        res,
        stream: true,
        workflowStreamResponse,
        responseChatItemId: 'response-id'
      } as any)
    ).rejects.toThrow('Workflow SSE response must be initialized before dispatchWorkFlow');
  });
});

describe('runWorkflow single-step debug', () => {
  type StepProps = Parameters<typeof runWorkflow>[0];
  type DebugResponse = Awaited<ReturnType<typeof runWorkflow>>['debugResponse'];
  type InteractiveInput = Pick<
    StepProps,
    'checkpointContext' | 'debugResumeNodeIds' | 'query' | 'debugSchedule'
  >;
  const actor = { teamId: '507f1f77bcf86cd799439013', tmbId: '507f1f77bcf86cd799439014' };
  const runStep = ({
    runtimeNodes,
    runtimeEdges = [],
    checkpointContext,
    debugResumeNodeIds,
    debugSchedule,
    query = [],
    mode = 'debug',
    apiVersion
  }: Pick<StepProps, 'runtimeNodes'> &
    Partial<Pick<StepProps, 'runtimeEdges' | 'mode' | 'apiVersion'>> &
    Partial<InteractiveInput>) =>
    runWorkflow({
      apiVersion,
      mode,
      timezone: 'UTC',
      runningAppInfo: {
        ...actor,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439012',
        name: 'Single-step debug'
      },
      runningUserInfo: {
        ...actor,
        username: 'debug',
        teamName: 'test',
        memberName: 'test',
        contact: ''
      },
      uid: actor.tmbId,
      chatId: 'single-step-debug',
      responseChatItemId: 'single-step-debug-response',
      histories: [],
      query,
      externalProvider: {},
      workflowDispatchDeep: 0,
      maxRunTimes: 10,
      stream: false,
      runtimeNodes,
      runtimeEdges,
      checkpointContext,
      debugResumeNodeIds,
      debugSchedule
    });
  const nextStep = (response: DebugResponse, input?: InteractiveInput) =>
    runStep({
      ...input,
      runtimeNodes: response.memoryNodes.map((node) => ({
        ...node,
        isEntry: response.entryNodeIds.includes(node.nodeId)
      })),
      runtimeEdges: response.memoryEdges.map((edge) => ({ ...edge })),
      debugSchedule: response.schedule
    });
  const branch = (nodeId: string): ReturnType<typeof createNode> => ({
    ...createNode(nodeId, FlowNodeTypeEnum.ifElseNode),
    inputs: [
      {
        label: 'ifElseList',
        key: NodeInputKeyEnum.ifElseList,
        renderTypeList: [FlowNodeInputTypeEnum.hidden],
        value: []
      }
    ]
  });
  const select = (nodeId: string) => ({
    ...createNode(nodeId, FlowNodeTypeEnum.userSelect),
    inputs: [
      {
        label: 'userSelectOptions',
        key: NodeInputKeyEnum.userSelectOptions,
        renderTypeList: [FlowNodeInputTypeEnum.custom],
        value: [{ key: 'choice', value: 'Choice' }]
      }
    ]
  });

  beforeEach(() => vi.spyOn(teamLimit, 'checkTeamAIPoints').mockResolvedValue(undefined));
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['removed', undefined],
    ['kept', 'previous result']
  ])(
    'resolves ordinary inputs through the %s branch in a restored graph',
    async (branch, value) => {
      const classifier = createNode('classify', FlowNodeTypeEnum.classifyQuestion);
      classifier.inputs = [
        {
          label: 'agents',
          key: NodeInputKeyEnum.agents,
          renderTypeList: [FlowNodeInputTypeEnum.custom],
          value: [{ key: 'kept', value: 'Kept' }]
        }
      ];
      classifier.outputs = [
        {
          id: 'result',
          key: 'result',
          type: FlowNodeOutputTypeEnum.static,
          value: 'previous result'
        }
      ];
      const target = createNode('target', FlowNodeTypeEnum.textEditor);
      target.isEntry = true;
      target.inputs = [
        {
          label: 'textareaInput',
          key: NodeInputKeyEnum.textareaInput,
          renderTypeList: [FlowNodeInputTypeEnum.reference],
          value: ['classify', 'result']
        }
      ];
      const dispatchTextEditor = vi.spyOn(callbackMap, FlowNodeTypeEnum.textEditor);
      await runStep({
        apiVersion: 'v2',
        mode: 'chat',
        runtimeNodes: [classifier, target],
        runtimeEdges: [
          createEdge({
            source: 'classify',
            target: 'target',
            status: 'active',
            sourceHandle: `classify-source-${branch}`
          })
        ]
      });

      expect(dispatchTextEditor).toHaveBeenCalledOnce();
      expect(dispatchTextEditor.mock.calls[0][0].params[NodeInputKeyEnum.textareaInput]).toBe(
        value
      );
    }
  );

  it.each(['debug', 'test'] as const)('respects the queue run mode %s', async (mode) => {
    const input = {
      key: NodeInputKeyEnum.userSelectOptions,
      label: 'Options',
      renderTypeList: [FlowNodeInputTypeEnum.reference],
      valueType: WorkflowIOValueTypeEnum.any,
      value: ['red', 'blue'],
      debugValueOverride: true
    };
    const result = await runStep({
      apiVersion: 'v2',
      mode,
      runtimeNodes: [
        { ...createNode('select', FlowNodeTypeEnum.userSelect), isEntry: true, inputs: [input] }
      ]
    });

    if (mode === 'debug') {
      expect(result.workflowInteractiveResponse).toMatchObject({
        type: 'userSelect',
        params: { userSelectOptions: [{ value: 'red' }, { value: 'blue' }] }
      });
    } else {
      expect(result.workflowInteractiveResponse).toBeUndefined();
    }
  });

  it('preserves the branch status on every edge into the next node and resumes an interactive step', async () => {
    const result = await runStep({
      runtimeNodes: [{ ...branch('branch'), isEntry: true }, select('select')],
      runtimeEdges: [
        createEdge({
          source: 'branch',
          target: 'select',
          status: 'waiting',
          sourceHandle: 'branch-source-IF',
          targetHandle: 'select-target-right'
        }),
        createEdge({
          source: 'branch',
          target: 'select',
          status: 'waiting',
          sourceHandle: 'branch-source-ELSE'
        })
      ]
    });

    expect(result.debugResponse.entryNodeIds).toEqual(['select']);
    expect(result.debugResponse.memoryEdges).toMatchObject([
      { sourceHandle: 'branch-source-IF', targetHandle: 'select-target-right', status: 'skipped' },
      { sourceHandle: 'branch-source-ELSE', targetHandle: 'select-target-left', status: 'active' }
    ]);

    const paused = await nextStep(result.debugResponse);
    expect(paused.debugResponse.entryNodeIds).toEqual(['select']);
    expect(paused.workflowInteractiveResponse).toMatchObject({
      type: 'userSelect',
      status: 'pending'
    });
    expect(paused.workflowSuspendResult?.pendingInterrupts[0]?.sourceNodeId).toBe('select');
    expect(paused.debugResponse.memoryEdges).toEqual(result.debugResponse.memoryEdges);
    const suspendResult = paused.workflowSuspendResult!;
    const resumed = await nextStep(paused.debugResponse, {
      checkpointContext: createWorkflowCheckpointContext({
        checkpoint: {
          scopes: suspendResult.scopes,
          pendingInterrupts: suspendResult.pendingInterrupts
        },
        answeringInterrupt: suspendResult.pendingInterrupts[0]
      }),
      debugResumeNodeIds: ['select'],
      query: [{ text: { content: 'Choice' } }]
    });
    expect(resumed.debugResponse.nodeResponses.select.response).toMatchObject({
      userSelectResult: 'Choice'
    });
    expect(resumed.debugResponse.entryNodeIds).toEqual([]);
  });

  it('keeps both paused cards addressable and applies an answer only to its card', async () => {
    const form = {
      ...createNode('form', FlowNodeTypeEnum.formInput),
      inputs: [
        {
          key: NodeInputKeyEnum.userInputForms,
          label: 'Form fields',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          value: [
            {
              key: 'answer',
              label: 'Answer',
              type: FlowNodeInputTypeEnum.input,
              valueType: WorkflowIOValueTypeEnum.string,
              required: true,
              value: ''
            }
          ]
        }
      ]
    };
    const start = await runStep({
      runtimeNodes: [
        { ...createNode('start', FlowNodeTypeEnum.workflowStart), isEntry: true },
        select('choice'),
        form
      ],
      runtimeEdges: [
        createEdge({ source: 'start', target: 'choice' }),
        createEdge({ source: 'start', target: 'form' })
      ]
    });
    const pausedStep = await nextStep(start.debugResponse);
    const paused = pausedStep.debugResponse;
    expect(paused.entryNodeIds.toSorted()).toEqual(['choice', 'form']);
    expect(paused.memoryEdges.map(({ status }) => status)).toEqual(['active', 'active']);
    expect(paused.nodeResponses.form.interactiveResponse?.type).toBe('userInput');
    const answer = paused.nodeResponses.choice.interactiveResponse;
    expect(answer?.type).toBe('userSelect');
    const suspendResult = pausedStep.workflowSuspendResult!;
    const choiceInterrupt = suspendResult.pendingInterrupts.find(
      (entry) => entry.interruptId === answer?.interruptId
    )!;
    const afterChoice = (
      await nextStep(paused, {
        checkpointContext: createWorkflowCheckpointContext({
          checkpoint: {
            scopes: suspendResult.scopes,
            pendingInterrupts: suspendResult.pendingInterrupts
          },
          answeringInterrupt: choiceInterrupt
        }),
        debugResumeNodeIds: ['choice'],
        query: [{ text: { content: 'Choice' } }]
      })
    ).debugResponse;
    expect(afterChoice.nodeResponses.choice.response).toMatchObject({ userSelectResult: 'Choice' });
    expect(afterChoice.nodeResponses.form.interactiveResponse?.type).toBe('userInput');
    expect(afterChoice.entryNodeIds).toEqual(['form']);
  });

  it.each([
    ['ELSE', 'skipped', 'active'],
    ['IF', 'active', 'skipped']
  ] as const)(
    'keeps the new state of %s when another node runs in the same step as an interactive pause',
    async (branchKey, originalStatus, finalStatus) => {
      const result = await runStep({
        runtimeNodes: [
          { ...select('select'), isEntry: true },
          { ...branch('next'), isEntry: true },
          createNode('earlier', FlowNodeTypeEnum.textEditor)
        ],
        runtimeEdges: [
          createEdge({ source: 'earlier', target: 'select', status: 'active' }),
          createEdge({
            source: 'next',
            target: 'select',
            status: originalStatus,
            sourceHandle: `next-source-${branchKey}`
          })
        ]
      });

      expect(result.debugResponse.entryNodeIds).toEqual(['select']);
      expect(result.debugResponse.memoryEdges.map(({ status }) => status)).toEqual([
        'active',
        finalStatus
      ]);
    }
  );

  it('finishes the current choice before entering the next loop round', async () => {
    const firstBranch = Promise.withResolvers<void>();
    const dispatchBranch = callbackMap[FlowNodeTypeEnum.ifElseNode];
    const dispatchTextEditor = callbackMap[FlowNodeTypeEnum.textEditor];
    vi.spyOn(callbackMap, FlowNodeTypeEnum.ifElseNode).mockImplementation(async (props) => {
      const result = await dispatchBranch(props);
      firstBranch.resolve();
      return result;
    });
    vi.spyOn(callbackMap, FlowNodeTypeEnum.textEditor).mockImplementation(async (props) => {
      await firstBranch.promise;
      return dispatchTextEditor(props);
    });
    const loop = branch('loop');
    loop.inputs[0].value = [
      {
        branchId: 'IF',
        condition: 'AND',
        list: [{ variable: ['marker', NodeOutputKeyEnum.text], condition: 'isEmpty' }]
      }
    ];
    const marker = createNode('marker', FlowNodeTypeEnum.textEditor);
    marker.inputs = [
      {
        label: 'textareaInput',
        key: NodeInputKeyEnum.textareaInput,
        renderTypeList: [FlowNodeInputTypeEnum.textarea],
        value: 'visited'
      }
    ];
    marker.outputs = [
      {
        id: NodeOutputKeyEnum.text,
        key: NodeOutputKeyEnum.text,
        type: FlowNodeOutputTypeEnum.static
      }
    ];
    const start = await runStep({
      runtimeNodes: [
        select('select'),
        loop,
        marker,
        { ...createNode('start', FlowNodeTypeEnum.workflowStart), isEntry: true }
      ],
      runtimeEdges: [
        createEdge({ source: 'start', target: 'loop' }),
        createEdge({ source: 'start', target: 'marker' }),
        createEdge({
          source: 'loop',
          target: 'select',
          status: 'waiting',
          sourceHandle: 'loop-source-IF'
        }),
        createEdge({
          source: 'loop',
          target: 'marker',
          status: 'waiting',
          sourceHandle: 'loop-source-IF'
        }),
        createEdge({ source: 'marker', target: 'loop' })
      ]
    });

    const initialBranch = await nextStep(start.debugResponse);
    // 同一出口回连并出卡时，先完成这一轮的交互，回连不会覆盖待答入边。
    expect(initialBranch.debugResponse.entryNodeIds).toEqual(['select']);
    const paused = await nextStep(initialBranch.debugResponse);
    expect(paused.workflowInteractiveResponse).toMatchObject({
      type: 'userSelect',
      status: 'pending'
    });
    expect(paused.workflowSuspendResult?.pendingInterrupts[0]?.sourceNodeId).toBe('select');
    expect(paused.debugResponse.entryNodeIds).toEqual(['select']);
    expect(paused.debugResponse.memoryEdges.find(({ target }) => target === 'select')?.status).toBe(
      'active'
    );

    const suspendResult = paused.workflowSuspendResult!;
    const resumed = await nextStep(paused.debugResponse, {
      // 兼容请求携带额外历史节点 ID，只有实际排入本步的节点可以续跑。
      checkpointContext: createWorkflowCheckpointContext({
        checkpoint: {
          scopes: suspendResult.scopes,
          pendingInterrupts: suspendResult.pendingInterrupts
        },
        answeringInterrupt: suspendResult.pendingInterrupts[0]
      }),
      debugResumeNodeIds: ['select', 'marker'],
      query: [{ text: { content: 'Choice' } }]
    });
    expect(resumed.debugResponse.nodeResponses.select).toMatchObject({
      type: 'run',
      response: { userSelectResult: 'Choice' }
    });
    expect(resumed.debugResponse.nodeResponses.marker?.type).not.toBe('run');
  });

  it.each(['skip', 'run'] as const)(
    'leaves a merge waiting until the longer branch resolves to %s',
    async (longPath) => {
      const end =
        longPath === 'skip' ? branch('end') : createNode('end', FlowNodeTypeEnum.textEditor);
      const lastUpstreamId = longPath === 'skip' ? 'ignored' : 'end';
      const start = await runStep({
        runtimeNodes: [
          { ...createNode('start', FlowNodeTypeEnum.workflowStart), isEntry: true },
          ...['short', 'long', 'merge'].map((id) => createNode(id, FlowNodeTypeEnum.textEditor)),
          end,
          ...(longPath === 'skip' ? [createNode('ignored', FlowNodeTypeEnum.textEditor)] : [])
        ],
        runtimeEdges: [
          createEdge({ source: 'start', target: 'short' }),
          createEdge({ source: 'start', target: 'long' }),
          createEdge({ source: 'short', target: 'merge' }),
          createEdge({ source: 'long', target: 'end' }),
          ...(longPath === 'skip'
            ? [
                createEdge({
                  source: 'end',
                  target: 'ignored',
                  status: 'waiting',
                  sourceHandle: 'end-source-IF'
                })
              ]
            : []),
          createEdge({ source: lastUpstreamId, target: 'merge' })
        ]
      });

      const forked = await nextStep(start.debugResponse);
      expect(forked.debugResponse.entryNodeIds).toEqual(['end']);
      expect(
        forked.debugResponse.memoryEdges.filter(({ target }) => target === 'merge')
      ).toMatchObject([
        { source: 'short', status: 'active' },
        { source: lastUpstreamId, status: 'waiting' }
      ]);

      const ready = await nextStep(forked.debugResponse);
      expect(ready.debugResponse.entryNodeIds).toEqual(['merge']);
      expect(ready.debugResponse.nodeResponses.merge).toBeUndefined();
      if (longPath === 'skip') expect(ready.debugResponse.nodeResponses.ignored.type).toBe('skip');
      expect(
        ready.debugResponse.memoryEdges.find(({ source }) => source === lastUpstreamId)?.status
      ).toBe(longPath === 'skip' ? 'skipped' : 'active');

      const done = await nextStep(ready.debugResponse);
      expect(done.debugResponse.nodeResponses.merge.type).toBe('run');
      expect(done.debugResponse.entryNodeIds).toEqual([]);
    }
  );
});

describe('dispatchWorkFlow explicit stop lifecycle', () => {
  const chatSource = { sourceType: ChatSourceTypeEnum.app, sourceId: '507f1f77bcf86cd799439012' };
  const params = { ...chatSource, chatId: 'stop-lifecycle-chat' };
  const createParams = (apiVersion?: 'v1' | 'v2'): Parameters<typeof dispatchWorkFlow>[0] => ({
    apiVersion,
    chatId: params.chatId,
    responseChatItemId: 'stop-lifecycle-round',
    mode: 'chat',
    runningAppInfo: {
      ...chatSource,
      name: 'Test',
      teamId: chatSource.sourceId,
      tmbId: chatSource.sourceId
    },
    runningUserInfo: {
      username: 'test-user',
      teamName: 'Test team',
      memberName: 'Test member',
      contact: '',
      teamId: chatSource.sourceId,
      tmbId: chatSource.sourceId,
      externalProvider: {}
    },
    uid: chatSource.sourceId,
    runtimeNodes: [{ ...createNode('start', FlowNodeTypeEnum.workflowStart), isEntry: true }],
    runtimeEdges: [],
    variables: {},
    query: [],
    histories: [],
    stream: false,
    maxFileAmount: 20,
    maxBytesPerFile: 1024,
    concatUsage: vi.fn(),
    resourceContext: { isRoot: false, resourceMap: new Map() },
    nodeResponseWriteConfig: { persistToDb: false, retainInMemory: true }
  });

  beforeEach(() => {
    vi.spyOn(teamLimit, 'checkTeamAIPoints').mockResolvedValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each([undefined, 'v2'] as const)(
    'honors an early stop for API version %s, preserves configured store variables, and cleans up before returning',
    async (version) => {
      await setAgentRuntimeStop(params);
      const start = vi.spyOn(callbackMap, FlowNodeTypeEnum.workflowStart);

      const result = await dispatchWorkFlow({
        ...createParams(version),
        variables: { customer: 'alice', ephemeralExtra: 'ignored' },
        chatConfig: {
          variables: [
            {
              key: 'customer',
              type: VariableInputEnum.input,
              valueType: WorkflowIOValueTypeEnum.string
            } as any
          ]
        }
      });

      expect(start).not.toHaveBeenCalled();
      expect(result.stopped).toBe(true);
      expect(result[DispatchNodeResponseKeyEnum.runTimes]).toBe(0);
      expect(result[DispatchNodeResponseKeyEnum.newVariables]).toEqual({ customer: 'alice' });
      expect(await shouldWorkflowStop(params)).toBe(false);
    }
  );

  it('initializes root memory from histories before running nodes and preserves untouched memories', async () => {
    const baseline = { untouched: { value: 'history' } };
    let observed = false;
    vi.spyOn(callbackMap, FlowNodeTypeEnum.workflowStart).mockImplementationOnce(async (props) => {
      expect(props).not.toHaveProperty('memoryContext');
      expect(getWorkflowContext().memoryContext.toRecord()).toEqual(baseline);
      observed = true;
      return { system_memories: { updated: { value: 42 } } };
    });
    const result = await dispatchWorkFlow({
      ...createParams(),
      histories: [
        { obj: ChatRoleEnum.AI, value: [{ text: { content: 'previous' } }], memories: baseline }
      ]
    });
    expect(observed).toBe(true);
    expect(result.system_memories).toEqual({ ...baseline, updated: { value: 42 } });
  });

  it('keeps a headless run alive after response close and stops on the shared Redis signal', async () => {
    const res = new EventEmitter();
    let callbackCompleted = false;
    const start = vi
      .spyOn(callbackMap, FlowNodeTypeEnum.workflowStart)
      .mockImplementationOnce(async () => {
        const { checkIsStopping } = getWorkflowContext();
        res.emit('close');
        expect(checkIsStopping()).toBe(false);
        await setAgentRuntimeStop(params);
        await vi.waitFor(() => expect(checkIsStopping()).toBe(true));
        callbackCompleted = true;
        return {};
      });

    await dispatchWorkFlow({ ...createParams(), res: res as any });

    expect(start).toHaveBeenCalledOnce();
    expect(callbackCompleted).toBe(true);
    expect(await shouldWorkflowStop(params)).toBe(false);
  });

  it('cleans up the stop monitor if initialization fails', async () => {
    const error = new Error('points unavailable');
    vi.mocked(teamLimit.checkTeamAIPoints).mockRejectedValueOnce(error);
    const read = vi.spyOn(WorkflowStopSignalCache.prototype, 'isStopping');
    const clear = vi.spyOn(WorkflowStopSignalCache.prototype, 'clear');

    await expect(dispatchWorkFlow(createParams())).rejects.toBe(error);
    expect(clear).toHaveBeenCalledOnce();
    const count = read.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(read).toHaveBeenCalledTimes(count);
  });

  it('strips failure details on non-moderation node error during stop and reports stopped in dispatchWorkFlow', async () => {
    const originalTool = callbackMap[FlowNodeTypeEnum.tool];
    const node = createNode('tool-normal-stop', FlowNodeTypeEnum.tool);
    node.isEntry = true;
    callbackMap[FlowNodeTypeEnum.tool] = vi.fn(async () => {
      await setAgentRuntimeStop(params);
      throw new Error('Request aborted by stop');
    });

    try {
      const result = await dispatchWorkFlow({
        ...createParams('v2'),
        runtimeNodes: [node]
      });

      expect(result.stopped).toBe(true);
      expect(result.workflowRuntimeSummary.errorCount).toBe(0);
      expect(result.flatNodeResponses?.[0]?.error).toBeUndefined();
      expect(result.flatNodeResponses?.[0]?.errorText).toBeUndefined();
    } finally {
      callbackMap[FlowNodeTypeEnum.tool] = originalTool;
    }
  });

  it('propagates closeWorkflowSinks persistence error on ordinary failure while preserving primary unrecoverable persistence error', async () => {
    const closeErr = new DbTransactionOutcomeUnknownError(
      Object.assign(new Error('tx outcome unknown'), { errno: 6225 })
    );
    vi.spyOn(WorkflowQueue.prototype, 'run').mockRejectedValueOnce(new Error('ordinary node fail'));
    vi.spyOn(WorkflowNodeResponseWriter.prototype, 'close').mockRejectedValueOnce(closeErr);
    await expect(dispatchWorkFlow(createParams())).rejects.toBe(closeErr);

    const primaryErr = new DbTransactionOutcomeUnknownError(
      Object.assign(new Error('primary tx unknown'), { errno: 6225 })
    );
    vi.spyOn(WorkflowQueue.prototype, 'run').mockRejectedValueOnce(primaryErr);
    vi.spyOn(WorkflowNodeResponseWriter.prototype, 'close').mockRejectedValueOnce(
      new Error('secondary close fail')
    );
    await expect(dispatchWorkFlow(createParams())).rejects.toBe(primaryErr);

    const seenGuards: Array<boolean | undefined> = [];
    vi.spyOn(WorkflowQueue.prototype, 'run').mockImplementation(async () => {
      seenGuards.push(getWorkflowContext().runtimeControl.guardParentChat);
    });
    const baseP = createParams();
    for (const ov of [
      { nodeResponseWriteConfig: { persistToDb: true, retainInMemory: false } },
      {
        chatId: NO_RECORD_CHAT_ID,
        nodeResponseWriteConfig: { persistToDb: true, retainInMemory: false }
      },
      { nodeResponseWriteConfig: { persistToDb: false, retainInMemory: false } },
      {
        nodeResponseWriteConfig: {
          persistToDb: true,
          retainInMemory: false,
          guardParentChat: false
        }
      }
    ]) {
      await dispatchWorkFlow({ ...baseP, ...ov });
    }
    expect(seenGuards).toEqual([true, undefined, undefined, undefined]);
  });

  it('batches query, human history, and AI-only history preview URL signing across dispatchWorkFlow while deduplicating repeats and skipping unauthorized keys', async () => {
    const [
      { S3ChatSource, createChatFilePreviewUrlGetter: actualCreateChatFilePreviewUrlGetter },
      { S3BaseBucket }
    ] = await Promise.all([
      vi.importActual<typeof import('@fastgpt/service/common/s3/sources/chat')>(
        '@fastgpt/service/common/s3/sources/chat'
      ),
      vi.importActual<typeof import('@fastgpt/service/common/s3/buckets/base')>(
        '@fastgpt/service/common/s3/buckets/base'
      )
    ]);

    const keyPrefix = `chat/app/${chatSource.sourceId}/${chatSource.sourceId}/${params.chatId}/file`;
    const queryKeys = [`${keyPrefix}/${'1'.repeat(32)}.pdf`, `${keyPrefix}/${'2'.repeat(32)}.pdf`];
    const humanHistoryKeys = [
      `${keyPrefix}/${'3'.repeat(32)}.pdf`,
      `${keyPrefix}/${'4'.repeat(32)}.pdf`
    ];
    const aiOnlyKeys = [`${keyPrefix}/${'5'.repeat(32)}.pdf`, `${keyPrefix}/${'6'.repeat(32)}.pdf`];
    const expiredKey = `${keyPrefix}/${'7'.repeat(32)}.pdf`;
    const unauthorizedKey = `chat/app/${chatSource.sourceId}/${chatSource.sourceId}/other-chat/file/${'8'.repeat(32)}.pdf`;

    const savedPublicUrl = getTestInstanceConfig().site.publicUrl;
    getTestInstanceConfig().site.publicUrl = 'https://app.example.com';

    const notFoundError = Object.assign(new Error('NotFound'), {
      name: 'NotFound',
      $metadata: { httpStatusCode: 404 }
    });
    const privateBucket = global.s3BucketMap[S3Buckets.private];
    const headSpy = vi
      .spyOn(privateBucket.client, 'getObjectMetadata')
      .mockImplementation(async ({ key }) => {
        if (key === expiredKey) {
          throw notFoundError;
        }
        return {
          bucket: S3Buckets.private,
          key,
          contentLength: 64,
          contentType: 'application/pdf',
          metadata: { originFilename: encodeURIComponent(`origin-${key.slice(-8)}`) }
        };
      });
    const findAliasSpy = vi.spyOn(s3DownloadAliasService, 'findByAliasKeysWithServerTime');
    const createAliasManySpy = vi.spyOn(s3DownloadAliasService, 'createMany');

    const chatSourceInstance = new S3ChatSource();
    chatSourceInstance.getFileMetadata = S3BaseBucket.prototype.getFileMetadata.bind(privateBucket);
    chatSourceInstance.createExternalUrl =
      S3BaseBucket.prototype.createExternalUrl.bind(chatSourceInstance);
    chatSourceInstance.createExternalUrls =
      S3BaseBucket.prototype.createExternalUrls.bind(chatSourceInstance);
    const originalChatBucket = global.chatBucket;
    global.chatBucket = chatSourceInstance;
    const getterSpy = vi
      .spyOn(chatS3SourceModule, 'createChatFilePreviewUrlGetter')
      .mockImplementation(actualCreateChatFilePreviewUrlGetter);

    let observedQuery: UserChatItemValueItemType[] | undefined;
    let observedHistories: ChatItemMiniType[] | undefined;
    vi.spyOn(callbackMap, FlowNodeTypeEnum.workflowStart).mockImplementationOnce(async (props) => {
      observedQuery = props.query;
      observedHistories = props.histories;
      return {};
    });

    try {
      const histories: HistoricalChatItemType[] = [
        {
          obj: ChatRoleEnum.Human,
          value: [
            {
              file: {
                type: ChatFileTypeEnum.document,
                name: 'history-0.pdf',
                key: humanHistoryKeys[0]!,
                url: ''
              }
            },
            {
              file: {
                type: ChatFileTypeEnum.document,
                name: 'history-1.pdf',
                key: humanHistoryKeys[1]!,
                url: ''
              }
            },
            {
              file: {
                type: ChatFileTypeEnum.document,
                name: 'expired.pdf',
                key: expiredKey,
                url: ''
              }
            },
            {
              file: {
                type: ChatFileTypeEnum.document,
                name: 'forbidden.pdf',
                key: unauthorizedKey,
                url: ''
              }
            }
          ]
        },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              inputContext: {
                content: [
                  // 重复引用 query 与 human 历史中已签发的 key，应直接复用缓存不再查库
                  {
                    type: 'file_url',
                    key: queryKeys[0]!,
                    name: 'query-0.pdf',
                    url: 'https://old/query-0',
                    fileType: ChatFileTypeEnum.document
                  },
                  {
                    type: 'file_url',
                    key: humanHistoryKeys[0]!,
                    name: 'history-0.pdf',
                    url: 'https://old/history-0',
                    fileType: ChatFileTypeEnum.document
                  },
                  {
                    type: 'file_url',
                    key: aiOnlyKeys[0]!,
                    name: 'ai-0.pdf',
                    url: 'https://old/ai-0',
                    fileType: ChatFileTypeEnum.document
                  },
                  {
                    type: 'file_url',
                    key: aiOnlyKeys[1]!,
                    name: 'ai-1.pdf',
                    url: 'https://old/ai-1',
                    fileType: ChatFileTypeEnum.document
                  },
                  {
                    type: 'file_url',
                    key: unauthorizedKey,
                    name: 'forbidden.pdf',
                    url: 'https://old/forbidden',
                    fileType: ChatFileTypeEnum.document
                  },
                  { type: 'text', text: 'done' }
                ]
              },
              text: { content: 'answer' }
            }
          ]
        }
      ];

      await dispatchWorkFlow({
        ...createParams('v2'),
        query: [
          {
            file: {
              type: ChatFileTypeEnum.document,
              name: 'query-0.pdf',
              key: queryKeys[0]!,
              url: ''
            }
          },
          {
            file: {
              type: ChatFileTypeEnum.document,
              name: 'query-1.pdf',
              key: queryKeys[1]!,
              url: ''
            }
          }
        ],
        histories
      });

      // 按阶段分组批量查询：query 2 个、Human 历史 2 个、AI 历史新增 2 个；重复引用与越权/过期文件不产生额外查库。
      expect(findAliasSpy.mock.calls.map(([arg]) => arg.aliasKeys.length)).toEqual([2, 2, 2]);
      expect(headSpy.mock.calls.map(([arg]) => arg.key)).not.toContain(unauthorizedKey);
      expect(
        createAliasManySpy.mock.calls.flatMap(([arg]) => arg.items.map((item) => item.objectKey))
      ).toEqual([...queryKeys, ...humanHistoryKeys, ...aiOnlyKeys]);

      const signedUrlPattern = expect.stringMatching(/^https:\/\/app\.example\.com\//);
      expect(observedQuery).toEqual([
        {
          file: {
            type: ChatFileTypeEnum.document,
            name: 'query-0.pdf',
            key: queryKeys[0]!,
            url: signedUrlPattern
          }
        },
        {
          file: {
            type: ChatFileTypeEnum.document,
            name: 'query-1.pdf',
            key: queryKeys[1]!,
            url: signedUrlPattern
          }
        }
      ]);

      expect(observedHistories).toHaveLength(2);
      const runtimeHuman = observedHistories?.[0];
      const runtimeAi = observedHistories?.[1];
      expect(runtimeHuman?.obj).toBe(ChatRoleEnum.Human);
      if (runtimeHuman?.obj === ChatRoleEnum.Human) {
        expect(runtimeHuman.value).toEqual([
          {
            file: {
              type: ChatFileTypeEnum.document,
              name: 'history-0.pdf',
              key: humanHistoryKeys[0]!,
              url: signedUrlPattern
            }
          },
          {
            file: {
              type: ChatFileTypeEnum.document,
              name: 'history-1.pdf',
              key: humanHistoryKeys[1]!,
              url: signedUrlPattern
            }
          }
        ]);
      }

      expect(runtimeAi?.obj).toBe(ChatRoleEnum.AI);
      if (runtimeAi?.obj === ChatRoleEnum.AI && runtimeHuman?.obj === ChatRoleEnum.Human) {
        expect(runtimeAi.value[0]?.inputContext?.content).toEqual([
          {
            type: 'file_url',
            key: queryKeys[0]!,
            name: 'query-0.pdf',
            url: observedQuery?.[0]?.file?.url,
            fileType: ChatFileTypeEnum.document
          },
          {
            type: 'file_url',
            key: humanHistoryKeys[0]!,
            name: 'history-0.pdf',
            url: runtimeHuman.value[0]?.file?.url,
            fileType: ChatFileTypeEnum.document
          },
          {
            type: 'file_url',
            key: aiOnlyKeys[0]!,
            name: 'ai-0.pdf',
            url: signedUrlPattern,
            fileType: ChatFileTypeEnum.document
          },
          {
            type: 'file_url',
            key: aiOnlyKeys[1]!,
            name: 'ai-1.pdf',
            url: signedUrlPattern,
            fileType: ChatFileTypeEnum.document
          },
          { type: 'text', text: 'done' }
        ]);
      }
    } finally {
      getTestInstanceConfig().site.publicUrl = savedPublicUrl;
      getterSpy.mockRestore();
      headSpy.mockRestore();
      findAliasSpy.mockRestore();
      createAliasManySpy.mockRestore();
      global.chatBucket = originalChatBucket;
    }
  });
});

describe('dispatchWorkFlow entry context isolation', () => {
  it.each([true, false])('stream=%s 时隔离入口参数，并保留断连检测和文件限额', async (stream) => {
    const { teamId, tmbId } = await getUser('workflow-http-context');
    const req = Object.assign(new EventEmitter(), {
      aborted: false,
      socket: new EventEmitter()
    });
    const res = Object.assign(new EventEmitter(), {
      closed: false,
      destroyed: false,
      writableEnded: false,
      writableFinished: false,
      headersSent: false,
      setHeader: vi.fn(),
      end: vi.fn()
    });
    const workflowStreamResponse = getWorkflowResponseWrite({
      res: res as any,
      detail: true,
      streamResponse: stream
    });
    initWorkflowSseResponse({ res: res as any, stream, responseWrite: workflowStreamResponse });

    const nodeType = stream ? FlowNodeTypeEnum.agent : FlowNodeTypeEnum.textEditor;
    const node = createNode('http-context-node', nodeType);
    node.isEntry = true;
    const agentSandboxPrepareActions: Parameters<
      typeof dispatchWorkFlow
    >[0]['agentSandboxPrepareActions'] = stream ? [async (context) => context] : undefined;
    const concatUsage = vi.fn();
    const executionContexts: Record<string, unknown>[] = [];
    const fileContexts: ReturnType<typeof getWorkflowFileContext>[] = [];
    const stoppingStates: boolean[] = [];
    const variableValues: unknown[] = [];
    const responseScopes: ReturnType<typeof getWorkflowContext>['nodeResponseSink'][] = [];
    const runtimeControls: ReturnType<typeof getWorkflowContext>['runtimeControl'][] = [];
    const previousConfig = global.systemInstanceConfig;
    const entryBudget = stream ? 2 : 3;
    const entryBudgetSnapshots: number[] = [];
    const originalRun = WorkflowContext.run.bind(WorkflowContext);
    const contextRun = vi.spyOn(WorkflowContext, 'run').mockImplementation((store, fn, ...rest) => {
      entryBudgetSnapshots.push(store.runtimeControl.budget.remainingSteps);
      return originalRun(store, fn, ...rest);
    });
    const responseSinkFactory = vi.spyOn(
      WorkflowNodeResponse,
      'createWorkflowEntryNodeResponseSink'
    );
    const activeSpan = vi.spyOn(Tracing, 'withActiveSpan');
    const callback = vi.spyOn(callbackMap, nodeType).mockImplementation(async (props) => {
      executionContexts.push(props);
      props.usagePush([{ moduleName: 'context test', totalPoints: 2 }]);
      fileContexts.push(getWorkflowFileContext());
      stoppingStates.push(getWorkflowContext().checkIsStopping());
      variableValues.push(getWorkflowContext().variableContext.get('chatId'));
      responseScopes.push(getWorkflowContext().nodeResponseSink);
      const currentControl = getWorkflowContext().runtimeControl;
      runtimeControls.push({ ...currentControl, budget: { ...currentControl.budget } });
      res.emit('close');
      stoppingStates.push(getWorkflowContext().checkIsStopping());
      return {};
    });

    try {
      global.systemInstanceConfig = resolveSystemInstanceConfig({
        performance: { workflow: { maxRunTimes: entryBudget } }
      });
      const result = await dispatchWorkFlow({
        req: req as any,
        res: res as any,
        apiVersion: 'v1',
        responseAllData: stream,
        responseDetail: !stream,
        mode: 'test',
        uid: tmbId,
        runningAppInfo: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: '507f1f77bcf86cd799439120',
          teamId,
          tmbId,
          name: 'HTTP context isolation'
        },
        runningUserInfo: await getRunningUserInfoByTmbId(tmbId),
        chatId: 'http-context-chat',
        responseChatItemId: 'http-context-response',
        histories: [],
        query: [],
        variables: {},
        runtimeNodes: [node],
        runtimeEdges: [],
        maxFileAmount: 5,
        maxBytesPerFile: 1024,
        stream,
        workflowStreamResponse,
        concatUsage,
        agentSandboxPrepareActions,
        // 模拟入口扩展或旧调用方夹带的字段；类型收敛不能代替运行时正向选择。
        ...{ unexpectedEntryField: 'must not reach callback' },
        nodeResponseWriteConfig: { persistToDb: false, retainInMemory: false },
        resourceContext: { teamId, isRoot: false, resourceMap: new Map() }
      });

      expect(executionContexts).toHaveLength(1);
      expect(Object.keys(executionContexts[0]).sort()).toEqual(
        [
          'lang',
          'requestOrigin',
          'timezone',
          'externalProvider',
          'runningAppInfo',
          'runningUserInfo',
          'uid',
          'chatId',
          'responseChatItemId',
          'histories',
          'query',
          'chatConfig',
          'stream',
          'retainDatasetCite',
          'nodeResponseParentId',
          'usageId',
          'agentSandboxPrepareActions',
          'node',
          'runtimeNodes',
          'runtimeNodesMap',
          'runtimeEdges',
          'params',
          'usagePush',
          'nodeSummary'
        ].sort()
      );
      expect(executionContexts[0].agentSandboxPrepareActions).toBe(agentSandboxPrepareActions);
      expect(executionContexts[0].node).toBe(node);
      expect(concatUsage).toHaveBeenCalledExactlyOnceWith([
        { moduleName: 'context test', totalPoints: 2 }
      ]);
      expect(variableValues).toEqual(['http-context-chat']);
      // 入口激活流程 Context 时持有初始预算；进入节点 callback 前已同步预扣 1 步。
      expect(contextRun).toHaveBeenCalledTimes(2);
      expect(entryBudgetSnapshots).toEqual([entryBudget, entryBudget - 1]);
      expect(runtimeControls[0]).toMatchObject({
        mode: 'test',
        callStack: [{ kind: 'root', appId: '507f1f77bcf86cd799439120' }],
        budget: expect.objectContaining({ remainingSteps: entryBudget - 1 })
      });
      expect(responseScopes[0].workflowRuntimeSummary).toBe(result.workflowRuntimeSummary);
      expect(fileContexts[0]?.limits).toEqual({ maxFileAmount: 5, maxBytesPerFile: 1024 });
      expect(stoppingStates).toEqual([false, true]);
      expect(responseSinkFactory).toHaveBeenCalledWith(
        expect.objectContaining({
          apiVersion: 'v1',
          responseAllData: stream,
          responseDetail: !stream
        })
      );
      expect(activeSpan).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'workflow.run',
          attributes: expect.objectContaining({ 'fastgpt.workflow.app_version': 'v1' })
        }),
        expect.any(Function)
      );
      expect(res.setHeader).toHaveBeenCalledTimes(stream ? 5 : 0);
    } finally {
      global.systemInstanceConfig = previousConfig;
      activeSpan.mockRestore();
      responseSinkFactory.mockRestore();
      contextRun.mockRestore();
      callback.mockRestore();
      res.emit('close');
    }
  });
});

describe('createClientAbortTracker', () => {
  const mockRes = (overrides: Record<string, any> = {}) => {
    const res = new EventEmitter() as any;
    Object.assign(res, {
      closed: false,
      destroyed: false,
      errored: null,
      writableAborted: false,
      writableEnded: false,
      writableFinished: false,
      ...overrides
    });
    return res;
  };

  const mockReq = () => {
    const req = new EventEmitter() as any;
    req.aborted = false;
    req.socket = new EventEmitter() as any;
    req.socket.destroyed = false;
    return req;
  };

  const mockSocketError = (code: string) => Object.assign(new Error(code), { code });

  it('响应正常结束后 close，不应判定为客户端 abort', () => {
    const req = mockReq();
    const res = mockRes({ writableEnded: true, writableFinished: true });
    const tracker = createClientAbortTracker({ req, res });

    res.closed = true;
    res.emit('close');

    expect(tracker.isClientAborted()).toBe(false);
    tracker.cleanup();
  });

  it('响应未正常结束且无服务端错误时 close，应作为客户端 abort fallback', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    res.emit('close');

    expect(tracker.isClientAborted()).toBe(true);
    tracker.cleanup();
  });

  it('响应未结束且连接已断开时 close，应作为客户端 abort fallback', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    req.socket.destroyed = true;
    res.emit('close');

    expect(tracker.isClientAborted()).toBe(true);
    tracker.cleanup();
  });

  it('响应 writableAborted 但没有 close，不应判定为用户主动 abort', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    res.writableAborted = true;

    expect(tracker.isClientAborted()).toBe(false);
    tracker.cleanup();
  });

  it('socket 单独关闭不应判定为当前请求 abort', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    req.socket.emit('close');

    expect(tracker.isClientAborted()).toBe(false);
    tracker.cleanup();
  });

  it('请求 aborted 时应判定为客户端 abort', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    req.emit('aborted');

    expect(tracker.isClientAborted()).toBe(true);
    tracker.cleanup();
  });

  it('请求 aborted 后响应再 close，仍应保持用户主动 abort 状态', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    req.emit('aborted');
    res.destroyed = true;
    res.emit('close');

    expect(tracker.isClientAborted()).toBe(true);
    tracker.cleanup();
  });

  it('响应 destroyed 后再观察到请求 aborted，仍应判定为用户主动 abort', () => {
    const req = mockReq();
    const res = mockRes({ destroyed: true });
    const tracker = createClientAbortTracker({ req, res });

    req.emit('aborted');

    expect(tracker.isClientAborted()).toBe(true);
    tracker.cleanup();
  });

  it('socket error 后触发请求 aborted，不应判定为用户主动 abort', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    req.socket.emit('error', new Error('server socket error'));
    req.emit('aborted');

    expect(tracker.isClientAborted()).toBe(false);
    tracker.cleanup();
  });

  it('客户端 reset 类 socket error 后触发请求 aborted，应判定为用户主动 abort', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    req.socket.emit('error', mockSocketError('ECONNRESET'));
    req.emit('aborted');

    expect(tracker.isClientAborted()).toBe(true);
    tracker.cleanup();
  });

  it('客户端 reset 类 socket error 后响应 close，应作为客户端 abort fallback', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    req.socket.emit('error', mockSocketError('EPIPE'));
    res.emit('close');

    expect(tracker.isClientAborted()).toBe(true);
    tracker.cleanup();
  });

  it('响应 close 后再触发服务端 socket error，应回滚客户端 abort fallback', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    res.emit('close');
    req.socket.emit('error', new Error('server socket error'));

    expect(tracker.isClientAborted()).toBe(false);
    tracker.cleanup();
  });

  it('响应错误触发请求 aborted，不应判定为用户主动 abort', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    res.emit('error', new Error('server response error'));
    req.emit('aborted');

    expect(tracker.isClientAborted()).toBe(false);
    tracker.cleanup();
  });

  it('响应 close 后再触发响应 error，应回滚客户端 abort fallback', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    res.emit('close');
    res.emit('error', new Error('server response error'));

    expect(tracker.isClientAborted()).toBe(false);
    tracker.cleanup();
  });

  it('响应错误后 close，不应判定为用户主动 abort', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    res.emit('error', new Error('server response error'));
    res.emit('close');

    expect(tracker.isClientAborted()).toBe(false);
    tracker.cleanup();
  });

  it('响应 finish 后 close，不应受 closed 状态误判', () => {
    const req = mockReq();
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    res.emit('finish');
    res.closed = true;
    res.emit('close');

    expect(tracker.isClientAborted()).toBe(false);
    tracker.cleanup();
  });

  it('创建 tracker 前只有 closed，不应通过快照判定为客户端 abort', () => {
    const req = mockReq();
    const res = mockRes({ closed: true });
    const tracker = createClientAbortTracker({ req, res });

    expect(tracker.isClientAborted()).toBe(false);
    tracker.cleanup();
  });

  it('创建 tracker 前连接已经断开，不应通过快照判定为用户主动 abort', () => {
    const req = mockReq();
    req.socket.destroyed = true;
    const res = mockRes({ closed: true });
    const tracker = createClientAbortTracker({ req, res });

    expect(tracker.isClientAborted()).toBe(false);
    tracker.cleanup();
  });

  it('创建 tracker 前请求已 aborted，应通过快照判定为用户主动 abort', () => {
    const req = mockReq();
    req.aborted = true;
    const res = mockRes();
    const tracker = createClientAbortTracker({ req, res });

    expect(tracker.isClientAborted()).toBe(true);
    tracker.cleanup();
  });

  it('fetch 使用 AbortController 中断 SSE 后，应让 checkIsStopping 变为 true', async () => {
    let resolveServerAbort!: (value: boolean) => void;
    const serverAbort = new Promise<boolean>((resolve) => {
      resolveServerAbort = resolve;
    });

    const server = createServer((req, res) => {
      const tracker = createClientAbortTracker({ req, res: res as any });
      const checkIsStopping = () => tracker.isClientAborted();

      res.writeHead(200, {
        Connection: 'keep-alive',
        'Content-Type': 'text/event-stream;charset=utf-8',
        'Cache-Control': 'no-cache, no-transform'
      });
      res.write('data: first\n\n');

      res.on('close', () => {
        const aborted = checkIsStopping();
        tracker.cleanup();
        resolveServerAbort(aborted);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sse`, {
        signal: controller.signal
      });
      reader = response.body?.getReader();
      expect(reader).toBeDefined();

      const firstChunk = await reader!.read();
      expect(firstChunk.done).toBe(false);

      controller.abort();
      await reader!.read().catch(() => undefined);

      expect(await waitWithTimeout(serverAbort, 3000, 'server abort signal')).toBe(true);
    } finally {
      await reader?.cancel().catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('服务端 socket 异常关闭长连接时，不应让 checkIsStopping 误判为 true', async () => {
    let resolveServerAbort!: (value: boolean) => void;
    const serverAbort = new Promise<boolean>((resolve) => {
      resolveServerAbort = resolve;
    });

    const server = createServer((req, res) => {
      const tracker = createClientAbortTracker({ req, res: res as any });
      const checkIsStopping = () => tracker.isClientAborted();

      res.writeHead(200, {
        Connection: 'keep-alive',
        'Content-Type': 'text/event-stream;charset=utf-8',
        'Cache-Control': 'no-cache, no-transform'
      });
      res.write('data: first\n\n');

      const destroyTimer = setTimeout(() => {
        req.socket.destroy(new Error('server socket unstable close'));
      }, 10);

      res.on('close', () => {
        clearTimeout(destroyTimer);
        const aborted = checkIsStopping();
        tracker.cleanup();
        resolveServerAbort(aborted);
      });
    });

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/sse`);
      reader = response.body?.getReader();
      expect(reader).toBeDefined();

      const firstChunk = await reader!.read();
      expect(firstChunk.done).toBe(false);
      await reader!.read().catch(() => undefined);

      expect(await waitWithTimeout(serverAbort, 3000, 'server abort signal')).toBe(false);
    } finally {
      await reader?.cancel().catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe('getWorkflowNodeRunParams', () => {
  const createVariableState = (variables: Record<string, unknown> = {}) => {
    let toRuntimeRecordCount = 0;
    const state: WorkflowVariableStateLike = {
      get: (key) => variables[key],
      set: async (key, value) => {
        variables[key] = value;
        return value;
      },
      getStoreValue: (key) => variables[key],
      getFileStoreValueByRuntimeUrl: () => undefined,
      toRuntimeRecord: () => {
        toRuntimeRecordCount += 1;
        return { ...variables };
      },
      toStoreRecord: () => ({ ...variables }),
      clone: () => createVariableState({ ...variables }).state
    };

    return {
      state,
      getToRuntimeRecordCount: () => toRuntimeRecordCount
    };
  };

  it.each([FlowNodeTypeEnum.userSelect, FlowNodeTypeEnum.formInput])(
    'uses the default configuration when %s has a null option value',
    (flowNodeType) => {
      const node = createNode('choices', flowNodeType);
      const isUserSelect = flowNodeType === FlowNodeTypeEnum.userSelect;
      const key = isUserSelect
        ? NodeInputKeyEnum.userSelectOptions
        : NodeInputKeyEnum.userInputForms;
      const listReference = [[VARIABLE_NODE_ID, 'options']];
      const defaultValue = isUserSelect
        ? listReference
        : [
            {
              type: FlowNodeInputTypeEnum.select,
              listInputType: FlowNodeInputTypeEnum.reference,
              listReference
            }
          ];
      const input = {
        key,
        label: 'Options',
        renderTypeList: [
          isUserSelect ? FlowNodeInputTypeEnum.reference : FlowNodeInputTypeEnum.custom
        ],
        valueType: WorkflowIOValueTypeEnum.any,
        value: null,
        defaultValue,
        debugValueOverride: true
      };
      node.inputs = [input];
      const runtimeArgs = {
        node,
        runtimeNodesMap: new Map(),
        variableState: createVariableState().state
      };

      expect(getWorkflowNodeRunParams(runtimeArgs)[key]).toEqual(defaultValue);
      expect(getWorkflowNodeRunParams({ ...runtimeArgs, isDebugMode: true })[key]).toBeNull();
    }
  );

  it('resolves the same whole-filter reference in Agent inputs and legacy nested settings', () => {
    const filterJson = '{"tags":{"$and":[{"department":{"$in":["finance"]}}]}}';
    const node = createNode('agent', FlowNodeTypeEnum.agent);
    const reference = [VARIABLE_NODE_ID, 'filterJson'];
    node.inputs = [
      {
        key: NodeInputKeyEnum.collectionFilterMatch,
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.hidden, FlowNodeInputTypeEnum.reference],
        selectedType: FlowNodeInputTypeEnum.reference,
        valueType: WorkflowIOValueTypeEnum.string,
        value: reference
      },
      {
        key: NodeInputKeyEnum.datasetParams,
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.hidden],
        value: { datasets: [{ datasetId: 'dataset-1' }], collectionFilterMatch: reference }
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map(),
      variableState: createVariableState({ filterJson }).state
    });
    expect(params[NodeInputKeyEnum.collectionFilterMatch]).toBe(filterJson);
    expect(params[NodeInputKeyEnum.datasetParams]).toEqual({
      datasets: [{ datasetId: 'dataset-1' }],
      collectionFilterMatch: filterJson
    });
  });

  it('静态 input 不应构造 runtimeVariables', () => {
    const variableState = createVariableState({ name: 'Ada' });
    const node = createNode('node1', FlowNodeTypeEnum.textEditor);
    node.inputs = [
      {
        key: NodeInputKeyEnum.textareaInput,
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.textarea],
        value: 'plain text',
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map(),
      variableState: variableState.state
    });

    expect(params[NodeInputKeyEnum.textareaInput]).toBe('plain text');
    expect(variableState.getToRuntimeRecordCount()).toBe(0);
  });

  it('普通 value 对象转成 JSON，密码输入保留 secret wrapper', () => {
    const node = createNode('node1', FlowNodeTypeEnum.textEditor);
    node.inputs = [
      {
        key: 'plainValue',
        label: 'Plain value',
        renderTypeList: [FlowNodeInputTypeEnum.input],
        value: { value: 'hello' },
        valueType: WorkflowIOValueTypeEnum.string
      },
      {
        key: 'secretValue',
        label: 'Secret value',
        renderTypeList: [FlowNodeInputTypeEnum.password],
        value: { value: 'token' },
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map(),
      variableState: createVariableState().state
    });

    expect(params.plainValue).toBe('{"value":"hello"}');
    expect(params.secretValue).toEqual({ value: 'token' });
  });

  it('密码输入的 ref 会解析为节点输出或工作流变量值', () => {
    const variableState = createVariableState({ workflowToken: 'variable-token' });
    const node = createNode('target', FlowNodeTypeEnum.textEditor);
    node.inputs = [
      {
        key: 'nodeSecret',
        label: 'Node secret',
        renderTypeList: [FlowNodeInputTypeEnum.password],
        value: { ref: ['source', 'token'] },
        valueType: WorkflowIOValueTypeEnum.string
      },
      {
        key: 'variableSecret',
        label: 'Variable secret',
        renderTypeList: [FlowNodeInputTypeEnum.password],
        value: { ref: [VARIABLE_NODE_ID, 'workflowToken'] },
        valueType: WorkflowIOValueTypeEnum.string
      },
      {
        key: 'missingSecret',
        label: 'Missing secret',
        renderTypeList: [FlowNodeInputTypeEnum.password],
        value: { ref: ['missing-node', 'token'] },
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];
    const sourceNode = createNode('source', FlowNodeTypeEnum.textEditor);
    sourceNode.outputs = [
      {
        id: 'token',
        key: 'token',
        type: FlowNodeOutputTypeEnum.static,
        value: 'node-token',
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map([['source', sourceNode]]),
      variableState: variableState.state
    });

    expect(params.nodeSecret).toBe('node-token');
    expect(params.variableSecret).toBe('variable-token');
    expect(params.missingSecret).toBeUndefined();
    expect(variableState.getToRuntimeRecordCount()).toBe(1);
  });

  it('plugin input 密码 ref 也会解析为工作流变量值', () => {
    const variableState = createVariableState({ workflowToken: 'variable-token' });
    const node = createNode('plugin-input', FlowNodeTypeEnum.pluginInput);
    node.inputs = [
      {
        key: 'secret',
        label: 'Secret',
        renderTypeList: [FlowNodeInputTypeEnum.password],
        value: { ref: [VARIABLE_NODE_ID, 'workflowToken'] },
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map(),
      variableState: variableState.state
    });

    expect(params.secret).toBe('variable-token');
    expect(variableState.getToRuntimeRecordCount()).toBe(1);
  });

  it('普通变量模板按需构造 runtimeVariables 并完成替换', () => {
    const variableState = createVariableState({ name: 'Ada' });
    const node = createNode('node1', FlowNodeTypeEnum.textEditor);
    node.inputs = [
      {
        key: NodeInputKeyEnum.textareaInput,
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.textarea],
        value: 'Hello {{name}}',
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map(),
      variableState: variableState.state
    });

    expect(params[NodeInputKeyEnum.textareaInput]).toBe('Hello Ada');
    expect(variableState.getToRuntimeRecordCount()).toBe(1);
  });

  it('节点输出模板按需构造 runtimeVariables 并完成替换', () => {
    const variableState = createVariableState({
      unused: {
        toJSON() {
          throw new Error('unused variable should not be stringified');
        }
      }
    });
    const node = createNode('target', FlowNodeTypeEnum.textEditor);
    node.inputs = [
      {
        key: NodeInputKeyEnum.textareaInput,
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.textarea],
        value: 'Result: {{$source.output$}}',
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];
    const sourceNode = createNode('source', FlowNodeTypeEnum.textEditor);
    sourceNode.outputs = [
      {
        id: 'output',
        key: 'output',
        type: FlowNodeOutputTypeEnum.static,
        value: 'done',
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map([['source', sourceNode]]),
      variableState: variableState.state
    });

    expect(params[NodeInputKeyEnum.textareaInput]).toBe('Result: done');
    expect(variableState.getToRuntimeRecordCount()).toBe(1);
  });

  it('纯引用 input 直接解析原始对象', () => {
    const refValue = { nested: true };
    const variableState = createVariableState({ payload: refValue });
    const node = createNode('node1', FlowNodeTypeEnum.textEditor);
    node.inputs = [
      {
        key: 'payload',
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.reference],
        value: [VARIABLE_NODE_ID, 'payload'],
        valueType: WorkflowIOValueTypeEnum.object
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map(),
      variableState: variableState.state
    });

    expect(params.payload).toBe(refValue);
    expect(variableState.getToRuntimeRecordCount()).toBe(1);
  });

  it.each(['previous', 'first'])(
    'visits one incoming bucket per node when a chain refers to the %s node',
    (source) => {
      const nodes = Array.from({ length: 240 }, (_, index) => {
        const node = createNode(String(index), FlowNodeTypeEnum.textEditor);
        node.inputs = [
          {
            key: 'payload',
            label: '',
            renderTypeList: [FlowNodeInputTypeEnum.reference],
            value: [String(source === 'first' ? 0 : index - 1), 'payload'],
            valueType: WorkflowIOValueTypeEnum.number
          }
        ];
        node.outputs = [
          {
            id: 'payload',
            key: 'payload',
            type: FlowNodeOutputTypeEnum.static,
            value: index,
            valueType: WorkflowIOValueTypeEnum.number
          }
        ];
        return node;
      });
      const runtimeNodesMap = new Map(nodes.map((node) => [node.nodeId, node]));
      const graph = createRuntimeReferenceGraph({
        runtimeNodesMap,
        runtimeEdges: nodes
          .slice(1)
          .map((node, index) => createEdge({ source: String(index), target: node.nodeId }))
      });
      const getIncomingEdges = vi.spyOn(graph, 'getIncomingEdges');
      const variableState = createTestVariableContext();
      for (const [index, node] of nodes.slice(1).entries()) {
        expect(
          getWorkflowNodeRunParams({
            node,
            runtimeNodesMap,
            variableState,
            getReferenceGraph: () => graph
          }).payload
        ).toBe(source === 'first' ? 0 : index);
      }
      expect(getIncomingEdges).toHaveBeenCalledTimes(nodes.length - 1);
    }
  );

  it.each([
    { label: 'string', value: 'debug value', valueType: WorkflowIOValueTypeEnum.string },
    { label: 'number', value: 42, valueType: WorkflowIOValueTypeEnum.number },
    { label: 'boolean', value: false, valueType: WorkflowIOValueTypeEnum.boolean },
    { label: 'object', value: { nested: true }, valueType: WorkflowIOValueTypeEnum.object },
    {
      label: 'array',
      value: ['first', 'second'],
      valueType: WorkflowIOValueTypeEnum.arrayString
    }
  ])('preserves $label debug overrides on reference inputs', ({ value, valueType }) => {
    const node = createNode('target', FlowNodeTypeEnum.textEditor);
    node.inputs = [
      Object.assign(
        {
          key: 'payload',
          label: '',
          renderTypeList: [FlowNodeInputTypeEnum.reference],
          selectedType: FlowNodeInputTypeEnum.reference,
          value,
          valueType
        },
        { debugValueOverride: true }
      )
    ];

    expect(
      getWorkflowNodeRunParams({
        node,
        runtimeNodesMap: new Map(),
        variableState: createTestVariableContext(),
        isDebugMode: true
      }).payload
    ).toEqual(value);
  });

  it('keeps legacy unmarked debug literals while clearing a saved reference', () => {
    const value = ['first', 'second'];
    const node = createNode('target', FlowNodeTypeEnum.textEditor);
    const args = {
      node,
      runtimeNodesMap: new Map(),
      variableState: createTestVariableContext(),
      isDebugMode: true,
      getReferenceGraph: () => ({ getIncomingEdges: () => [] })
    };
    const input = {
      key: 'payload',
      label: '',
      renderTypeList: [FlowNodeInputTypeEnum.reference],
      value,
      valueType: WorkflowIOValueTypeEnum.arrayString
    };
    node.inputs = [input];
    expect(getWorkflowNodeRunParams(args).payload).toEqual(value);

    node.inputs = [Object.assign({}, input, { debugValueOverride: false })];
    expect(getWorkflowNodeRunParams(args).payload).toBeUndefined();
  });

  it('同节点引用工具参数时不读取 input value', () => {
    const variableState = createVariableState();
    const node = createNode('code', FlowNodeTypeEnum.code);
    node.inputs = [
      {
        key: 'customParam',
        label: '',
        canEdit: true,
        defaultToAgentGenerated: true,
        renderTypeList: [FlowNodeInputTypeEnum.agentGenerated],
        value: 'agent value',
        valueType: WorkflowIOValueTypeEnum.string
      },
      {
        key: 'codeInput',
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.reference],
        value: ['code', 'customParam'],
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map([['code', node]]),
      variableState: variableState.state
    });

    expect(params.codeInput).toBeUndefined();
  });

  it('跨节点引用工具参数时不读取目标节点 input value', () => {
    const variableState = createVariableState();
    const node = createNode('code', FlowNodeTypeEnum.code);
    const sourceNode = createNode('source', FlowNodeTypeEnum.code);
    node.inputs = [
      {
        key: 'codeInput',
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.reference],
        value: ['source', 'customParam'],
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];
    sourceNode.inputs = [
      {
        key: 'customParam',
        label: '',
        canEdit: true,
        defaultToAgentGenerated: true,
        renderTypeList: [FlowNodeInputTypeEnum.agentGenerated],
        value: 'agent value',
        valueType: WorkflowIOValueTypeEnum.string
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map([
        ['code', node],
        ['source', sourceNode]
      ]),
      variableState: variableState.state
    });

    expect(params.codeInput).toBeUndefined();
  });

  it('dynamic input 保持顶层和动态参数对象同步写入', () => {
    const variableState = createVariableState({ name: 'Ada' });
    const node = createNode('node1', FlowNodeTypeEnum.textEditor);
    node.inputs = [
      {
        key: NodeInputKeyEnum.addInputParam,
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.addInputParam],
        value: undefined
      },
      {
        key: 'dynamicName',
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.input],
        value: '{{name}}',
        valueType: WorkflowIOValueTypeEnum.string,
        canEdit: true
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map(),
      variableState: variableState.state
    });

    expect(params[NodeInputKeyEnum.addInputParam]).toEqual({ dynamicName: 'Ada' });
    expect(params.dynamicName).toBe('Ada');
  });

  it('标签过滤条件行会解析行内引用并编成 tags JSON', () => {
    const variableState = createVariableState({ price: 18 });
    const node = createNode('search', FlowNodeTypeEnum.datasetSearchNode);
    node.inputs = [
      {
        key: NodeInputKeyEnum.collectionFilterMatch,
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.datasetTagFilter, FlowNodeInputTypeEnum.reference],
        valueType: WorkflowIOValueTypeEnum.string,
        value: {
          logic: 'AND',
          conditions: [
            {
              tag: 'price',
              tagType: 'number',
              op: '$gte',
              valueMode: 'reference',
              value: [VARIABLE_NODE_ID, 'price']
            }
          ]
        }
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map(),
      variableState: variableState.state
    });

    expect(params[NodeInputKeyEnum.collectionFilterMatch]).toBe(
      JSON.stringify({ tags: { $and: [{ price: { $gte: 18 } }] } })
    );
    expect(variableState.getToRuntimeRecordCount()).toBe(1);
  });

  it('标签过滤关闭时，collectionFilterMatch 解析为 undefined', () => {
    const node = createNode('search', FlowNodeTypeEnum.datasetSearchNode);
    node.inputs = [
      {
        key: NodeInputKeyEnum.collectionFilterMatch,
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.datasetTagFilter],
        valueType: WorkflowIOValueTypeEnum.string,
        value: {
          logic: 'AND',
          conditions: [{ tag: 'dept', op: '$eq', value: 'sales' }],
          open: false
        }
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map(),
      variableState: createVariableState({}).state
    });

    expect(params[NodeInputKeyEnum.collectionFilterMatch]).toBeUndefined();
  });

  it('Agent 嵌套 datasetParams 会解析标签过滤行内引用', () => {
    const variableState = createVariableState({ price: 18 });
    const node = createNode('agent', FlowNodeTypeEnum.agent);
    node.inputs = [
      {
        key: NodeInputKeyEnum.datasetParams,
        label: '',
        renderTypeList: [FlowNodeInputTypeEnum.hidden],
        valueType: WorkflowIOValueTypeEnum.object,
        value: {
          datasets: [{ datasetId: 'dataset-1' }],
          collectionFilterMatch: {
            logic: 'AND',
            conditions: [
              {
                tag: 'price',
                tagType: 'number',
                op: '$gte',
                valueMode: 'reference',
                value: [VARIABLE_NODE_ID, 'price']
              }
            ]
          }
        }
      }
    ];

    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map(),
      variableState: variableState.state
    });

    expect(params[NodeInputKeyEnum.datasetParams]).toMatchObject({
      datasets: [{ datasetId: 'dataset-1' }],
      collectionFilterMatch: JSON.stringify({ tags: { $and: [{ price: { $gte: 18 } }] } })
    });
  });
});

describe('runWorkflow catchError', () => {
  it.each([
    'success',
    'returned-error',
    'thrown-error',
    'returned-undefined',
    'branch-output'
  ] as const)('activates exactly one of the success and error routes for %s', async (outcome) => {
    const original = callbackMap[FlowNodeTypeEnum.textEditor];
    const called: string[] = [];
    callbackMap[FlowNodeTypeEnum.textEditor] = vi.fn(async ({ node }) => {
      called.push(node.nodeId);
      if (node.nodeId === 'source') {
        if (outcome === 'branch-output') return { data: {}, error: { reason: 'selected' } };
        if (outcome === 'thrown-error') throw new Error('failed');
        if (outcome === 'returned-error') return getNodeErrResponse({ error: new Error('failed') });
        if (outcome === 'returned-undefined') return getNodeErrResponse({ error: undefined });
      }
      return { data: {} };
    });
    const source = createNode('source', FlowNodeTypeEnum.textEditor);
    source.isEntry = true;
    source.catchError = true;
    source.outputs = [
      {
        id: 'successOutput',
        key: 'successOutput',
        type: FlowNodeOutputTypeEnum.static,
        label: '',
        valueType: WorkflowIOValueTypeEnum.string,
        required: true,
        defaultValue: 'default on success'
      }
    ];
    try {
      await runWorkflow({
        apiVersion: 'v2',
        mode: 'chat',
        runningAppInfo: {
          id: '67e0d5535c02d1d5cdede721',
          name: 'branch routing',
          teamId: '654a4107c32f3bf5f998452f'
        },
        runningUserInfo: {
          teamId: '654a4107c32f3bf5f998452f',
          tmbId: '65ab7007462ada7dbb899948'
        },
        uid: 'branch-routing-test',
        lang: 'zh-CN',
        histories: [],
        query: [],
        variables: {},
        chatConfig: {},
        runtimeNodes: [
          source,
          createNode('success', FlowNodeTypeEnum.textEditor),
          createNode('error', FlowNodeTypeEnum.textEditor)
        ],
        runtimeEdges: [
          createEdge({
            source: 'source',
            target: 'success',
            status: 'waiting',
            sourceHandle: 'source-source-right'
          }),
          createEdge({
            source: 'source',
            target: 'error',
            status: 'waiting',
            sourceHandle: 'source-source_catch-right'
          })
        ],
        variableContext: createTestVariableContext(),
        externalProvider: {},
        workflowDispatchDeep: 0,
        maxRunTimes: 10,
        stream: false,
        responseDetail: true,
        responseAllData: true
      } as any);
      expect(called).toEqual(['source', outcome === 'success' ? 'success' : 'error']);
      expect(source.outputs[0].value).toBe(
        outcome === 'success' ? 'default on success' : undefined
      );
    } finally {
      callbackMap[FlowNodeTypeEnum.textEditor] = original;
    }
  });

  it.each(['throw', 'return'] as const)(
    '捕获 %s 异常后，下游节点应能引用错误输出',
    async (mode) => {
      const originalTextEditorDispatch = callbackMap[FlowNodeTypeEnum.textEditor];
      const errorText = 'upstream failed';
      const appId = '67e0d5535c02d1d5cdede721';
      const teamId = '654a4107c32f3bf5f998452f';
      const tmbId = '65ab7007462ada7dbb899948';

      const error = new Error(errorText);
      callbackMap[FlowNodeTypeEnum.textEditor] = vi
        .fn()
        .mockImplementationOnce(async () => {
          if (mode === 'throw') throw error;
          return getNodeErrResponse({ error, customErr: { status: 429 } });
        })
        .mockImplementationOnce(async ({ params }) => {
          return {
            data: {
              [NodeOutputKeyEnum.text]: params[NodeInputKeyEnum.textareaInput]
            },
            [DispatchNodeResponseKeyEnum.nodeResponse]: {
              textOutput: params[NodeInputKeyEnum.textareaInput]
            }
          };
        });

      const sourceNode = createNode('source', FlowNodeTypeEnum.textEditor);
      sourceNode.isEntry = true;
      sourceNode.catchError = true;
      sourceNode.outputs = [
        {
          id: NodeOutputKeyEnum.errorText,
          key: NodeOutputKeyEnum.errorText,
          type: FlowNodeOutputTypeEnum.error,
          label: '',
          valueType: WorkflowIOValueTypeEnum.string
        },
        {
          id: 'status',
          key: 'status',
          type: FlowNodeOutputTypeEnum.error,
          label: '',
          valueType: WorkflowIOValueTypeEnum.number
        }
      ];

      const targetNode = createNode('target', FlowNodeTypeEnum.textEditor);
      targetNode.inputs = [
        {
          key: NodeInputKeyEnum.textareaInput,
          label: '',
          renderTypeList: [FlowNodeInputTypeEnum.textarea],
          value: `caught: {{$source.${NodeOutputKeyEnum.errorText}$}}${mode === 'return' ? ' status={{$source.status$}}' : ''}`,
          valueType: WorkflowIOValueTypeEnum.string
        }
      ];
      targetNode.outputs = [
        {
          id: NodeOutputKeyEnum.text,
          key: NodeOutputKeyEnum.text,
          type: FlowNodeOutputTypeEnum.static,
          label: '',
          valueType: WorkflowIOValueTypeEnum.string
        }
      ];

      try {
        const result = await runWorkflow({
          apiVersion: 'v2',
          mode: 'chat',
          runningAppInfo: {
            id: appId,
            name: 'catch error test',
            teamId,
            tmbId
          },
          runningUserInfo: {
            teamId,
            tmbId,
            teamName: 'team',
            memberName: 'member',
            contact: '',
            username: 'user'
          },
          uid: 'user-catch-error-test',
          lang: 'zh-CN',
          histories: [],
          query: [],
          variables: {},
          chatConfig: {},
          runtimeNodes: [sourceNode, targetNode],
          runtimeEdges: [
            {
              source: 'source',
              target: 'target',
              sourceHandle: 'source-source_catch-right',
              targetHandle: 'target-target-left',
              status: 'waiting'
            }
          ],
          variableContext: createTestVariableContext(),
          externalProvider: {},
          workflowDispatchDeep: 0,
          maxRunTimes: 10,
          stream: false,
          responseDetail: true,
          responseAllData: true,
          checkIsStopping: () => false
        } as any);

        expect(callbackMap[FlowNodeTypeEnum.textEditor]).toHaveBeenCalledTimes(2);
        expect(vi.mocked(callbackMap[FlowNodeTypeEnum.textEditor]).mock.calls[1][0].params).toEqual(
          expect.objectContaining({
            [NodeInputKeyEnum.textareaInput]: `caught: ${errorText}${mode === 'return' ? ' status=429' : ''}`
          })
        );
        expect(
          result.debugResponse.memoryNodes
            .find((node) => node.nodeId === 'source')
            ?.outputs.find((output) => output.key === NodeOutputKeyEnum.errorText)?.value
        ).toBe(errorText);
        expect(
          result.debugResponse.memoryNodes
            .find((node) => node.nodeId === 'target')
            ?.outputs.find((output) => output.key === NodeOutputKeyEnum.text)?.value
        ).toBe(`caught: ${errorText}${mode === 'return' ? ' status=429' : ''}`);
        expect(Object.hasOwn(result, 'rawError')).toBe(false);
      } finally {
        callbackMap[FlowNodeTypeEnum.textEditor] = originalTextEditorDispatch;
      }
    }
  );
});

describe('runWorkflow assistant response aggregation', () => {
  it('preserves reasoning when a stopped chat node has not produced answer text', async () => {
    const originalChatNodeDispatch = callbackMap[FlowNodeTypeEnum.chatNode];
    const reasoningText = 'Partial reasoning before the user stopped the workflow.';
    const chatNode = createNode('chat', FlowNodeTypeEnum.chatNode);
    chatNode.isEntry = true;

    callbackMap[FlowNodeTypeEnum.chatNode] = vi.fn().mockResolvedValue({
      data: {
        answerText: '',
        reasoningText
      },
      [DispatchNodeResponseKeyEnum.answerText]: '',
      [DispatchNodeResponseKeyEnum.reasoningText]: reasoningText
    });

    try {
      const result = await runWorkflow({
        apiVersion: 'v2',
        mode: 'chat',
        runningAppInfo: {
          id: '67e0d5535c02d1d5cdede721',
          name: 'reasoning persistence test',
          teamId: '654a4107c32f3bf5f998452f',
          tmbId: '65ab7007462ada7dbb899948'
        },
        runningUserInfo: {
          teamId: '654a4107c32f3bf5f998452f',
          tmbId: '65ab7007462ada7dbb899948',
          teamName: 'team',
          memberName: 'member',
          contact: '',
          username: 'user'
        },
        uid: 'reasoning-persistence-test',
        lang: 'zh-CN',
        histories: [],
        query: [],
        variables: {},
        chatConfig: {},
        runtimeNodes: [chatNode],
        runtimeEdges: [],
        variableContext: createTestVariableContext(),
        externalProvider: {},
        workflowDispatchDeep: 0,
        maxRunTimes: 10,
        stream: false,
        responseDetail: true,
        responseAllData: true
      } as any);

      expect(callbackMap[FlowNodeTypeEnum.chatNode]).toHaveBeenCalledTimes(1);
      expect(result[DispatchNodeResponseKeyEnum.assistantResponses]).toEqual([
        {
          reasoning: {
            content: reasoningText
          }
        }
      ]);
    } finally {
      callbackMap[FlowNodeTypeEnum.chatNode] = originalChatNodeDispatch;
    }
  });
});

describe('WorkflowQueue', () => {
  describe('WorkflowQueue utils', () => {
    describe('buildEdgeIndex', () => {
      it('应该正确构建空边列表的索引', () => {
        const result = WorkflowQueue.buildEdgeIndex({ runtimeEdges: [] });

        expect(result.bySource.size).toBe(0);
        expect(result.byTarget.size).toBe(0);
      });

      it('应该正确构建单条边的索引', () => {
        const edges = [createEdge({ source: 'A', target: 'B', status: 'waiting' })];

        const result = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });

        expect(result.bySource.get('A')).toHaveLength(1);
        expect(result.bySource.get('A')?.[0]).toEqual(edges[0]);
        expect(result.byTarget.get('B')).toHaveLength(1);
        expect(result.byTarget.get('B')?.[0]).toEqual(edges[0]);
      });

      it('应该正确构建多条边的索引 (A→B, B→C)', () => {
        const edges = [
          createEdge({ source: 'A', target: 'B', status: 'waiting' }),
          createEdge({ source: 'B', target: 'C', status: 'active' })
        ];

        const result = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });

        expect(result.bySource.get('A')).toHaveLength(1);
        expect(result.bySource.get('B')).toHaveLength(1);
        expect(result.byTarget.get('B')).toHaveLength(1);
        expect(result.byTarget.get('C')).toHaveLength(1);
      });

      it('应该正确处理一个节点有多条输出边 (A→B, A→C)', () => {
        const edges = [
          createEdge({ source: 'A', target: 'B', status: 'waiting' }),
          createEdge({ source: 'A', target: 'C', status: 'active' })
        ];

        const result = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });

        expect(result.bySource.get('A')).toHaveLength(2);
        expect(result.byTarget.get('B')).toHaveLength(1);
        expect(result.byTarget.get('C')).toHaveLength(1);
      });

      it('应该正确处理一个节点有多条输入边 (A→C, B→C)', () => {
        const edges = [
          createEdge({ source: 'A', target: 'C', status: 'waiting' }),
          createEdge({ source: 'B', target: 'C', status: 'active' })
        ];

        const result = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });

        expect(result.bySource.get('A')).toHaveLength(1);
        expect(result.bySource.get('B')).toHaveLength(1);
        expect(result.byTarget.get('C')).toHaveLength(2);
      });

      it('应该过滤掉 selectedTools 相关的边', () => {
        const edges = [
          createEdge({ source: 'A', target: 'B', status: 'waiting' }),
          createEdge({
            source: 'A',
            target: 'C',
            status: 'active',
            sourceHandle: 'selectedTools',
            targetHandle: 'target-left'
          }),
          createEdge({
            source: 'D',
            target: 'E',
            status: 'waiting',
            sourceHandle: 'source-right',
            targetHandle: 'selectedTools'
          })
        ];

        const result = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });

        // 只有第一条边应该被索引
        expect(result.bySource.get('A')).toHaveLength(1);
        expect(result.controlEdges).toEqual([edges[0]]);
        expect(result.controlEdges[0]).toBe(result.bySource.get('A')?.[0]);
        expect(result.bySource.get('A')?.[0].target).toBe('B');
        expect(result.bySource.has('D')).toBe(false);
        expect(result.byTarget.has('C')).toBe(false);
        expect(result.byTarget.has('E')).toBe(false);
      });

      it('应该正确处理循环边 (A→B→A)', () => {
        const edges = [
          createEdge({ source: 'A', target: 'B', status: 'active' }),
          createEdge({ source: 'B', target: 'A', status: 'waiting' })
        ];

        const result = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });

        expect(result.bySource.get('A')).toHaveLength(1);
        expect(result.bySource.get('B')).toHaveLength(1);
        expect(result.byTarget.get('A')).toHaveLength(1);
        expect(result.byTarget.get('B')).toHaveLength(1);
      });

      it('应该正确处理复杂图结构', () => {
        const edges = [
          createEdge({ source: 'A', target: 'B', status: 'active' }),
          createEdge({ source: 'A', target: 'C', status: 'active' }),
          createEdge({ source: 'B', target: 'D', status: 'waiting' }),
          createEdge({ source: 'C', target: 'D', status: 'waiting' }),
          createEdge({ source: 'D', target: 'E', status: 'skipped' })
        ];

        const result = WorkflowQueue.buildEdgeIndex({ runtimeEdges: edges });

        expect(result.bySource.get('A')).toHaveLength(2);
        expect(result.bySource.get('B')).toHaveLength(1);
        expect(result.bySource.get('C')).toHaveLength(1);
        expect(result.bySource.get('D')).toHaveLength(1);
        expect(result.byTarget.get('D')).toHaveLength(2);
      });
    });
  });
});

describe('Workflow runtime LLM token summary', () => {
  it.each(['return', 'throw', 'hidden'])(
    '保留 %s 节点的 token，并使用请求级 sink 统计 AppLog token',
    async (mode) => {
      const original = callbackMap[FlowNodeTypeEnum.textEditor];
      const publish = vi.fn(async (items: any[]) => items.map((item) => item.response));
      const node = createNode('summary-node', FlowNodeTypeEnum.textEditor);
      node.isEntry = true;
      callbackMap[FlowNodeTypeEnum.textEditor] = async ({ nodeSummary, ...nodeProps }) => {
        for (const key of [
          'apiVersion',
          'responseAllData',
          'responseDetail',
          'showSkillReferences'
        ]) {
          expect(nodeProps).not.toHaveProperty(key);
        }
        nodeSummary.mergeNodeSummary({
          llmInputTokens: mode === 'throw' ? 10 : 30,
          llmOutputTokens: mode === 'throw' ? 3 : 7
        });
        if (mode === 'throw') throw new Error('after LLM');
        return {
          ...(mode === 'hidden' ? {} : { responseData: { inputTokens: 900, outputTokens: 800 } })
        };
      };
      try {
        const result = await runWorkflow({
          apiVersion: 'v2',
          mode: 'chat',
          runningAppInfo: {
            id: '67e0d5535c02d1d5cdede721',
            name: 'summary',
            teamId: '654a4107c32f3bf5f998452f',
            tmbId: '65ab7007462ada7dbb899948'
          },
          runningUserInfo: {
            teamId: '654a4107c32f3bf5f998452f',
            tmbId: '65ab7007462ada7dbb899948'
          },
          histories: [],
          query: [],
          chatConfig: {},
          runtimeNodes: [node],
          runtimeEdges: [],
          variableContext: createTestVariableContext(),
          externalProvider: {},
          workflowDispatchDeep: 0,
          maxRunTimes: 10,

          isToolCall: mode === 'throw',
          // 模拟旧调用方通过展开对象继续夹带入口字段，最终节点边界仍必须过滤。
          responseAllData: true,
          responseDetail: false,
          showSkillReferences: true,
          nodeResponseSink: {
            publish
          }
        } as any);
        const inputTokens = mode === 'throw' ? 10 : 30;
        const outputTokens = mode === 'throw' ? 3 : 7;
        expect(result.workflowRuntimeSummary).toMatchObject({
          llmInputTokens: mode === 'return' ? 930 : inputTokens,
          llmOutputTokens: mode === 'return' ? 807 : outputTokens
        });
        if (mode === 'throw') {
          expect(publish).toHaveBeenCalledWith([
            expect.objectContaining({
              response: expect.objectContaining({
                nodeId: 'summary-node',
                errorText: 'after LLM'
              }),
              emit: true
            })
          ]);
        }
      } finally {
        callbackMap[FlowNodeTypeEnum.textEditor] = original;
      }
    }
  );
});

describe('Workflow runtime error summary', () => {
  const configError = new UserConfigError('Invalid key', undefined, {
    cause: new Error('private-cause')
  });
  const systemError = new Error('Database unavailable', { cause: new Error('private-cause') });
  const textError = 'upstream request failed';
  const recordError = { message: 'upstream returned an error record' };
  const cases: { errors: unknown[]; returnError?: boolean }[] = [
    { errors: [configError] },
    { errors: [systemError] },
    { errors: [undefined] },
    { errors: [textError] },
    { errors: [recordError] },
    { errors: [systemError], returnError: true },
    { errors: [configError], returnError: true }
  ];
  it.each(cases)(
    'reports node exceptions without serializing or returning them: %j',
    async ({ errors, returnError = false }) => {
      const original = callbackMap[FlowNodeTypeEnum.textEditor];
      const nodes = errors.map((_, index) => {
        const node = createNode(`raw-error-node-${index}`, FlowNodeTypeEnum.textEditor);
        node.isEntry = true;
        return node;
      });
      const publish = vi.fn(async (items: any[]) => items.map((item) => item.response));
      const warn = vi.spyOn(getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH), 'warn');
      warn.mockClear();
      callbackMap[FlowNodeTypeEnum.textEditor] = vi.fn(async ({ node }) => {
        const error = errors[nodes.findIndex((item) => item.nodeId === node.nodeId)];
        if (returnError) return getNodeErrResponse({ error, errorText: 'public failure text' });
        throw error;
      });

      try {
        const result = await runWorkflow({
          apiVersion: 'v2',
          mode: 'chat',
          runningAppInfo: {
            id: '67e0d5535c02d1d5cdede721',
            name: 'raw error boundary',
            teamId: '654a4107c32f3bf5f998452f'
          },
          runningUserInfo: {
            teamId: '654a4107c32f3bf5f998452f',
            tmbId: '65ab7007462ada7dbb899948'
          },
          histories: [],
          query: [],
          chatConfig: {},
          runtimeNodes: nodes,
          runtimeEdges: [],
          variableContext: createTestVariableContext(),
          externalProvider: {},
          workflowDispatchDeep: 0,
          maxRunTimes: 10,
          checkIsStopping: () => false,
          nodeResponseSink: { publish }
        } as any);

        expect(Object.hasOwn(result, 'rawError')).toBe(false);
        // 此处 logger 被 mock，只验证调度层提交原始 Error；日志降级由 logger 自身测例覆盖。
        const loggedErrors = errors.filter((error) => error instanceof Error);
        expect(warn).toHaveBeenCalledTimes(loggedErrors.length);
        for (const error of loggedErrors) {
          expect(warn).toHaveBeenCalledWith('Workflow node returned error', { error });
        }
        expect(result.workflowRuntimeSummary).toMatchObject({
          errorCount: errors.length
        });
        expect(result.workflowRuntimeSummary).not.toHaveProperty('error');
        for (const call of publish.mock.calls) {
          for (const { response } of call[0]) {
            expect(typeof response.errorText).toBe('string');
            expect(response.error).toBeUndefined();
            expect(JSON.stringify(response)).not.toContain('private-cause');
          }
        }
        expect(JSON.stringify(result.debugResponse)).not.toContain('private-cause');
      } finally {
        callbackMap[FlowNodeTypeEnum.textEditor] = original;
        warn.mockRestore();
      }
    }
  );

  const teamId = '654a4107c32f3bf5f998452f';
  const tmbId = '65ab7007462ada7dbb899948';
  const sourceId = '67e0d5535c02d1d5cdede721';
  const errUser = { username: 'u', teamName: 't', memberName: 'm', contact: '', teamId, tmbId };
  const errApp = { sourceType: ChatSourceTypeEnum.app, sourceId, name: 'e', teamId, tmbId };
  const runSingleNodeForErrorNorm = (
    node: RuntimeNodeItemType,
    overrides: Partial<Parameters<typeof runWorkflow>[0]> = {}
  ) =>
    runWorkflow({
      apiVersion: 'v2',
      mode: 'chat',
      timezone: 'Asia/Shanghai',
      uid: tmbId,
      chatId: 'error-norm-chat',
      responseChatItemId: 'error-norm-resp',
      stream: false,
      runningAppInfo: errApp,
      runningUserInfo: errUser,
      histories: [],
      query: [],
      runtimeNodes: [node],
      runtimeEdges: [],
      externalProvider: {},
      ...overrides
    });

  it('populates errorText when a node returns rawError without responseData', async () => {
    const original = callbackMap[FlowNodeTypeEnum.textEditor];
    const node = { ...createNode('raw-only-node', FlowNodeTypeEnum.textEditor), isEntry: true };
    callbackMap[FlowNodeTypeEnum.textEditor] = vi.fn(async () => ({
      rawError: new Error('Agent runtime crashed'),
      error: { system_error_text: 'Agent runtime crashed' }
    }));
    const publish = vi.fn(async (items: WorkflowNodeResponse.WorkflowNodeResponseInput[]) =>
      items.map((item) => item.response)
    );
    try {
      const result = await runSingleNodeForErrorNorm(node, { nodeResponseSink: { publish } });
      expect(result.workflowRuntimeSummary).toMatchObject({
        errorCount: 1,
        errorText: 'Agent runtime crashed'
      });
      expect(publish).toHaveBeenCalledWith([
        expect.objectContaining({
          response: expect.objectContaining({
            nodeId: 'raw-only-node',
            errorText: 'Agent runtime crashed'
          })
        })
      ]);
      expect(publish.mock.calls[0][0][0].response.error).toBeUndefined();
    } finally {
      callbackMap[FlowNodeTypeEnum.textEditor] = original;
    }
  });

  it('skips empty toolRes shell on isToolCall moderation after a current-layer error response', async () => {
    const original = callbackMap[FlowNodeTypeEnum.agent];
    const node = { ...createNode('sub-flat-agent', FlowNodeTypeEnum.agent), isEntry: true };
    const publish = vi.fn(async (items: WorkflowNodeResponse.WorkflowNodeResponseInput[]) =>
      items.map((i) => i.response)
    );
    const msg = MODERATION_BLOCKED_ERROR_MESSAGE;
    const response = {
      id: 'master-mod',
      nodeId: 'sub-flat-agent-main',
      moduleName: 'chat:master_agent_call',
      moduleType: FlowNodeTypeEnum.agent,
      errorText: msg
    };
    callbackMap[FlowNodeTypeEnum.agent] = vi.fn(async () => {
      await getWorkflowContext().nodeResponseSink.publish([{ response }]);
      return { rawError: new UserError(msg), error: { [NodeOutputKeyEnum.errorText]: msg } };
    });
    try {
      const res = await runSingleNodeForErrorNorm(node, {
        isToolCall: true,
        nodeResponseSink: { hasOutput: true, publish }
      });
      expect(res[DispatchNodeResponseKeyEnum.toolResponse]).toBe(MODERATION_BLOCKED_REPLACE_TEXT);
      expect(res.workflowRuntimeSummary.hasModerationBlock).toBe(true);
      const out = publish.mock.calls.flatMap(([i]) => i.map((x) => x.response));
      expect(out).toMatchObject([{ id: 'master-mod', errorText: msg }]);
    } finally {
      callbackMap[FlowNodeTypeEnum.agent] = original;
    }
  });

  it.each(['error', 'errorText'] as const)(
    'does not log display-only responseData.%s',
    async (field) => {
      const original = callbackMap[FlowNodeTypeEnum.textEditor];
      const node = createNode('editor-node', FlowNodeTypeEnum.textEditor);
      node.isEntry = true;
      callbackMap[FlowNodeTypeEnum.textEditor] = vi.fn(async () => ({
        [DispatchNodeResponseKeyEnum.nodeResponse]: {
          [field]: 'invalid API key'
        }
      }));
      const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);
      const warn = vi.spyOn(logger, 'warn');
      const publish = vi.fn(async (items: any[]) => items.map((item) => item.response));
      warn.mockClear();

      try {
        const result = await runSingleNodeForErrorNorm(node, { nodeResponseSink: { publish } });

        expect(result.workflowRuntimeSummary).toMatchObject({
          errorCount: 1,
          errorText: 'invalid API key'
        });
        expect(warn).not.toHaveBeenCalled();
        expect(Object.hasOwn(result, 'rawError')).toBe(false);
        expect(publish).toHaveBeenCalledWith([
          expect.objectContaining({
            response: expect.objectContaining({ [field]: 'invalid API key' })
          })
        ]);
      } finally {
        callbackMap[FlowNodeTypeEnum.textEditor] = original;
        warn.mockRestore();
      }
    }
  );

  it.each([false, true])('按调用上下文统计工具错误：isToolCall=%s', async (isToolCall) => {
    const original = callbackMap[FlowNodeTypeEnum.tool];
    const node = createNode('tool-node', FlowNodeTypeEnum.tool);
    node.isEntry = true;
    callbackMap[FlowNodeTypeEnum.tool] = vi.fn(async () => ({
      rawError: new UserConfigError('invalid API key'),
      error: { system_error_text: 'invalid API key' },
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        error: 'invalid API key'
      }
    }));
    const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);
    const warn = vi.spyOn(logger, 'warn');
    warn.mockClear();

    try {
      const result = await runSingleNodeForErrorNorm(node, { isToolCall });

      expect(result.workflowRuntimeSummary).toMatchObject({
        errorCount: isToolCall ? 0 : 1
      });
      expect(result.workflowRuntimeSummary.errorText).toBe(
        isToolCall ? undefined : 'invalid API key'
      );
      expect(warn).toHaveBeenCalledWith('Workflow node returned error', {
        error: expect.objectContaining({ name: 'UserConfigError' })
      });
    } finally {
      callbackMap[FlowNodeTypeEnum.tool] = original;
      warn.mockRestore();
    }
  });
});

describe('Workflow raw error logging', () => {
  it.each([
    { error: new Error('nested failure'), logsPerRound: 1 },
    { error: 'nested primitive failure', logsPerRound: 0 }
  ])(
    'child nodes report before returning; feature and dispatcher logs remain independent: logs=$logsPerRound',
    async ({ error, logsPerRound }) => {
      const original = callbackMap[FlowNodeTypeEnum.textEditor];
      const logger = getLogger(LogCategories.MODULE.WORKFLOW.DISPATCH);
      const warn = vi.spyOn(logger, 'warn');
      const diagnosticLog = vi.spyOn(logger, 'error');
      diagnosticLog.mockClear();
      warn.mockClear();
      let round = 0;
      callbackMap[FlowNodeTypeEnum.textEditor] = vi.fn(async (props) => {
        if (props.node.nodeId === 'leaf') {
          logger.error('Feature diagnostic', { error });
          throw error;
        }

        const leaf = createNode('leaf', FlowNodeTypeEnum.textEditor);
        leaf.isEntry = true;
        const child = await runWorkflow({ ...props, runtimeNodes: [leaf], runtimeEdges: [] });
        // 子流程结束时已经完成上报，不依赖父节点处理返回值。
        expect(warn).toHaveBeenCalledTimes(
          (round - 1) * logsPerRound + (error instanceof Error ? 1 : 0)
        );
        expect(diagnosticLog).toHaveBeenCalledTimes(round);
        expect(Object.hasOwn(child, 'rawError')).toBe(false);
        return { responseData: { errorText: child.workflowRuntimeSummary.errorText } };
      });
      try {
        for (round = 1; round <= 2; round += 1) {
          const parent = createNode('parent', FlowNodeTypeEnum.textEditor);
          parent.isEntry = true;
          const result = await runWorkflow({
            apiVersion: 'v2',
            mode: 'chat',
            runningAppInfo: {
              id: '67e0d5535c02d1d5cdede721',
              sourceId: '67e0d5535c02d1d5cdede721',
              name: 'nested reporting',
              teamId: '654a4107c32f3bf5f998452f'
            },
            runningUserInfo: {
              teamId: '654a4107c32f3bf5f998452f',
              tmbId: '65ab7007462ada7dbb899948'
            },
            histories: [],
            query: [],
            chatConfig: {},
            runtimeNodes: [parent],
            runtimeEdges: [],
            variableContext: createTestVariableContext(),
            externalProvider: {},
            workflowDispatchDeep: 0,
            maxRunTimes: 10,
            checkIsStopping: () => false
          } as any);
          expect(result.workflowRuntimeSummary.errorText).toBe(
            error instanceof Error ? error.message : error
          );
          expect(result.workflowRuntimeSummary.errorCount).toBeGreaterThan(0);
          expect(result.workflowRuntimeSummary).not.toHaveProperty('hasError');
          expect(warn).toHaveBeenCalledTimes(round * logsPerRound);
          expect(diagnosticLog).toHaveBeenCalledTimes(round);
          if (logsPerRound > 0) {
            expect(warn).toHaveBeenLastCalledWith('Workflow node returned error', { error });
          }
        }
      } finally {
        callbackMap[FlowNodeTypeEnum.textEditor] = original;
        warn.mockRestore();
        diagnosticLog.mockRestore();
      }
    }
  );
});

describe('runWorkflow inline MCP discovery timing', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['output', 'variable', 'resume', 'shared'] as const)(
    'discovers tools with current credentials at ToolCall execution (%s)',
    async (scenario) => {
      vi.spyOn(teamLimit, 'checkTeamAIPoints').mockResolvedValue(undefined);
      const discovery = vi
        .spyOn(MCPClient.prototype, 'getTools')
        .mockResolvedValue([
          { name: 'search', description: 'Search', inputSchema: { type: 'object', properties: {} } }
        ]);
      const secrets = vi.spyOn(secretUtils, 'getSecretValue');
      const variableContext = createTestVariableContext({ token: 'stale-token' });
      const login = createNode('login', FlowNodeTypeEnum.textEditor);
      login.isEntry = scenario !== 'resume';
      login.outputs = [
        {
          id: 'token',
          key: 'token',
          label: '',
          type: FlowNodeOutputTypeEnum.static,
          valueType: WorkflowIOValueTypeEnum.string,
          ...(scenario === 'resume' ? { value: 'current-token' } : {})
        }
      ];
      const toolCall = createNode('tool-call', FlowNodeTypeEnum.toolCall);
      toolCall.isEntry = scenario === 'resume';
      const toolSet = createNode('mcp-set', FlowNodeTypeEnum.toolSet);
      toolSet.toolConfig = {
        mcpToolSet: {
          url: 'https://mcp.example.com',
          headerSecret: {
            Authorization: { ref: [scenario === 'variable' ? VARIABLE_NODE_ID : 'login', 'token'] }
          },
          toolList: [{ name: 'search', description: 'Search' }]
        }
      };
      const runtimeNodes = [login, toolCall, toolSet];
      const runtimeEdges = [
        createEdge({
          source: 'login',
          target: 'tool-call',
          status: scenario === 'resume' ? 'active' : 'waiting'
        }),
        createEdge({
          source: 'tool-call',
          target: scenario === 'resume' ? 'mcp-set0' : 'mcp-set',
          status: 'waiting',
          sourceHandle: 'selectedTools',
          targetHandle: 'selectedTools'
        })
      ];
      if (scenario === 'shared') {
        runtimeNodes.push(createNode('second-call', FlowNodeTypeEnum.toolCall));
        runtimeEdges.push(
          createEdge({ source: 'login', target: 'second-call' }),
          createEdge({
            source: 'second-call',
            target: 'mcp-set',
            status: 'waiting',
            sourceHandle: 'selectedTools',
            targetHandle: 'selectedTools'
          })
        );
      }
      const executeLogin = vi
        .spyOn(callbackMap, FlowNodeTypeEnum.textEditor)
        .mockImplementation(async () => {
          expect(discovery).not.toHaveBeenCalled();
          await variableContext.set('token', 'current-token');
          return { data: { token: 'current-token' } };
        });
      const executeToolCall = vi
        .spyOn(callbackMap, FlowNodeTypeEnum.toolCall)
        .mockImplementation(async (props) => {
          expect(discovery).toHaveBeenCalledOnce();
          const searchTool = Array.from<RuntimeNodeItemType>(props.runtimeNodesMap.values()).find(
            (node) =>
              node.toolConfig?.mcpTool && 'name' in node.toolConfig.mcpTool
                ? node.toolConfig.mcpTool.name === 'search'
                : false
          );
          expect(searchTool?.toolConfig?.mcpTool).toMatchObject({
            name: 'search',
            url: 'https://mcp.example.com'
          });
          expect(props.runtimeEdges).toContainEqual(
            expect.objectContaining({
              source: props.node.nodeId,
              target: searchTool?.nodeId,
              targetHandle: 'selectedTools'
            })
          );
          return { data: {} };
        });

      const result = await runWorkflow({
        apiVersion: 'v2',
        mode: 'chat',
        runningAppInfo: {
          id: '67e0d5535c02d1d5cdede721',
          name: 'MCP timing',
          teamId: '654a4107c32f3bf5f998452f'
        },
        runningUserInfo: { teamId: '654a4107c32f3bf5f998452f', tmbId: '65ab7007462ada7dbb899948' },
        uid: 'mcp-timing-test',
        lang: 'zh-CN',
        histories: [],
        query: [],
        chatConfig: {},
        runtimeNodes,
        runtimeEdges,
        variableContext,
        externalProvider: {},
        workflowDispatchDeep: 0,
        maxRunTimes: 10,
        stream: false
      } as any);

      expect(result.workflowRuntimeSummary.errorCount).toBe(0);
      expect(executeLogin).toHaveBeenCalledTimes(scenario === 'resume' ? 0 : 1);
      expect(executeToolCall).toHaveBeenCalledTimes(scenario === 'shared' ? 2 : 1);
      expect(discovery).toHaveBeenCalledOnce();
      expect(secrets.mock.results[0]?.value).toEqual({ Authorization: 'current-token' });
    }
  );
});

describe('Workflow stop grace period and orphan write fencing', () => {
  const defaultTeamId = '654a4107c32f3bf5f998452f';
  const defaultTmbId = '65ab7007462ada7dbb899948';
  const defaultAppId = '67e0d5535c02d1d5cdede721';

  const createStopRunProps = (
    stopController: AbortController,
    overrides: Record<string, any> = {}
  ) =>
    ({
      apiVersion: 'v2',
      mode: 'chat',
      runningAppInfo: {
        id: defaultAppId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: defaultAppId,
        name: 'stop grace test',
        teamId: defaultTeamId,
        tmbId: defaultTmbId
      },
      runningUserInfo: {
        teamId: defaultTeamId,
        tmbId: defaultTmbId
      },
      histories: [],
      query: [],
      chatConfig: {},
      runtimeNodes: [],
      runtimeEdges: [],
      variableContext: createTestVariableContext(),
      externalProvider: {},
      workflowDispatchDeep: 0,
      maxRunTimes: 10,
      checkIsStopping: () => stopController.signal.aborted,
      stopSignal: stopController.signal,
      ...overrides
    }) as any;

  afterEach(() => vi.restoreAllMocks());

  it('preserves partial AI output on cooperative stop without activating downstream or catch edges', async () => {
    const stopController = new AbortController();
    const downstreamSpy = vi.spyOn(callbackMap, FlowNodeTypeEnum.textEditor).mockResolvedValue({
      data: {}
    });
    vi.spyOn(callbackMap, FlowNodeTypeEnum.chatNode).mockImplementation(async () => {
      stopController.abort(new Error('Chat stopped'));
      return {
        data: { [NodeOutputKeyEnum.answerText]: 'partial answer' },
        [DispatchNodeResponseKeyEnum.answerText]: 'partial answer',
        [DispatchNodeResponseKeyEnum.assistantResponses]: [
          { text: { content: 'partial answer' } } as any
        ]
      };
    });

    const chatNode = {
      ...createNode('chat', FlowNodeTypeEnum.chatNode),
      isEntry: true,
      catchError: true
    };
    const nextNode = createNode('next', FlowNodeTypeEnum.textEditor);
    const catchNode = createNode('catch', FlowNodeTypeEnum.textEditor);

    const result = await runWorkflow(
      createStopRunProps(stopController, {
        runtimeNodes: [chatNode, nextNode, catchNode],
        runtimeEdges: [
          createEdge({ source: 'chat', target: 'next' }),
          { ...createEdge({ source: 'chat', target: 'catch' }), sourceHandle: 'chat-source-catch' }
        ]
      })
    );

    expect(downstreamSpy).not.toHaveBeenCalled();
    expect(result.workflowRuntimeSummary.errorCount).toBe(0);
    expect(result[DispatchNodeResponseKeyEnum.assistantResponses]).toEqual([
      expect.objectContaining({ text: { content: 'partial answer' } })
    ]);
  });

  it('detaches hung leaf nodes after leafStopGraceMs, records finishReason=close, and blocks late orphan writes', async () => {
    vi.spyOn(teamLimit, 'checkTeamAIPoints').mockResolvedValue(undefined);
    const chatId = `stop-detach-chat-${Date.now()}`;
    const stopTarget = { sourceType: ChatSourceTypeEnum.app, sourceId: defaultAppId, chatId };
    const orphanGate = Promise.withResolvers<void>();
    let orphanSettled = false;
    const emittedEvents: unknown[] = [];

    const downstreamSpy = vi.spyOn(callbackMap, FlowNodeTypeEnum.textEditor).mockResolvedValue({
      data: {}
    });
    vi.spyOn(callbackMap, FlowNodeTypeEnum.tool).mockImplementation(async () => {
      const {
        variableContext: currentVariableContext,
        nodeResponseSink: currentNodeResponseSink,
        workflowStreamResponse: currentStreamResponse
      } = getWorkflowContext();
      await setAgentRuntimeStop(stopTarget);
      await orphanGate.promise;
      orphanSettled = true;
      await currentVariableContext.set('statusVar', 'late-mutation');
      await currentNodeResponseSink.publish([
        {
          response: {
            id: 'late-orphan-node',
            nodeId: 'hung-tool',
            moduleName: 'Hung Tool',
            moduleType: FlowNodeTypeEnum.tool,
            runningTime: 5
          } as any
        }
      ]);
      currentStreamResponse?.({ event: 'answer' as any, data: 'late chunk' });
      return { data: {}, [DispatchNodeResponseKeyEnum.answerText]: 'late answer' };
    });

    try {
      const hungNode = { ...createNode('hung-tool', FlowNodeTypeEnum.tool), isEntry: true };
      const nextNode = createNode('next', FlowNodeTypeEnum.textEditor);

      const startAt = Date.now();
      const result = await waitWithTimeout(
        dispatchWorkFlow({
          apiVersion: 'v2',
          mode: 'chat',
          runningAppInfo: {
            sourceType: ChatSourceTypeEnum.app,
            sourceId: defaultAppId,
            name: 'stop detach test',
            teamId: defaultTeamId,
            tmbId: defaultTmbId
          },
          runningUserInfo: {
            username: 'test-user',
            teamName: 'Test team',
            memberName: 'Test member',
            contact: '',
            teamId: defaultTeamId,
            tmbId: defaultTmbId,
            externalProvider: {}
          },
          uid: 'stop-detach-uid',
          chatId,
          responseChatItemId: 'stop-detach-round',
          histories: [],
          query: [],
          variables: { statusVar: 'initial' },
          chatConfig: {
            variables: [
              {
                id: 'v1',
                key: 'statusVar',
                label: 'statusVar',
                type: VariableInputEnum.input
              } as any
            ]
          },
          runtimeNodes: [hungNode, nextNode],
          runtimeEdges: [createEdge({ source: 'hung-tool', target: 'next' })],
          stream: true,
          workflowStreamResponse: (payload: unknown) => emittedEvents.push(payload),
          maxFileAmount: 5,
          maxBytesPerFile: 1024 * 1024,
          resourceContext: { isRoot: false, resourceMap: new Map() },
          nodeResponseWriteConfig: { persistToDb: false, retainInMemory: true },
          leafStopGraceMs: 40
        } as any),
        800,
        'hung workflow stop grace'
      );
      const elapsedMs = Date.now() - startAt;
      const eventsBeforeOrphanSettle = emittedEvents.length;

      expect(elapsedMs).toBeLessThan(600);
      expect(orphanSettled).toBe(false);
      expect(downstreamSpy).not.toHaveBeenCalled();
      expect(result.workflowRuntimeSummary.errorCount).toBe(0);

      orphanGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(orphanSettled).toBe(true);
      expect(result[DispatchNodeResponseKeyEnum.newVariables]).toMatchObject({
        statusVar: 'initial'
      });
      // 脱钩叶子仅补记一条 finishReason='close' 的轻量运行详情，迟到孤儿写入与 SSE 均被入口闸门拦截。
      expect(result.flatNodeResponses).toEqual([
        expect.objectContaining({ nodeId: 'hung-tool', finishReason: 'close' })
      ]);
      expect(emittedEvents.length).toBe(eventsBeforeOrphanSettle);
    } finally {
      orphanGate.resolve();
    }
  });

  it('preserves fast sibling output while detaching only the hung parallel leaf node', async () => {
    const stopController = new AbortController();
    const hungGate = Promise.withResolvers<void>();

    vi.spyOn(callbackMap, FlowNodeTypeEnum.textEditor).mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { data: {}, [DispatchNodeResponseKeyEnum.answerText]: 'fast sibling answer' };
    });
    vi.spyOn(callbackMap, FlowNodeTypeEnum.tool).mockImplementation(async () => {
      stopController.abort();
      await hungGate.promise;
      return { data: {}, [DispatchNodeResponseKeyEnum.answerText]: 'late hung answer' };
    });

    try {
      const fastNode = {
        ...createNode('fast-sibling', FlowNodeTypeEnum.textEditor),
        isEntry: true
      };
      const hungNode = { ...createNode('hung-sibling', FlowNodeTypeEnum.tool), isEntry: true };
      const result = await waitWithTimeout(
        runWorkflow(
          createStopRunProps(stopController, {
            runtimeNodes: [fastNode, hungNode],
            leafStopGraceMs: 40
          })
        ),
        600,
        'parallel sibling leaf stop'
      );

      expect(result.workflowRuntimeSummary.errorCount).toBe(0);
      expect(result[DispatchNodeResponseKeyEnum.assistantResponses]).toEqual([
        expect.objectContaining({ text: { content: 'fast sibling answer' } })
      ]);
    } finally {
      hungGate.resolve();
    }
  });

  it('dynamically defers outer detach while nested child workflow is active so inner outputs and usages return cleanly', async () => {
    const stopController = new AbortController();
    const innerOrphanGate = Promise.withResolvers<void>();

    vi.spyOn(callbackMap, FlowNodeTypeEnum.textEditor).mockImplementation(async (props) => {
      props.usagePush([
        {
          moduleName: 'Inner Completed Step',
          totalPoints: 7,
          inputTokens: 10,
          outputTokens: 5
        } as any
      ]);
      return { data: {}, [DispatchNodeResponseKeyEnum.answerText]: 'inner partial output' };
    });
    vi.spyOn(callbackMap, FlowNodeTypeEnum.tool).mockImplementation(async () => {
      stopController.abort();
      await innerOrphanGate.promise;
      return { data: {} };
    });
    vi.spyOn(callbackMap, FlowNodeTypeEnum.appModule).mockImplementation(async (props) => {
      const innerDoneNode = {
        ...createNode('inner-done', FlowNodeTypeEnum.textEditor),
        isEntry: true
      };
      const innerHungNode = createNode('inner-hung', FlowNodeTypeEnum.tool);
      const childRes = await runWorkflow({
        ...props,
        runtimeNodes: [innerDoneNode, innerHungNode],
        runtimeEdges: [createEdge({ source: 'inner-done', target: 'inner-hung' })]
      } as any);
      props.usagePush(childRes.flowUsages);
      return {
        data: {},
        [DispatchNodeResponseKeyEnum.assistantResponses]:
          childRes[DispatchNodeResponseKeyEnum.assistantResponses]
      };
    });

    try {
      const parentAppNode = {
        ...createNode('parent-child-app', FlowNodeTypeEnum.appModule),
        isEntry: true
      };
      const result = await waitWithTimeout(
        runWorkflow(
          createStopRunProps(stopController, {
            runtimeNodes: [parentAppNode],
            leafStopGraceMs: 40
          })
        ),
        800,
        'nested child workflow stop grace'
      );

      expect(result.flowUsages).toEqual([
        expect.objectContaining({ moduleName: 'Inner Completed Step', totalPoints: 7 })
      ]);
      expect(result[DispatchNodeResponseKeyEnum.assistantResponses]).toEqual([
        expect.objectContaining({ text: { content: 'inner partial output' } })
      ]);
    } finally {
      innerOrphanGate.resolve();
    }
  });

  it('preserves moderation replacement in isToolCall workflow even when stop signal is aborted', async () => {
    const stopController = new AbortController();
    const node = { ...createNode('tool-mod-stop', FlowNodeTypeEnum.tool), isEntry: true };
    vi.spyOn(callbackMap, FlowNodeTypeEnum.tool).mockImplementation(async () => {
      stopController.abort(new Error('Chat stopped'));
      throw new UserError(MODERATION_BLOCKED_ERROR_MESSAGE);
    });

    const result = await runWorkflow(
      createStopRunProps(stopController, {
        runtimeNodes: [node],
        isToolCall: true
      })
    );

    expect(result.workflowRuntimeSummary.hasModerationBlock).toBe(true);
    expect(result[DispatchNodeResponseKeyEnum.toolResponse]).toBe(MODERATION_BLOCKED_REPLACE_TEXT);
    expect(result.workflowRuntimeSummary.errorCount).toBe(0);
  });

  it('suppresses interactive output and SSE event when workflow is stopping', async () => {
    const stopController = new AbortController();
    const node = { ...createNode('tool-interactive-stop', FlowNodeTypeEnum.tool), isEntry: true };
    const emittedEvents: Array<{ event?: SseResponseEventEnum }> = [];

    vi.spyOn(callbackMap, FlowNodeTypeEnum.tool).mockImplementation(async () => {
      stopController.abort(new Error('Chat stopped'));
      return {
        [DispatchNodeResponseKeyEnum.interactive]: {
          type: 'userSelect',
          params: {
            description: 'choose one',
            userSelectOptions: [{ key: 'opt-1', value: 'Option 1' }]
          }
        }
      } as any;
    });

    const result = await runWorkflow(
      createStopRunProps(stopController, {
        runtimeNodes: [node],
        workflowStreamResponse: (event: any) => emittedEvents.push(event)
      })
    );

    expect(result.workflowInteractiveResponse).toBeUndefined();
    expect(emittedEvents.some((event) => event.event === SseResponseEventEnum.interactive)).toBe(
      false
    );
  });
});
