import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppDTO, AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { McpKeyRepository } from '@fastgpt/dal/db/repos/mcpKey/repo.type';
import type { TeamRepository } from '@fastgpt/dal/db/repos/team/repo.type';
import type { TeamMemberRepository } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  nodeInputs2McpInputSchema,
  workflow2InputSchema,
  getMcpServerTools,
  callMcpServerTool
} from '@/service/support/mcp/utils';
import { VariableInputEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { finalizeChatRound } from '@fastgpt/service/core/chat/saveChat';

const {
  mockListMcpSummariesByIds,
  mockListMcpAppsByIds,
  mockMcpKeyFindByKey,
  appRepoOverrides,
  teamRepoOverrides,
  teamMemberRepoOverrides
} = vi.hoisted(() => ({
  mockListMcpSummariesByIds: vi.fn<AppRepository['listMcpSummariesByIds']>(),
  mockListMcpAppsByIds: vi.fn<AppRepository['listMcpAppsByIds']>(),
  mockMcpKeyFindByKey: vi.fn<McpKeyRepository['findByKey']>(),
  appRepoOverrides: {} as Partial<AppRepository>,
  teamRepoOverrides: {} as Partial<TeamRepository>,
  teamMemberRepoOverrides: {} as Partial<TeamMemberRepository>
}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  const withApp = createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: appRepoOverrides
  });
  const withMcpKey = createDalRepoContainerMock({
    actual: withApp,
    tokenName: 'McpKeyRepository',
    overrides: { findByKey: mockMcpKeyFindByKey }
  });
  const withTeam = createDalRepoContainerMock({
    actual: withMcpKey,
    tokenName: 'TeamRepository',
    overrides: teamRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withTeam,
    tokenName: 'TeamMemberRepository',
    overrides: teamMemberRepoOverrides
  });
});

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: vi.fn()
}));

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: vi.fn()
}));

vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getUserChatInfo: vi.fn(),
  getRunningUserInfoByTmbId: vi.fn(),
  getUserIdByTmbId: vi.fn()
}));

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: vi.fn()
}));

vi.mock('@fastgpt/service/support/wallet/sub/utils', () => ({
  getTeamPlanStatus: vi.fn(async () => ({ standard: { maxUploadFileCount: 20 } })),
  // 频率限制读取团队 QPM 配置；返回 undefined 表示使用系统默认值。
  teamQPM: { getTeamQPMLimit: vi.fn(async () => undefined) }
}));

vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
  finalizeChatRound: vi.fn(),
  failChatRound: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: vi.fn()
}));

const createMockMcpApp = (
  overrides: Partial<AppDTO> & Pick<AppDTO, '_id' | 'name' | 'type'>
): AppDTO => ({
  parentId: null,
  teamId: 'test-team',
  tmbId: 'test-tmb',
  avatar: undefined,
  intro: '',
  templateId: undefined,
  modules: [],
  edges: [],
  chatConfig: {},
  resourceRefs: {},
  pluginData: undefined,
  scheduledTriggerConfig: undefined,
  publishedVersionId: undefined,
  ...overrides
});

const profilingMocks = vi.hoisted(() => ({
  markProfileError: vi.fn()
}));

vi.mock('@fastgpt/service/common/profiling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/profiling')>();

  return {
    ...actual,
    markProfileError: profilingMocks.markProfileError
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  resetDalRepoOverrides(appRepoOverrides);
  appRepoOverrides.listMcpSummariesByIds = mockListMcpSummariesByIds;
  appRepoOverrides.listMcpAppsByIds = mockListMcpAppsByIds;
  teamRepoOverrides.existsActiveById = vi.fn(async () => true);
  teamMemberRepoOverrides.findActiveOrPendingLeaveUserId = vi.fn(async () => ({
    _id: 'test-tmb',
    userId: '507f1f77bcf86cd799439011'
  }));
});

afterEach(() => {
  resetDalRepoOverrides(appRepoOverrides);
  resetDalRepoOverrides(teamRepoOverrides);
  resetDalRepoOverrides(teamMemberRepoOverrides);
});

describe('nodeInputs2McpInputSchema', () => {
  it('should generate input schema from plugin inputs', () => {
    const schema = nodeInputs2McpInputSchema([
      {
        key: 'testKey',
        label: 'Test input',
        renderTypeList: [],
        valueType: WorkflowIOValueTypeEnum.string,
        description: 'test description',
        required: true,
        defaultValue: 'a',
        enum: 'a\nb\nc'
      }
    ]);

    expect(schema).toEqual({
      type: 'object',
      properties: {
        testKey: {
          type: 'string',
          title: 'Test input',
          description: 'test description',
          enum: ['a', 'b', 'c']
        }
      },
      required: ['testKey']
    });
  });

  it('should handle empty plugin inputs', () => {
    const schema = nodeInputs2McpInputSchema([]);

    expect(schema).toEqual({
      type: 'object',
      properties: {},
      required: []
    });
  });
});

describe('workflow2InputSchema', () => {
  it('should generate input schema with file config', () => {
    const chatConfig = {
      fileSelectConfig: {
        canSelectFile: true,
        canSelectImg: true
      },
      variables: [
        {
          key: 'var1',
          label: 'Variable 1',
          type: VariableInputEnum.input,
          valueType: WorkflowIOValueTypeEnum.string,
          description: 'test var',
          required: true,
          enums: [
            { value: 'a', label: 'A' },
            { value: 'b', label: 'B' }
          ]
        }
      ]
    };

    const schema = workflow2InputSchema(chatConfig);

    expect(schema).toEqual({
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'Question from user'
        },
        fileUrlList: {
          type: 'array',
          items: {
            type: 'string'
          },
          description: 'File linkage'
        },
        var1: {
          type: 'string',
          title: 'Variable 1',
          description: 'test var',
          enum: ['a', 'b']
        }
      },
      required: ['question', 'var1']
    });
  });
});

describe('getMcpServerTools', () => {
  it('should return tools list', async () => {
    const mockMcp = {
      _id: 'test-mcp-id',
      name: 'test-mcp',
      key: 'test-key',
      teamId: 'test-team',
      tmbId: 'test-tmb',
      authProxy: false,
      apps: [
        {
          appId: 'test-app',
          toolName: 'test-tool',
          description: 'test description'
        }
      ]
    };

    mockMcpKeyFindByKey.mockResolvedValue(mockMcp);

    mockListMcpSummariesByIds.mockResolvedValue([
      {
        _id: 'test-app',
        name: 'Test App',
        intro: '',
        publishedVersionId: undefined
      }
    ]);

    vi.mocked(authAppByTmbId).mockResolvedValue(undefined);

    vi.mocked(getAppLatestVersion).mockResolvedValue({
      nodes: [
        {
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: []
        }
      ],
      edges: [],
      chatConfig: {}
    });

    const tools = await getMcpServerTools('test-key');

    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('test-tool');
  });

  it('should use MCP key bindings as runtime tool snapshot', async () => {
    const mockMcp = {
      _id: 'test-mcp-id',
      name: 'test-mcp',
      key: 'test-key',
      teamId: 'test-team',
      tmbId: 'test-tmb',
      authProxy: false,
      apps: [
        {
          appId: 'test-app',
          toolName: 'test-tool',
          description: 'test description'
        }
      ]
    };

    mockMcpKeyFindByKey.mockResolvedValue(mockMcp);

    mockListMcpSummariesByIds.mockResolvedValue([
      {
        _id: 'test-app',
        name: 'Test App',
        intro: '',
        publishedVersionId: undefined
      }
    ]);

    vi.mocked(authAppByTmbId).mockRejectedValue(new Error('unAuthApp'));

    const tools = await getMcpServerTools('test-key');

    expect(authAppByTmbId).not.toHaveBeenCalled();
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('test-tool');
  });

  it('should reject if key not found', async () => {
    mockMcpKeyFindByKey.mockResolvedValue(null);

    await expect(getMcpServerTools('invalid-key')).rejects.toBe(CommonErrEnum.invalidResource);
  });

  it('should exclude legacy empty-toolName bindings from runtime listing and calls while keeping valid bindings callable', async () => {
    mockMcpKeyFindByKey.mockResolvedValue({
      _id: 'test-mcp-id',
      name: 'test-mcp',
      key: 'test-key',
      teamId: 'test-team',
      tmbId: 'test-tmb',
      authProxy: false,
      apps: [
        {
          appId: 'valid-app',
          toolName: 'valid-tool',
          description: 'valid description'
        },
        {
          appId: 'legacy-empty-app',
          toolName: '',
          description: 'legacy broken tool'
        }
      ]
    });

    mockListMcpSummariesByIds.mockResolvedValue([
      {
        _id: 'valid-app',
        name: 'Valid App',
        intro: '',
        publishedVersionId: undefined
      }
    ]);

    vi.mocked(getAppLatestVersion).mockResolvedValue({
      nodes: [
        {
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: []
        }
      ],
      edges: [],
      chatConfig: {}
    });

    const tools = await getMcpServerTools('test-key');
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('valid-tool');
    expect(mockListMcpSummariesByIds).toHaveBeenCalledWith({
      ids: ['valid-app'],
      types: [AppTypeEnum.simple, AppTypeEnum.workflow, AppTypeEnum.workflowTool]
    });

    await expect(
      callMcpServerTool({
        key: 'test-key',
        toolName: '',
        inputs: {}
      })
    ).rejects.toBe(CommonErrEnum.missingParams);
  });
});

describe('callMcpServerTool profiling', () => {
  const setupToolCall = (
    workflowRuntimeSummary: Record<string, unknown>,
    appType = AppTypeEnum.workflow
  ) => {
    mockMcpKeyFindByKey.mockResolvedValue({
      _id: 'test-mcp-id',
      name: 'test-mcp',
      key: 'test-key',
      teamId: 'test-team',
      tmbId: 'test-tmb',
      authProxy: false,
      apps: [{ appId: 'test-app', toolName: 'test-tool', description: 'desc' }]
    });

    mockListMcpAppsByIds.mockResolvedValue([
      createMockMcpApp({
        _id: 'test-app',
        name: 'Test App',
        type: appType,
        teamId: 'test-team',
        tmbId: 'test-tmb'
      })
    ]);

    vi.mocked(authAppByTmbId).mockResolvedValue(undefined as any);
    vi.mocked(getAppLatestVersion).mockResolvedValue({
      versionId: 'v1',
      nodes: [
        {
          nodeId: 'start',
          name: 'start',
          flowNodeType: FlowNodeTypeEnum.workflowStart,
          inputs: [],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: {},
      resources: []
    } as any);
    vi.mocked(preChatRound).mockResolvedValue({
      chatId: 'chat-1',
      responseChatItemId: 'resp-1',
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true
    } as any);
    vi.mocked(finalizeChatRound).mockResolvedValue(undefined as any);
    vi.mocked(dispatchWorkFlow).mockResolvedValue({
      assistantResponses: [{ text: { content: 'Answer' } }],
      newVariables: {},
      durationSeconds: 1,
      system_memories: {},
      workflowRuntimeSummary
    } as any);
  };

  it('marks the profile as failed when the root workflow reports an error', async () => {
    setupToolCall({ hasError: true, errorText: 'node failed' });

    await callMcpServerTool({
      key: 'test-key',
      toolName: 'test-tool',
      inputs: { question: 'hi' }
    } as any);

    expect(profilingMocks.markProfileError).toHaveBeenCalledWith('node failed');
  });

  it.each([AppTypeEnum.workflow, AppTypeEnum.chatAgent])(
    'runs a published %s tool without marking success as a failure',
    async (appType) => {
      setupToolCall({ hasError: false }, appType);

      await expect(
        callMcpServerTool({
          key: 'test-key',
          toolName: 'test-tool',
          inputs: { question: 'hi' }
        })
      ).resolves.toBe('Answer');

      expect(MongoApp.find).toHaveBeenCalledWith(
        expect.objectContaining({ type: { $in: expect.arrayContaining([appType]) } })
      );
      expect(profilingMocks.markProfileError).not.toHaveBeenCalled();
    }
  );

  it('rejects tools/list and authProxy tools/call when the MCP publisher is not active', async () => {
    mockMcpKeyFindByKey.mockResolvedValue({
      _id: 'test-mcp-id',
      name: 'test-mcp',
      key: 'test-key',
      teamId: 'test-team',
      tmbId: 'inactive-tmb',
      authProxy: true,
      apps: [{ appId: 'test-app', toolName: 'test-tool', description: 'desc' }]
    });
    const findPublisherMock = vi.fn(async () => null);
    teamMemberRepoOverrides.findActiveOrPendingLeaveUserId = findPublisherMock;

    await expect(getMcpServerTools('test-key')).rejects.toBe(ERROR_ENUM.unAuthorization);
    await expect(
      callMcpServerTool({
        key: 'test-key',
        toolName: 'test-tool',
        inputs: { question: 'hi' },
        authProxy: { tmbId: 'active-proxy-tmb' }
      } as any)
    ).rejects.toBe(ERROR_ENUM.unAuthorization);
    expect(findPublisherMock).toHaveBeenCalledWith({
      id: 'inactive-tmb',
      teamId: 'test-team'
    });
    expect(mockListMcpAppsByIds).not.toHaveBeenCalled();
    expect(dispatchWorkFlow).not.toHaveBeenCalled();
  });
});
