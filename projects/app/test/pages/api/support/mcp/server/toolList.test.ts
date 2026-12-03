import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  callMcpServerTool,
  pluginNodes2InputSchema,
  workflow2InputSchema
} from '@/service/support/mcp/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { MongoMcpKey } from '@fastgpt/service/support/mcp/schema';
import { MongoTeam } from '@fastgpt/service/support/user/team/teamSchema';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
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

vi.mock('@fastgpt/service/common/profiling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/profiling')>()),
  markProfileError: vi.fn()
}));

vi.mock('@fastgpt/service/support/mcp/schema', () => ({
  MongoMcpKey: {
    findOne: vi.fn().mockReturnValue({
      lean: vi.fn()
    })
  }
}));

vi.mock('@fastgpt/service/support/user/team/teamSchema', () => ({
  MongoTeam: {
    exists: vi.fn()
  }
}));

vi.mock('@fastgpt/service/support/user/team/teamMemberSchema', () => ({
  MongoTeamMember: {
    findOne: vi.fn()
  }
}));

vi.mock('@fastgpt/service/core/app/schema', () => ({
  MongoApp: {
    find: vi.fn().mockReturnValue({
      lean: vi.fn()
    })
  },
  AppCollectionName: 'apps',
  chatConfigType: {
    welcomeText: String,
    variables: Array,
    questionGuide: Object,
    ttsConfig: Object,
    whisperConfig: Object,
    scheduledTriggerConfig: Object,
    chatInputGuide: Object,
    fileSelectConfig: Object,
    instruction: String,
    autoExecute: Object
  }
}));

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
  vi.mocked(MongoTeam.exists).mockResolvedValue({ _id: 'team-id' } as any);
  vi.mocked(MongoTeamMember.findOne).mockReturnValue({
    lean: vi.fn().mockResolvedValue({ userId: 'user-id' })
  } as any);
  vi.mocked(assertCancellation).mockResolvedValue(undefined);
  vi.mocked(getUserIdByTmbId).mockResolvedValue('user-id');
  vi.mocked(authAppByTmbId).mockResolvedValue({} as any);
  vi.mocked(assertTeamFrequencyLimit).mockResolvedValue({} as any);
});

describe('toolList', () => {
  describe('pluginNodes2InputSchema', () => {
    it('should generate input schema for plugin nodes', () => {
      const nodes = [
        {
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: [
            {
              key: 'test',
              label: 'test',
              renderTypeList: [],
              valueType: WorkflowIOValueTypeEnum.string,
              description: 'test desc',
              required: true
            }
          ]
        }
      ];

      const schema = pluginNodes2InputSchema(nodes);

      expect(schema).toEqual({
        type: 'object',
        properties: {
          test: {
            type: 'string',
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
            description: 'test var'
          }
        },
        required: ['question', 'var1']
      });
    });
  });
});

describe('callMcpServerTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects an MCP key whose member or team is no longer valid', async () => {
    vi.mocked(MongoMcpKey.findOne).mockReturnValue({
      lean: () => ({
        teamId: 'team-id',
        tmbId: 'tmb-id',
        apps: []
      })
    } as any);
    vi.mocked(assertCancellation).mockRejectedValue(
      new Error('MCP team member is no longer active')
    );

    await expect(
      callMcpServerTool({ key: 'mcp-key', toolName: 'missing-tool', inputs: {} })
    ).rejects.toThrow('MCP team member is no longer active');
    expect(assertCancellation).toHaveBeenCalledWith({
      teamId: 'team-id',
      userId: 'user-id'
    });
  });

  it('checks account usability with the resolved MCP auth context', async () => {
    vi.mocked(MongoMcpKey.findOne).mockReturnValue({
      lean: () => ({
        teamId: 'team-id',
        tmbId: 'tmb-id',
        apps: []
      })
    } as any);

    await expect(
      callMcpServerTool({ key: 'mcp-key', toolName: 'missing-tool', inputs: {} })
    ).rejects.toMatchObject({ message: expect.any(String) });
    expect(assertCancellation).toHaveBeenCalledWith({
      teamId: 'team-id',
      userId: 'user-id'
    });
  });

  it.each([AccountCancellationStatus.pending, AccountCancellationStatus.finalizing])(
    'propagates %s account cancellation errors from usability checks',
    async (status) => {
      vi.mocked(MongoMcpKey.findOne).mockReturnValue({
        lean: () => ({ teamId: 'team-id', tmbId: 'tmb-id', apps: [] })
      } as any);
      const error = new Error(`account cancellation ${status}`);
      vi.mocked(assertCancellation).mockRejectedValue(error);

      await expect(
        callMcpServerTool({ key: 'mcp-key', toolName: 'missing-tool', inputs: {} })
      ).rejects.toBe(error);
    }
  );

  it('skips account usability checks when an MCP key has no team binding', async () => {
    vi.mocked(MongoMcpKey.findOne).mockReturnValue({
      lean: () => ({ apps: [] })
    } as any);

    await expect(
      callMcpServerTool({ key: 'mcp-key', toolName: 'missing-tool', inputs: {} })
    ).rejects.toMatchObject({ message: expect.any(String) });
    expect(assertCancellation).not.toHaveBeenCalled();
  });

  it('propagates cancellation check failures unchanged', async () => {
    vi.mocked(MongoMcpKey.findOne).mockReturnValue({
      lean: () => ({ teamId: 'team-id', tmbId: 'tmb-id', apps: [] })
    } as any);
    const error = new Error('auth context failed');
    vi.mocked(assertCancellation).mockRejectedValue(error);

    await expect(
      callMcpServerTool({ key: 'mcp-key', toolName: 'missing-tool', inputs: {} })
    ).rejects.toBe(error);
  });

  it.each([0, 1])('returns pluginOutput with errorCount=%s', async (errorCount) => {
    vi.mocked(MongoMcpKey.findOne).mockReturnValue({
      lean: () => ({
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
      })
    } as any);
    vi.mocked(MongoApp.find).mockReturnValue({
      lean: () => [
        {
          _id: 'app-id',
          name: 'Plugin App',
          type: AppTypeEnum.workflowTool,
          teamId: 'team-id',
          tmbId: 'tmb-id',
          modules: []
        }
      ]
    } as any);
    vi.mocked(getAppLatestVersion).mockResolvedValue({
      versionId: 'version-id',
      nodes: [
        {
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: []
        }
      ],
      edges: [],
      chatConfig: {},
      resources: []
    } as any);
    vi.mocked(getRunningUserInfoByTmbId).mockResolvedValue({
      username: 'user',
      teamName: 'team',
      memberName: 'member',
      contact: '',
      teamId: 'team-id',
      tmbId: 'tmb-id',
      timezone: 'Asia/Shanghai',
      externalProvider: { openaiAccount: undefined, externalWorkflowVariables: undefined }
    });
    vi.mocked(dispatchWorkFlow).mockResolvedValue({
      assistantResponses: [],
      newVariables: {},
      toolResponse: { result: 'tool response should not be the plugin source' },
      durationSeconds: 1,
      workflowRuntimeSummary: {
        errorCount,
        responseIds: ['plugin-output-response-id'],
        finishedNodeIds: [],
        hasLoopRunBreak: false,
        hasToolStop: false,
        hasNestedEnd: false,
        pluginOutput: {
          result: 'plugin output value'
        }
      }
    } as any);
    vi.mocked(preChatRound).mockResolvedValue({
      chatId: 'prepared-mcp-chat-id',
      responseChatItemId: 'prepared-mcp-response-id',
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true
    });
    vi.mocked(finalizeChatRound).mockResolvedValue(undefined as any);
    vi.mocked(failChatRound).mockResolvedValue(undefined as any);

    await expect(
      callMcpServerTool({
        key: 'mcp-key',
        toolName: 'plugin_tool',
        inputs: {}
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
        uid: 'publisher-tmb-id'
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
    vi.mocked(MongoMcpKey.findOne).mockReturnValue({
      lean: () => ({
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
      })
    } as any);
    vi.mocked(MongoApp.find).mockReturnValue({
      lean: () => [
        {
          _id: 'app-id',
          name: 'Private App',
          type: AppTypeEnum.workflow,
          teamId: 'team-id',
          tmbId: 'app-owner-tmb-id'
        }
      ]
    } as any);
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
    vi.mocked(MongoMcpKey.findOne).mockReturnValue({
      lean: () => ({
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
      })
    } as any);
    vi.mocked(MongoApp.find).mockReturnValue({
      lean: () => [
        {
          _id: 'app-id',
          name: 'Plugin App',
          type: AppTypeEnum.workflowTool,
          teamId: 'team-id',
          tmbId: 'tmb-id'
        }
      ]
    } as any);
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
