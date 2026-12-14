import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { McpKeyReadSchema, type McpKeyRepository } from '@fastgpt/dal/db/repos/mcpKey/repo.type';
import type { TeamMemberRepository } from '@fastgpt/dal/db/repos/teamMember/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import {
  callMcpServerTool,
  nodeInputs2McpInputSchema,
  workflow2InputSchema
} from '@/service/support/mcp/utils';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { AppDTO, AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { TeamRepository } from '@fastgpt/dal/db/repos/team/repo.type';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { createWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { failChatRound, finalizeChatRound } from '@fastgpt/service/core/chat/saveChat';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { authAppByTmbId } from '@fastgpt/service/support/permission/app/auth';
import {
  getRunningUserInfoByTmbId,
  getUserIdByTmbId
} from '@fastgpt/service/support/user/team/utils';
import { assertCancellation } from '@fastgpt/service/support/user/account/cancellation/guard';
import { AccountCancellationStatus } from '@fastgpt/global/support/user/account/cancellation/constants';
import { assertTeamFrequencyLimit } from '@fastgpt/service/common/api/frequencyLimit';
import { markProfileError } from '@fastgpt/service/common/profiling';

const { mockListMcpAppsByIds, mockMcpKeyFindByKey, teamMemberRepoOverrides, teamRepoOverrides } =
  vi.hoisted(() => ({
    mockListMcpAppsByIds: vi.fn<AppRepository['listMcpAppsByIds']>(),
    mockMcpKeyFindByKey: vi.fn<McpKeyRepository['findByKey']>(),
    teamMemberRepoOverrides: {} as Partial<TeamMemberRepository>,
    teamRepoOverrides: {} as Partial<TeamRepository>
  }));

vi.mock('@fastgpt/service/common/profiling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/profiling')>()),
  markProfileError: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  const withMcpKey = createDalRepoContainerMock({
    actual,
    tokenName: 'McpKeyRepository',
    overrides: { findByKey: mockMcpKeyFindByKey }
  });
  const withTeamMember = createDalRepoContainerMock({
    actual: withMcpKey,
    tokenName: 'TeamMemberRepository',
    overrides: teamMemberRepoOverrides
  });
  const withTeam = createDalRepoContainerMock({
    actual: withTeamMember,
    tokenName: 'TeamRepository',
    overrides: teamRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withTeam,
    tokenName: 'AppRepository',
    overrides: { listMcpAppsByIds: mockListMcpAppsByIds }
  });
});

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: vi.fn()
}));

vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getRunningUserInfoByTmbId: vi.fn(),
  getUserIdByTmbId: vi.fn()
}));

vi.mock('@fastgpt/service/support/user/account/cancellation/guard', () => ({
  assertCancellation: vi.fn()
}));

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: vi.fn()
}));

vi.mock('@fastgpt/service/support/wallet/sub/utils', () => ({
  getTeamPlanStatus: vi.fn(async () => ({ standard: { maxUploadFileCount: 20 } }))
}));

vi.mock('@fastgpt/service/common/api/frequencyLimit', () => ({
  LimitTypeEnum: { chat: 'chat' },
  assertTeamFrequencyLimit: vi.fn(async () => ({}))
}));

vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
  finalizeChatRound: vi.fn(),
  failChatRound: vi.fn()
}));

vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: vi.fn()
}));

beforeEach(() => {
  vi.clearAllMocks();
  teamRepoOverrides.existsActiveById = vi.fn(async () => true);
  teamMemberRepoOverrides.findActiveOrPendingLeaveUserId = vi.fn(async () => ({
    _id: 'tmb-id',
    userId: 'user-id'
  }));
  mockListMcpAppsByIds.mockResolvedValue([]);
  vi.mocked(assertCancellation).mockResolvedValue(undefined);
  vi.mocked(getUserIdByTmbId).mockResolvedValue('user-id');
  vi.mocked(authAppByTmbId).mockResolvedValue({} as any);
  vi.mocked(assertTeamFrequencyLimit).mockResolvedValue({} as any);
});

afterEach(() => {
  resetDalRepoOverrides(teamMemberRepoOverrides);
  resetDalRepoOverrides(teamRepoOverrides);
});

describe('toolList', () => {
  describe('nodeInputs2McpInputSchema', () => {
    it('generates the input schema for a plugin parameter', () => {
      const schema = nodeInputs2McpInputSchema([
        {
          key: 'test',
          label: 'test',
          renderTypeList: [],
          valueType: WorkflowIOValueTypeEnum.string,
          description: 'test desc',
          required: true
        }
      ]);

      expect(schema).toEqual({
        type: 'object',
        properties: {
          test: {
            type: 'string',
            title: 'test',
            description: 'test desc'
          }
        },
        required: ['test']
      });
    });
  });

  describe('workflow2InputSchema', () => {
    it('should generate input schema with file config', () => {
      const chatConfig = {
        fileSelectConfig: {
          canSelectFile: true,
          canSelectImg: true,
          maxFiles: 10
        },
        variables: []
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
          }
        },
        required: ['question']
      });
    });

    it('should generate input schema with variables', () => {
      const chatConfig = {
        variables: [
          {
            key: 'var1',
            description: 'test var',
            required: true,
            id: 'var1',
            label: 'var1',
            type: VariableInputEnum.input,
            valueType: WorkflowIOValueTypeEnum.string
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
          var1: {
            type: 'string',
            title: 'var1',
            description: 'test var'
          }
        },
        required: ['question', 'var1']
      });
    });
  });
});

describe('callMcpServerTool', () => {
  const createAppFixture = (overrides: Partial<AppDTO> = {}): AppDTO => ({
    _id: 'app-id',
    parentId: null,
    ancestorIds: undefined,
    teamId: 'team-id',
    tmbId: 'tmb-id',
    type: AppTypeEnum.workflowTool,
    version: undefined,
    name: 'Plugin App',
    avatar: '',
    intro: '',
    templateId: undefined,
    updateTime: new Date(),
    createTime: undefined,
    modules: undefined,
    edges: undefined,
    chatConfig: undefined,
    resourceRefs: undefined,
    pluginData: undefined,
    scheduledTriggerConfig: undefined,
    scheduledTriggerNextTime: undefined,
    publishedVersionId: undefined,
    inheritPermission: undefined,
    favourite: undefined,
    quick: undefined,
    isPinned: undefined,
    pinnedAt: undefined,
    defaultPermission: undefined,
    inited: undefined,
    deleteTime: undefined,
    ...overrides
  });

  const setupPluginDispatchFixture = ({
    appId = 'app-id',
    teamId = 'team-id',
    appTmbId = 'tmb-id',
    appName = 'Plugin App',
    errorCount = 0,
    pluginOutput = { result: 'plugin output value' }
  }: {
    appId?: string;
    teamId?: string;
    appTmbId?: string;
    appName?: string;
    errorCount?: number;
    pluginOutput?: Record<string, unknown>;
  } = {}) => {
    mockListMcpAppsByIds.mockResolvedValue([
      createAppFixture({
        _id: appId,
        name: appName,
        type: AppTypeEnum.workflowTool,
        teamId,
        tmbId: appTmbId
      })
    ]);
    vi.mocked(getAppLatestVersion).mockResolvedValue({
      versionId: 'version-id',
      nodes: [
        {
          nodeId: 'plugin-input-node',
          name: 'Plugin Input',
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: [
            {
              key: 'payload',
              label: 'Payload',
              renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
              valueType: WorkflowIOValueTypeEnum.any
            }
          ],
          outputs: []
        }
      ],
      edges: [],
      chatConfig: {},
      referenceSnapshots: [],
      resources: []
    });
    vi.mocked(getRunningUserInfoByTmbId).mockResolvedValue({
      username: 'user',
      teamName: 'team',
      memberName: 'member',
      contact: '',
      teamId,
      tmbId: appTmbId,
      timezone: 'Asia/Shanghai',
      externalProvider: { openaiAccount: undefined, externalWorkflowVariables: undefined }
    });
    vi.mocked(dispatchWorkFlow).mockResolvedValue({
      flowUsages: [],
      debugResponse: {
        memoryEdges: [],
        memoryNodes: [],
        entryNodeIds: [],
        nodeResponses: {}
      },
      toolResponse: { result: 'tool response should not be the plugin source' },
      assistantResponses: [],
      runTimes: 1,
      newVariables: {},
      durationSeconds: 1,
      workflowRuntimeSummary: {
        ...createWorkflowRuntimeSummary(),
        errorCount,
        responseIds: ['plugin-output-response-id'],
        pluginOutput
      }
    });
    vi.mocked(preChatRound).mockResolvedValue({
      chatId: 'prepared-mcp-chat-id',
      responseChatItemId: 'prepared-mcp-response-id',
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true
    });
    vi.mocked(finalizeChatRound).mockResolvedValue(undefined);
    vi.mocked(failChatRound).mockResolvedValue(undefined);
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects an MCP key whose member or team is no longer valid', async () => {
    mockMcpKeyFindByKey.mockResolvedValue({
      _id: 'mcp-id',
      name: 'mcp-name',
      key: 'mcp-key',
      teamId: 'team-id',
      tmbId: 'tmb-id',
      authProxy: false,
      apps: []
    });
    vi.mocked(teamMemberRepoOverrides.findActiveOrPendingLeaveUserId!).mockResolvedValueOnce(null);

    await expect(
      callMcpServerTool({ key: 'mcp-key', toolName: 'missing-tool', inputs: {} })
    ).rejects.toBe(ERROR_ENUM.unAuthorization);
    expect(assertCancellation).not.toHaveBeenCalled();
  });

  it('checks account usability with the resolved MCP auth context', async () => {
    mockMcpKeyFindByKey.mockResolvedValue({
      _id: 'mcp-id',
      name: 'mcp-name',
      key: 'mcp-key',
      teamId: 'team-id',
      tmbId: 'tmb-id',
      authProxy: false,
      apps: []
    });

    await expect(
      callMcpServerTool({ key: 'mcp-key', toolName: 'missing-tool', inputs: {} })
    ).rejects.toBe(CommonErrEnum.missingParams);
    expect(assertCancellation).toHaveBeenCalledWith({
      teamId: 'team-id',
      userId: 'user-id'
    });
  });

  it.each([AccountCancellationStatus.pending, AccountCancellationStatus.finalizing])(
    'propagates %s account cancellation errors from usability checks',
    async (status) => {
      mockMcpKeyFindByKey.mockResolvedValue({
        _id: 'mcp-id',
        name: 'mcp-name',
        key: 'mcp-key',
        teamId: 'team-id',
        tmbId: 'tmb-id',
        authProxy: false,
        apps: []
      });
      const error = new Error(`account cancellation ${status}`);
      vi.mocked(assertCancellation).mockRejectedValue(error);

      await expect(
        callMcpServerTool({ key: 'mcp-key', toolName: 'missing-tool', inputs: {} })
      ).rejects.toBe(error);
    }
  );

  it('aborts tool call when the repository rejects a corrupted MCP key record', async () => {
    const corruptedError = new DbRecordCorruptedError({
      table: 'mcp_keys',
      recordId: createEntityId(),
      issues: [{ path: ['teamId'], message: 'Invalid input' }]
    });
    mockMcpKeyFindByKey.mockRejectedValue(corruptedError);

    await expect(
      callMcpServerTool({ key: 'mcp-key', toolName: 'missing-tool', inputs: {} })
    ).rejects.toBe(corruptedError);
    expect(assertCancellation).not.toHaveBeenCalled();
    expect(mockListMcpAppsByIds).not.toHaveBeenCalled();
    expect(dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('dispatches a legacy v4.9.6 MCP key record whose app binding lacks description', async () => {
    const mcpId = createEntityId();
    const teamId = createEntityId();
    const publisherTmbId = createEntityId();
    const appId = createEntityId();
    const legacyMcp = McpKeyReadSchema.parse({
      _id: mcpId,
      name: 'legacy-mcp',
      key: 'legacy-mcp-key',
      teamId,
      tmbId: publisherTmbId,
      apps: [
        {
          _id: createEntityId(),
          appId,
          toolName: 'legacy_plugin_tool'
        }
      ]
    });
    mockMcpKeyFindByKey.mockResolvedValue(legacyMcp);
    setupPluginDispatchFixture({
      appId,
      teamId,
      appTmbId: publisherTmbId,
      appName: 'Legacy Plugin App',
      pluginOutput: { ok: true }
    });

    await expect(
      callMcpServerTool({
        key: 'legacy-mcp-key',
        toolName: 'legacy_plugin_tool',
        inputs: {}
      })
    ).resolves.toBe(JSON.stringify({ ok: true }));
    expect(dispatchWorkFlow).toHaveBeenCalledTimes(1);
  });

  it('propagates cancellation check failures unchanged', async () => {
    mockMcpKeyFindByKey.mockResolvedValue({
      _id: 'mcp-id',
      name: 'mcp-name',
      key: 'mcp-key',
      teamId: 'team-id',
      tmbId: 'tmb-id',
      authProxy: false,
      apps: []
    });
    const error = new Error('auth context failed');
    vi.mocked(assertCancellation).mockRejectedValue(error);

    await expect(
      callMcpServerTool({ key: 'mcp-key', toolName: 'missing-tool', inputs: {} })
    ).rejects.toBe(error);
  });

  it.each([0, 1])('returns pluginOutput with errorCount=%s', async (errorCount) => {
    mockMcpKeyFindByKey.mockResolvedValue({
      _id: 'mcp-id',
      name: 'mcp-name',
      key: 'mcp-key',
      teamId: 'team-id',
      tmbId: 'publisher-tmb-id',
      authProxy: false,
      apps: [
        {
          appId: 'app-id',
          toolName: 'plugin_tool',
          description: 'plugin tool'
        }
      ]
    });
    setupPluginDispatchFixture({ errorCount });

    await expect(
      callMcpServerTool({
        key: 'mcp-key',
        toolName: 'plugin_tool',
        inputs: { payload: 'false' }
      })
    ).resolves.toBe(JSON.stringify({ result: 'plugin output value' }));

    if (errorCount) expect(markProfileError).toHaveBeenCalledWith('Workflow run failed');
    else expect(markProfileError).not.toHaveBeenCalled();

    expect(authAppByTmbId).toHaveBeenCalledWith({
      tmbId: 'publisher-tmb-id',
      appId: 'app-id',
      per: expect.any(Number)
    });
    expect(getRunningUserInfoByTmbId).toHaveBeenCalledWith('publisher-tmb-id');
    expect(assertTeamFrequencyLimit).toHaveBeenCalledWith({
      teamId: 'team-id',
      type: 'chat'
    });

    expect(dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'prepared-mcp-chat-id',
        responseChatItemId: 'prepared-mcp-response-id',
        uid: 'publisher-tmb-id',
        runtimeNodes: [
          expect.objectContaining({
            inputs: [expect.objectContaining({ key: 'payload', value: 'false' })]
          })
        ]
      })
    );
    expect(finalizeChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'prepared-mcp-chat-id',
        tmbId: 'publisher-tmb-id',
        aiContent: expect.objectContaining({
          dataId: 'prepared-mcp-response-id'
        })
      })
    );
  });

  it('does not dispatch when the effective member has no app read permission', async () => {
    mockMcpKeyFindByKey.mockResolvedValue({
      _id: 'mcp-id',
      name: 'mcp-name',
      key: 'mcp-key',
      teamId: 'team-id',
      tmbId: 'publisher-tmb-id',
      authProxy: false,
      apps: [
        {
          appId: 'app-id',
          toolName: 'private_tool',
          description: 'private tool'
        }
      ]
    });
    mockListMcpAppsByIds.mockResolvedValue([
      createAppFixture({
        _id: 'app-id',
        name: 'Private App',
        type: AppTypeEnum.workflow,
        teamId: 'team-id',
        tmbId: 'app-owner-tmb-id'
      })
    ]);
    vi.mocked(authAppByTmbId).mockRejectedValue(new Error('unAuthApp'));

    await expect(
      callMcpServerTool({
        key: 'mcp-key',
        toolName: 'private_tool',
        inputs: {}
      })
    ).rejects.toThrow('unAuthApp');

    expect(authAppByTmbId).toHaveBeenCalledWith({
      tmbId: 'publisher-tmb-id',
      appId: 'app-id',
      per: expect.any(Number)
    });
    expect(assertTeamFrequencyLimit).not.toHaveBeenCalled();
    expect(dispatchWorkFlow).not.toHaveBeenCalled();
  });

  it('rejects and does not dispatch when team chat QPM rate limit is exceeded', async () => {
    mockMcpKeyFindByKey.mockResolvedValue({
      _id: 'mcp-id',
      name: 'mcp-name',
      key: 'mcp-key',
      teamId: 'team-id',
      tmbId: 'publisher-tmb-id',
      authProxy: false,
      apps: [
        {
          appId: 'app-id',
          toolName: 'plugin_tool',
          description: 'plugin tool'
        }
      ]
    });
    mockListMcpAppsByIds.mockResolvedValue([
      createAppFixture({
        _id: 'app-id',
        name: 'Plugin App',
        type: AppTypeEnum.workflowTool,
        teamId: 'team-id',
        tmbId: 'tmb-id'
      })
    ]);
    vi.mocked(assertTeamFrequencyLimit).mockRejectedValueOnce(new Error('Rate limit exceeded'));

    await expect(
      callMcpServerTool({
        key: 'mcp-key',
        toolName: 'plugin_tool',
        inputs: {}
      })
    ).rejects.toThrow('Rate limit exceeded');

    expect(assertTeamFrequencyLimit).toHaveBeenCalledWith({
      teamId: 'team-id',
      type: 'chat'
    });
    expect(dispatchWorkFlow).not.toHaveBeenCalled();
  });
});
