import { SpanStatusCode, trace } from '@opentelemetry/api';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import type { WorkflowResponseType } from '@fastgpt/global/core/workflow/runtime/sse';
import type { AgentLoopEvent } from '@fastgpt/service/core/ai/llm/agentLoop/interface';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import {
  chats2GPTMessages,
  GPTMessages2Chats,
  runtimePrompt2ChatsValue
} from '@fastgpt/global/core/chat/adapt';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  DispatchNodeResponseKeyEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import * as chatS3SourceModule from '@fastgpt/service/common/s3/sources/chat';
import { getRunningSandboxId } from '@fastgpt/service/core/ai/sandbox/utils/id';
import { getSandboxStaticRuntimePaths } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/runtimeProfile';
import { resolvePausedToolOwnershipFromValues } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/interface';
import { prepareWorkflowFileContext } from '@fastgpt/service/core/workflow/dispatch/context/file';
import { createNodeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import {
  createTestWorkflowDispatch,
  createTestWorkflowFileContext,
  runTestWorkflowDispatch,
  runWithTestWorkflowContext as runWithWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { WorkflowMemoryContext } from '@fastgpt/service/core/workflow/dispatch/context/memory';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import type { WorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/type';
import { createWorkflowNodeResponseWriter } from '@fastgpt/service/core/chat/nodeResponseStorage';
import {
  createWorkflowEntryNodeResponseSink,
  type WorkflowNodeResponseInput
} from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import { createAgentNodeResponseCollector } from '@fastgpt/service/core/workflow/dispatch/ai/agent/nodeResponseCollector';
import { WorkflowStepMemoContext } from '@fastgpt/service/core/workflow/memo/context';
import { runWorkflow as runWorkflowWithoutContext } from '@fastgpt/service/core/workflow/dispatch/index';
import { dispatchRunAgent as dispatchRunAgentWithoutContext } from '@fastgpt/service/core/workflow/dispatch/ai/agent';
import * as Tracing from '@fastgpt/service/common/tracing';
import * as modelInputModeration from '@fastgpt/service/core/plugin/moderation/modelInput';
import { MODERATION_BLOCKED_ERROR_MESSAGE } from '@fastgpt/global/core/plugin/moderation/constants';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

(global as any).systemInstanceConfig = createDefaultInstanceConfig();

let testFileContext: Awaited<ReturnType<typeof createTestWorkflowFileContext>>;

/** 单独运行 Agent 时从测试历史建立根记忆，依赖由夹具注入而不是夹带进节点 Props。 */
const dispatchRunAgent = (
  props: Parameters<typeof dispatchRunAgentWithoutContext>[0] & {
    memoryContext?: WorkflowMemoryContext;
    checkpointContext?: WorkflowCheckpointContext;
  }
) =>
  runTestWorkflowDispatch(
    { ...props, memoryContext: WorkflowMemoryContext.fromWorkflow(props) },
    { dispatch: dispatchRunAgentWithoutContext }
  );

const runWithContext = <T>(
  value: Omit<Parameters<typeof runWithWorkflowContext>[0], 'fileContext' | 'checkIsStopping'> &
    Partial<Pick<Parameters<typeof runWithWorkflowContext>[0], 'fileContext' | 'checkIsStopping'>>,
  fn: (ctx: Parameters<typeof runWithWorkflowContext>[0]) => T
): T =>
  runWithWorkflowContext(
    {
      checkIsStopping: () => false,
      ...value,
      fileContext: value.fileContext ?? testFileContext
    },
    fn
  );

const {
  runAgentLoopMock,
  serviceEnvMock,
  getSandboxClientMock,
  sandboxCreateDirectoriesMock,
  sandboxListDirectoryMock,
  sandboxWriteFilesMock,
  sandboxGetFileInfoMock,
  sandboxClientExecMock,
  axiosGetMock,
  getAgentRuntimeToolsMock,
  getAgentSkillInfosMock,
  injectAgentSkillFilesToSandboxMock,
  checkTeamSandboxPermissionMock,
  authSkillByTmbIdMock,
  getLLMModelDataMock
} = vi.hoisted(() => ({
  runAgentLoopMock: vi.fn(),
  serviceEnvMock: {
    AGENT_SANDBOX_OPENSANDBOX_RUNTIME: 'docker',
    AGENT_SANDBOX_OPENSANDBOX_IMAGE: 'fastgpt-agent-sandbox:latest',
    AGENT_SANDBOX_MAX_SESSION_RUNTIME: 300,
    STREAM_RESUME_TTL_SECONDS: 300,
    STREAM_RESUME_POST_COMPLETE_TTL_SECONDS: 30,
    STREAM_RESUME_REDIS_MAXMEMORY_RATIO: 0.5,
    STREAM_RESUME_REDIS_MEMORY_CHECK_INTERVAL_MS: 5000
  },
  getSandboxClientMock: vi.fn(),
  sandboxCreateDirectoriesMock: vi.fn(),
  sandboxListDirectoryMock: vi.fn(),
  sandboxWriteFilesMock: vi.fn(),
  sandboxGetFileInfoMock: vi.fn(),
  sandboxClientExecMock: vi.fn(),
  axiosGetMock: vi.fn(),
  getAgentRuntimeToolsMock: vi.fn(),
  getAgentSkillInfosMock: vi.fn(),
  injectAgentSkillFilesToSandboxMock: vi.fn(),
  checkTeamSandboxPermissionMock: vi.fn(),
  authSkillByTmbIdMock: vi.fn(),
  getLLMModelDataMock: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/skill/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/permission/skill/auth')>()),
  authSkillByTmbId: authSkillByTmbIdMock
}));
vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  assertAuthModels: vi.fn(async () => ({ handle: {}, models: [] })),
  getAuthorizedModelIds: vi.fn(async () => new Set())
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

vi.mock('@fastgpt/service/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/env')>();
  return {
    ...actual,
    serviceEnv: new Proxy(serviceEnvMock, {
      get: (target, prop, receiver) =>
        prop in target ? Reflect.get(target, prop, receiver) : Reflect.get(actual.serviceEnv, prop)
    })
  };
});

vi.mock('@fastgpt/service/core/ai/llm/agentLoop/interface', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@fastgpt/service/core/ai/llm/agentLoop/interface')>();
  return {
    ...original,
    runAgentLoop: runAgentLoopMock
  };
});

vi.mock('@fastgpt/service/core/workflow/dispatch/ai/agent/sub/tool/utils', () => ({
  getAgentRuntimeTools: getAgentRuntimeToolsMock
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@fastgpt/service/core/ai/sandbox/application/runtime')>();

  return {
    ...original,
    prepareAgentSandboxRuntime: vi.fn(async (params) => ({
      sandboxClient: await getSandboxClientMock(params),
      workspaceRoot: getSandboxStaticRuntimePaths().workDirectory,
      workDirectory: getSandboxStaticRuntimePaths().workDirectory
    }))
  };
});
vi.mock(
  '@fastgpt/service/core/ai/sandbox/application/runtime/skill/core',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@fastgpt/service/core/ai/sandbox/application/runtime/skill/core')
      >();

    return {
      ...original,
      getAgentSkillInfos: getAgentSkillInfosMock,
      injectAgentSkillFilesToSandbox: injectAgentSkillFilesToSandboxMock
    };
  }
);

vi.mock('@fastgpt/service/support/permission/teamLimit', () => ({
  checkTeamSandboxPermission: checkTeamSandboxPermissionMock,
  checkTeamAIPoints: vi.fn(async () => undefined)
}));

vi.mock('@fastgpt/service/common/api/axios', async (importOriginal) => {
  const original = await importOriginal<typeof import('@fastgpt/service/common/api/axios')>();
  const mockClient = {
    get: axiosGetMock
  };

  return {
    ...original,
    axios: mockClient
  };
});

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetRepository',
    overrides: {
      listSummariesByIds: vi.fn(async () => [])
    }
  });
});

vi.mock('@fastgpt/service/core/dataset/utils', async (importOriginal) => {
  const original = await importOriginal<typeof import('@fastgpt/service/core/dataset/utils')>();
  return {
    ...original,
    filterDatasetsByTmbId: vi.fn(async ({ datasetIds }) => datasetIds)
  };
});

const getMessageTextForTest = (content: unknown) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((item) => (item?.type === 'text' ? item.text : '')).join('');
  }
  return '';
};

const createProps = () =>
  ({
    node: {
      nodeId: 'agent_node',
      flowNodeType: FlowNodeTypeEnum.agent,
      inputs: [
        {
          key: NodeInputKeyEnum.fileUrlList,
          value: ['https://files.example.com/current.pdf']
        }
      ]
    },
    runtimeNodes: [],
    runtimeNodesMap: new Map(),
    runtimeEdges: [],
    lang: 'zh-CN',
    histories: [
      {
        dataId: 'history_human_1',
        obj: ChatRoleEnum.Human,
        value: runtimePrompt2ChatsValue({
          text: '上一轮问题',
          files: [
            {
              name: 'old.pdf',
              url: 'https://files.example.com/old.pdf',
              type: ChatFileTypeEnum.file
            }
          ]
        })
      },
      {
        dataId: 'history_ai_1',
        obj: ChatRoleEnum.AI,
        value: []
      }
    ],
    query: runtimePrompt2ChatsValue({
      text: '前端原始问题',
      files: [
        {
          name: 'current.pdf',
          url: 'https://files.example.com/current.pdf',
          type: ChatFileTypeEnum.file
        }
      ]
    }),
    requestOrigin: 'https://fastgpt.example.com',
    chatConfig: {
      fileSelectConfig: {
        canSelectFile: true,
        maxFiles: 20
      }
    },
    runningAppInfo: {
      id: 'app_1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app_1',
      teamId: 'team_1',
      tmbId: 'tmb_1',
      name: 'App'
    },
    runningUserInfo: {
      username: 'user',
      teamName: 'team',
      memberName: 'member',
      contact: '',
      teamId: 'team_1',
      tmbId: 'tmb_1',
      hasVerifiedMember: true
    },
    uid: 'user_1',
    externalProvider: {},
    nodeSummary: createNodeSummary(),
    usagePush: vi.fn(),
    mode: 'chat',
    chatId: 'chat_1',
    responseChatItemId: 'current_ai_1',
    timezone: 'Asia/Shanghai',
    stream: false,
    maxRunTimes: 10,
    workflowDispatchDeep: 0,
    workflowStreamResponse: vi.fn(),
    variableContext: {
      get: vi.fn(),
      set: vi.fn(),
      getStoreValue: vi.fn(),
      getFileStoreValueByRuntimeUrl: vi.fn(),
      toRuntimeRecord: vi.fn(() => ({})),
      toStoreRecord: vi.fn(() => ({})),
      clone: vi.fn()
    },
    params: {
      model: 'gpt-5',
      systemPrompt: 'system prompt',
      userChatInput: '当前问题',
      fileUrlList: ['https://files.example.com/current.pdf'],
      agent_selectedTools: [],
      skills: [],
      agent_datasetParams: {
        datasets: [
          {
            datasetId: 'dataset_1',
            avatar: 'avatar',
            name: '产品知识库',
            vectorModel: {
              model: 'text-embedding-3-small'
            }
          }
        ]
      },
      useAgentSandbox: false
    }
  }) as any;

const getSandboxWorkDirectory = () => getSandboxStaticRuntimePaths().workDirectory;

describe('dispatchRunAgent user context', () => {
  beforeEach(async () => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
    Object.assign(getTestInstanceConfig().subservice.agentSandbox, { enabled: true });
    Object.assign(getTestInstanceConfig().subservice.agentSandbox.opensandbox, {
      runtime: 'docker',
      image: 'fastgpt-agent-sandbox:latest'
    });
    testFileContext = await createTestWorkflowFileContext();
    vi.clearAllMocks();
    getLLMModelDataMock.mockImplementation(({ modelId, model }) => ({
      modelId: modelId ?? '68ad85a7463006c963799a41',
      model: model ?? 'gpt-5',
      name: model ?? 'gpt-5',
      config: {
        maxContext: 128000,
        maxResponse: 8192,
        quoteMaxToken: 30000,
        vision: true,
        audio: true,
        video: true,
        reasoning: true
      }
    }));
    checkTeamSandboxPermissionMock.mockResolvedValue(undefined);
    getTestInstanceConfig().subservice.agentSandbox.enabled = true;
    sandboxCreateDirectoriesMock.mockResolvedValue(undefined);
    sandboxListDirectoryMock.mockResolvedValue([]);
    sandboxWriteFilesMock.mockResolvedValue([]);
    sandboxGetFileInfoMock.mockResolvedValue(new Map());
    sandboxClientExecMock.mockResolvedValue({
      exitCode: 0,
      stdout: `${getSandboxWorkDirectory()}\n`,
      stderr: ''
    });
    axiosGetMock.mockResolvedValue({
      data: Readable.from([Buffer.from('a')]),
      headers: {}
    });
    getAgentRuntimeToolsMock.mockResolvedValue([]);
    getSandboxClientMock.mockResolvedValue({
      opensandbox: {
        createDirectories: sandboxCreateDirectoriesMock,
        listDirectory: sandboxListDirectoryMock,
        writeFiles: sandboxWriteFilesMock,
        getFileInfo: sandboxGetFileInfoMock,
        readFiles: vi.fn(async () => []),
        execute: sandboxClientExecMock
      },
      exec: sandboxClientExecMock,
      runWithRecovery: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
      getSandboxId: () => 'sandbox_prepared',
      getEventContext: () => ({ sandboxId: 'sandbox_prepared' })
    });
    getAgentSkillInfosMock.mockResolvedValue([
      {
        id: './SKILL.md',
        name: 'Edit Skill',
        description: 'Edit skill description',
        directory: '.',
        skillMdPath: './SKILL.md'
      }
    ]);
    injectAgentSkillFilesToSandboxMock.mockResolvedValue([
      {
        skillId: 'skill_1',
        name: 'Report',
        description: 'Write reports',
        versionId: 'version_1',
        targetDir: './skills/Report-skill_1'
      }
    ]);
    runAgentLoopMock.mockResolvedValue({
      status: 'done',
      completeMessages: [],
      assistantMessages: [
        {
          role: 'assistant',
          content: 'ok'
        }
      ],
      requestIds: []
    });
  });

  it('passes rewritten history and current system-reminder into agent loop', async () => {
    let result: any;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        result = dispatchRunAgent(createProps());
      }
    );
    const output = await result;

    const loopInput = runAgentLoopMock.mock.calls[0][0].input;
    const historyText = getMessageTextForTest(loopInput.messages[0].content);
    const currentText = getMessageTextForTest(loopInput.messages[1].content);
    expect(loopInput.messages.map((message: any) => message.role)).toEqual(['user', 'user']);
    expect(historyText).toContain('<url>https://files.example.com/old.pdf</url>');
    expect(currentText).toContain('<url>https://files.example.com/current.pdf</url>');
    expect(historyText).not.toContain('<id>');
    expect(currentText).not.toContain('<id>current_ai_1-');
    expect(historyText).not.toContain('## 知识库');
    expect(historyText).not.toContain('## 背景信息');
    expect(currentText).toContain('## 知识库');
    expect(currentText).toContain('## 背景信息');
    expect(currentText).toContain('当前问题');
    expect(
      output[DispatchNodeResponseKeyEnum.assistantResponses].find(
        (value: any) => value.inputContext
      )?.inputContext.content
    ).toBe(loopInput.messages[1].content);
  });

  it('removes history files when the node file input is not bound', async () => {
    const props = createProps();
    props.node.inputs = [
      {
        key: NodeInputKeyEnum.fileUrlList,
        value: []
      }
    ];

    let result: any;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        result = dispatchRunAgent(props);
      }
    );
    await result;

    const loopInput = runAgentLoopMock.mock.calls[0][0].input;
    const historyText = getMessageTextForTest(loopInput.messages[0].content);
    const currentText = getMessageTextForTest(loopInput.messages[1].content);

    expect(historyText).toBe('上一轮问题');
    expect(historyText).not.toContain('https://files.example.com/old.pdf');
    expect(currentText).toContain('https://files.example.com/current.pdf');
  });

  it('resolves PromptEditor tool references before building the agent system prompt', async () => {
    getAgentRuntimeToolsMock.mockResolvedValueOnce([
      {
        type: 'tool',
        id: 'runtime_search',
        name: 'Search documentation',
        avatar: 'search.svg',
        params: {},
        promptReference: {
          name: 'Search documentation',
          legacyExactKeys: ['mcp-app_1/LegacyToolset/search'],
          ref: {
            type: 'app',
            source: 'team',
            id: 'app_1/search'
          }
        },
        requestSchema: {
          type: 'function',
          function: {
            name: 'runtime_search',
            description: 'Search documentation',
            parameters: {
              type: 'object'
            }
          }
        }
      }
    ]);
    const props = createProps();
    props.params.systemPrompt =
      '优先使用 {{@mcp-app_1/search@}} 与旧三段 {{@mcp-app_1/LegacyToolset/search@}}，缺失保持 {{@app:team:app_1/LegacyToolset/search@}} 和 {{@missing@}}';
    props.params.agent_selectedTools = [{ id: 'mcp-app_1/search', config: {} }];

    let resultPromise: Promise<any>;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        resultPromise = dispatchRunAgent(props);
      }
    );
    await resultPromise!;

    const systemPrompt = runAgentLoopMock.mock.calls[0][0].input.systemPrompt;
    expect(systemPrompt).toContain(
      '优先使用 {{Search documentation}} 与旧三段 {{Search documentation}}，缺失保持 {{@app:team:app_1/LegacyToolset/search@}} 和 {{@missing@}}'
    );
  });

  it('resolves V2 and legacy tool/skill/builtin prompt refs while keeping deleted or errored skills unresolved', async () => {
    const skillId = '68b2000000000000000000aa';
    const unavailableSkillId = '68b2000000000000000000bb';
    authSkillByTmbIdMock
      .mockResolvedValueOnce({
        skill: { _id: skillId, name: 'PDF深度分析技能', source: 'personal' }
      })
      .mockRejectedValueOnce(SkillErrEnum.unAuthSkill);
    getAgentSkillInfosMock.mockResolvedValueOnce([
      {
        id: './skills/pdf/SKILL.md',
        name: 'pdf-analyzer',
        description: 'Analyze PDF',
        directory: './skills/pdf',
        skillMdPath: './skills/pdf/SKILL.md',
        appId: skillId,
        appName: 'PDF深度分析技能',
        appSource: 'personal'
      }
    ]);
    getAgentRuntimeToolsMock.mockResolvedValue([
      {
        type: 'tool',
        id: 'sys_metaso',
        name: '秘塔官方',
        inputs: [],
        agentGeneratedInputKeys: [],
        promptReference: {
          name: '秘塔官方',
          ref: {
            type: 'plugin',
            source: 'system',
            id: 'metaso'
          }
        },
        params: {},
        requestSchema: {
          type: 'function',
          function: {
            name: 'sys_metaso',
            description: '秘塔官方',
            parameters: { type: 'object' }
          }
        }
      }
    ]);

    const props = createProps();
    props.params.useAgentSandbox = true;
    props.params.skills = [
      {
        skillId,
        source: 'personal',
        name: 'PDF深度分析技能',
        description: ''
      },
      {
        skillId: unavailableSkillId,
        source: 'personal',
        name: '未部署技能',
        description: ''
      }
    ];
    props.params.systemPrompt =
      '工具 {{@plugin:system:metaso@}}，技能 {{@skill:team:68b2000000000000000000aa@}}，未部署 {{@skill:team:68b2000000000000000000bb@}}，越权 {{@skill:team:68b2000000000000000000ee@}}，知识库 {{@builtin:dataset_search@}}，虚拟机 {{@builtin:agent_sandbox@}}';
    props.params.agent_selectedTools = [{ id: 'systemTool-metaso', source: 'system', config: {} }];

    let resultPromise: Promise<any>;
    runWithContext({ mcpClientMemory: {} }, () => {
      resultPromise = dispatchRunAgent(props);
    });
    await resultPromise!;

    const systemPrompt = runAgentLoopMock.mock.calls[0][0].input.systemPrompt;
    expect(systemPrompt).toContain('工具 {{秘塔官方}}');
    expect(systemPrompt).toContain('技能 {{PDF深度分析技能}}');
    expect(systemPrompt).toContain('未部署 {{@skill:team:68b2000000000000000000bb@}}');
    expect(systemPrompt).toContain('越权 {{@skill:team:68b2000000000000000000ee@}}');
    expect(systemPrompt).toContain('知识库 {{');
    expect(systemPrompt).not.toContain('{{@builtin:dataset_search@}}');
    expect(systemPrompt).not.toContain('{{@builtin:agent_sandbox@}}');
  });

  it('disambiguates same-name plugins from different sources using model function names', async () => {
    getAgentRuntimeToolsMock.mockResolvedValue([
      {
        type: 'tool',
        id: 'getTime',
        name: 'Get Time',
        inputs: [],
        agentGeneratedInputKeys: [],
        promptReference: {
          name: 'Get Time',
          ref: {
            type: 'plugin',
            source: 'system',
            id: 'getTime'
          }
        },
        params: {},
        requestSchema: {
          type: 'function',
          function: {
            name: 'getTime',
            description: 'Get Time',
            parameters: { type: 'object' }
          }
        }
      },
      {
        type: 'tool',
        id: 'team_fn_get_time',
        name: 'Get Time',
        inputs: [],
        agentGeneratedInputKeys: [],
        promptReference: {
          name: 'Get Time',
          ref: {
            type: 'plugin',
            source: 'team',
            teamId: '67a100000000000000000001',
            id: 'getTime'
          }
        },
        params: {},
        requestSchema: {
          type: 'function',
          function: {
            name: 'team_fn_get_time',
            description: 'Get Time',
            parameters: { type: 'object' }
          }
        }
      },
      {
        type: 'tool',
        id: 'debug_fn_get_time',
        name: 'Get Time',
        inputs: [],
        agentGeneratedInputKeys: [],
        promptReference: {
          name: 'Get Time',
          ref: {
            type: 'plugin',
            source: 'debug',
            tmbId: '67d300000000000000000002',
            id: 'getTime'
          }
        },
        params: {},
        requestSchema: {
          type: 'function',
          function: {
            name: 'debug_fn_get_time',
            description: 'Get Time',
            parameters: { type: 'object' }
          }
        }
      }
    ]);

    const props = createProps();
    props.params.systemPrompt =
      '系统 {{@plugin:system:getTime@}}，团队 {{@plugin:team:67a100000000000000000001:getTime@}}，调试 {{@plugin:debug:67d300000000000000000002:getTime@}}';
    props.params.agent_selectedTools = [
      { id: 'systemTool-getTime', source: 'system', config: {} },
      { id: 'systemTool-getTime', source: 'teamId:67a100000000000000000001', config: {} },
      { id: 'systemTool-getTime', source: 'debug:tmbId:67d300000000000000000002', config: {} }
    ];

    let resultPromise: Promise<any>;
    runWithContext({ mcpClientMemory: {} }, () => {
      resultPromise = dispatchRunAgent(props);
    });
    await resultPromise!;

    const loopInput = runAgentLoopMock.mock.calls[0][0].input;
    expect(loopInput.systemPrompt).toContain('系统 {{Get Time (getTime)}}');
    expect(loopInput.systemPrompt).toContain('团队 {{Get Time (team_fn_get_time)}}');
    expect(loopInput.systemPrompt).toContain('调试 {{Get Time (debug_fn_get_time)}}');
  });

  it('does not resolve builtin:agent_sandbox or skills when sandbox is disabled', async () => {
    getTestInstanceConfig().subservice.agentSandbox.enabled = false;
    const props = createProps();
    props.params.useAgentSandbox = true;
    props.params.skills = [
      {
        skillId: '68b2000000000000000000aa',
        source: 'personal',
        name: 'PDF深度分析技能',
        description: ''
      }
    ];
    props.params.systemPrompt =
      '虚拟机 {{@builtin:agent_sandbox@}}，技能 {{@skill:team:68b2000000000000000000aa@}}';

    let resultPromise: Promise<any>;
    runWithContext({ mcpClientMemory: {} }, () => {
      resultPromise = dispatchRunAgent(props);
    });
    await resultPromise!;

    const systemPrompt = runAgentLoopMock.mock.calls[0][0].input.systemPrompt;
    expect(systemPrompt).toContain('虚拟机 {{@builtin:agent_sandbox@}}');
    expect(systemPrompt).toContain('技能 {{@skill:team:68b2000000000000000000aa@}}');
  });

  it('derives builtin prompt refs directly from runtime.systemTools so tool catalog and systemPrompt stay in sync', async () => {
    // 1. ChatAgent 关闭上传控件但聊天 API 直接传入 file_url，且清空知识库与沙盒：
    //    runtime.systemTools.readFile 仍启用，datasetSearch 与 sandbox 未启用；提示词引用必须与实际工具目录严格一致。
    const chatAgentProps = createProps();
    chatAgentProps.chatConfig = {
      fileSelectConfig: {
        canSelectFile: false,
        canSelectImg: false,
        canSelectVideo: false,
        canSelectAudio: false,
        canSelectCustomFileExtension: false
      }
    };
    chatAgentProps.query = runtimePrompt2ChatsValue({
      text: '读取附件',
      files: [
        {
          type: ChatFileTypeEnum.file,
          name: 'api-upload.pdf',
          url: 'https://files.example.com/api-upload.pdf'
        }
      ]
    });
    chatAgentProps.params.agent_datasetParams = {
      ...chatAgentProps.params.agent_datasetParams,
      datasets: []
    };
    chatAgentProps.params.useAgentSandbox = false;
    chatAgentProps.params.systemPrompt =
      '知识库 {{@builtin:dataset_search@}}，文件 {{@builtin:read_files@}}，虚拟机 {{@builtin:agent_sandbox@}}';

    let chatAgentPromise: Promise<any>;
    runWithContext({ mcpClientMemory: {} }, () => {
      chatAgentPromise = dispatchRunAgent(chatAgentProps);
    });
    await chatAgentPromise!;

    const chatAgentCall = runAgentLoopMock.mock.calls[0][0];
    expect(chatAgentCall.runtime.systemTools?.readFile?.enabled).toBe(true);
    expect(chatAgentCall.runtime.systemTools?.datasetSearch).toBeUndefined();
    expect(chatAgentCall.runtime.systemTools?.sandbox).toBeUndefined();
    expect(
      chatAgentCall.input.messages
        .map((message: ChatCompletionMessageParam) => getMessageTextForTest(message.content))
        .join('\n')
    ).toContain('api-upload.pdf');
    expect(chatAgentCall.input.systemPrompt).not.toContain('{{@builtin:read_files@}}');
    expect(chatAgentCall.input.systemPrompt).toContain('知识库 {{@builtin:dataset_search@}}');
    expect(chatAgentCall.input.systemPrompt).toContain('虚拟机 {{@builtin:agent_sandbox@}}');

    // 2. Workflow NodeAgent：开启知识库与沙盒后，runtime.systemTools 与提示词三项内置引用全部对齐。
    const enabledWorkflowProps = createProps();
    delete (enabledWorkflowProps.params as any).agent_datasetParams;
    enabledWorkflowProps.params[NodeInputKeyEnum.datasetSelectList] = [
      { datasetId: 'dataset_1', name: 'KB 1', avatar: '', vectorModel: { model: 'embed' } }
    ] as any;
    enabledWorkflowProps.params.useAgentSandbox = true;
    enabledWorkflowProps.node.inputs = [{ key: NodeInputKeyEnum.fileUrlList, value: [] } as any];
    enabledWorkflowProps.params.systemPrompt =
      '知识库 {{@builtin:dataset_search@}}，文件 {{@builtin:read_files@}}，虚拟机 {{@builtin:agent_sandbox@}}';

    let enabledWorkflowPromise: Promise<any>;
    runWithContext({ mcpClientMemory: {} }, () => {
      enabledWorkflowPromise = dispatchRunAgent(enabledWorkflowProps);
    });
    await enabledWorkflowPromise!;

    const enabledWorkflowCall = runAgentLoopMock.mock.calls[1][0];
    expect(enabledWorkflowCall.runtime.systemTools?.datasetSearch?.enabled).toBe(true);
    expect(enabledWorkflowCall.runtime.systemTools?.readFile?.enabled).toBe(true);
    expect(enabledWorkflowCall.runtime.systemTools?.sandbox?.enabled).toBe(true);
    expect(enabledWorkflowCall.input.systemPrompt).not.toContain('{{@builtin:dataset_search@}}');
    expect(enabledWorkflowCall.input.systemPrompt).not.toContain('{{@builtin:read_files@}}');
    expect(enabledWorkflowCall.input.systemPrompt).not.toContain('{{@builtin:agent_sandbox@}}');
  });

  it('uses the default agent system prompt when the user prompt is omitted', async () => {
    const props = createProps();
    delete props.params.systemPrompt;

    let resultPromise: Promise<any>;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        resultPromise = dispatchRunAgent(props);
      }
    );
    const result = await resultPromise!;

    expect(result.error).toBeUndefined();
    const systemPrompt = runAgentLoopMock.mock.calls[0][0].input.systemPrompt;
    expect(systemPrompt).toContain('你是一个 Work Agent。');
    expect(systemPrompt).not.toContain('<user_system_prompt>');
  });

  it('injects sandbox input files before starting the agent loop', async () => {
    const props = createProps();
    props.params.useAgentSandbox = true;
    let sandboxReadyBeforeLoop = false;
    runAgentLoopMock.mockImplementationOnce(async () => {
      sandboxReadyBeforeLoop = sandboxWriteFilesMock.mock.calls.length > 0;
      expect(
        props.workflowStreamResponse.mock.calls
          .map(([event]: [{ event: string; data: { phase?: string } }]) => event)
          .filter((event: { event: string }) => event.event === 'sandboxStatus')
          .map((event: { data: { phase: string } }) => event.data.phase)
      ).toEqual(['lazyInit', 'ready']);
      return {
        status: 'done',
        completeMessages: [],
        assistantMessages: [
          {
            role: 'assistant',
            content: 'ok'
          }
        ],
        requestIds: []
      };
    });

    let result: any;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        result = dispatchRunAgent(props);
      }
    );
    await result;

    expect(getSandboxClientMock).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app_1',
      userId: 'user_1',
      chatId: 'chat_1',
      onUpgrade: expect.any(Function),
      onUpgradeComplete: expect.any(Function)
    });
    expect(sandboxReadyBeforeLoop).toBe(true);
    const workDir = getSandboxWorkDirectory();
    expect(sandboxCreateDirectoriesMock).toHaveBeenCalledWith([`${workDir}/user_files`]);
    const inputFilesWriteCallIndex = sandboxWriteFilesMock.mock.calls.findIndex(([files]) =>
      files.some((file: { path: string }) => file.path === `${workDir}/user_files/current.pdf`)
    );
    expect(inputFilesWriteCallIndex).toBeGreaterThanOrEqual(0);
    const inputFilesWrite = sandboxWriteFilesMock.mock.calls[inputFilesWriteCallIndex][0];
    expect(inputFilesWrite.map((file: { path: string }) => file.path)).toEqual([
      `${workDir}/user_files/current.pdf`
    ]);
    expect(sandboxCreateDirectoriesMock.mock.invocationCallOrder[0]).toBeLessThan(
      sandboxWriteFilesMock.mock.invocationCallOrder[inputFilesWriteCallIndex]
    );
    const loopInput = runAgentLoopMock.mock.calls[0][0].input;
    expect(loopInput.systemPrompt).toContain('<sandbox_capability>');
    expect(loopInput.systemPrompt).toContain('</sandbox_capability>');
    expect(loopInput.systemPrompt).not.toContain(`pwd: ${workDir}`);
    expect(getMessageTextForTest(loopInput.messages.at(-1)?.content)).toContain(
      `当前沙盒的工作目录: ${workDir}`
    );
    const loopRuntime = runAgentLoopMock.mock.calls[0][0].runtime;
    const runtimeToolNames = loopRuntime.toolCatalog.runtimeTools.map(
      (tool: any) => tool.function.name
    );
    expect(runtimeToolNames.some((name: string) => name.startsWith('sandbox_'))).toBe(false);
    expect(loopRuntime.systemTools.sandbox).toMatchObject({
      enabled: true
    });
    const sandboxClient = await getSandboxClientMock.mock.results[0].value;
    expect(loopRuntime.systemTools.sandbox.client).toBe(sandboxClient);
    expect(getSandboxClientMock).toHaveBeenLastCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app_1',
      userId: 'user_1',
      chatId: 'chat_1',
      onUpgrade: expect.any(Function),
      onUpgradeComplete: expect.any(Function)
    });
    expect(getSandboxClientMock).toHaveBeenCalledTimes(1);
  });

  it('authorizes skills as the runtime member before sandbox injection without an App resource context', async () => {
    const skillId = '507f1f77bcf86cd799439011';
    const skill = { _id: skillId, name: 'Report' };
    authSkillByTmbIdMock.mockResolvedValueOnce({ skill });
    const props = createProps();
    props.params.useAgentSandbox = true;
    props.params.skills = [{ skillId, name: 'Report' }];
    props.runningAppInfo.tmbId = 'app_owner_tmb';
    props.runningUserInfo.tmbId = 'external_user_tmb';

    const result = await runWithContext(
      {
        mcpClientMemory: {}
      },
      () => dispatchRunAgent(props)
    );

    expect(result.error).toBeUndefined();
    expect(authSkillByTmbIdMock).toHaveBeenCalledWith({
      tmbId: 'external_user_tmb',
      skillId,
      per: ReadPermissionVal,
      isRoot: false
    });
    expect(injectAgentSkillFilesToSandboxMock).toHaveBeenCalledWith(
      expect.objectContaining({
        skills: [skill]
      })
    );
  });

  it('streams upgrading and continues the same workflow after silent App sandbox image upgrade', async () => {
    const props = createProps();
    props.params.useAgentSandbox = true;
    const defaultClient = getSandboxClientMock.getMockImplementation();
    getSandboxClientMock.mockImplementationOnce(async (params) => {
      params.onUpgrade?.();
      params.onUpgradeComplete?.();
      return defaultClient!(params);
    });

    let resultPromise: Promise<any> | undefined;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        resultPromise = dispatchRunAgent(props);
      }
    );
    const result = await resultPromise!;

    const sandboxStatusEvents = props.workflowStreamResponse.mock.calls
      .map(([event]: [{ event: string; data: unknown }]) => event)
      .filter((event: { event: string }) => event.event === 'sandboxStatus');
    expect(sandboxStatusEvents).toEqual(
      ['lazyInit', 'upgrading', 'lazyInit', 'ready'].map((phase) => ({
        event: 'sandboxStatus',
        data: {
          sandboxId: getRunningSandboxId({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: 'app_1',
            userId: 'user_1'
          }),
          phase
        }
      }))
    );
    expect(getSandboxClientMock).toHaveBeenCalledOnce();
    expect(runAgentLoopMock).toHaveBeenCalledOnce();
    expect(result.error).toBeUndefined();
  });

  it('returns the concrete sandbox runtime initialization failure reason', async () => {
    const props = createProps();
    props.params.useAgentSandbox = true;
    getSandboxClientMock.mockRejectedValueOnce(new Error('archive upload failed'));

    let resultPromise: Promise<any> | undefined;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        resultPromise = dispatchRunAgent(props);
      }
    );
    const result = await resultPromise!;

    expect(runAgentLoopMock).not.toHaveBeenCalled();
    expect(
      props.workflowStreamResponse.mock.calls
        .map(([event]: [{ event: string; data: { phase?: string } }]) => event)
        .filter((event: { event: string }) => event.event === 'sandboxStatus')
        .map((event: { data: { phase: string } }) => event.data.phase)
    ).toEqual(['lazyInit']);
    expect(result.error?.system_error_text).toContain('archive upload failed');
  });

  it('scans edit skill infos without requiring selected skills', async () => {
    const props = createProps();
    props.params.useAgentSandbox = false;
    props.params.skills = [];
    props.params.editSkillId = 'edit_skill_1';
    props.runningAppInfo.sourceType = ChatSourceTypeEnum.skillEdit;
    props.runningAppInfo.sourceId = 'edit_skill_1';

    let result: any;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        result = dispatchRunAgent(props);
      }
    );
    await result;

    expect(getSandboxClientMock).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: 'edit_skill_1',
      userId: 'user_1',
      chatId: 'chat_1',
      onUpgrade: expect.any(Function),
      onUpgradeComplete: expect.any(Function)
    });
    expect(getAgentSkillInfosMock).toHaveBeenCalledWith({
      sandbox: expect.any(Object),
      skillDirectories: [getSandboxWorkDirectory()]
    });
    expect(injectAgentSkillFilesToSandboxMock).not.toHaveBeenCalled();

    const loopInput = runAgentLoopMock.mock.calls[0][0].input;
    const currentText = getMessageTextForTest(loopInput.messages.at(-1)?.content);
    expect(currentText).toContain('<available_skills>');
    expect(currentText).toContain('<name>Edit Skill</name>');
    expect(currentText).toContain('<location>./SKILL.md</location>');
  });

  it('injects uploaded archive and keyed image files into skill edit sandbox without overwriting existing workspace files', async () => {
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
    const workDir = getSandboxWorkDirectory();
    const opaqueImageKey =
      'chat/skillEdit/edit_skill_1/user_1/chat_1/file/0123456789abcdef0123456789abcdef.png';
    const privateBucket = global.s3BucketMap[S3Buckets.private];
    const getObjectMetadataSpy = vi
      .spyOn(privateBucket.client, 'getObjectMetadata')
      .mockResolvedValue({
        bucket: S3Buckets.private,
        key: opaqueImageKey,
        contentLength: 4,
        contentType: 'image/png',
        metadata: { originFilename: 'logo.png' }
      });
    const downloadObjectSpy = vi.spyOn(privateBucket.client, 'downloadObject').mockResolvedValue({
      bucket: S3Buckets.private,
      key: opaqueImageKey,
      body: Readable.from([Buffer.from([0x89, 0x50, 0x4e, 0x47])])
    });
    const chatSource = new S3ChatSource();
    chatSource.getFileMetadata = S3BaseBucket.prototype.getFileMetadata.bind(privateBucket);
    vi.spyOn(chatSource, 'createExternalUrl').mockImplementation(async ({ key }) => ({
      bucket: S3Buckets.private,
      key,
      url: 'https://files.example.com/signed-logo.png'
    }));
    const originalChatBucket = global.chatBucket;
    global.chatBucket = chatSource;
    const createPreviewUrlGetterSpy = vi
      .spyOn(chatS3SourceModule, 'createChatFilePreviewUrlGetter')
      .mockImplementation(actualCreateChatFilePreviewUrlGetter);

    try {
      // 模拟 ChatBox -> chats2GPTMessages -> GPTMessages2Chats -> prepareWorkflowFileContext 完整链路
      const wireMessages = chats2GPTMessages({
        messages: [
          {
            obj: ChatRoleEnum.Human,
            value: runtimePrompt2ChatsValue({
              text: '解压这个压缩包并检查图片',
              files: [
                {
                  name: 'demo.zip',
                  url: 'https://files.example.com/demo.zip',
                  type: ChatFileTypeEnum.unknown
                },
                {
                  name: 'logo.png',
                  key: opaqueImageKey,
                  url: 'https://files.example.com/uploading-logo',
                  type: ChatFileTypeEnum.image
                }
              ]
            })
          }
        ],
        reserveId: false
      });
      const parsedQuery = GPTMessages2Chats({ messages: wireMessages })[0].value;
      const prepared = await prepareWorkflowFileContext({
        query: parsedQuery as Parameters<typeof prepareWorkflowFileContext>[0]['query'],
        histories: [],
        scope: {
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: 'edit_skill_1',
          uid: 'user_1',
          chatId: 'chat_1'
        },
        maxFileAmount: 20
      });
      // 预览签发与文件登记共享单次 S3 HEAD 读取
      expect(getObjectMetadataSpy).toHaveBeenCalledTimes(1);

      // 模拟共享工作区已存在前一轮/编辑器留下的 user_files/demo.zip
      sandboxListDirectoryMock.mockResolvedValueOnce([
        {
          name: 'demo.zip',
          path: `${workDir}/user_files/demo.zip`,
          isDirectory: false,
          isFile: true
        }
      ]);

      const props = createProps();
      props.params.useAgentSandbox = false;
      props.params.skills = [];
      props.params.editSkillId = 'edit_skill_1';
      props.runningAppInfo.sourceType = ChatSourceTypeEnum.skillEdit;
      props.runningAppInfo.sourceId = 'edit_skill_1';
      props.query = prepared.query;
      props.params.fileUrlList = prepared.query
        .map((item) => item.file?.url)
        .filter((url): url is string => Boolean(url));

      let result: any;
      runWithContext(
        {
          mcpClientMemory: {},
          fileContext: prepared.fileContext
        },
        () => {
          result = dispatchRunAgent(props);
        }
      );
      await result;

      expect(sandboxListDirectoryMock).toHaveBeenCalledWith(`${workDir}/user_files`);
      expect(sandboxCreateDirectoriesMock).toHaveBeenCalledWith([`${workDir}/user_files`]);
      const writtenPaths = sandboxWriteFilesMock.mock.calls.flatMap(([files]) =>
        files.map((file: { path: string }) => file.path)
      );
      expect(writtenPaths).toEqual([
        `${workDir}/user_files/demo-1.zip`,
        `${workDir}/user_files/logo.png`
      ]);

      const loopInput = runAgentLoopMock.mock.calls[0][0].input;
      const currentText = getMessageTextForTest(loopInput.messages.at(-1)?.content);
      expect(currentText).toContain('<name>demo-1.zip</name>');
      expect(currentText).toContain('<sandboxPath>user_files/demo-1.zip</sandboxPath>');
      expect(currentText).toContain('<name>logo.png</name>');
      expect(currentText).toContain('<sandboxPath>user_files/logo.png</sandboxPath>');
    } finally {
      global.chatBucket = originalChatBucket;
      createPreviewUrlGetterSpy.mockRestore();
      getObjectMetadataSpy.mockRestore();
      downloadObjectSpy.mockRestore();
    }
  });

  it('returns the full process text across tool-calling turns without duplicating answer_delta', async () => {
    runAgentLoopMock.mockImplementationOnce(async ({ runtime }) => {
      runtime.emitEvent({
        type: 'answer_delta',
        text: '我先查询工具。'
      });
      return {
        status: 'done',
        completeMessages: [],
        assistantMessages: [
          {
            role: 'assistant',
            content: '我先查询工具。',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'search', arguments: '{}' }
              }
            ]
          },
          {
            role: 'tool',
            tool_call_id: 'call_1',
            content: 'result'
          },
          {
            role: 'assistant',
            content: 'ok'
          }
        ],
        requestIds: []
      };
    });

    let resultPromise: Promise<any>;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        resultPromise = dispatchRunAgent(createProps());
      }
    );
    const result = await resultPromise!;

    expect(result.data.answerText).toBe('我先查询工具。ok');
    expect(result[DispatchNodeResponseKeyEnum.toolResponse]).toBe('我先查询工具。ok');
    expect(
      result[DispatchNodeResponseKeyEnum.assistantResponses].filter(
        (value: any) => value.text || value.reasoning
      )
    ).toMatchObject([
      {
        text: {
          content: '我先查询工具。'
        }
      },
      {
        text: {
          content: 'ok'
        }
      }
    ]);
  });

  it.each([new UserConfigError('Invalid API key'), new Error(''), undefined])(
    'returns error output together with the original core exception: %j',
    async (error) => {
      runAgentLoopMock.mockResolvedValueOnce({
        status: 'error',
        error,
        completeMessages: [],
        assistantMessages: [],
        requestIds: [],
        finishReason: 'error',
        usages: []
      });

      let resultPromise: Promise<any>;
      runWithContext(
        {
          mcpClientMemory: {}
        },
        () => {
          resultPromise = dispatchRunAgent(createProps());
        }
      );
      const result = await resultPromise!;

      expect(Object.hasOwn(result, 'rawError')).toBe(true);
      expect(result.rawError).toBe(error);
      expect(result.error).toEqual({ system_error_text: error?.message ?? '' });
      expect(
        result[DispatchNodeResponseKeyEnum.assistantResponses].filter(
          (item: any) => !item.inputContext
        )
      ).toEqual([]);
    }
  );

  it('suppresses stream output and visible assistantResponses when isResponseAnswerText is false while preserving ask and answerText', async () => {
    const checkpointContext = createWorkflowCheckpointContext();
    const props = createProps();
    props.params.isResponseAnswerText = false;
    props.checkpointContext = checkpointContext;
    const runAgent = async () => {
      let promise: Promise<any>;
      runWithContext({ mcpClientMemory: {} }, () => {
        promise = dispatchRunAgent(props);
      });
      return promise!;
    };

    runAgentLoopMock.mockImplementationOnce(async ({ runtime }) => {
      runtime.emitEvent({ type: 'reasoning_delta', text: 'hidden reasoning' });
      runtime.emitEvent({ type: 'answer_delta', text: 'hidden answer' });
      runtime.emitEvent({
        type: 'plan_operation',
        operation: 'set_plan',
        id: 'hidden-plan-call',
        params: '{}',
        success: true,
        message: 'Plan saved',
        plan: {
          planId: 'plan_hidden',
          name: 'Hidden Plan',
          steps: [{ id: 'step-1', name: 'Work', status: 'in_progress' }]
        }
      });
      return {
        status: 'paused',
        pause: {
          toolCallId: 'call_ask_hidden',
          modelResponseId: 'resp_ask_hidden',
          interactive: {
            type: 'agentAsk',
            params: {
              toolCallId: 'call_ask_hidden',
              arguments: JSON.stringify({
                reason: 'Need user confirmation',
                blockerType: 'missing_required_input',
                questions: [
                  {
                    question: 'Continue?',
                    options: [
                      { summary: 'Yes', value: 'Yes' },
                      { summary: 'No', value: 'No' }
                    ]
                  }
                ]
              })
            }
          }
        },
        completeMessages: [],
        assistantMessages: [{ role: 'assistant', content: 'hidden answer' }],
        requestIds: []
      };
    });

    const result = await runAgent();

    expect(result[DispatchNodeResponseKeyEnum.interactive]).toEqual({
      type: 'suspended',
      pendingInterrupts: [
        expect.objectContaining({
          parentModelResponseId: 'resp_ask_hidden',
          prompt: expect.objectContaining({
            type: 'agentAsk',
            params: expect.objectContaining({ toolCallId: 'call_ask_hidden' })
          })
        })
      ]
    });
    expect(result[DispatchNodeResponseKeyEnum.assistantResponses]).toBeUndefined();
    expect(checkpointContext.snapshotScopes().root?.nodeState).toMatchObject({
      pauseReason: 'agentAsk',
      transcript: expect.arrayContaining([
        expect.objectContaining({
          obj: ChatRoleEnum.AI,
          value: expect.arrayContaining([
            expect.objectContaining({
              inputContext: expect.any(Object),
              plan: expect.objectContaining({ planId: 'plan_hidden' }),
              tools: expect.arrayContaining([
                expect.objectContaining({ id: 'hidden-plan-call', response: 'Plan saved' })
              ])
            })
          ])
        })
      ])
    });
    expect(
      props.workflowStreamResponse.mock.calls.some(([event]: [{ event: string }]) =>
        ['answer', 'toolCall', 'toolParams', 'toolResponse', 'planStatus', 'plan'].includes(
          event.event
        )
      )
    ).toBe(false);

    runAgentLoopMock.mockImplementationOnce(async ({ runtime }) => {
      runtime.emitEvent({ type: 'answer_delta', text: 'hidden answer' });
      return {
        status: 'done',
        completeMessages: [],
        assistantMessages: [{ role: 'assistant', content: 'hidden answer' }],
        requestIds: []
      };
    });
    const doneResult = await runAgent();
    expect(doneResult.data.answerText).toBe('hidden answer');
    expect(doneResult[DispatchNodeResponseKeyEnum.toolResponse]).toBe('hidden answer');
    expect(doneResult[DispatchNodeResponseKeyEnum.assistantResponses]).toBeUndefined();
  });

  it('does not append errorText to assistantResponses and marks master_agent_call errorCaptured when catchError is enabled on the node', async () => {
    const publishedResponses: any[] = [];
    const props = createProps();
    delete props.params.agent_datasetParams;
    props.node.catchError = true;
    props.nodeResponseParentId = 'workflow_agent_resp_id';
    const nodeResponseSink = {
      publish: vi.fn(async (inputs: Array<{ response: any; parentId?: string }>) => {
        publishedResponses.push(
          ...inputs.map((input) => ({
            ...input.response,
            ...(input.parentId ? { parentId: input.parentId } : {})
          }))
        );
        return inputs.map((input) => input.response);
      })
    };
    runAgentLoopMock.mockImplementationOnce(async ({ runtime }) => {
      runtime.emitEvent({
        type: 'llm_request_end',
        requestIndex: 1,
        modelName: 'gpt-5',
        requestId: 'req_failed',
        finishReason: 'error',
        error: new Error('LLM request failed'),
        usages: [],
        seconds: 0.2
      });
      return {
        status: 'error',
        error: { message: 'LLM request failed' },
        completeMessages: [],
        assistantMessages: [],
        requestIds: ['req_failed']
      };
    });

    let resultPromise: Promise<any>;
    runWithContext({ mcpClientMemory: {}, nodeResponseSink }, () => {
      resultPromise = dispatchRunAgent(props);
    });
    const result = await resultPromise!;

    expect(result.error?.system_error_text).toBe('LLM request failed');
    expect(result[DispatchNodeResponseKeyEnum.toolResponse]).toEqual({
      error: 'LLM request failed'
    });
    expect(
      result[DispatchNodeResponseKeyEnum.assistantResponses].filter(
        (item: any) => !item.inputContext
      )
    ).toEqual([]);
    expect(publishedResponses).toEqual([
      expect.objectContaining({
        moduleName: 'chat:master_agent_call',
        errorText: 'LLM request failed',
        errorCaptured: true,
        parentId: 'workflow_agent_resp_id'
      })
    ]);
    expect(props.nodeSummary).toMatchObject({
      errorCount: 0
    });
    expect(props.nodeSummary.errorText).toBeUndefined();
  });

  it('publishes Agent internal responses as current-layer top-level rows', async () => {
    const publishedResponses: any[] = [];
    const props = createProps();
    const nodeResponseSink = {
      publish: vi.fn(async (inputs: Array<{ response: any }>) => {
        publishedResponses.push(...inputs.map((input) => input.response));
        return inputs.map((input) => input.response);
      })
    };
    runAgentLoopMock.mockImplementationOnce(async ({ runtime }) => {
      runtime.emitEvent({
        type: 'llm_request_end',
        requestIndex: 1,
        modelName: 'GPT-4',
        requestId: 'req_agent',
        finishReason: 'stop',
        answerText: 'answer',
        usages: [],
        seconds: 0.1
      });
      return {
        status: 'done',
        completeMessages: [],
        assistantMessages: [],
        requestIds: []
      };
    });

    let resultPromise: Promise<any>;
    runWithContext(
      {
        mcpClientMemory: {},
        nodeResponseSink
      },
      () => {
        resultPromise = dispatchRunAgent(props);
      }
    );
    await resultPromise!;

    expect(publishedResponses).toHaveLength(1);
    expect(props).not.toHaveProperty('nodeResponseSink');
    expect(publishedResponses[0]).not.toHaveProperty('parentId');
  });

  it('routes agent runs through fastAgent and clears leftover checkpoint scope on completion', async () => {
    const checkpointContext = createWorkflowCheckpointContext();
    checkpointContext.writeNodeState({ stale: true });
    const props = createProps();
    props.checkpointContext = checkpointContext;
    runAgentLoopMock.mockResolvedValueOnce({
      status: 'done',
      completeMessages: [],
      assistantMessages: [
        {
          role: 'assistant',
          content: 'fastAgent answer'
        }
      ],
      requestIds: []
    });

    let resultPromise: Promise<any>;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        resultPromise = dispatchRunAgent(props);
      }
    );
    const result = await resultPromise!;

    expect(result.data.answerText).toBe('fastAgent answer');
    expect(checkpointContext.snapshotScopes().root).toBeUndefined();
  });

  it('restores the latest unfinished plan from full histories without memory', async () => {
    const props = createProps();
    props.histories[props.histories.length - 1].value.push({
      plan: {
        planId: 'plan_resume',
        name: 'Resume after failure',
        steps: [
          {
            id: 'step_resume',
            name: 'Continue unfinished work',
            status: 'in_progress'
          }
        ]
      }
    });
    runAgentLoopMock.mockResolvedValueOnce({
      status: 'done',
      completeMessages: [],
      assistantMessages: [{ role: 'assistant', content: 'continued' }],
      requestIds: []
    });

    let resultPromise: Promise<any>;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        resultPromise = dispatchRunAgent(props);
      }
    );
    const result = await resultPromise!;

    expect(result[DispatchNodeResponseKeyEnum.rewriteHistories]).toBeUndefined();
    expect(runAgentLoopMock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          activePlan: {
            planId: 'plan_resume',
            name: 'Resume after failure',
            steps: [
              {
                id: 'step_resume',
                name: 'Continue unfinished work',
                status: 'in_progress'
              }
            ]
          }
        })
      })
    );
  });

  it('resumes a multi-question agentAsk with answers in form order', async () => {
    const props = createProps();
    const askPrompt = {
      type: 'agentAsk' as const,
      params: {
        toolCallId: 'call_ask',
        arguments: JSON.stringify({
          reason: 'Need confirmation',
          blockerType: 'user_choice',
          questions: [
            {
              question: 'First?',
              options: [
                { summary: 'A', value: 'A' },
                { summary: 'B', value: 'B' }
              ]
            },
            {
              question: 'Second?',
              options: [
                { summary: 'C', value: 'C' },
                { summary: 'D', value: 'D' }
              ]
            }
          ]
        })
      }
    };
    const askInterrupt = {
      interruptId: 'int_call_ask',
      scopePath: 'root',
      rootEntryNodeId: 'agent_node',
      sourceNodeId: 'agent_node',
      priority: 1 as const,
      prompt: askPrompt
    };
    const transcript = [
      ...props.histories.slice(0, -1),
      {
        ...props.histories.at(-1),
        value: [
          {
            modelResponseId: 'ask-response',
            toolCallIds: ['call_ask'],
            interactive: {
              ...askPrompt,
              interruptId: askInterrupt.interruptId,
              status: 'pending'
            }
          }
        ]
      }
    ];
    props.checkpointContext = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: {
          root: {
            nodeState: {
              transcript,
              pauseReason: 'agentAsk',
              originalUserChatInput: '当前问题'
            }
          }
        },
        pendingInterrupts: [askInterrupt]
      },
      answeringInterrupt: askInterrupt
    });
    props.query = runtimePrompt2ChatsValue({
      text: JSON.stringify({ answers: ['A', ''] })
    });
    runAgentLoopMock.mockResolvedValueOnce({
      status: 'done',
      completeMessages: [],
      assistantMessages: [{ role: 'assistant', content: 'continued answer' }],
      requestIds: []
    });

    let resultPromise: Promise<any>;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        resultPromise = dispatchRunAgent(props);
      }
    );
    await resultPromise!;

    expect(runAgentLoopMock).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: 'tool',
              tool_call_id: 'call_ask',
              content: '## First?\n\n回答：A\n\n## Second?\n\n回答：未回答'
            })
          ])
        })
      })
    );
  });

  it('saves and restores child fastAgent transcript via checkpointContext across ask_user pause and resume', async () => {
    const askArguments = JSON.stringify({
      reason: '需要确认侧重点',
      blockerType: 'user_choice',
      questions: [
        {
          question: '请问侧重哪个方向？',
          options: [
            { summary: '功能定位', value: '功能定位' },
            { summary: '技术架构', value: '技术架构' }
          ]
        }
      ]
    });
    const askInteractive = {
      type: 'agentAsk' as const,
      params: {
        toolCallId: 'call_child_ask',
        arguments: askArguments
      }
    };
    const childPlan = {
      planId: 'plan_child_1',
      name: 'Child Subtask Plan',
      steps: [{ id: 'step_1', name: 'Analyze architecture', status: 'in_progress' as const }]
    };

    // Turn 1: 父 ToolCall 调用子 Agent，子 Agent 触发 ask_user 暂停
    const turn1Checkpoint = createWorkflowCheckpointContext();
    const turn1Props = createProps();
    turn1Props.histories = [];
    turn1Props.params.userChatInput = '[SUBTASK_PAYLOAD_9527] 请处理子任务：介绍 FastGPT';
    turn1Props.checkpointContext = turn1Checkpoint;

    runAgentLoopMock.mockImplementationOnce(async ({ runtime }) => {
      runtime.emitEvent({
        type: 'answer_delta',
        text: '先确认一下方向。'
      });
      runtime.emitEvent({
        type: 'plan_operation',
        operation: 'set_plan',
        id: 'call_child_plan',
        params: '{"name":"Child Subtask Plan"}',
        success: true,
        message: 'Plan saved',
        plan: childPlan
      });
      runtime.emitEvent({
        type: 'tool_interactive',
        call: {
          id: 'call_child_ask',
          type: 'function',
          function: { name: 'ask_user', arguments: askArguments }
        },
        interactive: askInteractive
      });
      return {
        status: 'paused',
        pause: {
          toolCallId: 'call_child_ask',
          interactive: askInteractive
        },
        completeMessages: [],
        assistantMessages: [{ role: 'assistant', content: '先确认一下方向。' }],
        requestIds: ['req_child_1']
      };
    });

    const turn1Result = await runWithContext({ mcpClientMemory: {} }, () =>
      dispatchRunAgent(turn1Props)
    );
    const suspendPayload = turn1Result[DispatchNodeResponseKeyEnum.interactive];
    expect(suspendPayload).toEqual({
      type: 'suspended',
      pendingInterrupts: [
        expect.objectContaining({
          prompt: askInteractive
        })
      ]
    });
    const pendingInterrupt = (suspendPayload as any).pendingInterrupts[0];
    const savedScopes = JSON.parse(JSON.stringify(turn1Checkpoint.snapshotScopes()));
    expect(savedScopes.root?.nodeState).toMatchObject({
      pauseReason: 'agentAsk',
      activePlan: childPlan
    });

    // Turn 2: 通过 checkpointContext 恢复子 Agent 自身 transcript（不受父级 histories 污染）
    const turn2Checkpoint = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: savedScopes,
        pendingInterrupts: [pendingInterrupt]
      },
      answeringInterrupt: pendingInterrupt
    });
    const turn2Props = createProps();
    turn2Props.params.userChatInput = '[SUBTASK_PAYLOAD_9527] 请处理子任务：介绍 FastGPT';
    turn2Props.checkpointContext = turn2Checkpoint;
    turn2Props.query = runtimePrompt2ChatsValue({
      text: JSON.stringify({ answers: ['技术架构'] })
    });
    turn2Props.histories = [
      {
        dataId: 'parent_human_1',
        obj: ChatRoleEnum.Human,
        value: runtimePrompt2ChatsValue({ text: '父流程原始问题' })
      }
    ];

    runAgentLoopMock.mockResolvedValueOnce({
      status: 'done',
      completeMessages: [],
      assistantMessages: [{ role: 'assistant', content: '子任务完成：技术架构介绍' }],
      requestIds: ['req_child_2']
    });

    const turn2Result = await runWithContext({ mcpClientMemory: {} }, () =>
      dispatchRunAgent(turn2Props)
    );

    const turn2Input = runAgentLoopMock.mock.calls[1][0].input;
    expect(turn2Input.activePlan).toEqual(childPlan);
    expect(getMessageTextForTest(turn2Input.messages[0].content)).toContain(
      '[SUBTASK_PAYLOAD_9527] 请处理子任务：介绍 FastGPT'
    );
    expect(getMessageTextForTest(turn2Input.messages[0].content)).not.toContain('父流程原始问题');
    expect(turn2Input.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'assistant',
          tool_calls: expect.arrayContaining([
            expect.objectContaining({
              id: 'call_child_ask',
              function: expect.objectContaining({ name: 'ask_user' })
            })
          ])
        }),
        expect.objectContaining({
          role: 'tool',
          tool_call_id: 'call_child_ask',
          content: '## 请问侧重哪个方向？\n\n回答：技术架构'
        })
      ])
    );
    expect(turn2Result.data?.answerText).toBe('先确认一下方向。子任务完成：技术架构介绍');
    expect(turn2Result[DispatchNodeResponseKeyEnum.toolResponse]).toBe(
      '先确认一下方向。子任务完成：技术架构介绍'
    );
    expect(
      turn2Result[DispatchNodeResponseKeyEnum.assistantResponses]?.filter((item: any) => item.text)
    ).toEqual([
      {
        text: {
          content: '子任务完成：技术架构介绍'
        }
      }
    ]);
    expect(turn2Checkpoint.snapshotScopes().root).toBeUndefined();
  });

  it('ignores invalid stored checkpoint nodeState on resume and overwrites it on re-pause', async () => {
    const askInterrupt = {
      interruptId: 'int_ask_1',
      scopePath: 'root',
      rootEntryNodeId: 'agent_node',
      sourceNodeId: 'agent_node',
      priority: 1 as const,
      prompt: {
        type: 'agentAsk' as const,
        params: {
          toolCallId: 'call_ask_1',
          arguments: JSON.stringify({
            reason: '',
            blockerType: 'user_choice',
            questions: [{ question: 'Need confirmation', options: [] }]
          })
        }
      }
    };
    const checkpointContext = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: {
          root: { nodeState: { pauseReason: 'invalid', transcript: 'broken' } as any }
        },
        pendingInterrupts: [askInterrupt]
      },
      answeringInterrupt: askInterrupt
    });
    const props = createProps();
    props.checkpointContext = checkpointContext;
    runAgentLoopMock.mockResolvedValueOnce({
      status: 'paused',
      pause: {
        toolCallId: 'call_ask_2',
        interactive: {
          type: 'agentAsk',
          params: {
            toolCallId: 'call_ask_2',
            arguments: JSON.stringify({
              reason: 'Need another confirmation',
              blockerType: 'missing_required_input',
              questions: [
                {
                  question: 'Confirm again?',
                  options: [
                    { summary: 'Yes', value: 'Yes' },
                    { summary: 'No', value: 'No' }
                  ]
                }
              ]
            })
          }
        }
      },
      completeMessages: [],
      assistantMessages: [],
      requestIds: []
    });

    const result = await runWithContext({ mcpClientMemory: {} }, () => dispatchRunAgent(props));

    const callArg = runAgentLoopMock.mock.calls[0][0];
    expect(callArg.input.messages.length).toBeGreaterThan(0);
    expect(checkpointContext.snapshotScopes().root?.nodeState).toMatchObject({
      pauseReason: 'agentAsk',
      transcript: expect.any(Array)
    });
    expect(result[DispatchNodeResponseKeyEnum.interactive]).toEqual({
      type: 'suspended',
      pendingInterrupts: [
        expect.objectContaining({
          prompt: expect.objectContaining({
            params: expect.objectContaining({ toolCallId: 'call_ask_2' })
          })
        })
      ]
    });
  });

  it('slices per-step deltas, preserves base requestMessages in nextTranscript, and syncs re-signed interruptIds on batch sub-tool resume', async () => {
    const makeSubInterrupt = (id: string, toolCallId: string) => ({
      interruptId: id,
      scopePath: `root/${toolCallId}/sub`,
      rootEntryNodeId: 'agent_node',
      sourceNodeId: `node_${toolCallId}`,
      parentToolCallId: toolCallId,
      priority: 1 as const,
      prompt: {
        type: 'userSelect' as const,
        params: { description: id, userSelectOptions: [{ key: 'y', value: 'Yes' }] }
      }
    });
    const int1 = makeSubInterrupt('int_tool_1', 'call_tool_1');
    const int2 = makeSubInterrupt('int_tool_2', 'call_tool_2');
    const int3 = makeSubInterrupt('int_tool_3', 'call_tool_3');
    const int4Old = makeSubInterrupt('int_tool_4_old', 'call_tool_4');
    const int4Resigned = makeSubInterrupt('int_tool_4_resigned', 'call_tool_4');
    const repausedInt3 = makeSubInterrupt('int_tool_3_next', 'call_tool_3');

    const checkpointContext = createWorkflowCheckpointContext({
      checkpoint: {
        scopes: {
          root: {
            nodeState: {
              pauseReason: 'tool',
              transcript: [
                {
                  dataId: 'u_1',
                  obj: ChatRoleEnum.Human,
                  value: [{ text: { content: 'run tools' } }]
                },
                {
                  dataId: 'a_1',
                  obj: ChatRoleEnum.AI,
                  value: [{ text: { content: 'prior-text' } }]
                }
              ],
              // call_tool_4 在 nodeState 仍残留欠费前的旧 ID，而权威 pendingInterrupts 已重签为 int_tool_4_resigned
              queuedPausedTools: [
                {
                  toolCallId: 'call_tool_1',
                  modelResponseId: 'resp_tool_1',
                  functionName: 'sub_worker',
                  interrupts: [int1]
                },
                { toolCallId: 'call_tool_2', interrupts: [int2] },
                { toolCallId: 'call_tool_3', interrupts: [int3] },
                { toolCallId: 'call_tool_4', interrupts: [int4Old] }
              ]
            }
          }
        },
        pendingInterrupts: [int1, int2, int3, int4Resigned]
      },
      answeringInterrupts: [
        { entry: int1, payload: 'Yes' },
        { entry: int2, payload: 'Yes' },
        { entry: int3, payload: 'Yes' }
      ]
    });

    const props = createProps();
    props.checkpointContext = checkpointContext;
    const seenStepInputs: string[][] = [];
    const seenChildrenParams: Array<
      { toolCallId: string; modelResponseId?: string; functionName?: string } | undefined
    > = [];
    const makeStepImpl =
      (
        text: string,
        pause?: {
          toolCallId: string;
          modelResponseId?: string;
          functionName?: string;
          interactive: ReturnType<typeof makeSubInterrupt>[];
        }
      ) =>
      async ({
        runtime,
        input
      }: {
        runtime: { emitEvent: (evt: AgentLoopEvent) => void };
        input: {
          messages: ChatCompletionMessageParam[];
          childrenInteractiveParams?: {
            toolCallId: string;
            modelResponseId?: string;
            functionName?: string;
          };
        };
      }) => {
        seenStepInputs.push(input.messages.map((m) => getMessageTextForTest(m.content)));
        seenChildrenParams.push(input.childrenInteractiveParams);
        runtime.emitEvent({ type: 'answer_delta', text });
        return {
          status: pause ? ('paused' as const) : ('done' as const),
          ...(pause ? { pause } : {}),
          completeMessages: [],
          assistantMessages: [{ role: 'assistant' as const, content: text }],
          requestIds: []
        };
      };

    runAgentLoopMock
      .mockImplementationOnce(makeStepImpl('step-0-text'))
      .mockImplementationOnce(makeStepImpl('step-1-text'))
      .mockImplementationOnce(
        makeStepImpl('step-2-text', {
          toolCallId: 'call_tool_3',
          modelResponseId: 'resp_tool_3',
          functionName: 'sub_worker',
          interactive: [repausedInt3]
        })
      );

    const res = await runWithContext({ mcpClientMemory: {} }, () => dispatchRunAgent(props));

    expect(seenChildrenParams[0]).toMatchObject({
      toolCallId: 'call_tool_1',
      modelResponseId: 'resp_tool_1',
      functionName: 'sub_worker'
    });

    // step 2 看到的累计输入中 step-0-text 只能出现 1 次；nextTranscript 中每步正文仅出现 1 次
    const step2Joined = seenStepInputs[2]?.join('\n') ?? '';
    expect(step2Joined.match(/step-0-text/g) ?? []).toHaveLength(1);
    expect(step2Joined.match(/step-1-text/g) ?? []).toHaveLength(1);

    const savedState = checkpointContext.snapshotScopes().root?.nodeState as {
      transcript: Array<{
        obj: string;
        value: Array<{ text?: { content?: string }; toolResponses?: unknown[] }>;
      }>;
      queuedPausedTools: Array<{
        toolCallId: string;
        modelResponseId?: string;
        functionName?: string;
        interrupts: Array<{ interruptId: string }>;
      }>;
    };
    // 子工具恢复二次暂停时必须合并进既有 AI 消息，绝不追加第二条未合并 AI 消息
    expect(savedState.transcript.filter((msg) => msg.obj === ChatRoleEnum.AI)).toHaveLength(1);
    const savedJoined = savedState.transcript
      .flatMap((msg) => msg.value.map((v) => v.text?.content ?? ''))
      .join('\n');
    expect(savedJoined.match(/step-0-text/g) ?? []).toHaveLength(1);
    expect(savedJoined.match(/step-1-text/g) ?? []).toHaveLength(1);
    expect(savedJoined.match(/step-2-text/g) ?? []).toHaveLength(1);

    // 残余暂停工具 call_tool_4 的回传与落盘 ID 均已对齐权威重签后的 int_tool_4_resigned，绝不复活旧 ID
    const returnedInteractive = res[DispatchNodeResponseKeyEnum.interactive] as {
      type: string;
      pendingInterrupts: Array<{ interruptId: string }>;
    };
    expect(returnedInteractive.pendingInterrupts.map((e) => e.interruptId)).toEqual([
      'int_tool_3_next',
      'int_tool_4_resigned'
    ]);
    expect(
      savedState.queuedPausedTools.find((t) => t.toolCallId === 'call_tool_4')?.interrupts[0]
        ?.interruptId
    ).toBe('int_tool_4_resigned');
    expect(savedState.queuedPausedTools.find((t) => t.toolCallId === 'call_tool_3')).toMatchObject({
      modelResponseId: 'resp_tool_3',
      functionName: 'sub_worker'
    });

    // 暂停前含非空暂态输出的 tools[] 仍能经 resolvePausedToolOwnershipFromValues 恢复完整 modelResponseId + functionName
    expect(
      resolvePausedToolOwnershipFromValues(
        [
          {
            modelResponseId: 'resp_transient',
            toolCallIds: ['call_transient'],
            tools: [
              {
                id: 'call_transient',
                functionName: 'plugin_workflow',
                toolName: 'Plugin',
                toolAvatar: '',
                params: '{}',
                response: 'Waiting for user confirmation'
              }
            ]
          }
        ],
        'call_transient'
      )
    ).toEqual({
      modelResponseId: 'resp_transient',
      functionName: 'plugin_workflow'
    });
  });

  it('keeps reasoning with hideReason when reasoning display is disabled', async () => {
    const props = createProps();
    props.params.aiChatReasoning = false;
    runAgentLoopMock.mockResolvedValueOnce({
      status: 'done',
      completeMessages: [],
      assistantMessages: [
        {
          role: 'assistant',
          content: 'ok',
          reasoning_content: 'hidden thinking'
        }
      ],
      requestIds: []
    });

    let resultPromise: Promise<any>;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        resultPromise = dispatchRunAgent(props);
      }
    );
    const result = await resultPromise!;

    expect(
      result[DispatchNodeResponseKeyEnum.assistantResponses].filter(
        (value: any) => value.text || value.reasoning
      )
    ).toEqual([
      {
        reasoning: {
          content: 'hidden thinking'
        },
        hideReason: true,
        text: {
          content: 'ok'
        }
      }
    ]);
  });

  it.each([
    {
      name: 'the app disables sandbox',
      configure: (props: ReturnType<typeof createProps>) => {
        props.params.useAgentSandbox = false;
        props.params.skills = [{ skillId: 'skill_1', name: 'Report' }];
      }
    },
    {
      name: 'the system disables sandbox',
      configure: (props: ReturnType<typeof createProps>) => {
        props.params.useAgentSandbox = true;
        props.params.skills = [{ skillId: 'skill_1', name: 'Report' }];
        getTestInstanceConfig().subservice.agentSandbox.enabled = false;
      }
    }
  ])('continues without sandbox or skills when $name', async ({ configure }) => {
    const props = createProps();
    configure(props);

    let promise: any;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        promise = dispatchRunAgent(props);
      }
    );
    const result = await promise;

    expect(result.error).toBeUndefined();
    expect(result.data.answerText).toBe('ok');
    expect(getSandboxClientMock).not.toHaveBeenCalled();
    expect(injectAgentSkillFilesToSandboxMock).not.toHaveBeenCalled();
    expect(runAgentLoopMock).toHaveBeenCalledOnce();

    const loopInput = runAgentLoopMock.mock.calls[0][0].input;
    expect(loopInput.systemPrompt).not.toContain('<sandbox_capability>');
    expect(getMessageTextForTest(loopInput.messages.at(-1)?.content)).not.toContain(
      '<available_skills>'
    );
    expect(runAgentLoopMock.mock.calls[0][0].runtime.systemTools.sandbox).toBeUndefined();
  });

  it('keeps Skill Edit sandbox dependency blocking when the system disables sandbox', async () => {
    const props = createProps();
    props.runningAppInfo.sourceType = ChatSourceTypeEnum.skillEdit;
    props.runningAppInfo.sourceId = 'skill_1';
    props.params.editSkillId = 'skill_1';
    getTestInstanceConfig().subservice.agentSandbox.enabled = false;

    let promise: Promise<any>;
    runWithContext(
      {
        mcpClientMemory: {}
      },
      () => {
        promise = dispatchRunAgent(props);
      }
    );
    const result = await promise!;

    expect(result.error?.system_error_text).toBe(
      'common:code_error.sandbox_error.agent_sandbox_permission_denied'
    );
    expect(getSandboxClientMock).not.toHaveBeenCalled();
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });

  it('keeps internal steps flattened in Simple Mode (ChatAgent) while wrapping them under the Agent node in Workflow Mode', async () => {
    const emitStepAndFinish = async ({ runtime }: any) => {
      runtime.emitEvent({
        type: 'llm_request_end',
        requestIndex: 1,
        modelName: 'gpt-5',
        requestId: 'req_1',
        finishReason: 'stop',
        answerText: 'done answer',
        usages: [],
        seconds: 0.5
      });
      return {
        status: 'done',
        completeMessages: [],
        assistantMessages: [{ role: 'assistant', content: 'done answer' }],
        requestIds: ['req_1']
      };
    };

    // 1. Simple Mode (has agent_datasetParams): no parentId, no outer nodeResponse
    const simplePublished: Array<{ response: any; parentId?: string }> = [];
    const simpleProps = createProps();
    simpleProps.nodeResponseParentId = 'simple_agent_resp_id';
    const simpleSink = {
      publish: vi.fn(async (entries: Array<{ response: any; parentId?: string }>) => {
        simplePublished.push(...entries);
        return entries.map((entry: any) => entry.response);
      })
    };
    runAgentLoopMock.mockImplementationOnce(emitStepAndFinish);

    const simpleResult = await runWithContext(
      { mcpClientMemory: {}, nodeResponseSink: simpleSink },
      () => dispatchRunAgent(simpleProps)
    );
    expect(simplePublished).toHaveLength(1);
    expect(simplePublished[0].response.parentId).toBeUndefined();
    expect(simpleResult[DispatchNodeResponseKeyEnum.nodeResponse]).toBeUndefined();

    // 2. Workflow Mode (no agent_datasetParams, even when agent_datasetSelectList is configured): steps attach to nodeResponseParentId, returns outer nodeResponse
    const workflowPublished: Array<{ response: any; parentId?: string }> = [];
    const workflowProps = createProps();
    delete workflowProps.params.agent_datasetParams;
    workflowProps.params.agent_datasetSelectList = [
      {
        datasetId: 'dataset_1',
        avatar: 'avatar',
        name: '产品知识库',
        vectorModel: {
          model: 'text-embedding-3-small'
        }
      }
    ];
    workflowProps.nodeResponseParentId = 'workflow_agent_resp_id';
    const workflowSink = {
      publish: vi.fn(async (entries: Array<{ response: any; parentId?: string }>) => {
        workflowPublished.push(...entries);
        return entries.map((entry: any) => entry.response);
      })
    };
    runAgentLoopMock.mockImplementationOnce(emitStepAndFinish);

    const workflowResult = await runWithContext(
      { mcpClientMemory: {}, nodeResponseSink: workflowSink },
      () => dispatchRunAgent(workflowProps)
    );
    expect(workflowPublished).toHaveLength(1);
    expect(workflowPublished[0].response.parentId).toBe('workflow_agent_resp_id');
    expect(workflowResult[DispatchNodeResponseKeyEnum.nodeResponse]).toEqual({
      model: 'gpt-5',
      query: '当前问题',
      textOutput: 'done answer',
      childResponseCount: 1
    });
  });

  it('reuses the parent conversation sandbox without emitting root sandboxStatus when running as a nested child agent', async () => {
    const props = createProps();
    props.params.useAgentSandbox = true;
    props.runningAppInfo = {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'child_chat_agent_id',
      teamId: 'team_1',
      tmbId: 'tmb_1',
      name: 'Child ChatAgent',
      isChildApp: true
    };

    let promise: Promise<any>;
    runWithContext(
      {
        mcpClientMemory: {},
        workflowStreamResponse: props.workflowStreamResponse,
        sandboxContext: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: 'parent_app_id',
          teamId: 'team_1',
          userId: 'user_1',
          chatId: 'chat_1'
        }
      },
      () => {
        promise = dispatchRunAgent(props);
      }
    );
    const result = await promise!;

    expect(result.error).toBeUndefined();
    expect(getSandboxClientMock).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'parent_app_id',
      userId: 'user_1',
      chatId: 'chat_1',
      onUpgrade: expect.any(Function),
      onUpgradeComplete: expect.any(Function)
    });
    expect(
      props.workflowStreamResponse.mock.calls.filter(
        ([event]: [{ event?: string }]) => event?.event === 'sandboxStatus'
      )
    ).toEqual([]);
  });

  it('filters inherited tools against the Agent runtime', async () => {
    const { dispatchRunAgent } = await import('@fastgpt/service/core/workflow/dispatch/ai/agent');
    getAgentRuntimeToolsMock.mockResolvedValueOnce([
      {
        type: 'tool',
        id: 'weather_tool',
        name: 'Weather',
        avatar: '',
        params: {},
        requestSchema: { type: 'function', function: { name: 'weather_tool' } }
      }
    ]);
    const allowed = ['update_plan', 'dataset_search', 'weather_tool', 'read_files'];
    const props = createProps();
    props.histories.push({
      obj: ChatRoleEnum.AI,
      value: [
        {
          tools: [...allowed, 'other_tool', 'sandbox_shell'].map((name) => ({
            id: name,
            functionName: name,
            params: '{}',
            response: name
          }))
        }
      ]
    });

    await runWithContext({ mcpClientMemory: {} }, () => dispatchRunAgent(props));

    const messages: ChatCompletionMessageParam[] = runAgentLoopMock.mock.calls[0][0].input.messages;
    const toolNames = messages
      .filter((msg) => msg.role === 'assistant')
      .flatMap((msg) => msg.tool_calls?.map((call) => call.function.name) ?? []);
    expect(toolNames).toEqual(allowed);
    expect(messages.filter((msg) => msg.role === 'tool').map((msg) => msg.tool_call_id)).toEqual(
      allowed
    );
  });

  describe('WorkflowQueue error response deduplication & OTel span status', () => {
    type LoopRt = { emitEvent: (event: AgentLoopEvent) => void };
    type RunOpts = Partial<
      Pick<
        Parameters<typeof runWf>[0],
        'nodeResponseSink' | 'workflowStreamResponse' | 'stepMemoContext'
      >
    > & { catchError?: boolean; withStart?: boolean };
    const runWf = createTestWorkflowDispatch(runWorkflowWithoutContext, { newWorkflow: true });
    const teamId = '654a4107c32f3bf5f998452f';
    const sourceId = '67e0d5535c02d1d5cdede721';
    const master = 'chat:master_agent_call';
    const app = { teamId, sourceType: ChatSourceTypeEnum.app, sourceId };
    const user = {
      username: 'u',
      teamName: 't',
      memberName: 'm',
      contact: '',
      teamId,
      tmbId: 't',
      hasVerifiedMember: true
    };
    const baseNode = { name: 'Agent', avatar: '', isEntry: true, inputs: [], outputs: [] };
    const hid = [FlowNodeInputTypeEnum.hidden];
    const mkIn = (k: string, value: unknown) => ({ key: k, label: k, renderTypeList: hid, value });
    const meta = { usages: [], seconds: 0.1 };
    const emitLlm = (rt: LoopRt, fr: 'stop' | 'tool_calls' | 'error', error?: unknown, i = 1) =>
      rt.emitEvent({
        type: 'llm_request_end',
        requestIndex: i,
        modelName: 'gpt-5',
        requestId: `r${i}`,
        finishReason: fr,
        ...meta,
        ...(error ? { error } : {})
      });
    const emitTool = (rt: LoopRt, id: string, err?: string) =>
      rt.emitEvent({
        type: 'tool_run_end',
        call: { id, type: 'function', function: { name: 'search', arguments: '{}' } },
        response: err ?? 'ok',
        ...(err ? { errorMessage: err } : {}),
        ...meta
      });
    const loopRes = (error?: unknown, text?: string) => ({
      status: error ? 'error' : 'done',
      ...(error ? { error } : {}),
      completeMessages: [],
      assistantMessages: text ? [{ role: 'assistant', content: text }] : [],
      requestIds: ['r1']
    });
    const runAgentInQueue = async (flat: boolean, opts: RunOpts = {}) => {
      const pub = vi.fn(async (r: WorkflowNodeResponseInput[]) => r.map((x) => x.response));
      const inputs = [
        mkIn(NodeInputKeyEnum.userChatInput, 'q'),
        mkIn(NodeInputKeyEnum.aiModelId, 'gpt-5'),
        ...(flat ? [mkIn(NodeInputKeyEnum.datasetParams, { datasets: [] })] : [])
      ];
      const agent = {
        ...baseNode,
        nodeId: 'a',
        flowNodeType: FlowNodeTypeEnum.agent,
        isEntry: !opts.withStart,
        catchError: Boolean(opts.catchError),
        inputs
      };
      const start = { ...baseNode, nodeId: 's', flowNodeType: FlowNodeTypeEnum.workflowStart };
      const st = 'waiting' as const;
      const edge = { source: 's', target: 'a', sourceHandle: 's', targetHandle: 'a', status: st };
      const result = await runWf({
        apiVersion: 'v2',
        mode: 'chat',
        timezone: 'Asia/Shanghai',
        uid: 'u',
        chatId: 'c',
        responseChatItemId: 'i',
        stream: false,
        runningAppInfo: { ...app, tmbId: 't', name: 'App' },
        runningUserInfo: user,
        externalProvider: {},
        histories: [],
        query: runtimePrompt2ChatsValue({ text: 'q' }),
        runtimeNodes: opts.withStart ? [start, agent] : [agent],
        runtimeEdges: opts.withStart ? [edge] : [],
        workflowStreamResponse: opts.workflowStreamResponse,
        ...(opts.stepMemoContext ? { stepMemoContext: opts.stepMemoContext } : {}),
        nodeResponseSink: opts.nodeResponseSink ?? { hasOutput: true, publish: pub }
      });
      return { pub: pub.mock.calls.flatMap(([r]) => r.map((x) => x.response)), result };
    };

    it.each([
      ['ok', undefined, false, 'ok'],
      ['system error', new Error('upstream 500'), false, 'error'],
      ['UserConfigError', new UserConfigError('Invalid key'), false, 'unset'],
      ['mid-loop throw after LLM error', new Error('stream aborted'), true, 'error']
    ] as const)(
      'flat chatAgent %s publishes master_agent_call once with 3-way OTel span status',
      async (_label, error, throws, span) => {
        const t = trace.getTracer('test');
        const [step, run] = [t.startSpan('workflow.step'), t.startSpan('workflow.run')];
        const attr = vi.spyOn(step, 'setAttribute');
        const status = vi.spyOn(step, 'setStatus');
        const spanSpy = vi
          .spyOn(Tracing, 'withActiveSpan')
          .mockImplementation(async (o, fn) => fn(o.name === 'workflow.step' ? step : run));
        runAgentLoopMock.mockImplementationOnce(async ({ runtime }) => {
          emitLlm(runtime, error ? 'error' : 'stop', error);
          if (throws) throw new Error('post-llm crash');
          return loopRes(error);
        });
        try {
          const { pub, result } = await runAgentInQueue(true);
          const errOpt = error ? { errorText: error.message } : {};
          const want = { moduleName: master, moduleType: FlowNodeTypeEnum.agent, ...errOpt };
          expect(pub).toMatchObject([want]);
          const sum = result.workflowRuntimeSummary;
          expect([pub[0].parentId, sum.errorCount]).toEqual([undefined, error ? 1 : 0]);
          const errAttr = span === 'error' ? [['fastgpt.workflow.step.error', true]] : [];
          const msg = throws ? 'post-llm crash' : error?.message;
          const stMap = {
            ok: [{ code: SpanStatusCode.OK }],
            error: [{ code: SpanStatusCode.ERROR, message: msg }],
            unset: []
          };
          expect([attr.mock.calls, status.mock.calls.flat()]).toEqual([errAttr, stMap[span]]);
        } finally {
          step.end();
          run.end();
          spanSpy.mockRestore();
        }
      }
    );

    it.each([
      ['pre-LLM moderation', 1, MODERATION_BLOCKED_ERROR_MESSAGE],
      ['pre-LLM throw', 1, 'pre-loop crash'],
      ['post-step-1 tool error + non-LLM abort', 3, 'max steps']
    ] as const)('flat chatAgent synthesizes fallback Agent row on %s', async (kind, count, err) => {
      const mod = { isBlocked: true, aborted: false, blockErrorMessage: err };
      const spy =
        kind === 'pre-LLM moderation'
          ? vi.spyOn(modelInputModeration, 'checkModelContextModeration').mockResolvedValueOnce(mod)
          : undefined;
      if (kind === 'pre-LLM throw') runAgentLoopMock.mockRejectedValueOnce(new Error(err));
      if (kind === 'post-step-1 tool error + non-LLM abort') {
        runAgentLoopMock.mockImplementationOnce(async ({ runtime }) => {
          emitLlm(runtime, 'tool_calls');
          emitTool(runtime, 'c1', 'tool failed');
          return loopRes(new Error(err));
        });
      }
      try {
        const { pub, result } = await runAgentInQueue(true);
        expect(pub).toHaveLength(count);
        expect(pub.at(-1)).toMatchObject({ nodeId: 'a', moduleName: 'Agent', errorText: err });
        expect(result.workflowRuntimeSummary).toMatchObject({ errorCount: 1, errorText: err });
      } finally {
        spy?.mockRestore();
      }
    });

    it.each([
      'item5-llm-error',
      'item5-tool-then-done',
      'item5-tool-then-error',
      'item5-tool-then-pause',
      'item5-ordinary-degrade'
    ] as const)(
      'flat chatAgent workflowStart->Agent propagates batch=5 6225 and degrades ordinary failure (%s)',
      async (scenario) => {
        const isOrdinary = scenario === 'item5-ordinary-degrade';
        const isDone = scenario === 'item5-tool-then-done' || isOrdinary;
        const first6225 = new DbTransactionOutcomeUnknownError(new Error('ack-1'));
        const batches: string[][] = [];
        const createMany = async ({ items }: { items: readonly { data: { id: string } }[] }) => {
          batches.push(items.map((x) => x.data.id));
          if (isOrdinary && batches.length <= 4) throw new Error('transient db write error');
          if (!isOrdinary && batches.length === 1) throw first6225;
          return items.length;
        };
        const flow: Record<string, unknown>[] = [];
        const sse: WorkflowResponseType = (e) => {
          const isFlow = e.event === SseResponseEventEnum.flowNodeResponse;
          if (isFlow && typeof e.data === 'object' && e.data) flow.push(e.data);
        };
        const wBase = { ...app, chatId: 'c', chatItemDataId: 'i' };
        const writer = createWorkflowNodeResponseWriter({
          ...wBase,
          guardParentChat: false,
          repo: { createMany }
        });
        const sink = createWorkflowEntryNodeResponseSink({ writer, apiVersion: 'v2' });
        const memoCtx = new WorkflowStepMemoContext({
          ...app,
          runId: `run-${scenario}`,
          epoch: 1,
          chatId: 'c',
          responseChatItemId: 'i',
          canPersistMemos: true
        });
        const saveMemoSpy = vi.spyOn(memoCtx, 'saveMemo').mockResolvedValue(true);
        const err = new Error('upstream 500');
        const isPause = scenario === 'item5-tool-then-pause';
        runAgentLoopMock.mockImplementationOnce(async ({ runtime }) => {
          emitLlm(runtime, 'tool_calls', undefined, 1);
          emitTool(runtime, 'c1');
          emitLlm(runtime, 'tool_calls', undefined, 2);
          if (scenario !== 'item5-llm-error') emitTool(runtime, 'c2');
          if (isPause) {
            return {
              ...loopRes(undefined, 'done'),
              status: 'paused' as const,
              pause: {
                toolCallId: 'c_ask',
                interactive: {
                  type: 'agentAsk',
                  params: {
                    toolCallId: 'c_ask',
                    arguments:
                      '{"reason":"confirm","blockerType":"missing_required_input","question":"Ok?","options":["Yes","No"]}'
                  }
                }
              }
            };
          }
          emitLlm(runtime, isDone ? 'stop' : 'error', isDone ? undefined : err, 3);
          return isDone ? loopRes(undefined, 'done') : loopRes(err);
        });
        const runOpts = {
          withStart: true,
          nodeResponseSink: sink,
          workflowStreamResponse: sse,
          stepMemoContext: memoCtx
        };

        if (isOrdinary) {
          const { result } = await runAgentInQueue(true, runOpts);
          await sink.close();
          expect(result.workflowRuntimeSummary.errorCount).toBe(0);
          expect(sink.getFailedFlushCount()).toBe(1);
          expect(result.assistantResponses.at(-1)).toMatchObject({ text: { content: 'done' } });
          expect(saveMemoSpy).toHaveBeenCalledWith(
            expect.objectContaining({ memoKey: 'root::a::0' })
          );
          // Collector preserves first 6225 over later 6225/ordinary failures
          const second6225 = new DbTransactionOutcomeUnknownError(new Error('ack-2'));
          const pub = vi
            .fn()
            .mockRejectedValueOnce(new Error('ordinary'))
            .mockRejectedValueOnce(first6225)
            .mockRejectedValueOnce(second6225);
          const colSink = createWorkflowEntryNodeResponseSink({ output: { publish: pub } });
          const col = createAgentNodeResponseCollector({ nodeResponseSink: colSink });
          const r = {
            id: 'r',
            nodeId: 'a',
            moduleName: 'Agent',
            moduleType: FlowNodeTypeEnum.agent
          };
          col.appendNodeResponse(r);
          col.appendNodeResponse(r);
          col.appendNodeResponse(r);
          await expect(col.flush()).rejects.toBe(first6225);
          return;
        }

        await expect(runAgentInQueue(true, runOpts)).rejects.toBe(first6225);
        await expect(sink.close()).rejects.toBe(first6225);
        expect(saveMemoSpy).not.toHaveBeenCalled();
        expect(batches.map((b) => b.length)).toEqual([5]);
        const wantErr = isDone || isPause ? [] : [{ moduleName: master, errorText: err.message }];
        expect(flow.filter((d) => d.errorText)).toMatchObject(wantErr);
      }
    );

    it.each([false, true])(
      'workflow canvas Agent keeps wrapped hierarchy and counts errorCount once (catchError=%s)',
      async (catchError) => {
        const err = new Error('canvas LLM failed');
        runAgentLoopMock.mockImplementationOnce(async ({ runtime }) => {
          emitLlm(runtime, 'error', err);
          return loopRes(err);
        });
        const { pub, result } = await runAgentInQueue(false, { catchError });
        const base = { errorText: err.message, ...(catchError ? { errorCaptured: true } : {}) };
        const child = { ...base, moduleName: master, parentId: pub[1]?.id };
        const r = {
          ...base,
          nodeId: 'a',
          moduleName: 'Agent',
          model: 'gpt-5',
          childResponseCount: 1
        };
        expect(pub).toMatchObject([child, r]);
        expect(result.workflowRuntimeSummary.errorCount).toBe(catchError ? 0 : 1);
      }
    );

    it('isolates parallel agents (agent1 vs agent10) reusing call_0 across single-answer and batch cold resumes without cross-branch leak or misdispatch', async () => {
      const mkInt = (id: string, nodeId: string, toolCallId: string, nested = false) => ({
        interruptId: id,
        scopePath: nested
          ? `root/${nodeId}/${toolCallId}/child/leaf`
          : `root/${nodeId}/${toolCallId}/leaf`,
        rootEntryNodeId: nodeId,
        sourceNodeId: 'leaf',
        parentToolCallId: toolCallId,
        priority: 1 as const,
        prompt: {
          type: 'userSelect' as const,
          params: { description: id, userSelectOptions: [{ key: 'y', value: 'Yes' }] }
        }
      });
      const intA0 = mkInt('A0', 'agent1', 'call_0', true);
      const intA1 = mkInt('A1', 'agent1', 'call_1');
      const intA10 = mkInt('A10', 'agent1', 'call_10');
      const intB0 = mkInt('B0', 'agent10', 'call_0');

      const mkAgentNode = (nodeId: string) => ({
        ...baseNode,
        nodeId,
        name: nodeId,
        flowNodeType: FlowNodeTypeEnum.agent,
        isEntry: false,
        inputs: [
          mkIn(NodeInputKeyEnum.userChatInput, 'q'),
          mkIn(NodeInputKeyEnum.aiModelId, 'gpt-5'),
          mkIn(NodeInputKeyEnum.aiSystemPrompt, `AGENT_TAG=${nodeId}`)
        ]
      });
      const startNode = {
        ...baseNode,
        nodeId: 'start',
        flowNodeType: FlowNodeTypeEnum.workflowStart,
        isEntry: true
      };
      const mkGraph = () => ({
        runtimeNodes: [startNode, mkAgentNode('agent1'), mkAgentNode('agent10')],
        runtimeEdges: [
          {
            source: 'start',
            target: 'agent1',
            sourceHandle: 'start',
            targetHandle: 'agent1',
            status: 'waiting' as const
          },
          {
            source: 'start',
            target: 'agent10',
            sourceHandle: 'start',
            targetHandle: 'agent10',
            status: 'waiting' as const
          }
        ]
      });

      const dispatched: string[] = [];
      runAgentLoopMock.mockImplementation(async ({ input }) => {
        const owner = input.systemPrompt?.includes('AGENT_TAG=agent10') ? 'agent10' : 'agent1';
        const resumedToolId = input.childrenInteractiveParams?.toolCallId;
        if (!resumedToolId) {
          return owner === 'agent1'
            ? {
                status: 'paused',
                pause: {
                  toolCallId: 'call_0',
                  interactive: [intA0],
                  pausedTools: [
                    { toolCallId: 'call_0', interactive: [intA0] },
                    { toolCallId: 'call_1', interactive: [intA1] },
                    { toolCallId: 'call_10', interactive: [intA10] }
                  ]
                },
                completeMessages: [],
                assistantMessages: [],
                requestIds: ['w1-a']
              }
            : {
                status: 'paused',
                pause: {
                  toolCallId: 'call_0',
                  interactive: [intB0],
                  pausedTools: [{ toolCallId: 'call_0', interactive: [intB0] }]
                },
                completeMessages: [],
                assistantMessages: [],
                requestIds: ['w1-b']
              };
        }
        dispatched.push(`${owner}:${resumedToolId}`);
        return loopRes(undefined, `${owner}:${resumedToolId}:ok`);
      });

      const runParallel = (
        checkpoint?: NonNullable<
          Parameters<typeof createWorkflowCheckpointContext>[0]
        >['checkpoint'],
        answeringInterrupts?: Array<{ entry: ReturnType<typeof mkInt>; payload: string }>
      ) =>
        runWf({
          apiVersion: 'v2',
          mode: 'chat',
          timezone: 'Asia/Shanghai',
          uid: 'u',
          chatId: 'c-parallel-scope',
          responseChatItemId: 'i-parallel-scope',
          stream: false,
          runningAppInfo: { ...app, tmbId: 't', name: 'App' },
          runningUserInfo: user,
          externalProvider: {},
          histories: [],
          query: runtimePrompt2ChatsValue({ text: 'q' }),
          ...mkGraph(),
          ...(checkpoint
            ? {
                checkpointContext: createWorkflowCheckpointContext({
                  checkpoint: structuredClone(checkpoint),
                  answeringInterrupts
                })
              }
            : {})
        });

      // Wave 1: agent1 挂起 call_0/A0 + call_1/A1 + call_10/A10，agent10 挂起 call_0/B0
      const wave1 = await runParallel();
      const cp1 = wave1.workflowSuspendResult!;
      expect(cp1.pendingInterrupts.map((e) => e.interruptId).sort()).toEqual([
        'A0',
        'A1',
        'A10',
        'B0'
      ]);

      // 场景 1（单答 A1）：仅派发 agent1:call_1，call_10 与 call_0 均留在私有队列，绝不前缀串台
      dispatched.length = 0;
      const singleRes = await runParallel(cp1, [{ entry: intA1, payload: 'Yes' }]);
      expect(dispatched).toEqual(['agent1:call_1']);
      const singleAgent1State = singleRes.workflowSuspendResult?.scopes['root/agent1']
        ?.nodeState as {
        queuedPausedTools: Array<{
          toolCallId: string;
          interrupts: Array<{ interruptId: string }>;
        }>;
      };
      expect(singleAgent1State.queuedPausedTools.map((t) => t.toolCallId)).toEqual([
        'call_0',
        'call_10'
      ]);
      expect(
        singleRes.workflowSuspendResult?.pendingInterrupts.map((e) => ({
          id: e.interruptId,
          root: e.rootEntryNodeId,
          scope: e.scopePath
        }))
      ).toEqual([
        { id: 'A0', root: 'agent1', scope: 'root/agent1/call_0/child/leaf' },
        { id: 'A10', root: 'agent1', scope: 'root/agent1/call_10/leaf' },
        { id: 'B0', root: 'agent10', scope: 'root/agent10/call_0/leaf' }
      ]);

      // 场景 2（批答 A1 + B0 且 agent1 先进入恢复）：agent1 绝不误派发未答 A0/A10，下一断点严格保留 A0/A10
      dispatched.length = 0;
      const batchRes = await runParallel(cp1, [
        { entry: intA1, payload: 'Yes' },
        { entry: intB0, payload: 'Yes' }
      ]);
      expect([...dispatched].sort()).toEqual(['agent10:call_0', 'agent1:call_1']);
      expect(
        batchRes.workflowSuspendResult?.pendingInterrupts.map((e) => ({
          id: e.interruptId,
          root: e.rootEntryNodeId,
          scope: e.scopePath
        }))
      ).toEqual([
        { id: 'A0', root: 'agent1', scope: 'root/agent1/call_0/child/leaf' },
        { id: 'A10', root: 'agent1', scope: 'root/agent1/call_10/leaf' }
      ]);

      // 场景 3（补答剩余 A0 + A10）：精确派发 agent1:call_0 与 agent1:call_10 并清空断点
      dispatched.length = 0;
      const finalRes = await runParallel(batchRes.workflowSuspendResult!, [
        { entry: intA0, payload: 'Yes' },
        { entry: intA10, payload: 'Yes' }
      ]);
      expect([...dispatched].sort()).toEqual(['agent1:call_0', 'agent1:call_10']);
      expect(finalRes.workflowSuspendResult).toBeUndefined();
    });
  });
});
