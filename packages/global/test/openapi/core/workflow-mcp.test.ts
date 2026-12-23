import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  WorkflowDebugBodySchema,
  WorkflowDebugResponseSchema,
  type WorkflowDebugBody,
  type WorkflowDebugResponse
} from '../../../openapi/core/workflow/api';
import type { ChatHistoryItemResType } from '../../../core/chat/type';
import type { RuntimeNodeItemType } from '../../../core/workflow/runtime/type';
import type { ClientInteractiveCard } from '../../../core/workflow/template/system/interactive/type';
import {
  McpCreateBodySchema,
  McpListResponseSchema,
  McpServerToolCallBodySchema,
  McpServerToolListResponseSchema,
  McpUpdateBodySchema
} from '../../../openapi/support/mcpServer/api';
import { openAPIDocument } from '../../../openapi/provider/devapi';
import { openAPITagGroups } from '../../../openapi/path';
import { DevApiTagsMap } from '../../../openapi/tag';

describe('Workflow debug and MCP runtime OpenAPI contracts', () => {
  it.each([
    ['/core/workflow/debug', 'post'],
    ['/core/workflow/getTemplateBundle', 'get'],
    ['/support/mcp/server/toolCall', 'post'],
    ['/support/mcp/server/toolList', 'get']
  ] as const)('registers %s as %s', (path, method) => {
    expect(openAPIDocument.paths?.[path]?.[method]).toBeDefined();
  });

  it('groups workflow debug and MCP runtime endpoints correctly', () => {
    expect(openAPIDocument.paths?.['/core/workflow/debug']?.post?.tags).toEqual([
      DevApiTagsMap.workflowDebug
    ]);
    expect(openAPIDocument.paths?.['/support/mcp/server/toolCall']?.post?.tags).toEqual([
      DevApiTagsMap.mcpServer
    ]);
    expect(openAPIDocument.paths?.['/support/mcp/server/toolList']?.get?.tags).toEqual([
      DevApiTagsMap.mcpServer
    ]);
    expect(openAPITagGroups.find(({ name }) => name === '核心-应用管理')?.tags).toContain(
      DevApiTagsMap.workflowDebug
    );
  });

  it('applies workflow debug defaults without dropping dynamic response data', () => {
    expect(WorkflowDebugBodySchema.parse({ appId: '68ad85a7463006c963799a05' })).toMatchObject({
      nodes: [],
      edges: [],
      variables: {},
      query: [],
      history: []
    });

    expect(
      WorkflowDebugBodySchema.parse({
        appId: '68ad85a7463006c963799a05',
        chatId: 'debug-session-chat-id'
      })
    ).toMatchObject({
      chatId: 'debug-session-chat-id'
    });

    const result = WorkflowDebugResponseSchema.parse({
      memoryEdges: [],
      memoryNodes: [],
      entryNodeIds: [],
      nodeResponses: {
        node1: {
          nodeId: 'node1',
          type: 'run',
          response: { customNodeResult: { nested: true } }
        }
      },
      newVariables: {},
      usageId: 'usage_debug_123'
    });

    expect(result.nodeResponses.node1.response).toEqual({
      customNodeResult: { nested: true }
    });

    for (const invalidType of ['paused', 'unknown', '', null, undefined, 1]) {
      const invalid = WorkflowDebugResponseSchema.safeParse({
        memoryEdges: [],
        memoryNodes: [],
        entryNodeIds: [],
        nodeResponses: {
          node1: {
            nodeId: 'node1',
            type: invalidType
          }
        },
        newVariables: {},
        usageId: 'usage_debug_123'
      });
      expect(invalid.success).toBe(false);
      if (!invalid.success) {
        expect(invalid.error.issues[0]?.path).toEqual(['nodeResponses', 'node1', 'type']);
      }
    }
  });

  it('accepts debug history whose interactive omits the optional description and strips internal parentToolCallId', () => {
    const { history } = WorkflowDebugBodySchema.parse({
      appId: '68ad85a7463006c963799a05',
      history: [
        {
          obj: 'AI',
          value: [
            {
              interactive: {
                type: 'userSelect',
                interruptId: 'int-debug-1',
                status: 'pending',
                parentToolCallId: 'forged-parent-call',
                params: { userSelectOptions: [{ key: 'option1', value: 'Confirm' }] }
              }
            }
          ]
        }
      ]
    });

    expect(history[0]).toMatchObject({
      value: [{ interactive: { params: { description: '' } } }]
    });
    expect(
      history[0]?.obj === 'AI' ? history[0].value[0]?.interactive : undefined
    ).not.toHaveProperty('parentToolCallId');
  });

  it.each([{}, { debugValueOverride: true }, { debugValueOverride: false }])(
    'keeps debug input fields with optional literal override %o',
    (override) => {
      const nodes = [
        {
          nodeId: 'code',
          nodeExtension: { value: 1 },
          inputs: [{ key: 'payload', inputExtension: [1, 2], ...override }]
        }
      ];
      const payload = WorkflowDebugBodySchema.parse({ appId: '68ad85a7463006c963799a05', nodes });
      expect(payload.nodes).toEqual(nodes);
    }
  );

  it.each(['true', null, 1])('rejects a non-boolean debug override %o', (value) => {
    const payload = WorkflowDebugBodySchema.safeParse({
      appId: '68ad85a7463006c963799a05',
      nodes: [{ inputs: [{ debugValueOverride: value }] }]
    });
    expect(payload.error?.issues).toEqual([
      expect.objectContaining({
        code: 'invalid_type',
        path: ['nodes', 0, 'inputs', 0, 'debugValueOverride']
      })
    ]);
  });

  it('documents the optional boolean debug override in the request', () => {
    expect(openAPIDocument.paths?.['/core/workflow/debug']?.post?.requestBody).toMatchObject({
      content: {
        'application/json': {
          schema: {
            properties: {
              nodes: {
                items: {
                  properties: {
                    inputs: {
                      items: {
                        additionalProperties: true,
                        properties: { debugValueOverride: { type: 'boolean' } }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    });
  });

  it('keeps workflow debug dynamic fields compatible with their legacy types', () => {
    type DebugNodeResponse = WorkflowDebugResponse['nodeResponses'][string];

    expectTypeOf<
      NonNullable<WorkflowDebugBody['nodes']>[number]
    >().toEqualTypeOf<RuntimeNodeItemType>();
    expectTypeOf<
      WorkflowDebugResponse['memoryNodes'][number]
    >().toEqualTypeOf<RuntimeNodeItemType>();
    expectTypeOf<
      NonNullable<DebugNodeResponse['response']>
    >().toEqualTypeOf<ChatHistoryItemResType>();
    expectTypeOf<
      NonNullable<DebugNodeResponse['interactiveResponse']>
    >().toEqualTypeOf<ClientInteractiveCard>();
  });

  it('validates MCP tool calls and preserves JSON Schema extensions', () => {
    expect(
      McpServerToolCallBodySchema.parse({
        key: 'mcp-key',
        toolName: 'search_knowledge',
        inputs: { question: 'FastGPT 是什么？' }
      })
    ).toMatchObject({ toolName: 'search_knowledge' });

    const tools = McpServerToolListResponseSchema.parse([
      {
        name: 'search_knowledge',
        description: '搜索知识库',
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false
        }
      }
    ]);

    expect(tools[0].inputSchema.additionalProperties).toBe(false);
  });

  it('keeps MCP write bounds strict while allowing legacy list entries without description', () => {
    const id = '68ad85a7463006c963799a05';
    expect(
      McpListResponseSchema.parse([
        {
          _id: id,
          name: 'Legacy MCP',
          key: 'legacy-key',
          teamId: id,
          tmbId: id,
          apps: [{ appId: id, toolName: 'legacy_tool' }]
        }
      ])[0]?.apps[0]
    ).toEqual({
      appId: id,
      toolName: 'legacy_tool',
      description: ''
    });

    expect(
      McpCreateBodySchema.safeParse({
        name: 'Strict MCP',
        apps: [{ appId: id, toolName: 't'.repeat(101), description: 'ok' }]
      }).success
    ).toBe(false);
    expect(
      McpCreateBodySchema.safeParse({
        name: 'Strict MCP',
        apps: [{ appId: id, toolName: 'ok', description: '' }]
      }).success
    ).toBe(false);
    expect(
      McpUpdateBodySchema.safeParse({
        id,
        apps: [
          { appId: id, appName: 'a'.repeat(201), toolName: 'ok', description: 'd'.repeat(2001) }
        ]
      }).success
    ).toBe(false);
  });
});
