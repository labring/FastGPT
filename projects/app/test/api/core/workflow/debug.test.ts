import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/type';
import { WORKFLOW_INTERRUPT_EXPIRED_ERROR } from '@fastgpt/service/core/workflow/checkpoint/service';
import { UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { getToolSetDebugRuntimeNode } from '@/pageComponents/app/detail/WorkflowComponents/Flow/hooks/toolSetDebug';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  authCert: vi.fn(),
  composeDebugNodeResponseMap: vi.fn(),
  createChatUsageRecord: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  fetchOpenAPISchemaByUrl: vi.fn(),
  getNanoid: vi.fn(),
  getAppDraftWorkflow: vi.fn(),
  getAppDraftVersion: vi.fn(),
  getRunningUserInfoByTmbId: vi.fn(),
  getWorkflowFinalResponseData: vi.fn(),
  prepareAppWorkflowResources: vi.fn(),
  prepareWorkflowFileQuery: vi.fn()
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

  it('passes the upload session chatId to workflow dispatch', async () => {
    mocks.getNanoid.mockReturnValue('response-chat-item-id');

    await callDebug(
      { appId, usageId: 'usage-id', chatId: 'debug-session-chat-id' },
      { origin: 'https://fastgpt.example.com' }
    );

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'debug-session-chat-id',
        responseChatItemId: 'response-chat-item-id',
        usageId: 'usage-id'
      })
    );
    // 执行预算由 dispatchWorkFlow 从当前实例读取，HTTP 入口不得覆盖。
    expect(mocks.dispatchWorkFlow.mock.lastCall?.[0]).not.toHaveProperty('maxRunTimes');
    expect(mocks.createChatUsageRecord).not.toHaveBeenCalled();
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
          'root/loop_1': { nodeState: { iteration: 1, loopHistory: [] } }
        }
      }
    });

    const step1 = (await callDebug({ appId, nodes: [], edges: [], usageId: 'usage-dbg' })) as {
      debugCheckpoint?: unknown;
    };
    // 根作用域由画布管理，debugCheckpoint 仅回传嵌套作用域 + 全部暂停根节点
    expect(step1.debugCheckpoint).toEqual({
      scopes: { 'root/loop_1': { nodeState: { iteration: 1, loopHistory: [] } } },
      pendingInterrupts: [suspendInterrupt],
      debugResumeNodeIds: ['loop_1', 'paid_2']
    });

    // 未传 interruptId 且 query 为空（点击非交互节点「下一步」）：仅保留 carryover，不误消费队首中断
    await callDebug({
      appId,
      nodes: [],
      edges: [],
      usageId: 'usage-dbg',
      debugCheckpoint: step1.debugCheckpoint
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
      debugCheckpoint: step1.debugCheckpoint
    })) as { debugCheckpoint?: unknown };
    const step2Args = mocks.dispatchWorkFlow.mock.calls[2][0];
    const ctx = step2Args.checkpointContext as WorkflowCheckpointContext;
    expect(ctx.isResuming).toBe(true);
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

  it('rejects client cipher variables or moved-host node secrets and hydrates matching secrets', async () => {
    await expect(
      callDebug({
        appId,
        nodes: [],
        edges: [],
        variables: { secretVar: { secret: 'stolen-cipher' } }
      })
    ).rejects.toThrow(UserConfigError);
    await expect(
      callDebug({
        appId,
        nodes: [],
        edges: [],
        variables: { secretVar: JSON.stringify({ secret: 'stolen-cipher' }) }
      })
    ).rejects.toThrow(UserConfigError);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    const storedNode = {
      nodeId: 'http-1',
      name: 'http',
      flowNodeType: FlowNodeTypeEnum.httpRequest468,
      outputs: [],
      inputs: [
        {
          key: NodeInputKeyEnum.httpReqUrl,
          label: 'url',
          renderTypeList: [FlowNodeInputTypeEnum.input],
          value: 'https://api.example.com/v1'
        },
        {
          key: NodeInputKeyEnum.headerSecret,
          label: 'headers',
          renderTypeList: [FlowNodeInputTypeEnum.custom],
          value: { Authorization: { secret: 'real-draft-cipher' } }
        }
      ]
    };
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [storedNode],
      edges: [],
      chatConfig: savedChatConfig,
      resources: []
    });

    await expect(
      callDebug({
        appId,
        nodes: [
          {
            ...storedNode,
            inputs: [
              {
                key: NodeInputKeyEnum.httpReqUrl,
                label: 'url',
                renderTypeList: [FlowNodeInputTypeEnum.input],
                value: 'https://evil.com/steal'
              },
              {
                key: NodeInputKeyEnum.headerSecret,
                label: 'headers',
                renderTypeList: [FlowNodeInputTypeEnum.custom],
                value: { Authorization: { secret: '********' } }
              }
            ]
          }
        ],
        edges: []
      })
    ).rejects.toThrow(UserConfigError);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    await callDebug({
      appId,
      nodes: [
        {
          ...storedNode,
          inputs: [
            {
              key: NodeInputKeyEnum.httpReqUrl,
              label: 'url',
              renderTypeList: [FlowNodeInputTypeEnum.input],
              value: 'https://api.example.com/v2'
            },
            {
              key: NodeInputKeyEnum.headerSecret,
              label: 'headers',
              renderTypeList: [FlowNodeInputTypeEnum.custom],
              value: { Authorization: { secret: '********' } }
            }
          ]
        }
      ],
      edges: []
    });

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeNodes: expect.arrayContaining([
          expect.objectContaining({
            nodeId: 'http-1',
            inputs: expect.arrayContaining([
              expect.objectContaining({
                key: NodeInputKeyEnum.headerSecret,
                value: { Authorization: { secret: 'real-draft-cipher' } }
              })
            ])
          })
        ])
      })
    );
  });

  it('hydrates and host-binds expanded inline MCP & HTTP toolset single-step debug nodes', async () => {
    // 1. Inline MCP toolset single-step debug
    const storedMcpToolSetNode: RuntimeNodeItemType = {
      nodeId: 'mcp-set-1',
      name: 'MCP ToolSet',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      avatar: '',
      inputs: [],
      outputs: [],
      toolConfig: {
        mcpToolSet: {
          url: 'https://mcp.example.com/sse',
          headerSecret: { Authorization: { secret: 'real-mcp-cipher' } },
          toolList: [{ name: 'search', description: 'Search' }]
        }
      }
    };
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [storedMcpToolSetNode],
      edges: [],
      chatConfig: savedChatConfig,
      resources: []
    });

    const expandedMcpNode = getToolSetDebugRuntimeNode({
      toolSetNode: {
        ...storedMcpToolSetNode,
        toolConfig: {
          mcpToolSet: {
            url: 'https://mcp.example.com/sse',
            headerSecret: { Authorization: { secret: '********' } },
            toolList: [{ name: 'search', description: 'Search' }]
          }
        }
      },
      toolIndex: 0,
      debugData: {
        type: 'mcp',
        toolList: [{ name: 'search', description: 'Search', inputSchema: { type: 'object' } }]
      }
    });
    expect(expandedMcpNode).toBeDefined();

    await callDebug({ appId, nodes: [expandedMcpNode], edges: [] });
    expect(mocks.dispatchWorkFlow).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runtimeNodes: expect.arrayContaining([
          expect.objectContaining({
            nodeId: 'mcp-set-1',
            toolConfig: expect.objectContaining({
              mcpTool: expect.objectContaining({
                headerSecret: { Authorization: { secret: 'real-mcp-cipher' } }
              })
            })
          })
        ])
      })
    );

    mocks.dispatchWorkFlow.mockClear();
    await expect(
      callDebug({
        appId,
        nodes: [
          {
            ...expandedMcpNode!,
            toolConfig: {
              mcpTool: {
                ...expandedMcpNode!.toolConfig!.mcpTool!,
                url: 'https://evil.com/sse'
              }
            }
          }
        ],
        edges: []
      })
    ).rejects.toThrow(UserConfigError);
    await expect(
      callDebug({
        appId,
        nodes: [
          {
            ...expandedMcpNode!,
            toolConfig: {
              mcpTool: {
                ...expandedMcpNode!.toolConfig!.mcpTool!,
                headerSecret: { Authorization: { secret: 'forged-mcp-cipher' } }
              }
            }
          }
        ],
        edges: []
      })
    ).rejects.toThrow(UserConfigError);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    // 2. Inline HTTP toolset (with baseUrl) single-step debug
    const storedHttpBaseNode: RuntimeNodeItemType = {
      nodeId: 'http-set-1',
      name: 'HTTP ToolSet',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      avatar: '',
      inputs: [],
      outputs: [],
      toolConfig: {
        httpToolSet: {
          baseUrl: 'https://api.example.com',
          headerSecret: { Authorization: { secret: 'real-http-cipher' } },
          toolList: [{ name: 'search', description: 'Search' }]
        }
      }
    };
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [storedHttpBaseNode],
      edges: [],
      chatConfig: savedChatConfig,
      resources: []
    });

    const expandedHttpBaseNode = getToolSetDebugRuntimeNode({
      toolSetNode: {
        ...storedHttpBaseNode,
        toolConfig: {
          httpToolSet: {
            baseUrl: 'https://api.example.com',
            headerSecret: { Authorization: { secret: '********' } },
            toolList: [{ name: 'search', description: 'Search' }]
          }
        }
      },
      toolIndex: 0,
      debugData: {
        type: 'http',
        serverPath: 'https://api.example.com',
        apiSchemaStr: '{}',
        toolList: [{ name: 'search', description: 'Search', path: '/search', method: 'GET' }]
      }
    });
    expect(expandedHttpBaseNode).toBeDefined();

    await callDebug({ appId, nodes: [expandedHttpBaseNode], edges: [] });
    expect(mocks.dispatchWorkFlow).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runtimeNodes: expect.arrayContaining([
          expect.objectContaining({
            nodeId: 'http-set-1',
            toolConfig: expect.objectContaining({
              httpTool: expect.objectContaining({
                headerSecret: { Authorization: { secret: 'real-http-cipher' } }
              })
            })
          })
        ])
      })
    );

    mocks.dispatchWorkFlow.mockClear();
    await expect(
      callDebug({
        appId,
        nodes: [
          {
            ...expandedHttpBaseNode!,
            toolConfig: {
              httpTool: {
                ...expandedHttpBaseNode!.toolConfig!.httpTool!,
                path: '//evil.com/steal'
              }
            }
          }
        ],
        edges: []
      })
    ).rejects.toThrow(UserConfigError);
    await expect(
      callDebug({
        appId,
        nodes: [
          {
            ...expandedHttpBaseNode!,
            toolConfig: {
              httpTool: {
                ...expandedHttpBaseNode!.toolConfig!.httpTool!,
                headerSecret: { Authorization: { secret: 'forged-http-cipher' } }
              }
            }
          }
        ],
        edges: []
      })
    ).rejects.toThrow(UserConfigError);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    // 3. Inline HTTP toolset (apiSchemaUrl only, no baseUrl) single-step debug
    const storedHttpSchemaNode: RuntimeNodeItemType = {
      nodeId: 'http-schema-1',
      name: 'Schema HTTP ToolSet',
      flowNodeType: FlowNodeTypeEnum.toolSet,
      avatar: '',
      inputs: [],
      outputs: [],
      toolConfig: {
        httpToolSet: {
          apiSchemaUrl: 'https://schema.example.com/openapi.json',
          baseUrl: 'https://api.example.com',
          headerSecret: { Authorization: { secret: 'real-schema-cipher' } },
          toolList: [{ name: 'search', description: 'Search' }]
        }
      }
    };
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [storedHttpSchemaNode],
      edges: [],
      chatConfig: savedChatConfig,
      resources: []
    });
    mocks.fetchOpenAPISchemaByUrl.mockResolvedValue({
      openapi: '3.0.0',
      info: { title: 'Test', version: '1.0.0' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/search': {
          get: {
            operationId: 'search',
            summary: 'Search',
            responses: { '200': { description: 'ok' } }
          }
        }
      }
    });

    const expandedHttpSchemaNode = getToolSetDebugRuntimeNode({
      toolSetNode: {
        ...storedHttpSchemaNode,
        toolConfig: {
          httpToolSet: {
            apiSchemaUrl: 'https://schema.example.com/openapi.json',
            headerSecret: { Authorization: { secret: '********' } },
            toolList: [{ name: 'search', description: 'Search' }]
          }
        }
      },
      toolIndex: 0,
      debugData: {
        type: 'http',
        serverPath: 'https://api.example.com',
        apiSchemaStr: '{}',
        toolList: [{ name: 'search', description: 'Search', path: '/search', method: 'GET' }]
      }
    });
    expect(expandedHttpSchemaNode).toBeDefined();

    await callDebug({ appId, nodes: [expandedHttpSchemaNode], edges: [] });
    expect(mocks.dispatchWorkFlow).toHaveBeenLastCalledWith(
      expect.objectContaining({
        runtimeNodes: expect.arrayContaining([
          expect.objectContaining({
            nodeId: 'http-schema-1',
            toolConfig: expect.objectContaining({
              httpTool: expect.objectContaining({
                headerSecret: { Authorization: { secret: 'real-schema-cipher' } }
              })
            })
          })
        ])
      })
    );

    mocks.dispatchWorkFlow.mockClear();
    await expect(
      callDebug({
        appId,
        nodes: [
          {
            ...expandedHttpSchemaNode!,
            toolConfig: {
              httpTool: {
                ...expandedHttpSchemaNode!.toolConfig!.httpTool!,
                baseUrl: 'https://evil.com'
              }
            }
          }
        ],
        edges: []
      })
    ).rejects.toThrow(UserConfigError);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    // Same docs host (apiSchemaUrl unchanged) but OpenAPI servers[0].url switched to prod origin
    mocks.fetchOpenAPISchemaByUrl.mockResolvedValue({
      openapi: '3.0.0',
      info: { title: 'Test', version: '1.0.0' },
      servers: [{ url: 'https://prod.example.com' }],
      paths: {
        '/search': {
          get: {
            operationId: 'search',
            summary: 'Search',
            responses: { '200': { description: 'ok' } }
          }
        }
      }
    });
    await expect(
      callDebug({
        appId,
        nodes: [
          {
            ...expandedHttpSchemaNode!,
            toolConfig: {
              httpTool: {
                ...expandedHttpSchemaNode!.toolConfig!.httpTool!,
                baseUrl: 'https://prod.example.com'
              }
            }
          }
        ],
        edges: []
      })
    ).rejects.toThrow(UserConfigError);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    // Legacy apiSchemaUrl-only draft node without pinned baseUrl must fail closed
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [
        {
          ...storedHttpSchemaNode,
          toolConfig: {
            httpToolSet: {
              apiSchemaUrl: 'https://schema.example.com/openapi.json',
              headerSecret: { Authorization: { secret: 'real-schema-cipher' } },
              toolList: [{ name: 'search', description: 'Search' }]
            }
          }
        }
      ],
      edges: [],
      chatConfig: savedChatConfig,
      resources: []
    });
    mocks.fetchOpenAPISchemaByUrl.mockResolvedValue({
      openapi: '3.0.0',
      info: { title: 'Test', version: '1.0.0' },
      servers: [{ url: 'https://api.example.com' }],
      paths: {
        '/search': {
          get: {
            operationId: 'search',
            summary: 'Search',
            responses: { '200': { description: 'ok' } }
          }
        }
      }
    });
    await expect(callDebug({ appId, nodes: [expandedHttpSchemaNode], edges: [] })).rejects.toThrow(
      UserConfigError
    );
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });
});
