import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { createWorkflowAgentToolProvider as createWorkflowAgentToolProviderWithoutContext } from '@fastgpt/service/core/workflow/dispatch/ai/agent/toolProvider';
import {
  getWorkflowFileContext,
  getWorkflowContext
} from '@fastgpt/service/core/workflow/dispatch/context';
import {
  createTestWorkflowFileContext,
  runWithTestWorkflowContext as runWithContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { describe, expect, it, vi } from 'vitest';

const { dispatchWorkflowReadFilesMock, dispatchAgentDatasetSearchMock, getLLMModelDataMock } =
  vi.hoisted(() => ({
    dispatchWorkflowReadFilesMock: vi.fn(),
    dispatchAgentDatasetSearchMock: vi.fn(),
    getLLMModelDataMock: vi.fn(({ modelId, model }) => ({
      modelId: modelId ?? '68ad85a7463006c963799a42',
      model: model ?? 'gpt-4',
      name: model ?? 'gpt-4',
      config: { maxContext: 128000, maxResponse: 8192, quoteMaxToken: 30000 }
    }))
  }));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()),
  getSystemModelHandle: async () => ({
    ...(await (
      await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()
    ).getSystemModelHandle()),
    getModelData: getLLMModelDataMock,
    getLLMModelData: getLLMModelDataMock
  }),
  getTeamModelHandle: async () => ({
    ...(await (
      await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()
    ).getSystemModelHandle()),
    getModelData: getLLMModelDataMock,
    getLLMModelData: getLLMModelDataMock
  })
}));

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/readFiles', () => ({
  dispatchWorkflowReadFiles: dispatchWorkflowReadFilesMock
}));

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/dataset', () => ({
  dispatchAgentDatasetSearch: dispatchAgentDatasetSearchMock
}));

const createWorkflowAgentToolProvider: typeof createWorkflowAgentToolProviderWithoutContext = (
  props
) => {
  if (getWorkflowFileContext()) return createWorkflowAgentToolProviderWithoutContext(props);

  return runWithContext(
    {
      checkIsStopping: () => false,
      mcpClientMemory: {},
      fileContext: {
        limits: { maxFileAmount: 20, maxBytesPerFile: 1024 }
      } as any
    },
    () => createWorkflowAgentToolProviderWithoutContext(props)
  );
};

const createContext = (overrides: Record<string, any> = {}) =>
  ({
    completionTools: [
      {
        type: 'function',
        function: {
          name: 'search',
          description: 'Search',
          parameters: {
            type: 'object',
            properties: {}
          }
        }
      }
    ],
    getSubApp: (id: string) =>
      id === 'search'
        ? {
            type: 'workflow',
            id: 'search',
            name: 'Search',
            avatar: 'tool-avatar'
          }
        : undefined,
    getSubAppInfo: (id: string) => ({
      name: id,
      avatar: ''
    }),
    params: {
      model: 'gpt-4'
    },
    modelData: {
      modelId: '68ad85a7463006c963799a42',
      model: 'gpt-4',
      name: 'gpt-4',
      config: { maxContext: 128000, maxResponse: 8192, quoteMaxToken: 30000 }
    },
    currentFiles: [],
    runningUserInfo: {
      teamId: 'team_1',
      tmbId: 'tmb_1'
    },
    chatConfig: {},
    externalProvider: {},
    ...overrides
  }) as any;

describe('createWorkflowAgentToolProvider', () => {
  it.each(['executeTool', 'executeInteractiveTool'] as const)(
    '%s binds the creating memory scope when sibling tools execute from their parent context',
    async (method) => {
      await runWithContext(
        {
          checkIsStopping: () => false,
          mcpClientMemory: {},
          fileContext: await createTestWorkflowFileContext()
        },
        async (parent) => {
          const children = ['a', 'b'].map((id) =>
            parent.getChildContext({
              memoryContext: parent.memoryContext.fork(`node:${id}`)
            })
          );
          const providers = children.map((child, index) =>
            runWithContext(child, () =>
              createWorkflowAgentToolProvider({
                context: createContext(),
                executeToolFactory: () => async () => {
                  await Promise.resolve();
                  expect(getWorkflowContext().memoryContext).toBe(child.memoryContext);
                  child.memoryContext.merge({ [`tool${index}`]: { result: 'ok' } });
                  return {
                    response: 'ok',
                    usages: [],
                    assistantMessages: [],
                    interactive: undefined,
                    stop: false,
                    nodeSummary: undefined,
                    nodeResponse: undefined
                  };
                }
              })
            )
          );
          await Promise.all(
            providers.map((provider) => {
              const params = {
                call: {
                  id: 'call',
                  type: 'function' as const,
                  function: { name: 'search', arguments: '{}' }
                },
                messages: [],
                toolCallId: 'call',
                childrenResponse: {
                  type: 'userSelect' as const,
                  params: { description: '', userSelectOptions: [] },
                  entryNodeIds: ['select'],
                  memoryEdges: [],
                  nodeOutputs: []
                }
              };
              return method === 'executeTool'
                ? provider.executeTool(params)
                : provider.executeInteractiveTool?.(params);
            })
          );
          expect(children.map((child) => child.memoryContext.getDelta())).toEqual([
            { tool0: { result: 'ok' } },
            { tool1: { result: 'ok' } }
          ]);
          expect(getWorkflowContext()).toBe(parent);
          expect(parent.memoryContext.toRecord()).toEqual({});
        }
      );
    }
  );

  it('uses the current Workflow FileContext maxFileAmount limit', () => {
    const provider = runWithContext(
      {
        checkIsStopping: () => false,
        mcpClientMemory: {},
        fileContext: {
          limits: {
            maxFileAmount: 4,
            maxBytesPerFile: 1024
          }
        } as any
      },
      () =>
        createWorkflowAgentToolProvider({
          context: createContext({
            chatConfig: {
              fileSelectConfig: {
                maxFiles: 9
              }
            }
          })
        })
    );

    expect(provider.readFileMaxFileAmount).toBe(4);
  });

  it('exposes Workflow Agent runtime tools and tool info through the core provider protocol', () => {
    const provider = createWorkflowAgentToolProvider({
      context: createContext()
    });

    expect(provider.buildRuntimeTools()).toEqual([
      expect.objectContaining({
        function: expect.objectContaining({
          name: 'search'
        })
      })
    ]);
    expect(provider.getToolInfo('search')).toEqual({
      type: 'user',
      name: 'Search',
      avatar: 'tool-avatar',
      rawData: expect.objectContaining({
        id: 'search'
      })
    });
    expect(provider.getToolInfo('missing')).toBeUndefined();
  });

  it('executes workflow tools through the injected executor factory', async () => {
    const executeToolMock = vi.fn().mockResolvedValue({
      response: 'tool result',
      usages: [{ moduleName: 'tool', totalPoints: 1 }],
      stop: true
    });
    const executeToolFactory = vi.fn(() => executeToolMock);
    const provider = createWorkflowAgentToolProvider({
      context: createContext(),
      executeToolFactory: executeToolFactory as any
    });

    await expect(
      provider.executeTool({
        call: {
          id: 'call_search',
          type: 'function',
          function: {
            name: 'search',
            arguments: '{"q":"FastGPT"}'
          }
        } as any,
        messages: []
      })
    ).resolves.toEqual({
      response: 'tool result',
      usages: [{ moduleName: 'tool', totalPoints: 1 }],
      stop: true
    });
    expect(executeToolFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        completionTools: [
          expect.objectContaining({
            function: expect.objectContaining({
              name: 'search'
            })
          })
        ]
      })
    );
    expect(executeToolMock).toHaveBeenCalledWith({
      callId: 'call_search',
      toolId: 'search',
      args: '{"q":"FastGPT"}'
    });
  });

  it('resumes an interactive workflow tool with the original call data', async () => {
    const nextInteractive = {
      type: 'userInput',
      entryNodeIds: ['input_2']
    };
    const executeToolMock = vi.fn().mockResolvedValue({
      response: 'waiting again',
      interactive: nextInteractive
    });
    const provider = createWorkflowAgentToolProvider({
      context: createContext(),
      executeToolFactory: vi.fn(() => executeToolMock) as any
    });
    const previousInteractive = {
      type: 'userSelect',
      entryNodeIds: ['select_1']
    };

    await expect(
      provider.executeInteractiveTool?.({
        call: {
          id: 'call_search',
          type: 'function',
          function: {
            name: 'search',
            arguments: '{"q":"FastGPT"}'
          }
        } as any,
        messages: [{ role: 'user', content: 'search FastGPT' }],
        childrenResponse: previousInteractive as any,
        toolCallId: 'call_search'
      })
    ).resolves.toEqual({
      response: 'waiting again',
      interactive: {
        type: 'toolChildrenInteractive',
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: [],
        params: { childrenResponse: nextInteractive, toolCallId: 'call_search' }
      }
    });
    expect(executeToolMock).toHaveBeenCalledWith({
      callId: 'call_search',
      toolId: 'search',
      args: '{"q":"FastGPT"}',
      lastInteractive: previousInteractive
    });
  });

  it('creates read file executor for direct model URLs', async () => {
    const response = JSON.stringify([
      {
        name: 'result.pdf',
        content: 'file content'
      }
    ]);
    dispatchWorkflowReadFilesMock.mockResolvedValue({
      response,
      usages: [],
      nodeResponse: {
        moduleName: 'File parse'
      }
    });
    const provider = createWorkflowAgentToolProvider({
      context: createContext({
        usageId: 'usage_1',
        requestOrigin: 'https://fastgpt.example.com',
        params: {
          model: 'gpt-4',
          aiChatVision: true,
          aiChatAudio: true,
          aiChatVideo: false
        },
        modelData: {
          modelId: '68ad85a7463006c963799a42',
          model: 'gpt-4',
          name: 'gpt-4',
          config: {
            maxContext: 128000,
            maxResponse: 8192,
            quoteMaxToken: 30000,
            vision: true,
            audio: true,
            video: true
          }
        }
      })
    });

    expect(provider.readFileExecutor).toBeDefined();

    const attachedMediaUrls = new Map([
      ['https://files.example.com/photo.png', ChatFileTypeEnum.image],
      ['https://files.example.com/voice.mp3', ChatFileTypeEnum.audio]
    ] as const);

    const result = await provider.readFileExecutor!({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: 'https://files.example.com/photo.png' } },
            {
              type: 'file_url',
              name: 'voice.mp3',
              url: 'https://files.example.com/voice.mp3',
              fileType: ChatFileTypeEnum.audio
            },
            {
              type: 'file_url',
              name: 'clip.mp4',
              url: 'https://files.example.com/clip.mp4',
              fileType: ChatFileTypeEnum.video
            },
            {
              type: 'file_url',
              name: 'doc.pdf',
              url: 'https://files.example.com/doc.pdf',
              fileType: ChatFileTypeEnum.document
            }
          ]
        }
      ],
      attachedMediaUrls,
      call: {
        id: 'call_read',
        type: 'function',
        function: {
          name: 'read_files',
          arguments:
            '{"urls":["https://fastgpt.example.com/api/system/file/d/a","https://generated.example.com/result.pdf"]}'
        }
      } as any
    });

    expect(dispatchWorkflowReadFilesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        files: [
          { url: 'https://fastgpt.example.com/api/system/file/d/a' },
          { url: 'https://generated.example.com/result.pdf' }
        ],
        teamId: 'team_1',
        tmbId: 'tmb_1',
        usageId: 'usage_1',
        attachedMediaUrls
      })
    );
    expect(result.metadata).toEqual(
      expect.objectContaining({
        id: 'call_read',
        nodeId: 'call_read',
        moduleName: 'File parse'
      })
    );
    expect(result.response).toBe(response);
  });

  it('creates dataset search executor and current input files from workflow agent context', async () => {
    const onToolResult = vi.fn();
    dispatchAgentDatasetSearchMock.mockResolvedValue({
      nodeSummary: { llmInputTokens: 12, llmOutputTokens: 4 },
      response: 'dataset content',
      usages: [{ moduleName: 'Dataset search', totalPoints: 2 }],
      nodeResponse: {
        moduleName: 'Dataset search'
      }
    });
    const provider = createWorkflowAgentToolProvider({
      onToolResult,
      context: createContext({
        requestOrigin: 'https://fastgpt.example.com',
        currentFiles: [
          {
            url: 'https://fastgpt.example.com/api/file/image.png'
          }
        ],
        params: {
          model: 'gpt-4',
          agent_datasetParams: {
            datasets: [{ datasetId: 'dataset_1' }]
          }
        },
        externalProvider: {
          openaiAccount: {
            key: 'user-key'
          }
        }
      })
    });

    expect(provider.currentInputFiles).toEqual(['https://fastgpt.example.com/api/file/image.png']);
    expect(provider.datasetSearchExecutor).toBeDefined();

    const result = await provider.datasetSearchExecutor!({
      messages: [],
      call: {
        id: 'call_dataset',
        type: 'function',
        function: {
          name: 'dataset_search',
          arguments: '{"query":["FastGPT"]}'
        }
      } as any
    });

    expect(dispatchAgentDatasetSearchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        args: '{"query":["FastGPT"]}',
        datasetParams: {
          datasets: [{ datasetId: 'dataset_1' }]
        },
        llmModel: expect.objectContaining({
          modelId: '68ad85a7463006c963799a42',
          model: 'gpt-4'
        }),
        userKey: {
          key: 'user-key'
        }
      })
    );
    expect(onToolResult).toHaveBeenCalledWith({
      response: 'dataset content',
      nodeSummary: { llmInputTokens: 12, llmOutputTokens: 4 }
    });
    expect(result.metadata).toEqual(
      expect.objectContaining({
        id: 'call_dataset',
        nodeId: 'call_dataset',
        moduleType: FlowNodeTypeEnum.tool,
        moduleName: 'Dataset search',
        totalPoints: 2
      })
    );
  });

  it('supports upstream main split dataset parameters', async () => {
    dispatchAgentDatasetSearchMock.mockResolvedValue({
      response: 'dataset content',
      usages: []
    });
    const provider = createWorkflowAgentToolProvider({
      context: createContext({
        params: {
          model: 'gpt-4',
          datasets: [{ datasetId: 'dataset_legacy' }],
          similarity: 0.55,
          limit: 3000,
          searchMode: 'embedding',
          embeddingWeight: 0.7,
          usingReRank: true,
          rerankModelId: 'rerank-model',
          rerankWeight: 0.8,
          datasetSearchUsingExtensionQuery: true,
          datasetSearchExtensionModelId: 'extension-model',
          datasetSearchExtensionBg: 'background',
          authTmbId: true
        }
      })
    });

    expect(provider.datasetSearchExecutor).toBeDefined();

    await provider.datasetSearchExecutor!({
      messages: [],
      call: {
        id: 'call_legacy_dataset',
        type: 'function',
        function: {
          name: 'dataset_search',
          arguments: '{"query":["FastGPT"]}'
        }
      } as any
    });

    expect(dispatchAgentDatasetSearchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetParams: {
          datasets: [{ datasetId: 'dataset_legacy' }],
          similarity: 0.55,
          limit: 3000,
          searchMode: 'embedding',
          embeddingWeight: 0.7,
          usingReRank: true,
          rerankModelId: 'rerank-model',
          rerankWeight: 0.8,
          datasetSearchUsingExtensionQuery: true,
          datasetSearchExtensionModelId: 'extension-model',
          datasetSearchExtensionBg: 'background',
          authTmbId: true
        }
      })
    );
  });
});
