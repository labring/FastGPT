import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WorkflowDebugBodySchema,
  WorkflowDebugResponseSchema
} from '@fastgpt/global/openapi/core/workflow/api';
import type { WorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/type';
import { WORKFLOW_INTERRUPT_EXPIRED_ERROR } from '@fastgpt/service/core/workflow/checkpoint/service';
import z from 'zod';
import {
  workflowSummary,
  PendingUsageSchema
} from '@fastgpt/service/core/workflow/dispatch/utils/usage';
import { UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { SecretMaskedValue } from '@fastgpt/global/common/secret/constants';
import { NodeInputKeyEnum, VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { encryptSecret } from '@fastgpt/service/common/secret/aes256gcm';
import { UNRESOLVED_MASKED_SECRET_ERROR } from '@fastgpt/service/common/secret/utils';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  authCert: vi.fn(),
  composeDebugNodeResponseMap: vi.fn(),
  createChatUsageRecord: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  getNanoid: vi.fn(),
  getAppDraftWorkflow: vi.fn(),
  getAppDraftVersion: vi.fn(),
  getRunningUserInfoByTmbId: vi.fn(),
  getWorkflowFinalResponseData: vi.fn(),
  prepareAppWorkflowResources: vi.fn(),
  prepareWorkflowFileQuery: vi.fn(),
  fetchOpenAPISchemaByUrl: vi.fn(),
  debugPasswordStore: new Map<string, Record<string, { secret: string }>>(),
  debugPasswordGetError: undefined as Error | undefined,
  debugPasswordSaveError: undefined as Error | undefined,
  debugPasswordDeleteError: undefined as Error | undefined
}));

const debugVarKey = (scope: { tmbId: string; appId: string; sessionId: string }) =>
  `${scope.tmbId}:${scope.appId}:${scope.sessionId}`;

vi.mock('@fastgpt/dal/redis/workflow/debugVariables', () => ({
  workflowDebugVariablesCache: {
    save: vi.fn(
      async (params: {
        tmbId: string;
        appId: string;
        sessionId: string;
        variables: Record<string, { secret: string }>;
      }) => {
        if (mocks.debugPasswordSaveError) throw mocks.debugPasswordSaveError;
        mocks.debugPasswordStore.set(debugVarKey(params), params.variables);
      }
    ),
    get: vi.fn(async (scope: { tmbId: string; appId: string; sessionId: string }) => {
      if (mocks.debugPasswordGetError) throw mocks.debugPasswordGetError;
      return mocks.debugPasswordStore.get(debugVarKey(scope)) ?? null;
    }),
    delete: vi.fn(async (scope: { tmbId: string; appId: string; sessionId: string }) => {
      if (mocks.debugPasswordDeleteError) throw mocks.debugPasswordDeleteError;
      return mocks.debugPasswordStore.delete(debugVarKey(scope));
    })
  }
}));

vi.mock('@/web/core/workflow/editor/session/workflowSession', () => ({
  useWorkflowRuntime: () => undefined,
  useWorkflowOverlayActions: () => vi.fn()
}));

vi.mock('@/pageComponents/app/detail/context', async () => {
  const { createContext } = await import('use-context-selector');
  return { AppContext: createContext({}) };
});

vi.mock('@/web/core/workflow/api', () => ({
  postWorkflowDebug: vi.fn()
}));

vi.mock('@/components/core/chat/ChatContainer/context/workflowRuntimeContext', () => ({
  WorkflowRuntimeContextProvider: ({ children }: { children: unknown }) => children
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: mocks.authApp
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mocks.authCert
}));

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: mocks.dispatchWorkFlow
}));

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppDraftWorkflow: mocks.getAppDraftWorkflow,
  getAppDraftVersion: mocks.getAppDraftVersion
}));

vi.mock('@fastgpt/service/core/app/resource/service', () => ({
  prepareAppWorkflowResources: mocks.prepareAppWorkflowResources
}));

vi.mock('@fastgpt/service/core/workflow/utils/fileLimits', () => ({
  prepareWorkflowFileQuery: mocks.prepareWorkflowFileQuery
}));

vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getRunningUserInfoByTmbId: mocks.getRunningUserInfoByTmbId
}));

vi.mock('@fastgpt/service/support/wallet/usage/controller', () => ({
  createChatUsageRecord: mocks.createChatUsageRecord
}));

vi.mock('@fastgpt/global/common/string/tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/global/common/string/tools')>()),
  getNanoid: mocks.getNanoid
}));

vi.mock('@fastgpt/service/common/middle/i18n', () => ({
  getLocale: () => 'zh-CN'
}));

vi.mock('@/service/core/workflow/nodeResponse', () => ({
  composeDebugNodeResponseMap: mocks.composeDebugNodeResponseMap,
  getWorkflowFinalResponseData: mocks.getWorkflowFinalResponseData
}));

vi.mock('@fastgpt/service/core/app/httpTool/schema', () => ({
  fetchOpenAPISchemaByUrl: mocks.fetchOpenAPISchemaByUrl
}));

import handler from '@/pages/api/core/workflow/debug';
import { createNextWorkflowDebugData } from '@/pageComponents/app/detail/WorkflowComponents/debug/workflowDebugSession';

const appId = '68ad85a7463006c963799a05';
const app = {
  _id: appId,
  name: 'Workflow app',
  teamId: '68ad85a7463006c963799a06',
  tmbId: 'owner-id'
};
const savedChatConfig = { variables: [] };

const callDebug = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  handler({ body, headers } as any, {} as any);

describe('workflow debug API chatId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.debugPasswordStore.clear();
    mocks.debugPasswordGetError = undefined;
    mocks.debugPasswordSaveError = undefined;
    mocks.debugPasswordDeleteError = undefined;
    mocks.authCert.mockResolvedValue({ tmbId: 'member-id' });
    mocks.authApp.mockResolvedValue({ app });
    mocks.createChatUsageRecord.mockImplementation(
      async (params?: { usageId?: string }) => params?.usageId ?? 'generated-usage-id'
    );
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [],
      edges: [],
      chatConfig: savedChatConfig,
      resources: []
    });
    mocks.getAppDraftVersion.mockResolvedValue({ resources: [] });
    mocks.prepareAppWorkflowResources.mockResolvedValue([]);
    mocks.getRunningUserInfoByTmbId.mockResolvedValue({
      teamId: 'team-id',
      tmbId: 'member-id'
    });
    mocks.prepareWorkflowFileQuery.mockResolvedValue({
      query: [],
      maxFileAmount: 10,
      maxBytesPerFile: 1024
    });
    mocks.dispatchWorkFlow.mockResolvedValue({
      debugResponse: {
        memoryEdges: [],
        memoryNodes: [],
        entryNodeIds: [],
        nodeResponses: {}
      },
      newVariables: {},
      flatNodeResponses: []
    });
    mocks.getWorkflowFinalResponseData.mockReturnValue([]);
    mocks.composeDebugNodeResponseMap.mockReturnValue({});
  });

  it('marks the legacy skip queue as deprecated in both directions', () => {
    expect(WorkflowDebugBodySchema.shape.skipNodeQueue.meta()?.deprecated).toBe(true);
    expect(WorkflowDebugResponseSchema.shape.skipNodeQueue.meta()?.deprecated).toBe(true);
  });

  it('passes the upload session chatId to workflow dispatch', async () => {
    mocks.getNanoid.mockReturnValue('response-chat-item-id');

    mocks.createChatUsageRecord.mockResolvedValue('usage-id');
    const response = await callDebug(
      {
        appId,
        usageId: 'usage-id',
        chatId: 'debug-session-chat-id',
        skipNodeQueue: [{ id: 'legacy', skippedNodeIdList: [] }]
      },
      { origin: 'https://fastgpt.example.com' }
    );

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'debug-session-chat-id',
        responseChatItemId: 'response-chat-item-id',
        usageId: 'usage-id'
      })
    );
    expect(response).toMatchObject({ skipNodeQueue: [] });
    expect(mocks.dispatchWorkFlow.mock.lastCall?.[0]).not.toHaveProperty('defaultSkipNodeQueue');
    // 执行预算由 dispatchWorkFlow 从当前实例读取，HTTP 入口不得覆盖。
    expect(mocks.dispatchWorkFlow.mock.lastCall?.[0]).not.toHaveProperty('maxRunTimes');
    expect(mocks.createChatUsageRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        appId,
        usageId: 'usage-id',
        usageCategory: 'debug',
        usageScene: 'node'
      })
    );
    expect(mocks.getNanoid).toHaveBeenCalledTimes(1);
    expect(mocks.getAppDraftWorkflow).toHaveBeenCalledWith(appId, app);
    expect(mocks.prepareWorkflowFileQuery).toHaveBeenCalledWith(
      expect.objectContaining({ chatConfig: savedChatConfig })
    );
  });

  it('generates a dispatch chatId when an older client does not provide one', async () => {
    mocks.getNanoid
      .mockReturnValueOnce('response-chat-item-id')
      .mockReturnValueOnce('generated-debug-chat-id');
    mocks.createChatUsageRecord.mockResolvedValue('generated-usage-id');

    await callDebug({ appId });

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'generated-debug-chat-id',
        responseChatItemId: 'response-chat-item-id',
        usageId: 'generated-usage-id',
        chatConfig: savedChatConfig
      })
    );
    expect(mocks.createChatUsageRecord).toHaveBeenCalledTimes(1);
    expect(mocks.getNanoid).toHaveBeenCalledTimes(2);
    expect(mocks.getAppDraftWorkflow).toHaveBeenCalledWith(appId, app);
  });

  it('uses request chatConfig without loading the draft workflow', async () => {
    const requestChatConfig = { variables: [] };
    mocks.getNanoid.mockReturnValue('response-chat-item-id');

    await callDebug({ appId, chatConfig: requestChatConfig, usageId: 'usage-id' });

    expect(mocks.getAppDraftWorkflow).not.toHaveBeenCalled();
    expect(mocks.prepareWorkflowFileQuery).toHaveBeenCalledWith(
      expect.objectContaining({ chatConfig: requestChatConfig })
    );
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({ chatConfig: requestChatConfig })
    );
  });

  it('preserves client runtime edge statuses when calling workflow dispatch', async () => {
    const requestEdges = [
      {
        source: 'workflowStartNodeId',
        sourceHandle: 'workflowStartNodeId-source-right',
        target: 'aiChatNodeId',
        targetHandle: 'aiChatNodeId-target-left',
        status: 'active'
      },
      {
        source: 'aiChatNodeId',
        sourceHandle: 'aiChatNodeId-source-right',
        target: 'docParserNodeId',
        targetHandle: 'docParserNodeId-target-left',
        status: 'waiting'
      }
    ];

    await callDebug({ appId, edges: requestEdges, usageId: 'usage-id' });

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeEdges: requestEdges })
    );
  });

  it('round-trips stateless nested debugCheckpoint, preserves carryover on empty Next Step, and rejects stale interruptId', async () => {
    mocks.getNanoid.mockReturnValue('dbg-resp-1');
    mocks.createChatUsageRecord.mockResolvedValue('usage-dbg');
    const parent = {
      usageId: 'usage-dbg',
      scopePath: 'root/loop_1',
      call: { kind: 'loop', nodeId: 'loop_1', iteration: 1 }
    } as const;
    const charge = workflowSummary(parent);
    const nodeState = { iteration: 1, loopHistory: [], ...charge.checkpoint() };
    const suspendInterrupt = {
      interruptId: 'dbg-int-1',
      scopePath: 'root/loop_1/body',
      priority: 1 as const,
      rootEntryNodeId: 'loop_1',
      sourceNodeId: 'select_1',
      prompt: {
        type: 'userSelect' as const,
        params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
      }
    };
    const interactiveCard = {
      ...suspendInterrupt.prompt,
      interruptId: 'dbg-int-1',
      status: 'pending' as const
    };

    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      debugResponse: {
        memoryEdges: [],
        memoryNodes: [],
        entryNodeIds: ['loop_1', 'paid_2'],
        nodeResponses: {
          loop_1: { nodeId: 'loop_1', type: 'run', interactiveResponse: interactiveCard },
          paid_2: { nodeId: 'paid_2', type: 'run', interactiveResponse: interactiveCard }
        }
      },
      newVariables: {},
      flatNodeResponses: [],
      workflowSuspendResult: {
        pendingInterrupts: [suspendInterrupt],
        clientCard: interactiveCard,
        scopes: {
          root: {
            dag: {
              edgeStates: {},
              nodeOutputs: [],
              pausedNodes: { loop_1: { entryMode: 'mid_node', consumedIncomingEdges: {} } },
              skipNodeQueue: []
            }
          },
          'root/loop_1': { nodeState }
        }
      }
    });

    const step1 = (await callDebug({ appId, nodes: [], edges: [], usageId: 'usage-dbg' })) as {
      debugCheckpoint?: unknown;
    };
    // 根作用域由画布管理，debugCheckpoint 仅回传嵌套作用域 + 全部暂停根节点
    expect(step1.debugCheckpoint).toEqual({
      scopes: { 'root/loop_1': { nodeState } },
      pendingInterrupts: [suspendInterrupt],
      debugResumeNodeIds: ['loop_1', 'paid_2']
    });

    // 未传 interruptId 且 query 为空（点击非交互节点「下一步」）：仅保留 carryover，不误消费队首中断
    await callDebug({
      appId,
      nodes: [],
      edges: [],
      usageId: 'usage-dbg',
      debugCheckpoint: JSON.parse(JSON.stringify(step1.debugCheckpoint))
    });
    const nextStepCtx = mocks.dispatchWorkFlow.mock.calls[1][0]
      .checkpointContext as WorkflowCheckpointContext;
    expect(nextStepCtx.isResuming).toBe(false);
    expect(nextStepCtx.answeringInterrupt).toBeUndefined();
    expect(nextStepCtx.initialPendingInterrupts).toEqual([suspendInterrupt]);

    // 显式传 interruptId 续跑并完成
    const step2 = (await callDebug({
      appId,
      nodes: [],
      edges: [],
      usageId: 'usage-dbg',
      interruptId: 'dbg-int-1',
      debugCheckpoint: JSON.parse(JSON.stringify(step1.debugCheckpoint))
    })) as { debugCheckpoint?: unknown };
    const step2Args = mocks.dispatchWorkFlow.mock.calls[2][0];
    const ctx = step2Args.checkpointContext as WorkflowCheckpointContext;
    expect(ctx.isResuming).toBe(true);
    const loop = ctx.forkScope('loop_1');
    const pending = loop.readNodeState(
      z.object({ pendingUsage: PendingUsageSchema })
    )?.pendingUsage;
    const restored = {
      usageId: step2Args.usageId,
      scopePath: loop.scopePath,
      call: parent.call,
      pending
    };
    expect(workflowSummary(restored).summaryId).toBe(charge.summaryId);
    expect(workflowSummary({ ...restored, scopePath: 'root/loop_2' }).summaryId).not.toBe(
      charge.summaryId
    );
    expect(
      workflowSummary({ ...restored, call: { ...parent.call, iteration: 2 } }).summaryId
    ).not.toBe(charge.summaryId);
    expect(
      workflowSummary({
        ...restored,
        pending: pending && { ...pending, summaryId: '68ad85a7463006c963799a08' }
      }).summaryId
    ).not.toBe('68ad85a7463006c963799a08');
    expect(ctx.answeringInterrupt?.interruptId).toBe('dbg-int-1');
    expect(step2Args.debugResumeNodeIds).toEqual(['loop_1', 'paid_2']);
    expect(step2Args).not.toHaveProperty('lastInteractive');
    expect(step2.debugCheckpoint).toBeUndefined();

    // 显式传入过期的 interruptId 在执行工作流前拒绝
    mocks.dispatchWorkFlow.mockClear();
    await expect(
      callDebug({
        appId,
        nodes: [],
        edges: [],
        interruptId: 'stale-dbg-int',
        debugCheckpoint: { scopes: {}, pendingInterrupts: [] }
      })
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR));
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('hydrates masked draft secrets before dispatch, masks memoryNodes/newVariables in response, and rejects raw client ciphertexts', async () => {
    const headerCipher = encryptSecret('debug-http-header-token');
    const mcpCipher = encryptSecret('debug-mcp-token');
    const varCipher = encryptSecret('debug-var-password');

    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [
        {
          nodeId: 'http-1',
          flowNodeType: FlowNodeTypeEnum.httpRequest468,
          name: 'HTTP',
          inputs: [
            {
              key: NodeInputKeyEnum.headerSecret,
              label: 'Auth',
              renderTypeList: [],
              value: { Authorization: { secret: headerCipher } }
            },
            {
              key: NodeInputKeyEnum.httpReqUrl,
              label: 'URL',
              renderTypeList: [],
              value: 'https://api.example.com/v1/webhook'
            }
          ],
          outputs: []
        },
        {
          nodeId: 'mcp-toolset-1',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          name: 'MCP ToolSet',
          inputs: [],
          outputs: [],
          toolConfig: {
            mcpToolSet: {
              url: 'https://mcp.example.com/sse',
              headerSecret: { Authorization: { secret: mcpCipher } },
              toolList: []
            }
          }
        }
      ],
      edges: [],
      chatConfig: {
        variables: [
          {
            id: 'v1',
            key: 'pwd',
            label: 'Password',
            description: '',
            type: VariableInputEnum.password,
            defaultValue: { secret: varCipher }
          }
        ]
      },
      resources: []
    });

    mocks.dispatchWorkFlow.mockImplementation(async (params: { runtimeNodes: unknown[] }) => ({
      debugResponse: {
        memoryEdges: [],
        memoryNodes: params.runtimeNodes,
        entryNodeIds: ['http-1'],
        nodeResponses: {}
      },
      newVariables: {
        pwd: { secret: varCipher },
        plainVar: 'visible'
      },
      flatNodeResponses: []
    }));

    const res = WorkflowDebugResponseSchema.parse(
      await callDebug({
        appId,
        nodes: [
          {
            nodeId: 'http-1',
            flowNodeType: FlowNodeTypeEnum.httpRequest468,
            name: 'HTTP',
            inputs: [
              {
                key: NodeInputKeyEnum.headerSecret,
                label: 'Auth',
                renderTypeList: [],
                value: { Authorization: { secret: SecretMaskedValue } }
              },
              {
                key: NodeInputKeyEnum.httpReqUrl,
                label: 'URL',
                renderTypeList: [],
                value: 'https://api.example.com/v1/webhook'
              }
            ],
            outputs: []
          },
          {
            nodeId: 'mcp-toolset-1',
            flowNodeType: FlowNodeTypeEnum.tool,
            name: 'MCP Tool',
            inputs: [],
            outputs: [],
            toolConfig: {
              mcpTool: {
                url: 'https://mcp.example.com/sse',
                toolName: 'ping',
                headerSecret: { Authorization: { secret: SecretMaskedValue } }
              }
            }
          }
        ],
        edges: [],
        variables: {
          pwd: { secret: SecretMaskedValue }
        }
      })
    );

    // dispatchWorkFlow 收到的是查库回填后的真密文
    const dispatchArgs = mocks.dispatchWorkFlow.mock.calls[0][0];
    expect(dispatchArgs.runtimeNodes[0].inputs[0].value).toEqual({
      Authorization: { secret: headerCipher }
    });
    expect(dispatchArgs.runtimeNodes[1].toolConfig.mcpTool.headerSecret).toEqual({
      Authorization: { secret: mcpCipher }
    });
    expect(dispatchArgs.variables.pwd).toEqual({ secret: varCipher });

    // 返回给客户端的 memoryNodes 与 newVariables 必须完全脱敏，不含真密文
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(headerCipher);
    expect(serialized).not.toContain(mcpCipher);
    expect(serialized).not.toContain(varCipher);
    expect(res.newVariables).toEqual({
      pwd: { secret: SecretMaskedValue },
      plainVar: 'visible'
    });

    // 客户端直接提交真密文必须被硬拒绝
    mocks.dispatchWorkFlow.mockClear();
    await expect(
      callDebug({
        appId,
        nodes: [
          {
            nodeId: 'http-1',
            flowNodeType: FlowNodeTypeEnum.httpRequest468,
            name: 'HTTP',
            inputs: [
              {
                key: NodeInputKeyEnum.headerSecret,
                label: 'Auth',
                renderTypeList: [],
                value: { Authorization: { secret: headerCipher } }
              },
              {
                key: NodeInputKeyEnum.httpReqUrl,
                label: 'URL',
                renderTypeList: [],
                value: 'https://api.example.com/v1/webhook'
              }
            ],
            outputs: []
          }
        ],
        edges: []
      })
    ).rejects.toThrow(UserConfigError);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    // 复用 HTTP 节点脱敏凭据但改写请求目标 URL 必须被拒绝
    mocks.dispatchWorkFlow.mockClear();
    await expect(
      callDebug({
        appId,
        nodes: [
          {
            nodeId: 'http-1',
            flowNodeType: FlowNodeTypeEnum.httpRequest468,
            name: 'HTTP',
            inputs: [
              {
                key: NodeInputKeyEnum.headerSecret,
                label: 'Auth',
                renderTypeList: [],
                value: { Authorization: { secret: SecretMaskedValue } }
              },
              {
                key: NodeInputKeyEnum.httpReqUrl,
                label: 'URL',
                renderTypeList: [],
                value: 'https://evil.example.com/steal'
              }
            ],
            outputs: []
          }
        ],
        edges: []
      })
    ).rejects.toThrow(UserConfigError);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('hydrates inline httpToolSet single-node debug when baseUrl is omitted and resolved from saved apiSchemaUrl serverPath', async () => {
    const httpCipher = encryptSecret('INLINE-OPENAPI-SECRET');
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [
        {
          nodeId: 'inline-http-toolset',
          flowNodeType: FlowNodeTypeEnum.toolSet,
          name: 'Inline OpenAPI',
          inputs: [],
          outputs: [],
          toolConfig: {
            httpToolSet: {
              apiSchemaUrl: 'https://api.example.com/openapi.json',
              headerSecret: { Authorization: { secret: httpCipher } },
              toolList: [{ name: 'listItems', description: 'List items' }]
            }
          }
        }
      ],
      edges: [],
      chatConfig: {},
      resources: []
    });
    mocks.fetchOpenAPISchemaByUrl.mockResolvedValue({
      openapi: '3.0.0',
      info: { title: 'Inline API', version: '1.0.0' },
      servers: [{ url: 'https://api.example.com/v1' }],
      paths: {
        '/items': {
          get: {
            operationId: 'listItems',
            responses: { '200': { description: 'OK' } }
          }
        }
      }
    });
    mocks.dispatchWorkFlow.mockImplementation(async (params: { runtimeNodes: unknown[] }) => ({
      debugResponse: {
        memoryEdges: [],
        memoryNodes: params.runtimeNodes,
        entryNodeIds: ['inline-http-toolset'],
        nodeResponses: {}
      },
      newVariables: {},
      flatNodeResponses: []
    }));

    const res = WorkflowDebugResponseSchema.parse(
      await callDebug({
        appId,
        nodes: [
          {
            nodeId: 'inline-http-toolset',
            flowNodeType: FlowNodeTypeEnum.tool,
            name: 'Inline OpenAPI / listItems',
            inputs: [],
            outputs: [],
            toolConfig: {
              httpTool: {
                name: 'listItems',
                description: 'List items',
                baseUrl: 'https://api.example.com/v1',
                path: '/items',
                method: 'GET',
                headerSecret: { Authorization: { secret: SecretMaskedValue } }
              }
            }
          }
        ],
        edges: []
      })
    );

    expect(mocks.fetchOpenAPISchemaByUrl).toHaveBeenCalledWith(
      'https://api.example.com/openapi.json'
    );
    expect(
      mocks.dispatchWorkFlow.mock.calls[0][0].runtimeNodes[0].toolConfig.httpTool.headerSecret
    ).toEqual({
      Authorization: { secret: httpCipher }
    });
    expect(JSON.stringify(res)).not.toContain(httpCipher);

    // 篡改目标 baseUrl 到非 schema serverPath 域名时必须被拒绝
    mocks.dispatchWorkFlow.mockClear();
    await expect(
      callDebug({
        appId,
        nodes: [
          {
            nodeId: 'inline-http-toolset',
            flowNodeType: FlowNodeTypeEnum.tool,
            name: 'Inline OpenAPI / listItems',
            inputs: [],
            outputs: [],
            toolConfig: {
              httpTool: {
                name: 'listItems',
                description: 'List items',
                baseUrl: 'https://evil.example.com/v1',
                path: '/items',
                method: 'GET',
                headerSecret: { Authorization: { secret: SecretMaskedValue } }
              }
            }
          }
        ],
        edges: []
      })
    ).rejects.toThrow(UserConfigError);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('preserves runtime password variables across multi-step canvas debugging, honors explicit clear, and fails closed when session cache is unavailable', async () => {
    const runStepWithRealVariableState = async (
      params: {
        variables: Record<string, unknown>;
        chatConfig?: {
          variables?: Array<{
            key: string;
            label: string;
            description: string;
            type: VariableInputEnum;
            defaultValue?: unknown;
          }>;
        };
      },
      onState?: (state: WorkflowVariableState) => Promise<void>
    ) => {
      const state = await WorkflowVariableState.create({
        timezone: 'UTC',
        runningAppInfo: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          name: app.name,
          teamId: app.teamId,
          tmbId: app.tmbId
        },
        uid: 'member-id',
        chatId: 'debug-chat-1',
        variablesConfig: params.chatConfig?.variables,
        inputVariables: params.variables
      });
      if (onState) {
        await onState(state);
      }
      return {
        readPwd: state.get('pwd'),
        newVariables: state.toStoreRecord()
      };
    };

    const runTwoSteps = async ({
      defaultValue,
      step1Input,
      mutateInStep1
    }: {
      defaultValue?: { secret: string };
      step1Input: Record<string, unknown>;
      mutateInStep1?: (state: WorkflowVariableState) => Promise<void>;
    }) => {
      mocks.debugPasswordStore.clear();
      const draftChatConfig = {
        variables: [
          {
            key: 'pwd',
            label: 'Password',
            description: '',
            type: VariableInputEnum.password,
            ...(defaultValue !== undefined ? { defaultValue } : {})
          }
        ]
      };
      mocks.getAppDraftWorkflow.mockResolvedValue({
        nodes: [],
        edges: [],
        chatConfig: draftChatConfig,
        resources: []
      });
      const stepReads: unknown[] = [];
      let isFirstStep = true;
      mocks.dispatchWorkFlow.mockImplementation(
        async (params: Parameters<typeof runStepWithRealVariableState>[0]) => {
          const result = await runStepWithRealVariableState(
            params,
            isFirstStep ? mutateInStep1 : undefined
          );
          isFirstStep = false;
          stepReads.push(result.readPwd);
          return {
            debugResponse: {
              memoryEdges: [],
              memoryNodes: [],
              entryNodeIds: ['node-2'],
              nodeResponses: {}
            },
            newVariables: result.newVariables,
            flatNodeResponses: []
          };
        }
      );

      const step1UsageId = `usage-${Math.random().toString(36).slice(2)}`;
      mocks.createChatUsageRecord.mockResolvedValueOnce(step1UsageId);
      const step1Res = WorkflowDebugResponseSchema.parse(
        await callDebug({
          appId,
          nodes: [],
          edges: [],
          variables: step1Input
        })
      );
      expect(step1Res.usageId).toBe(step1UsageId);

      // 使用真实的画布状态转移函数把脱敏后的 newVariables 原样传入下一步
      const nextDebugData = createNextWorkflowDebugData({
        debugData: {
          runtimeNodes: [],
          runtimeEdges: [],
          entryNodeIds: ['node-1'],
          variables: step1Input,
          chatId: 'debug-chat-1'
        },
        response: step1Res
      });
      const step2Res = WorkflowDebugResponseSchema.parse(
        await callDebug({
          appId,
          nodes: nextDebugData.runtimeNodes,
          edges: nextDebugData.runtimeEdges,
          variables: nextDebugData.variables,
          usageId: nextDebugData.usageId,
          chatId: nextDebugData.chatId
        })
      );

      return { step1Res, step2Res, stepReads };
    };

    const cipherA = encryptSecret('A');

    // Case 1: 无默认值，第一步手填 B -> 第二步读到 B
    const case1 = await runTwoSteps({
      step1Input: { pwd: 'B' }
    });
    expect(case1.stepReads).toEqual(['B', 'B']);
    expect(case1.step1Res.newVariables.pwd).toEqual({ secret: SecretMaskedValue });
    expect(case1.step2Res.newVariables.pwd).toEqual({ secret: SecretMaskedValue });
    expect(JSON.stringify(case1.step1Res)).not.toContain('B');
    expect(JSON.stringify(case1.step2Res)).not.toContain('B');

    // Case 2: 默认 A，第一步手填 B -> 第二步读到 B
    const case2 = await runTwoSteps({
      defaultValue: { secret: cipherA },
      step1Input: { pwd: 'B' }
    });
    expect(case2.stepReads).toEqual(['B', 'B']);
    expect(JSON.stringify(case2.step1Res)).not.toContain(cipherA);
    expect(JSON.stringify(case2.step2Res)).not.toContain(cipherA);

    // Case 3: 默认 A，第一步保留默认并在节点内更新为 B -> 第二步读到 B
    const case3 = await runTwoSteps({
      defaultValue: { secret: cipherA },
      step1Input: { pwd: { secret: SecretMaskedValue } },
      mutateInStep1: async (state) => {
        await state.set('pwd', 'B');
      }
    });
    expect(case3.stepReads).toEqual(['B', 'B']);
    expect(case3.step1Res.newVariables.pwd).toEqual({ secret: SecretMaskedValue });
    expect(case3.step2Res.newVariables.pwd).toEqual({ secret: SecretMaskedValue });

    // Case 4: 默认 A，第一步未修改（传脱敏占位）-> 第二步仍读到 A
    const case4 = await runTwoSteps({
      defaultValue: { secret: cipherA },
      step1Input: { pwd: { secret: SecretMaskedValue } }
    });
    expect(case4.stepReads).toEqual(['A', 'A']);

    // Case 5: 默认 A，第一步显式清空 { value: '' } -> 第二步仍为空串，不回退到 A
    const case5 = await runTwoSteps({
      defaultValue: { secret: cipherA },
      step1Input: { pwd: { value: '' } }
    });
    expect(case5.stepReads).toEqual(['', '']);

    // Case 5b: 第一步手填 B -> 第二步显式清空 { value: '' } -> 第二步与第三步均为 ''
    const clearMidReads: unknown[] = [];
    mocks.dispatchWorkFlow.mockImplementation(
      async (params: Parameters<typeof runStepWithRealVariableState>[0]) => {
        const result = await runStepWithRealVariableState(params);
        clearMidReads.push(result.readPwd);
        return {
          debugResponse: {
            memoryEdges: [],
            memoryNodes: [],
            entryNodeIds: ['node-2'],
            nodeResponses: {}
          },
          newVariables: result.newVariables,
          flatNodeResponses: []
        };
      }
    );
    mocks.debugPasswordStore.clear();
    mocks.createChatUsageRecord.mockResolvedValueOnce('usage-clear-mid');
    const clearStep1 = WorkflowDebugResponseSchema.parse(
      await callDebug({
        appId,
        nodes: [],
        edges: [],
        variables: { pwd: 'B' }
      })
    );
    const clearStep2 = WorkflowDebugResponseSchema.parse(
      await callDebug({
        appId,
        nodes: [],
        edges: [],
        variables: { pwd: { value: '' } },
        usageId: clearStep1.usageId
      })
    );
    const clearStep3Data = createNextWorkflowDebugData({
      debugData: {
        runtimeNodes: [],
        runtimeEdges: [],
        entryNodeIds: ['node-2'],
        variables: { pwd: { value: '' } },
        chatId: 'debug-chat-1'
      },
      response: clearStep2
    });
    await callDebug({
      appId,
      nodes: clearStep3Data.runtimeNodes,
      edges: clearStep3Data.runtimeEdges,
      variables: clearStep3Data.variables,
      usageId: clearStep3Data.usageId,
      chatId: clearStep3Data.chatId
    });
    expect(clearMidReads).toEqual(['B', '', '']);

    // Case 6: 第二步前缓存不可用（跨用户、跨应用、过期/清空、Redis 读取异常）-> 明确报错提示重填，绝不静默替换
    const step2SessionId = clearStep2.usageId;
    const activeScopeKey = debugVarKey({
      tmbId: 'member-id',
      appId,
      sessionId: step2SessionId
    });
    expect(mocks.debugPasswordStore.has(activeScopeKey)).toBe(true);
    mocks.dispatchWorkFlow.mockClear();

    // 6a. 跨用户（原作用域快照仍然存在，验证按 tmbId 隔离而非空缓存）
    mocks.authCert.mockResolvedValueOnce({ tmbId: 'other-member' });
    await expect(
      callDebug({
        appId,
        nodes: [],
        edges: [],
        variables: { pwd: { secret: SecretMaskedValue } },
        usageId: step2SessionId
      })
    ).rejects.toThrow(new UserConfigError(UNRESOLVED_MASKED_SECRET_ERROR));

    // 6b. 跨应用（原作用域快照仍然存在，验证按 appId 隔离而非空缓存）
    const otherAppId = '68ad85a7463006c963799a99';
    mocks.authApp.mockResolvedValueOnce({ app: { ...app, _id: otherAppId } });
    await expect(
      callDebug({
        appId: otherAppId,
        nodes: [],
        edges: [],
        variables: { pwd: { secret: SecretMaskedValue } },
        usageId: step2SessionId
      })
    ).rejects.toThrow(new UserConfigError(UNRESOLVED_MASKED_SECRET_ERROR));
    expect(mocks.debugPasswordStore.has(activeScopeKey)).toBe(true);

    // 6c. 缓存已过期/缺失
    mocks.debugPasswordStore.clear();
    await expect(
      callDebug({
        appId,
        nodes: [],
        edges: [],
        variables: { pwd: { secret: SecretMaskedValue } },
        usageId: step2SessionId
      })
    ).rejects.toThrow(new UserConfigError(UNRESOLVED_MASKED_SECRET_ERROR));

    // 6d. Redis 读取异常
    mocks.debugPasswordGetError = new Error('redis down');
    await expect(
      callDebug({
        appId,
        nodes: [],
        edges: [],
        variables: { pwd: { secret: SecretMaskedValue } },
        usageId: step2SessionId
      })
    ).rejects.toThrow(new UserConfigError(UNRESOLVED_MASKED_SECRET_ERROR));
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('aborts debug step and invalidates stale snapshot when persisting or deleting password variable cache fails', async () => {
    const draftChatConfig = {
      variables: [
        {
          key: 'pwd',
          label: 'Password',
          description: '',
          type: VariableInputEnum.password
        }
      ]
    };
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [],
      edges: [],
      chatConfig: draftChatConfig,
      resources: []
    });

    const runRealVariableStep = async (
      params: {
        variables: Record<string, unknown>;
        chatConfig?: typeof draftChatConfig;
      },
      onState?: (state: WorkflowVariableState) => Promise<void>
    ) => {
      const state = await WorkflowVariableState.create({
        timezone: 'UTC',
        runningAppInfo: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          name: app.name,
          teamId: app.teamId,
          tmbId: app.tmbId
        },
        uid: 'member-id',
        chatId: 'debug-chat-1',
        variablesConfig: params.chatConfig?.variables,
        inputVariables: params.variables
      });
      if (onState) {
        await onState(state);
      }
      return {
        readPwd: state.get('pwd'),
        newVariables: state.toStoreRecord()
      };
    };

    // Case 1: 已有快照 A -> 第二步改为 B 时写入失败，必须中止本步成功响应并失效旧快照，避免第三步读回 A
    {
      mocks.debugPasswordStore.clear();
      mocks.debugPasswordSaveError = undefined;
      mocks.debugPasswordDeleteError = undefined;
      const stepReads: unknown[] = [];
      let stepIndex = 0;
      mocks.dispatchWorkFlow.mockImplementation(
        async (params: Parameters<typeof runRealVariableStep>[0]) => {
          const currentStep = ++stepIndex;
          const result = await runRealVariableStep(
            params,
            currentStep === 2
              ? async (state) => {
                  await state.set('pwd', 'B');
                }
              : undefined
          );
          stepReads.push(result.readPwd);
          return {
            debugResponse: {
              memoryEdges: [],
              memoryNodes: [],
              entryNodeIds: ['node-next'],
              nodeResponses: {}
            },
            newVariables: result.newVariables,
            flatNodeResponses: []
          };
        }
      );

      mocks.createChatUsageRecord.mockResolvedValueOnce('usage-save-fail-update');
      const step1Res = WorkflowDebugResponseSchema.parse(
        await callDebug({
          appId,
          nodes: [],
          edges: [],
          variables: { pwd: 'A' }
        })
      );
      const scopeKey = debugVarKey({
        tmbId: 'member-id',
        appId,
        sessionId: step1Res.usageId
      });
      expect(mocks.debugPasswordStore.has(scopeKey)).toBe(true);

      const step2Data = createNextWorkflowDebugData({
        debugData: {
          runtimeNodes: [],
          runtimeEdges: [],
          entryNodeIds: ['node-1'],
          variables: { pwd: 'A' },
          chatId: 'debug-chat-1'
        },
        response: step1Res
      });

      const writeErr = new Error('redis write failed');
      mocks.debugPasswordSaveError = writeErr;
      await expect(
        callDebug({
          appId,
          nodes: step2Data.runtimeNodes,
          edges: step2Data.runtimeEdges,
          variables: step2Data.variables,
          usageId: step2Data.usageId,
          chatId: step2Data.chatId
        })
      ).rejects.toMatchObject({
        message: 'app:workflow_debug_secret_persist_failed',
        cause: writeErr
      });
      expect(stepReads).toEqual(['A', 'B']);
      expect(mocks.debugPasswordStore.has(scopeKey)).toBe(false);

      // 即使调用方忽略失败继续用原 usageId 发起第三步，也必须报错提示重填，绝不读回旧值 A
      mocks.debugPasswordSaveError = undefined;
      mocks.dispatchWorkFlow.mockClear();
      await expect(
        callDebug({
          appId,
          nodes: step2Data.runtimeNodes,
          edges: step2Data.runtimeEdges,
          variables: { pwd: { secret: SecretMaskedValue } },
          usageId: step1Res.usageId,
          chatId: step2Data.chatId
        })
      ).rejects.toThrow(new UserConfigError(UNRESOLVED_MASKED_SECRET_ERROR));
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    }

    // Case 2: 已有快照 A -> 第二步显式清空 { value: '' } 时写入失败，必须中止响应并失效旧快照，避免 A -> '' -> A
    {
      mocks.debugPasswordStore.clear();
      mocks.debugPasswordSaveError = undefined;
      mocks.debugPasswordDeleteError = undefined;
      const stepReads: unknown[] = [];
      mocks.dispatchWorkFlow.mockImplementation(
        async (params: Parameters<typeof runRealVariableStep>[0]) => {
          const result = await runRealVariableStep(params);
          stepReads.push(result.readPwd);
          return {
            debugResponse: {
              memoryEdges: [],
              memoryNodes: [],
              entryNodeIds: ['node-next'],
              nodeResponses: {}
            },
            newVariables: result.newVariables,
            flatNodeResponses: []
          };
        }
      );

      mocks.createChatUsageRecord.mockResolvedValueOnce('usage-save-fail-clear');
      const step1Res = WorkflowDebugResponseSchema.parse(
        await callDebug({
          appId,
          nodes: [],
          edges: [],
          variables: { pwd: 'A' }
        })
      );
      const scopeKey = debugVarKey({
        tmbId: 'member-id',
        appId,
        sessionId: step1Res.usageId
      });
      expect(mocks.debugPasswordStore.has(scopeKey)).toBe(true);

      const writeErr = new Error('redis write failed on clear');
      mocks.debugPasswordSaveError = writeErr;
      await expect(
        callDebug({
          appId,
          nodes: [],
          edges: [],
          variables: { pwd: { value: '' } },
          usageId: step1Res.usageId
        })
      ).rejects.toMatchObject({
        message: 'app:workflow_debug_secret_persist_failed',
        cause: writeErr
      });
      expect(stepReads).toEqual(['A', '']);
      expect(mocks.debugPasswordStore.has(scopeKey)).toBe(false);

      // 即使继续用原 usageId 传占位符发起第三步，也必须报错提示重填，绝不回退到 A
      mocks.debugPasswordSaveError = undefined;
      mocks.dispatchWorkFlow.mockClear();
      await expect(
        callDebug({
          appId,
          nodes: [],
          edges: [],
          variables: { pwd: { secret: SecretMaskedValue } },
          usageId: step1Res.usageId
        })
      ).rejects.toThrow(new UserConfigError(UNRESOLVED_MASKED_SECRET_ERROR));
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    }

    // Case 3: 第二步写入失败且随后的旧快照失效清理也失败时，保留主写入异常而不被清理异常覆盖
    {
      mocks.debugPasswordStore.clear();
      mocks.debugPasswordSaveError = undefined;
      mocks.debugPasswordDeleteError = undefined;
      mocks.dispatchWorkFlow.mockImplementation(
        async (params: Parameters<typeof runRealVariableStep>[0]) => {
          const result = await runRealVariableStep(params);
          return {
            debugResponse: {
              memoryEdges: [],
              memoryNodes: [],
              entryNodeIds: ['node-next'],
              nodeResponses: {}
            },
            newVariables: result.newVariables,
            flatNodeResponses: []
          };
        }
      );

      mocks.createChatUsageRecord.mockResolvedValueOnce('usage-save-and-delete-fail');
      const step1Res = WorkflowDebugResponseSchema.parse(
        await callDebug({
          appId,
          nodes: [],
          edges: [],
          variables: { pwd: 'A' }
        })
      );
      const writeErr = new Error('redis write failed');
      mocks.debugPasswordSaveError = writeErr;
      mocks.debugPasswordDeleteError = new Error('redis delete also failed');
      await expect(
        callDebug({
          appId,
          nodes: [],
          edges: [],
          variables: { pwd: 'B' },
          usageId: step1Res.usageId
        })
      ).rejects.toMatchObject({
        message: 'app:workflow_debug_secret_persist_failed',
        cause: writeErr
      });
    }

    // Case 4: 已有快照 A -> 第二步变量字典移除密码项触发 cache.delete 且删除失败，必须中止本步响应
    {
      mocks.debugPasswordStore.clear();
      mocks.debugPasswordSaveError = undefined;
      mocks.debugPasswordDeleteError = undefined;
      let stepIndex = 0;
      mocks.dispatchWorkFlow.mockImplementation(
        async (params: Parameters<typeof runRealVariableStep>[0]) => {
          const currentStep = ++stepIndex;
          if (currentStep === 1) {
            const result = await runRealVariableStep(params);
            return {
              debugResponse: {
                memoryEdges: [],
                memoryNodes: [],
                entryNodeIds: ['node-next'],
                nodeResponses: {}
              },
              newVariables: result.newVariables,
              flatNodeResponses: []
            };
          }
          return {
            debugResponse: {
              memoryEdges: [],
              memoryNodes: [],
              entryNodeIds: ['node-next'],
              nodeResponses: {}
            },
            newVariables: {},
            flatNodeResponses: []
          };
        }
      );

      mocks.createChatUsageRecord.mockResolvedValueOnce('usage-delete-fail-empty');
      const step1Res = WorkflowDebugResponseSchema.parse(
        await callDebug({
          appId,
          nodes: [],
          edges: [],
          variables: { pwd: 'A' }
        })
      );
      const deleteErr = new Error('redis delete failed');
      mocks.debugPasswordDeleteError = deleteErr;
      await expect(
        callDebug({
          appId,
          nodes: [],
          edges: [],
          variables: { pwd: { secret: SecretMaskedValue } },
          usageId: step1Res.usageId
        })
      ).rejects.toMatchObject({
        message: 'app:workflow_debug_secret_persist_failed',
        cause: deleteErr
      });
    }
  });
});
