import { describe, expect, it } from 'vitest';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { ChatHistoryItemResType, ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import {
  SANDBOX_READ_FILE_TOOL_NAME,
  SANDBOX_SHELL_TOOL_NAME
} from '@fastgpt/global/core/ai/sandbox/tools';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  addStatisticalDataToHistoryItem,
  getChatItemErrorText,
  getCitedQuotesFromResponses,
  getPublicChatItemErrorText,
  sanitizeOutLinkChatHistoryItem
} from '@/global/core/chat/utils';
import { filterNodeResponseTreeData } from '@fastgpt/global/core/chat/utils';

describe('addStatisticalDataToHistoryItem', () => {
  it.each([
    { isToolCall: false, errorCaptured: false, visible: true },
    { isToolCall: true, errorCaptured: false, visible: false },
    { isToolCall: false, errorCaptured: true, visible: false }
  ])(
    'shows direct MCP errors only when uncaught: $isToolCall/$errorCaptured',
    ({ isToolCall, errorCaptured, visible }) => {
      const responseData: ChatHistoryItemResType[] = [
        {
          id: 'mcp-response',
          nodeId: 'mcp-node',
          moduleName: 'MCP tool',
          moduleType: FlowNodeTypeEnum.tool,
          isToolCall,
          errorCaptured,
          errorText: 'MCP requests through an HTTP proxy are not supported by SSRF protection'
        }
      ];
      const expected = visible
        ? { moduleName: 'MCP tool', errorText: responseData[0].errorText }
        : undefined;
      expect(getChatItemErrorText(responseData)).toEqual(expected);
      expect(
        getChatItemErrorText(filterNodeResponseTreeData({ nodeResponses: responseData }))
      ).toEqual(expected);
      const historyItem: ChatItemMiniType = {
        obj: ChatRoleEnum.AI,
        value: [],
        responseData
      };
      expect(addStatisticalDataToHistoryItem(historyItem).errorText).toEqual(expected);
    }
  );

  it.each([
    ['workflow_cli_query', true],
    ['workflow_cli_stage', true],
    ['workflow_cli_commit', true],
    ['workflow_builder_present_preview', false],
    ['workflow_builder_cancel', false]
  ])('marks Workflow Builder tool %s sandbox usage as %s', (functionName, expected) => {
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          tools: [
            {
              id: `call-${functionName}`,
              toolName: functionName,
              toolAvatar: '',
              functionName,
              params: '{}'
            }
          ]
        }
      ]
    };

    expect(addStatisticalDataToHistoryItem(historyItem).useAgentSandbox === true).toBe(expected);
  });

  it('marks sandbox usage from streaming tool call cards before responseData is loaded', () => {
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          tools: [
            {
              id: 'call-sandbox',
              toolName: 'Sandbox',
              toolAvatar: '',
              functionName: SANDBOX_SHELL_TOOL_NAME,
              params: '{"cmd":"pwd"}'
            }
          ]
        }
      ]
    };

    expect(addStatisticalDataToHistoryItem(historyItem).useAgentSandbox).toBe(true);
  });

  const sandboxTool = (functionName: string) => ({
    id: functionName,
    toolName: 'Sandbox',
    toolAvatar: '',
    functionName,
    params: '{}'
  });

  it.each<{
    name: string;
    value?: ChatItemMiniType['value'];
    responseData?: ChatHistoryItemResType[];
    expected: boolean;
  }>([
    {
      name: 'displayOnly sandbox tools in chat value',
      value: [
        { displayOnly: true, tool: sandboxTool(SANDBOX_SHELL_TOOL_NAME) },
        { displayOnly: true, tools: [sandboxTool(SANDBOX_READ_FILE_TOOL_NAME)] }
      ],
      expected: false
    },
    {
      name: 'responseData-only sandbox toolId never infers useAgentSandbox',
      responseData: [
        {
          id: 'agent-response',
          nodeId: 'agent-node',
          moduleName: 'Agent',
          moduleType: FlowNodeTypeEnum.agent,
          childrenResponses: [
            {
              id: 'sandbox-response',
              nodeId: 'sandbox-node',
              moduleName: 'Read file',
              moduleType: FlowNodeTypeEnum.tool,
              toolId: SANDBOX_READ_FILE_TOOL_NAME
            }
          ]
        }
      ],
      expected: false
    },
    {
      name: 'non-sandbox and prototype-property functionName in chat value',
      value: [{ tools: [sandboxTool('http-tool'), sandboxTool('toString')] }],
      expected: false
    }
  ])('resolves useAgentSandbox=$expected for $name', ({ value, responseData, expected }) => {
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: value ?? [{ text: { content: 'done' } }],
      ...(responseData ? { responseData } : {})
    };
    const result = addStatisticalDataToHistoryItem(historyItem);
    expect(result.useAgentSandbox === true).toBe(expected);
  });

  it('includes dataset quote tags from childrenResponses', () => {
    const quoteId = '507f1f77bcf86cd799439011';
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: `done [${quoteId}](QUOTE)`
          }
        }
      ],
      responseData: [
        {
          id: 'agent-response',
          nodeId: 'agent-node',
          moduleName: 'Agent',
          moduleType: FlowNodeTypeEnum.agent,
          childrenResponses: [
            {
              id: 'dataset-response',
              nodeId: 'dataset-node',
              moduleName: 'Dataset Search',
              moduleType: FlowNodeTypeEnum.datasetSearchNode,
              quoteList: [
                {
                  id: quoteId,
                  chunkIndex: 0,
                  datasetId: 'dataset-1',
                  collectionId: 'collection-1',
                  sourceName: 'doc.pdf',
                  score: [{ type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }]
                }
              ]
            }
          ]
        }
      ]
    };

    expect(addStatisticalDataToHistoryItem(historyItem).totalQuoteList).toHaveLength(1);
  });

  it('deduplicates dataset quote tags by cited quote id', () => {
    const quoteId = '507f1f77bcf86cd799439011';
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: `done [${quoteId}](QUOTE)`
          }
        }
      ],
      responseData: [
        {
          id: 'dataset-response-1',
          nodeId: 'dataset-node-1',
          moduleName: 'Dataset Search 1',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            {
              id: quoteId,
              chunkIndex: 0,
              datasetId: 'dataset-1',
              collectionId: 'collection-1',
              sourceName: 'doc.pdf',
              score: [{ type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }]
            }
          ]
        },
        {
          id: 'dataset-response-2',
          nodeId: 'dataset-node-2',
          moduleName: 'Dataset Search 2',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            {
              id: quoteId,
              chunkIndex: 0,
              datasetId: 'dataset-1',
              collectionId: 'collection-1',
              sourceName: 'doc.pdf',
              score: [{ type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }]
            }
          ]
        }
      ]
    };

    expect(
      addStatisticalDataToHistoryItem(historyItem).totalQuoteList?.map((quote) => quote.id)
    ).toEqual([quoteId]);
  });

  it('keeps only response-text cited quotes from a datasetSearchNode and matches hex case-insensitively', () => {
    const citedId = '507f1f77bcf86cd799439011';
    const uncitedId = '507f1f77bcf86cd799439012';
    const retrievedOnlyId = '507f1f77bcf86cd799439013';
    const nonSearchId = '507f1f77bcf86cd799439014';
    const collectionId = '507f1f77bcf86cd799439099';
    const responseData: ChatHistoryItemResType[] = [
      {
        id: 'dataset-response-1',
        nodeId: 'dataset-node-1',
        moduleName: 'Dataset Search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [
          {
            id: citedId,
            chunkIndex: 0,
            datasetId: '507f1f77bcf86cd799439088',
            collectionId,
            sourceName: 'doc.pdf',
            score: [{ type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }]
          },
          {
            id: uncitedId,
            chunkIndex: 1,
            datasetId: '507f1f77bcf86cd799439088',
            collectionId,
            sourceName: 'doc.pdf',
            score: [{ type: SearchScoreTypeEnum.embedding, value: 0.85, index: 1 }]
          }
        ],
        retrievalResults: [
          {
            id: retrievedOnlyId,
            chunkIndex: 2,
            datasetId: '507f1f77bcf86cd799439088',
            collectionId,
            sourceName: 'doc.pdf',
            score: [{ type: SearchScoreTypeEnum.embedding, value: 0.8, index: 2 }]
          }
        ]
      },
      {
        id: 'tool-response-1',
        nodeId: 'tool-node-1',
        moduleName: 'Tool',
        moduleType: FlowNodeTypeEnum.tool,
        quoteList: [
          {
            id: nonSearchId,
            chunkIndex: 3,
            datasetId: '507f1f77bcf86cd799439088',
            collectionId,
            sourceName: 'doc.pdf',
            score: [{ type: SearchScoreTypeEnum.embedding, value: 0.7, index: 3 }]
          }
        ]
      }
    ];
    const value = [
      {
        text: {
          content: `answer with uppercase cite [${citedId.toUpperCase()}](CITE) [${retrievedOnlyId}](CITE) [${nonSearchId}](QUOTE)`
        }
      }
    ];

    const citedQuotes = getCitedQuotesFromResponses({ value, responseData });
    expect(
      citedQuotes.map((quote) => ({ id: quote.id, collectionId: quote.collectionId }))
    ).toEqual([{ id: citedId, collectionId }]);

    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value,
      responseData
    };
    expect(
      addStatisticalDataToHistoryItem(historyItem).totalQuoteList?.map((quote) => quote.id)
    ).toEqual([citedId]);
  });

  it('uses node error as chat bubble error text when errorText is absent', () => {
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: 'done'
          }
        }
      ],
      responseData: [
        {
          id: 'http-response',
          nodeId: 'http-node',
          moduleName: 'HTTP 请求',
          moduleType: FlowNodeTypeEnum.httpRequest468,
          error: 'connect ECONNREFUSED 127.0.0.1:3000'
        }
      ]
    };

    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toEqual({
      moduleName: 'HTTP 请求',
      errorText: 'connect ECONNREFUSED 127.0.0.1:3000'
    });
  });

  it('uses the last node error as chat bubble error text when multiple nodes fail', () => {
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: 'done'
          }
        }
      ],
      responseData: [
        {
          id: 'http-response',
          nodeId: 'http-node',
          moduleName: 'HTTP 请求',
          moduleType: FlowNodeTypeEnum.httpRequest468,
          errorText: 'upstream timeout'
        },
        {
          id: 'agent-response',
          nodeId: 'agent-node',
          moduleName: 'Agent',
          moduleType: FlowNodeTypeEnum.agent,
          errorText: 'agent stopped'
        }
      ]
    };

    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toEqual({
      moduleName: 'Agent',
      errorText: 'agent stopped'
    });
  });

  it('ignores captured node errors when building chat bubble error text', () => {
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: 'done'
          }
        }
      ],
      responseData: [
        {
          id: 'http-response',
          nodeId: 'http-node',
          moduleName: 'HTTP 请求',
          moduleType: FlowNodeTypeEnum.httpRequest468,
          errorText: 'upstream timeout',
          errorCaptured: true
        },
        {
          id: 'answer-response',
          nodeId: 'answer-node',
          moduleName: '指定回复',
          moduleType: FlowNodeTypeEnum.answerNode,
          textOutput: 'fallback answer'
        }
      ]
    };

    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toBeUndefined();
  });

  it('uses later uncaptured errors after captured node errors', () => {
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: 'done'
          }
        }
      ],
      responseData: [
        {
          id: 'http-response',
          nodeId: 'http-node',
          moduleName: 'HTTP 请求',
          moduleType: FlowNodeTypeEnum.httpRequest468,
          errorText: 'captured timeout',
          errorCaptured: true
        },
        {
          id: 'agent-response',
          nodeId: 'agent-node',
          moduleName: 'Agent',
          moduleType: FlowNodeTypeEnum.agent,
          errorText: 'agent stopped'
        }
      ]
    };

    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toEqual({
      moduleName: 'Agent',
      errorText: 'agent stopped'
    });
  });

  it('ignores a failed tool child when later tool calls complete', () => {
    const responseData: ChatHistoryItemResType[] = [
      {
        id: 'agent-response',
        nodeId: 'agent-node',
        moduleName: 'Agent',
        moduleType: FlowNodeTypeEnum.agent
      },
      {
        id: 'tool-response-1',
        parentId: 'agent-response',
        nodeId: 'tool-node-1',
        moduleName: 'Tool 1',
        moduleType: FlowNodeTypeEnum.tool,
        toolRes: 'done'
      },
      {
        id: 'tool-response-2',
        parentId: 'agent-response',
        nodeId: 'tool-node-2',
        moduleName: 'Tool 2',
        moduleType: FlowNodeTypeEnum.tool,
        error: 'tool failed'
      },
      {
        id: 'tool-response-3',
        parentId: 'agent-response',
        nodeId: 'tool-node-3',
        moduleName: 'Tool 3',
        moduleType: FlowNodeTypeEnum.tool,
        toolRes: 'done'
      },
      {
        id: 'tool-response-4',
        parentId: 'agent-response',
        nodeId: 'tool-node-4',
        moduleName: 'Tool 4',
        moduleType: FlowNodeTypeEnum.tool,
        toolRes: 'done'
      }
    ];
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'done' } }],
      responseData
    };

    expect(getChatItemErrorText(responseData)).toBeUndefined();
    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toBeUndefined();
  });

  it('ignores tool errors nested inside an agent response', () => {
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'done' } }],
      responseData: [
        {
          id: 'agent-response',
          nodeId: 'agent-node',
          moduleName: 'Agent',
          moduleType: FlowNodeTypeEnum.agent,
          childrenResponses: [
            {
              id: 'tool-response',
              nodeId: 'tool-node',
              moduleName: 'Tool',
              moduleType: FlowNodeTypeEnum.tool,
              errorText: 'tool failed'
            }
          ]
        }
      ]
    };

    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toBeUndefined();
  });

  it('ignores flat tool execution errors without parentId (e.g. sandbox tools)', () => {
    const responseData: ChatHistoryItemResType[] = [
      {
        id: 'sandbox-tool-response',
        nodeId: 'sandbox-tool-node',
        moduleName: '虚拟机/列出目录',
        moduleType: FlowNodeTypeEnum.tool,
        toolInput: { path: '/user_files' },
        toolRes: 'Tool error: file not found. lstat /user_files: no such file or directory',
        errorText: 'Tool error: file not found. lstat /user_files: no such file or directory'
      }
    ];
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: '该文件夹不存在。' } }],
      responseData
    };

    expect(getChatItemErrorText(responseData)).toBeUndefined();
    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toBeUndefined();
  });

  it('ignores subApp tool execution errors without parentId carrying toolRes', () => {
    const responseData: ChatHistoryItemResType[] = [
      {
        id: 'subapp-tool-response',
        nodeId: 'subapp-tool-node',
        moduleName: '子应用工具',
        moduleType: FlowNodeTypeEnum.appModule,
        toolInput: { query: 'test' },
        toolRes: 'Tool error: failed to execute sub-app',
        errorText: 'Tool error: failed to execute sub-app'
      }
    ];
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: '执行失败，已尝试备选方案。' } }],
      responseData
    };

    expect(getChatItemErrorText(responseData)).toBeUndefined();
    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toBeUndefined();
  });

  it('preserves root node errors when flat tool responses are present', () => {
    const responseData: ChatHistoryItemResType[] = [
      {
        id: 'tool-response',
        nodeId: 'tool-node',
        moduleName: '虚拟机/列出目录',
        moduleType: FlowNodeTypeEnum.tool,
        toolRes: 'Tool error: file not found',
        errorText: 'Tool error: file not found'
      },
      {
        id: 'main-agent-response',
        nodeId: 'main-agent-node',
        moduleName: '主模型',
        moduleType: FlowNodeTypeEnum.agent,
        errorText: 'Quota exhausted'
      }
    ];
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: '' } }],
      responseData
    };

    expect(getChatItemErrorText(responseData)).toEqual({
      moduleName: '主模型',
      errorText: 'Quota exhausted'
    });
    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toEqual({
      moduleName: '主模型',
      errorText: 'Quota exhausted'
    });
  });

  it('preserves root toolCall node errors when flat tool responses are present', () => {
    const responseData: ChatHistoryItemResType[] = [
      {
        id: 'tool-response',
        nodeId: 'tool-node',
        moduleName: '虚拟机/列出目录',
        moduleType: FlowNodeTypeEnum.tool,
        toolRes: 'Tool error: file not found',
        errorText: 'Tool error: file not found'
      },
      {
        id: 'main-toolcall-response',
        nodeId: 'main-toolcall-node',
        moduleName: '工具调用',
        moduleType: FlowNodeTypeEnum.toolCall,
        errorText: 'Sandbox capacity exceeded'
      }
    ];
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: '' } }],
      responseData
    };

    expect(getChatItemErrorText(responseData)).toEqual({
      moduleName: '工具调用',
      errorText: 'Sandbox capacity exceeded'
    });
    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toEqual({
      moduleName: '工具调用',
      errorText: 'Sandbox capacity exceeded'
    });
  });

  it('does not use HTTP result error as chat bubble error text when node error is absent', () => {
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: 'done'
          }
        }
      ],
      responseData: [
        {
          id: 'http-response',
          nodeId: 'http-node',
          moduleName: 'HTTP 请求',
          moduleType: FlowNodeTypeEnum.httpRequest468,
          httpResult: {
            error: {
              message: 'Request failed with status code 500',
              status: 500,
              data: {
                message: 'upstream failed'
              }
            }
          }
        }
      ]
    };

    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toBeUndefined();
  });

  it('includes dataset quote tags that use QUOTE markdown links', () => {
    const quoteId = '507f1f77bcf86cd799439011';
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: `done [${quoteId}](QUOTE)`
          }
        }
      ],
      responseData: [
        {
          id: 'dataset-response',
          nodeId: 'dataset-node',
          moduleName: 'Dataset Search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            {
              id: quoteId,
              chunkIndex: 0,
              datasetId: 'dataset-1',
              collectionId: 'collection-1',
              sourceName: 'doc.pdf',
              score: [{ type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }]
            }
          ]
        }
      ]
    };

    expect(addStatisticalDataToHistoryItem(historyItem).totalQuoteList).toHaveLength(1);
  });

  it('preserves unhandled orphan child node error when parent container crashed', () => {
    const responseData: ChatHistoryItemResType[] = [
      {
        id: 'orphan-code-node',
        nodeId: 'orphan-code-node',
        moduleName: '代码运行',
        moduleType: FlowNodeTypeEnum.code,
        parentId: 'crashed-container',
        errorText: 'Process killed: out of memory'
      }
    ];
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: '' } }],
      responseData
    };

    expect(getChatItemErrorText(responseData)).toEqual({
      moduleName: '代码运行',
      errorText: 'Process killed: out of memory'
    });
    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toEqual({
      moduleName: '代码运行',
      errorText: 'Process killed: out of memory'
    });
  });

  it('preserves standalone canvas pluginModule error', () => {
    const responseData: ChatHistoryItemResType[] = [
      {
        id: 'canvas-plugin-node',
        nodeId: 'canvas-plugin-node',
        moduleName: '插件模块',
        moduleType: FlowNodeTypeEnum.pluginModule,
        toolInput: { query: 'test' },
        errorText: 'Plugin failed'
      }
    ];
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: '' } }],
      responseData
    };

    expect(getChatItemErrorText(responseData)).toEqual({
      moduleName: '插件模块',
      errorText: 'Plugin failed'
    });
    expect(addStatisticalDataToHistoryItem(historyItem).errorText).toEqual({
      moduleName: '插件模块',
      errorText: 'Plugin failed'
    });
  });

  it('preserves pre-pause quotes/links and extracts errorText on interactive resume', () => {
    const preId = '68ad85a7463006c963799a01';
    const newId = '68ad85a7463006c963799a02';
    const makeQuote = (id: string) => ({
      id,
      collectionId: 'col-1',
      datasetId: 'ds-1',
      sourceName: `${id}.md`,
      chunkIndex: 0,
      q: 'q',
      a: 'a',
      score: [{ type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }]
    });
    const preQuote = makeQuote(preId);
    const newQuote = makeQuote(newId);

    const resumed = addStatisticalDataToHistoryItem<ChatItemMiniType>({
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: `[${preId}](CITE) [${newId}](CITE)` } }],
      totalQuoteList: [preQuote],
      toolCiteLinks: [{ name: 'Pre', url: 'https://example.com/pre' }],
      responseData: [
        {
          id: 'ds-2',
          nodeId: 'ds-node',
          moduleName: '知识库搜索',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [newQuote]
        },
        {
          id: 'agent-2',
          nodeId: 'agent-node',
          moduleName: 'Agent',
          moduleType: FlowNodeTypeEnum.agent,
          errorText: 'Sandbox error: runtime failed'
        }
      ]
    });
    expect(resumed.totalQuoteList).toEqual([preQuote, newQuote]);
    expect(resumed.toolCiteLinks).toEqual([{ name: 'Pre', url: 'https://example.com/pre' }]);
    expect(resumed.errorText).toEqual({
      moduleName: 'Agent',
      errorText: 'Sandbox error: runtime failed'
    });
    expect(addStatisticalDataToHistoryItem(resumed)).toEqual(resumed);

    // 仅含失败续跑节点时保留暂停前引用；空 responseData 时保留预提取 errorText。
    const failedOnly = addStatisticalDataToHistoryItem<ChatItemMiniType>({
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: `[${preId}](CITE)` } }],
      totalQuoteList: [preQuote],
      responseData: [
        {
          id: 'agent-3',
          nodeId: 'agent-node',
          moduleName: 'Agent',
          moduleType: FlowNodeTypeEnum.agent,
          errorText: 'Sandbox error: runtime failed'
        }
      ]
    });
    expect(failedOnly.totalQuoteList).toEqual([preQuote]);
    expect(failedOnly.errorText?.errorText).toBe('Sandbox error: runtime failed');

    expect(
      addStatisticalDataToHistoryItem({
        obj: ChatRoleEnum.AI,
        value: [],
        errorText: { moduleName: 'Agent', errorText: 'Sandbox error: runtime failed' },
        responseData: []
      }).errorText?.errorText
    ).toBe('Sandbox error: runtime failed');
  });

  it('sanitizes public/nested share errors and hides internal nodes', () => {
    expect(
      getPublicChatItemErrorText([
        {
          id: 'run-app-err',
          nodeId: 'run-app-node',
          moduleName: '子应用',
          moduleType: FlowNodeTypeEnum.runApp,
          errorText: '500 Internal Server Error\n{"secret":"nested-body"}'
        }
      ])
    ).toEqual({ moduleName: '子应用', errorText: 'common:core.chat.error.Chat error' });

    expect(
      getPublicChatItemErrorText([
        {
          id: 'http-err',
          nodeId: 'http-node',
          moduleName: 'HTTP 请求',
          moduleType: FlowNodeTypeEnum.httpRequest468,
          errorText: '500 Internal Server Error\n{"secret":"internal-body"}'
        }
      ])
    ).toBeUndefined();

    // 已捕获的父循环下属子 Agent 报错不因裁剪父节点而被误判为孤儿错误。
    expect(
      getPublicChatItemErrorText([
        {
          id: 'loop-1',
          nodeId: 'loop-node',
          moduleName: '循环',
          moduleType: FlowNodeTypeEnum.loopRun,
          errorText: 'Agent failed',
          errorCaptured: true
        },
        {
          id: 'iter-1',
          parentId: 'loop-1',
          nodeId: 'loop-node',
          moduleName: '循环',
          moduleType: FlowNodeTypeEnum.loopRun
        },
        {
          id: 'agent-1',
          parentId: 'iter-1',
          nodeId: 'agent-node',
          moduleName: 'Agent',
          moduleType: FlowNodeTypeEnum.agent,
          errorText: 'Agent failed'
        }
      ])
    ).toBeUndefined();

    const item: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [],
      errorText: { moduleName: 'Agent', errorText: 'raw diagnostic' },
      responseData: []
    };
    const sanitized = sanitizeOutLinkChatHistoryItem(item, false);
    expect(sanitized.errorText).toEqual({
      moduleName: 'Agent',
      errorText: 'common:core.chat.error.Chat error'
    });
    expect(item.errorText?.errorText).toBe('raw diagnostic');
  });

  it('extracts non-ObjectId external dataset citations (UUIDs) into totalQuoteList', () => {
    const extChunkId = '01a27cd5-c157-751c-b919-3023ce6c2825';
    const historyItem: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: `阀门腐蚀对应的图号是 EF-05[${extChunkId}](CITE)。`
          }
        }
      ],
      responseData: [
        {
          id: 'ds-node-1',
          nodeId: 'ds_m',
          moduleName: '知识库搜索',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            {
              id: extChunkId,
              datasetId: '6b220aca5b4c43c90e8fcb66',
              collectionId: 'external:6b220aca5b4c43c90e8fcb66:doc.md',
              sourceName: 'doc.md',
              q: '图 EF-05 阀门腐蚀',
              a: '',
              chunkIndex: 0,
              score: [{ type: SearchScoreTypeEnum.embedding, value: 0.86, index: 0 }],
              isExternalDataset: true
            }
          ]
        }
      ]
    };

    const result = addStatisticalDataToHistoryItem(historyItem);
    expect(result.totalQuoteList).toHaveLength(1);
    expect(result.totalQuoteList?.[0]).toEqual(
      expect.objectContaining({
        id: extChunkId,
        q: '图 EF-05 阀门腐蚀',
        isExternalDataset: true
      })
    );
  });
});
