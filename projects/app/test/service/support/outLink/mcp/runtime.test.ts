import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { OutLinkErrEnum } from '@fastgpt/global/common/error/code/outLink';

const mocks = vi.hoisted(() => ({
  loadOutlinkProviderConfig: vi.fn(),
  teamExists: vi.fn(),
  teamMemberFindOne: vi.fn(),
  assertCancellation: vi.fn(),
  appFindOne: vi.fn(),
  getAppLatestVersion: vi.fn(),
  isProVersion: vi.fn(),
  authOutLinkLimit: vi.fn(),
  authAppByTmbId: vi.fn(),
  assertTeamFrequencyLimit: vi.fn(),
  prepareWorkflowFileQuery: vi.fn(),
  preChatRound: vi.fn(),
  getRunningUserInfoByTmbId: vi.fn(),
  createWorkflowResourceContext: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  finalizeChatRound: vi.fn(),
  failChatRound: vi.fn(),
  addOutLinkUsage: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/publish/authLink', () => ({
  loadOutlinkProviderConfig: mocks.loadOutlinkProviderConfig
}));
vi.mock('@fastgpt/service/support/user/team/teamSchema', () => ({
  MongoTeam: { exists: mocks.teamExists }
}));
vi.mock('@fastgpt/service/support/user/team/teamMemberSchema', () => ({
  MongoTeamMember: {
    findOne: mocks.teamMemberFindOne
  }
}));
vi.mock('@fastgpt/service/support/user/account/cancellation/guard', () => ({
  assertCancellation: mocks.assertCancellation
}));
vi.mock('@fastgpt/service/core/app/schema', () => ({
  MongoApp: {
    findOne: mocks.appFindOne
  }
}));
vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: mocks.getAppLatestVersion
}));
vi.mock('@fastgpt/service/common/system/constants', () => ({
  isProVersion: mocks.isProVersion
}));
vi.mock('@fastgpt/service/support/outLink/runtime/auth', () => ({
  authOutLinkLimit: mocks.authOutLinkLimit
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: mocks.authAppByTmbId
}));
vi.mock('@fastgpt/service/common/api/frequencyLimit', () => ({
  LimitTypeEnum: { chat: 'chat' },
  assertTeamFrequencyLimit: mocks.assertTeamFrequencyLimit
}));
vi.mock('@fastgpt/service/core/workflow/utils/fileLimits', () => ({
  prepareWorkflowFileQuery: mocks.prepareWorkflowFileQuery
}));
vi.mock('@fastgpt/service/core/chat/utils/prepare', () => ({
  preChatRound: mocks.preChatRound
}));
vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getRunningUserInfoByTmbId: mocks.getRunningUserInfoByTmbId
}));
vi.mock('@fastgpt/service/core/workflow/dispatch/context/resource', () => ({
  createWorkflowResourceContext: mocks.createWorkflowResourceContext
}));
vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: mocks.dispatchWorkFlow
}));
vi.mock('@fastgpt/service/core/chat/saveChat', () => ({
  finalizeChatRound: mocks.finalizeChatRound,
  failChatRound: mocks.failChatRound
}));
vi.mock('@fastgpt/service/support/outLink/tools', () => ({
  addOutLinkUsage: mocks.addOutLinkUsage
}));

import { callOutLinkMcpTool, getOutLinkMcpTools } from '@/service/support/outLink/mcp/runtime';

const mockOutLink = {
  _id: '68ad85a7463006c963799a10',
  shareId: 'share-mcp-123',
  teamId: '68ad85a7463006c963799a01',
  tmbId: '68ad85a7463006c963799a02',
  appId: '68ad85a7463006c963799a03',
  type: PublishChannelEnum.mcp,
  name: 'Support MCP',
  showCite: false,
  limit: {
    QPM: 60,
    maxUsagePoints: 1000,
    hookUrl: 'https://should-be-ignored.example.com'
  },
  app: {
    toolName: 'support_ask',
    description: 'Ask support assistant'
  }
};

const mockApp = {
  _id: '68ad85a7463006c963799a03',
  teamId: '68ad85a7463006c963799a01',
  tmbId: '68ad85a7463006c963799a02',
  name: 'Support App',
  type: AppTypeEnum.simple
};

describe('OutLink single-app MCP runtime', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadOutlinkProviderConfig.mockResolvedValue(mockOutLink);
    mocks.teamExists.mockResolvedValue({ _id: mockOutLink.teamId });
    mocks.teamMemberFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({ userId: 'user-1' })
    });
    mocks.assertCancellation.mockResolvedValue(undefined);
    mocks.appFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue(mockApp)
    });
    mocks.getAppLatestVersion.mockResolvedValue({
      versionId: 'v1',
      nodes: [
        { nodeId: 'start', flowNodeType: FlowNodeTypeEnum.workflowStart, inputs: [], outputs: [] }
      ],
      edges: [],
      chatConfig: {},
      resources: {}
    });
    mocks.isProVersion.mockReturnValue(true);
    mocks.authOutLinkLimit.mockResolvedValue({ uid: mockOutLink.shareId });
    mocks.authAppByTmbId.mockResolvedValue({});
    mocks.assertTeamFrequencyLimit.mockResolvedValue(undefined);
    mocks.prepareWorkflowFileQuery.mockImplementation(async ({ query }) => ({
      query,
      maxFileAmount: 10,
      maxBytesPerFile: 1024
    }));
    mocks.preChatRound.mockResolvedValue({
      stopped: false,
      chatId: 'chat-1',
      responseChatItemId: 'item-1',
      publishSource: { type: ChatSourceEnum.mcpPublish, id: mockOutLink._id },
      shouldPersistChatRound: true,
      releaseGenerationLease: vi.fn()
    });
    mocks.getRunningUserInfoByTmbId.mockResolvedValue({
      teamId: mockOutLink.teamId,
      tmbId: mockOutLink.tmbId
    });
    mocks.createWorkflowResourceContext.mockReturnValue({});
    mocks.dispatchWorkFlow.mockResolvedValue({
      flowUsages: [{ totalPoints: 12 }, { totalPoints: 8 }],
      assistantResponses: [{ text: { content: 'Answer[68ad85a7463006c963799a01](CITE)' } }],
      newVariables: {},
      durationSeconds: 1.2,
      system_memories: undefined,
      workflowRuntimeSummary: {}
    });
    mocks.finalizeChatRound.mockResolvedValue(undefined);
    mocks.addOutLinkUsage.mockResolvedValue(undefined);
  });

  it('returns single tool schema for the bound app', async () => {
    const tools = await getOutLinkMcpTools('share-mcp-123');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: 'support_ask',
      description: 'Ask support assistant',
      inputSchema: {
        type: 'object',
        required: ['question']
      }
    });
  });

  it('rejects when bound app is deleted or unsupported type', async () => {
    mocks.appFindOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue(null)
    });

    await expect(getOutLinkMcpTools('share-mcp-123')).rejects.toBe(OutLinkErrEnum.linkUnInvalid);
  });

  it('calls tool with mcpPublish sources, strips hookUrl during limit check, and records outLink usage', async () => {
    const result = await callOutLinkMcpTool({
      shareId: 'share-mcp-123',
      toolName: 'support_ask',
      inputs: { question: 'hello' }
    });

    expect(result).toBe('Answer');
    expect(mocks.authOutLinkLimit).toHaveBeenCalledWith(
      expect.objectContaining({
        outLink: expect.objectContaining({
          limit: {
            QPM: 60,
            maxUsagePoints: 1000
          }
        }),
        outLinkUid: 'share-mcp-123',
        question: 'hello'
      })
    );
    expect(mocks.preChatRound).toHaveBeenCalledWith(
      expect.objectContaining({
        source: ChatSourceEnum.mcpPublish,
        publishSource: { type: ChatSourceEnum.mcpPublish, id: mockOutLink._id },
        sourceName: 'Support MCP'
      })
    );
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        usageSource: UsageSourceEnum.mcpPublish,
        runningUserInfo: expect.objectContaining({ hasVerifiedMember: false })
      })
    );
    expect(mocks.addOutLinkUsage).toHaveBeenCalledWith({
      shareId: 'share-mcp-123',
      totalPoints: 20
    });
  });

  it('rejects mismatched toolName before executing workflow', async () => {
    await expect(
      callOutLinkMcpTool({
        shareId: 'share-mcp-123',
        toolName: 'wrong_tool',
        inputs: { question: 'hello' }
      })
    ).rejects.toBe(CommonErrEnum.missingParams);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });
});
