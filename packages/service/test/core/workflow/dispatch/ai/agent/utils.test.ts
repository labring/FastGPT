import { describe, expect, it, vi } from 'vitest';
import { getWorkflowContext } from '@fastgpt/service/core/workflow/dispatch/context';
import {
  runWithTestWorkflowContext,
  createTestWorkflowFileContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { SubAppIds } from '@fastgpt/global/core/workflow/node/agent/constants';
import { SubAppRuntimeSchema } from '@fastgpt/service/core/workflow/dispatch/ai/agent/type';
import {
  getSubapps,
  getExecuteTool
} from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/utils';
import {
  ApiHttpError,
  ChatResponseStorageUnavailableError
} from '@fastgpt/service/common/http/apiError';
import { READ_FILES_TOOL_NAME } from '@fastgpt/service/core/ai/llm/agentLoop/interface';
import { createReadFilesTool } from '@fastgpt/service/core/ai/llm/agentLoop/domain/systemTool/readFile';

const {
  dispatchAgentDatasetSearchMock,
  dispatchToolMock,
  dispatchSubAgentToolMock,
  dispatchPluginMock
} = vi.hoisted(() => ({
  dispatchAgentDatasetSearchMock: vi.fn(),
  dispatchToolMock: vi.fn(),
  dispatchSubAgentToolMock: vi.fn(),
  dispatchPluginMock: vi.fn()
}));

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool/utils', () => ({
  getAgentRuntimeTools: vi.fn(async () => [])
}));

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/dataset', () => ({
  dispatchAgentDatasetSearch: dispatchAgentDatasetSearchMock
}));

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool', () => ({
  dispatchTool: dispatchToolMock
}));

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/app', () => ({
  dispatchPlugin: dispatchPluginMock,
  dispatchSubAgentTool: dispatchSubAgentToolMock
}));

describe('Agent read_files tool protocol', () => {
  const createExecuteToolForTest = (overrides: Record<string, any> = {}) =>
    getExecuteTool({
      checkIsStopping: vi.fn(),
      chatConfig: {},
      runningUserInfo: { teamId: 'team_1', tmbId: 'tmb_1' },
      runningAppInfo: { id: 'app_1' },
      chatId: 'chat_1',
      uid: 'user_1',
      variableState: {} as any,
      externalProvider: {} as any,
      lang: 'zh-CN',
      requestOrigin: '',
      mode: 'chat',
      timezone: 'Asia/Shanghai',
      retainDatasetCite: false,
      maxRunTimes: 10,
      workflowDispatchDeep: 0,
      params: { model: 'gpt-4' },
      stream: false,
      getSubAppInfo: () => ({ name: 'Sub', avatar: '' }),
      getSubApp: () => undefined,
      completionTools: [],
      ...overrides
    } as any);

  it('defines read_files with urls parameter', async () => {
    const readFileTool = createReadFilesTool({ maxFileAmount: 3 });

    expect(readFileTool.function.name).toBe(READ_FILES_TOOL_NAME);
    expect(readFileTool.function.description).toContain('Extract text content from document files');
    expect(readFileTool.function.description).toContain(
      'Use only for document URLs whose content is not yet in the conversation'
    );
    expect(readFileTool.function.description).toContain(
      'never use for image, audio, video, or unknown files'
    );
    expect(readFileTool.function.parameters).toEqual({
      type: 'object',
      properties: {
        urls: {
          type: 'array',
          maxItems: 3,
          items: {
            type: 'string'
          },
          description: 'Absolute HTTP(S) URLs of document files to extract text from'
        }
      },
      required: ['urls']
    });
  });

  it('does not expose system tools from runtime subapp collection', async () => {
    const { completionTools } = await getSubapps({
      tmbId: 'tmb_1',
      tools: []
    });

    expect(completionTools).toEqual([]);
  });

  it('does not dispatch dataset search through runtime subapp executor', async () => {
    dispatchAgentDatasetSearchMock.mockResolvedValue({
      response: 'dataset content',
      usages: [],
      nodeResponse: { moduleName: 'Dataset Search' }
    });

    const executeTool = createExecuteToolForTest({
      externalProvider: {
        openaiAccount: { key: 'user-key', baseUrl: 'https://llm.example.com/v1' }
      },
      params: {
        model: 'gpt-4',
        agent_datasetParams: { datasets: [{ datasetId: 'dataset_1' }] }
      }
    });

    await executeTool({
      callId: 'call_dataset_search',
      toolId: SubAppIds.datasetSearch,
      args: '{"query":["FastGPT"]}'
    });

    expect(dispatchAgentDatasetSearchMock).not.toHaveBeenCalled();
  });

  it('preserves usage identity while suppressing child tool streams from Agent', async () => {
    const workflowStreamResponse = vi.fn();
    dispatchToolMock.mockImplementation(async (props) => {
      expect(props).not.toHaveProperty('workflowStreamResponse');
      expect(props.usageId).toBe('usage-agent-tool');
      expect(getWorkflowContext().workflowStreamResponse).toBeUndefined();
      return { response: 'ok' };
    });
    const executeTool = createExecuteToolForTest({
      stream: true,
      usageId: 'usage-agent-tool',
      getSubApp: () => ({
        type: 'tool',
        id: 'system-tool',
        name: 'System Tool',
        avatar: '',
        toolConfig: { systemTool: { toolId: 'systemTool-test' } },
        params: {}
      })
    });

    await runWithTestWorkflowContext(
      {
        fileContext: await createTestWorkflowFileContext(),
        mcpClientMemory: {},
        checkIsStopping: () => false,
        workflowStreamResponse
      },
      async () => {
        const result = await executeTool({
          callId: 'call_system_tool',
          toolId: 'system-tool',
          args: '{}'
        });
        expect(result.response).toBe('ok');
        expect(getWorkflowContext().workflowStreamResponse).toBe(workflowStreamResponse);
      }
    );
    expect(dispatchToolMock).toHaveBeenCalledOnce();
    expect(workflowStreamResponse).not.toHaveBeenCalled();
  });

  it('omits built-in history for workflow sub-apps, forwards resumeAgentId/subAgentRef, and preserves history for plugins', async () => {
    const subAgentRef = {
      subSessionId: '68ad85a7463006c963799a05',
      runSeq: 2,
      status: 'completed' as const
    };
    const formatModelResponse = vi.fn((text: string) => `<wrapped>${text}</wrapped>`);
    dispatchSubAgentToolMock.mockResolvedValue({
      response: 'app ok',
      subAgentRef,
      formatModelResponse
    });
    dispatchPluginMock.mockResolvedValue({ response: 'plugin ok' });

    const subApps = new Map<string, any>([
      [
        'child-app',
        {
          type: 'workflow',
          id: 'child-app',
          name: 'Child App',
          avatar: '',
          agentGeneratedInputKeys: ['userChatInput', 'topic', 'resumeAgentId'],
          supportsResumeAgentId: true,
          params: { [NodeInputKeyEnum.forbidStream]: true, [NodeInputKeyEnum.history]: 6 }
        }
      ],
      [
        'biz-resume-var-workflow',
        {
          type: 'workflow',
          id: 'biz-resume-var-workflow',
          name: 'Plain Workflow With Business resumeAgentId',
          avatar: '',
          agentGeneratedInputKeys: ['userChatInput', 'resumeAgentId'],
          params: {}
        }
      ],
      [
        'biz-resume-fixed-workflow',
        {
          type: 'workflow',
          id: 'biz-resume-fixed-workflow',
          name: 'Workflow With Fixed resumeAgentId',
          avatar: '',
          agentGeneratedInputKeys: ['userChatInput'],
          params: { resumeAgentId: 'fixed-biz-id' }
        }
      ],
      [
        'plugin-tool',
        {
          type: 'toolWorkflow',
          id: 'plugin-tool',
          name: 'Plugin Tool',
          avatar: '',
          agentGeneratedInputKeys: [NodeInputKeyEnum.history],
          params: { [NodeInputKeyEnum.forbidStream]: true }
        }
      ]
    ]);
    const executeTool = createExecuteToolForTest({
      stream: true,
      getSubApp: (id: string) => subApps.get(id)
    });

    const appResult = await executeTool({
      callId: 'call_child_app',
      toolId: 'child-app',
      args: JSON.stringify({
        userChatInput: 'hello',
        history: 10,
        topic: 'sales',
        resumeAgentId: '68ad85a7463006c963799a05'
      })
    });
    await executeTool({
      callId: 'call_plugin_tool',
      toolId: 'plugin-tool',
      args: JSON.stringify({ history: 'order audit history' })
    });

    expect(dispatchSubAgentToolMock).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: 'call_child_app',
        stream: true,
        userChatInput: 'hello',
        resumeAgentId: '68ad85a7463006c963799a05',
        customAppVariables: { topic: 'sales' }
      })
    );
    expect(appResult.subAgentRef).toEqual(subAgentRef);
    expect(appResult.formatModelResponse).toBe(formatModelResponse);
    expect(dispatchPluginMock).toHaveBeenCalledWith(
      expect.objectContaining({
        customAppVariables: { history: 'order audit history' }
      })
    );

    // Silent AgentNode (isResponseAnswerText: false) must disable sub-agent streaming even when request stream=true
    dispatchSubAgentToolMock.mockClear();
    const silentExecuteTool = createExecuteToolForTest({
      stream: true,
      params: { model: 'gpt-4', isResponseAnswerText: false },
      getSubApp: (id: string) => subApps.get(id)
    });
    await silentExecuteTool({
      callId: 'call_silent_child',
      toolId: 'child-app',
      args: JSON.stringify({ userChatInput: 'quiet' })
    });
    expect(dispatchSubAgentToolMock).toHaveBeenCalledWith(
      expect.objectContaining({
        callId: 'call_silent_child',
        stream: false
      })
    );

    // 未由系统注入 resumeAgentId 控制参数的工具（普通工作流或已有同名业务变量的 ChatAgent），无论固定绑定还是模型传参都原样保留业务变量
    dispatchSubAgentToolMock.mockClear();
    await executeTool({
      callId: 'call_biz_model',
      toolId: 'biz-resume-var-workflow',
      args: JSON.stringify({ userChatInput: 'run', resumeAgentId: 'biz-model-value' })
    });
    await executeTool({
      callId: 'call_biz_fixed',
      toolId: 'biz-resume-fixed-workflow',
      args: JSON.stringify({ userChatInput: 'run' })
    });
    expect(dispatchSubAgentToolMock.mock.calls[0][0]).toMatchObject({
      callId: 'call_biz_model',
      customAppVariables: { resumeAgentId: 'biz-model-value' }
    });
    expect(dispatchSubAgentToolMock.mock.calls[0][0].resumeAgentId).toBeUndefined();
    expect(dispatchSubAgentToolMock.mock.calls[1][0]).toMatchObject({
      callId: 'call_biz_fixed',
      customAppVariables: { resumeAgentId: 'fixed-biz-id' }
    });
    expect(dispatchSubAgentToolMock.mock.calls[1][0].resumeAgentId).toBeUndefined();
  });

  it('passes structured tool content from dispatchTool to the agent loop result', async () => {
    const content = [
      { type: 'text', text: '{"files":["chart.png"]}' },
      { type: 'image_url', image_url: { url: 'https://files.example.com/chart.png' } }
    ];
    dispatchToolMock.mockResolvedValue({
      response: '{"files":["chart.png"]}',
      content
    });

    const executeTool = createExecuteToolForTest({
      stream: true,
      getSubApp: () => ({
        type: 'tool',
        id: 'system-tool',
        name: 'System Tool',
        avatar: '',
        toolConfig: { systemTool: { toolId: 'systemTool-test' } },
        params: {}
      })
    });

    const result = await runWithTestWorkflowContext(
      {
        fileContext: await createTestWorkflowFileContext(),
        mcpClientMemory: {},
        checkIsStopping: () => false
      },
      () =>
        executeTool({
          callId: 'call_plugin',
          toolId: 'system-tool',
          args: '{}'
        })
    );

    // 业务输出保持原样，结构化 content 单独透传给 agent-loop。
    expect(result.response).toBe('{"files":["chart.png"]}');
    expect(result.content).toEqual(content);
  });

  it('omits content when the tool returns plain text', async () => {
    dispatchToolMock.mockResolvedValue({ response: 'plain result' });

    const executeTool = createExecuteToolForTest({
      stream: true,
      getSubApp: () => ({
        type: 'tool',
        id: 'system-tool',
        name: 'System Tool',
        avatar: '',
        toolConfig: { systemTool: { toolId: 'systemTool-test' } },
        params: {}
      })
    });

    const result = await runWithTestWorkflowContext(
      {
        fileContext: await createTestWorkflowFileContext(),
        mcpClientMemory: {},
        checkIsStopping: () => false
      },
      () =>
        executeTool({
          callId: 'call_plain',
          toolId: 'system-tool',
          args: '{}'
        })
    );

    expect(result.response).toBe('plain result');
    expect(result.content).toBeUndefined();

    const storageErr = new ChatResponseStorageUnavailableError();
    dispatchSubAgentToolMock.mockRejectedValueOnce(storageErr);
    const subExec = createExecuteToolForTest({
      getSubApp: () => ({ type: 'workflow', id: 'sub', name: 'S', avatar: '', params: {} })
    });
    const wfCtx = {
      fileContext: await createTestWorkflowFileContext(),
      mcpClientMemory: {},
      checkIsStopping: () => false
    };
    const runInCtx = <T>(fn: () => Promise<T>) => runWithTestWorkflowContext(wfCtx, fn);
    await expect(
      runInCtx(() => subExec({ callId: 'c1', toolId: 'sub', args: '{"userChatInput":"hi"}' }))
    ).rejects.toBe(storageErr);
    dispatchToolMock.mockRejectedValueOnce(new ApiHttpError(503, 'upstream gateway 503'));
    expect(
      (await runInCtx(() => executeTool({ callId: 'c2', toolId: 'system-tool', args: '{}' })))
        .response
    ).toBe('Tool error: upstream gateway 503');
  });

  it('strictly validates SubAppRuntimeSchema dispatch tool type and rejects unknown types', () => {
    for (const type of ['tool', 'workflow', 'toolWorkflow', 'commercialTool'] as const) {
      expect(
        SubAppRuntimeSchema.parse({
          type,
          id: 'sub-1',
          name: 'Sub App'
        }).type
      ).toBe(type);
    }

    for (const invalidType of ['futureTool', 'unknown', '', null, undefined, 42]) {
      const parsed = SubAppRuntimeSchema.safeParse({
        type: invalidType,
        id: 'sub-1',
        name: 'Sub App'
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(['type']);
      }
    }
  });
});
