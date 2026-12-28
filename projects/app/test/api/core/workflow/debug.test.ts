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
  fetchOpenAPISchemaByUrl: vi.fn()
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
    mocks.authCert.mockResolvedValue({ tmbId: 'member-id' });
    mocks.authApp.mockResolvedValue({ app });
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
});
