import { afterEach, describe, expect, it, beforeEach, vi } from 'vitest';
import {
  type Props,
  failChatRound,
  finalizeChatRound,
  updateInteractiveChat
} from '@fastgpt/service/core/chat/saveChat';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { stripInternalInteractiveFields } from '@fastgpt/service/core/chat/interactiveCard';
import { softDeleteChatItems } from '@fastgpt/service/core/chat/delete';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import { buildAgentLoopCoreRequestMessages } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/application/context/messages';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import type {
  ClientInteractiveCard,
  PersistedInteractiveCard
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { PendingInterruptEntry } from '@fastgpt/global/core/workflow/checkpoint/type';
import { chatCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import { createWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { serviceEnv } from '@fastgpt/service/env';
import { insertAppDoc } from '@test/utils/appFixture';
import { findOneChatDoc, insertChatDoc, updateOneChatDoc } from '@test/utils/chatFixture';
import {
  clearChatItemCollection,
  countChatItemDocs,
  findChatItemDocs,
  findOneChatItemDoc,
  insertChatItemDoc,
  insertChatItemDocs
} from '@test/utils/chatItemFixture';
import {
  findAppChatLogDocs,
  findOneAppChatLogDoc,
  updateOneAppChatLogDoc
} from '@test/utils/appChatLogFixture';
import {
  countChatItemResponseDocs,
  findChatItemResponseDocs,
  insertChatItemResponseDocs
} from '@test/utils/chatItemResponseFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { processError } from '@fastgpt/service/common/response';
import {
  ChatSourceEnum,
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { AIChatItemValueSchema } from '@fastgpt/global/core/chat/type';
import {
  FlowNodeTypeEnum,
  FlowNodeInputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';

const axiosPostMock = vi.hoisted(() => vi.fn());
const chatItemRepoOverrides = vi.hoisted<Partial<ChatItemRepository>>(() => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'ChatItemRepository',
    overrides: chatItemRepoOverrides
  });
});

vi.mock('@fastgpt/service/common/api/axios', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@fastgpt/service/common/api/axios')>();
  return {
    ...mod,
    axiosWithoutSSRF: {
      ...mod.axiosWithoutSSRF,
      post: axiosPostMock
    }
  };
});

const originalChatLogUrl = serviceEnv.CHAT_LOG_URL;
const originalChatLogInterval = serviceEnv.CHAT_LOG_INTERVAL;
const originalChatLogSourceIdPrefix = serviceEnv.CHAT_LOG_SOURCE_ID_PREFIX;

const createMockProps = (
  overrides?: Omit<Partial<Props>, 'workflowRuntimeSummary'> & {
    workflowRuntimeSummary?: Partial<NonNullable<Props['workflowRuntimeSummary']>>;
  },
  ids?: { appId?: string; teamId?: string; tmbId?: string }
): Props => {
  const { workflowRuntimeSummary, ...restOverrides } = overrides ?? {};
  return {
    chatId: 'test-chat-id',
    sourceType: ChatSourceTypeEnum.app,
    sourceId: ids?.appId || '67e0d5535c02d1d5cdede71f',
    teamId: ids?.teamId || '654a4107c32f3bf5f998452f',
    tmbId: ids?.tmbId || '65ab7007462ada7dbb899948',
    nodes: [
      {
        nodeId: 'node-1',
        name: 'test-node',
        flowNodeType: FlowNodeTypeEnum.workflowStart,
        inputs: [],
        outputs: []
      }
    ],
    source: ChatSourceEnum.online,
    userContent: {
      obj: ChatRoleEnum.Human,
      value: [
        {
          text: {
            content: 'Hello, how are you?'
          }
        }
      ]
    },
    aiContent: {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: 'I am doing well, thank you!'
          }
        }
      ]
    },
    durationSeconds: 2.5,
    ...restOverrides,
    ...(workflowRuntimeSummary
      ? {
          workflowRuntimeSummary: {
            citeCollectionIds: [],
            errorCount: 0,
            totalPoints: 0,
            llmInputTokens: 0,
            llmOutputTokens: 0,
            responseIds: [],
            finishedNodeIds: [],
            hasLoopRunBreak: false,
            hasToolStop: false,
            hasNestedEnd: false,
            ...workflowRuntimeSummary
          }
        }
      : {})
  };
};

describe('saveChat', () => {
  let testAppId: string;
  let testTeamId: string;
  let testTmbId: string;
  let preparedRoundSeq = 0;

  const runPreparedRound = async (props: Props) => {
    const dataId =
      props.aiContent.dataId || props.userContent.dataId || `round-${++preparedRoundSeq}`;
    const roundProps: Props = {
      ...props,
      userContent: { ...props.userContent, dataId },
      aiContent: { ...props.aiContent, dataId }
    };
    const prepared = await preChatRound({
      ...roundProps,
      responseChatItemId: dataId
    });
    try {
      await finalizeChatRound({
        ...roundProps,
        chatId: prepared.chatId
      });
      await prepared.titleGeneration;
    } finally {
      await prepared.releaseGenerationLease?.();
    }
  };

  beforeEach(async () => {
    axiosPostMock.mockReset();

    // Create test user
    const user = await injectRepo(UserRepoToken).create({
      data: {
        username: 'test-user',
        password: 'test-password'
      }
    });
    // Create test team
    const team = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Test Team',
        ownerId: user._id,
        avatar: 'test-avatar',
        createTime: new Date(),
        balance: 0
      }
    });
    testTeamId = String(team._id);

    // Create team member
    const teamMember = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(team._id),
        userId: String(user._id),
        name: 'Test Member',
        nameSortKey: buildTeamMemberNameSortKey('Test Member'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      }
    });
    testTmbId = String(teamMember._id);

    // Create a test app for use in tests
    const app = await insertAppDoc({
      name: 'Test App',
      type: AppTypeEnum.simple,
      teamId: team._id,
      tmbId: teamMember._id,
      avatar: 'test-avatar',
      intro: 'Test intro'
    });
    testAppId = String(app._id);
  });

  afterEach(() => {
    resetDalRepoOverrides(chatItemRepoOverrides);
    Object.assign(serviceEnv, {
      CHAT_LOG_URL: originalChatLogUrl,
      CHAT_LOG_INTERVAL: originalChatLogInterval,
      CHAT_LOG_SOURCE_ID_PREFIX: originalChatLogSourceIdPrefix
    });
  });

  describe('publishSource 保存边界', () => {
    it.each(['finalize', 'fail'] as const)('%s 尾部保存不回写旧来源和兼容字段', async (kind) => {
      const dataId = 'source-tail-round';
      const props = createMockProps(
        {
          source: 'api',
          publishSource: { type: ChatSourceEnum.api, id: testTmbId },
          sourceName: '旧渠道',
          userContent: { dataId, obj: ChatRoleEnum.Human, value: [] },
          aiContent: { dataId, obj: ChatRoleEnum.AI, value: [] }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      const latest = {
        publishSource: { type: ChatSourceEnum.share, id: testAppId },
        source: 'share',
        sourceName: '新渠道'
      };
      await insertChatDoc({
        appId: testAppId,
        sourceType: ChatSourceTypeEnum.app,
        teamId: testTeamId,
        tmbId: testTmbId,
        chatId: props.chatId,
        ...latest
      });
      await insertChatItemDocs(
        [ChatRoleEnum.Human, ChatRoleEnum.AI].map((obj) => ({
          appId: testAppId,
          sourceType: ChatSourceTypeEnum.app,
          teamId: testTeamId,
          tmbId: testTmbId,
          chatId: props.chatId,
          dataId,
          obj,
          value: []
        }))
      );
      if (kind === 'finalize') await finalizeChatRound(props);
      if (kind === 'fail')
        await failChatRound({ ...props, responseChatItemId: dataId, error: new Error('failed') });
      const saved = await findOneChatDoc({ appId: testAppId, chatId: props.chatId });
      expect(saved?.source).toBe(latest.source);
      expect(saved?.sourceName).toBe(latest.sourceName);
      expect(saved).not.toHaveProperty('shareId');
      expect(saved?.publishSource?.type).toBe(latest.publishSource.type);
      expect(String(saved?.publishSource?.id)).toBe(testAppId);
    });

    it('同一统计桶保留首条来源，新桶记录本次来源', async () => {
      const props = createMockProps(
        {
          source: 'api',
          publishSource: { type: ChatSourceEnum.api, id: testTmbId },
          sourceName: '首条渠道'
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await runPreparedRound(props);
      await runPreparedRound({
        ...props,
        publishSource: { type: ChatSourceEnum.api, id: testAppId },
        sourceName: '第二渠道'
      });
      let buckets = await findAppChatLogDocs({ appId: testAppId, chatId: props.chatId });
      expect(buckets).toHaveLength(1);
      expect(String(buckets[0].publishSource?.id)).toBe(testTmbId);
      expect(buckets[0].sourceName).toBe('首条渠道');
      expect(buckets[0].chatItemCount).toBe(2);
      await updateOneAppChatLogDoc(
        { _id: buckets[0]._id },
        { $set: { updateTime: new Date(Date.now() - 16 * 60 * 1000) } }
      );
      await runPreparedRound({
        ...props,
        publishSource: { type: ChatSourceEnum.api, id: testAppId },
        sourceName: '新桶渠道'
      });
      buckets = await findAppChatLogDocs(
        { appId: testAppId, chatId: props.chatId },
        { sort: { _id: 1 } }
      );
      expect(buckets).toHaveLength(2);
      expect(String(buckets[1].publishSource?.id)).toBe(testAppId);
      expect(buckets[1].sourceName).toBe('新桶渠道');
      expect(buckets[1].chatItemCount).toBe(1);
    });
  });
  describe('finalizeChatRound function', () => {
    it('should skip saving if chatId is empty', async () => {
      const props = createMockProps(
        { chatId: '' },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await finalizeChatRound(props);

      const chatItems = await findChatItemDocs({ appId: testAppId });
      expect(chatItems).toHaveLength(0);
    });

    it('should skip saving if chatId is NO_RECORD_HISTORIES', async () => {
      const props = createMockProps(
        { chatId: 'NO_RECORD_HISTORIES' },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await runPreparedRound(props);

      const chatItems = await findChatItemDocs({ appId: testAppId });
      expect(chatItems).toHaveLength(0);
    });

    it('should remove file URLs from user content before processing', async () => {
      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                file: {
                  type: ChatFileTypeEnum.image,
                  name: 'test.jpg',
                  url: 'https://example.com/test.jpg',
                  key: 'file-key-123'
                }
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props);

      // Verify that the URL was removed
      expect(props.userContent.value[0].file?.url).toBe('');
    });

    it('should create chat items and update chat record', async () => {
      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });

      await runPreparedRound(props);

      // Check chat items were created
      const chatItems = await findChatItemDocs({ appId: testAppId, chatId: props.chatId });
      expect(chatItems).toHaveLength(2);

      // Check human message
      const humanItem = chatItems.find((item) => item.obj === ChatRoleEnum.Human);
      expect(humanItem).toBeDefined();
      expect(humanItem?.value[0].text?.content).toBe('Hello, how are you?');

      // Check AI message
      const aiItem = chatItems.find((item) => item.obj === ChatRoleEnum.AI);
      expect(aiItem).toBeDefined();
      expect(aiItem?.value[0].text?.content).toBe('I am doing well, thank you!');

      // Check chat record
      const chat = await findOneChatDoc({ appId: testAppId, chatId: props.chatId });
      expect(chat).toBeDefined();
      expect(chat?.title).toBe('Hello, how are you?');
      expect(String(chat?.teamId)).toBe(props.teamId);
    });

    it('should normalize and validate variableList before saving chat', async () => {
      const props = createMockProps(
        {
          chatId: 'chat-variable-list-normalize',
          appChatConfig: {
            variables: [
              {
                key: 'query',
                label: 'Query',
                description: '',
                type: VariableInputEnum.textarea,
                valueType: null
              }
            ]
          } as any
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props);

      const chat = await findOneChatDoc({ appId: testAppId, chatId: props.chatId });
      expect(chat?.variableList).toEqual([
        expect.objectContaining({ valueType: WorkflowIOValueTypeEnum.string })
      ]);
    });

    it('should prevent malformed variableList from being saved', async () => {
      const props = createMockProps(
        {
          chatId: 'chat-variable-list-invalid',
          appChatConfig: {
            variables: [{ key: 'broken', description: '', type: VariableInputEnum.input }]
          } as any
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await expect(runPreparedRound(props)).rejects.toMatchObject({
        name: 'ZodError',
        issues: expect.arrayContaining([
          expect.objectContaining({
            code: 'invalid_type',
            path: [0, 'label']
          })
        ])
      });
      const chat = await findOneChatDoc({ appId: testAppId, chatId: props.chatId });
      expect(chat?.variableList).toEqual([]);
    });

    it('should persist agent loop control values in AI chat item value', async () => {
      const plan = {
        planId: 'plan_1',
        name: 'Compare products',
        description: 'Compare FastGPT and Dify',
        steps: [
          {
            id: 's1',
            name: 'Compare positioning',
            description: 'Compare product positioning',
            status: 'pending' as const
          }
        ]
      };
      const agentPlanUpdate = {
        id: 'call_update_plan',
        functionName: 'update_plan',
        params: '{"updates":[]}',
        response: 'ok'
      };
      const agentAsk = {
        id: 'call_ask_agent',
        functionName: 'ask_agent',
        params: '{"question":"请补充目标"}',
        askId: 'call_ask_agent'
      };
      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: { content: 'Final answer' }
              },
              {
                plan
              },
              {
                agentPlanUpdate
              },
              {
                agentAsk
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props);

      const aiItem = await findOneChatItemDoc({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });

      expect(aiItem?.value).toEqual(
        expect.arrayContaining([{ plan }, { agentPlanUpdate }, { agentAsk }])
      );
    });

    it('persists and reloads the complete model-visible tool response', async () => {
      const response = `${'a'.repeat(6000)}important middle content${'z'.repeat(6000)}`;
      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [
              {
                tools: [
                  {
                    id: 'call_search',
                    toolName: 'Search',
                    toolAvatar: '',
                    functionName: 'search',
                    params: '{}',
                    response
                  }
                ]
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props);
      const { histories } = await getChatItems({
        sourceType: props.sourceType,
        sourceId: props.sourceId,
        chatId: props.chatId,
        field: 'obj value',
        limit: 2,
        offset: 0
      });

      const aiItem = histories.find((item) => item.obj === ChatRoleEnum.AI);
      expect(aiItem?.value[0].tools?.[0].response).toBe(response);
      const messages = buildAgentLoopCoreRequestMessages({ messages: histories });
      expect(messages.find((message) => message.role === 'tool')).toMatchObject({
        tool_call_id: 'call_search',
        content: response
      });
    });

    it('should drop inline responseData from aiContent and not persist response rows', async () => {
      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: { content: 'Response' }
              }
            ],
            responseData: [
              {
                nodeId: 'xx',
                id: 'xx',
                moduleType: FlowNodeTypeEnum.chatNode,
                moduleName: 'Chat',
                runningTime: 1.5,
                totalPoints: 10
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props);

      const [aiItem, responseCount, log] = await Promise.all([
        findOneChatItemDoc({ appId: testAppId, chatId: props.chatId, obj: ChatRoleEnum.AI }),
        countChatItemResponseDocs({ appId: testAppId, chatId: props.chatId }),
        findOneAppChatLogDoc({ appId: testAppId, chatId: props.chatId })
      ]);
      expect(aiItem?.responseData).toBeUndefined();
      expect(responseCount).toBe(0);
      expect(log?.totalPoints).toBe(0);
    });

    it('should ignore inline responseData when calculating chat log error count', async () => {
      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [],
            responseData: [
              {
                nodeId: 'xx',
                id: 'xx',
                moduleType: FlowNodeTypeEnum.chatNode,
                moduleName: 'Chat',
                runningTime: 1.0,
                totalPoints: 5,
                errorText: 'API rate limit exceeded'
              }
            ]
          },
          errorMsg: 'API rate limit exceeded'
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props);

      const logs = await findAppChatLogDocs({ appId: testAppId, chatId: props.chatId });
      expect(logs).toHaveLength(1);
      expect(logs[0].errorCount).toBe(0);
    });

    it('should calculate total points from workflow runtime summary', async () => {
      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: []
          },
          workflowRuntimeSummary: {
            ...createWorkflowRuntimeSummary(),
            citeCollectionIds: [],
            errorCount: 0,
            totalPoints: 15,
            llmInputTokens: 0,
            llmOutputTokens: 0
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props);

      const logs = await findAppChatLogDocs({ appId: testAppId, chatId: props.chatId });
      expect(logs).toHaveLength(1);
      expect(logs[0].totalPoints).toBe(15);
    });

    it('should save cite ids, error count and log points from workflow runtime summary', async () => {
      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: []
          },
          workflowRuntimeSummary: {
            ...createWorkflowRuntimeSummary(),
            citeCollectionIds: ['collection-summary'],
            errorCount: 1,
            totalPoints: 9,
            llmInputTokens: 120,
            llmOutputTokens: 34
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props);

      const [chat, aiItem, log, responseCount] = await Promise.all([
        findOneChatDoc({ appId: testAppId, chatId: props.chatId }),
        findOneChatItemDoc({ appId: testAppId, chatId: props.chatId, obj: ChatRoleEnum.AI }),
        findOneAppChatLogDoc({ appId: testAppId, chatId: props.chatId }),
        countChatItemResponseDocs({ appId: testAppId, chatId: props.chatId })
      ]);

      expect(chat?.errorCount).toBe(1);
      expect(aiItem?.citeCollectionIds).toEqual(['collection-summary']);
      expect(log?.errorCount).toBe(1);
      expect(log?.totalPoints).toBe(9);
      expect(log?.totalInputTokens).toBe(120);
      expect(log?.totalOutputTokens).toBe(34);
      expect(responseCount).toBe(0);
    });

    it('should accumulate only runtime LLM tokens in chat summary', async () => {
      const firstProps = createMockProps(
        {
          chatId: 'runtime-chat-summary',
          workflowRuntimeSummary: {
            ...createWorkflowRuntimeSummary(),
            citeCollectionIds: [],
            errorCount: 0,
            totalPoints: 3,
            llmInputTokens: 7,
            llmOutputTokens: 11
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await runPreparedRound(firstProps);

      await runPreparedRound({
        ...firstProps,
        workflowRuntimeSummary: {
          ...createWorkflowRuntimeSummary(),
          ...firstProps.workflowRuntimeSummary,
          llmInputTokens: 3,
          llmOutputTokens: 5
        }
      });

      const chat = await findOneChatDoc({
        appId: testAppId,
        chatId: firstProps.chatId
      });
      expect(chat?.summary).toEqual({
        llmInputTokens: 10,
        llmOutputTokens: 16
      });
    });

    it('should push chat log response time from persisted response rows', async () => {
      Object.assign(serviceEnv, {
        CHAT_LOG_URL: 'http://chat-log.test',
        CHAT_LOG_INTERVAL: 50,
        CHAT_LOG_SOURCE_ID_PREFIX: 'test-'
      });

      const aiDataId = 'log-push-ai-data-id';
      const props = createMockProps(
        {
          durationSeconds: undefined,
          aiContent: {
            dataId: aiDataId,
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: { content: 'Log answer' }
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      // 预设 aiContent.dataId 并在 finalizeChatRound 启动日志推送定时器之前先落库响应明细，消除 50ms 竞态。
      await insertChatItemResponseDocs([
        {
          teamId: testTeamId,
          sourceType: ChatSourceTypeEnum.app,
          appId: testAppId,
          chatId: props.chatId,
          chatItemDataId: aiDataId,
          data: {
            nodeId: 'log-node',
            id: 'log-response',
            moduleType: FlowNodeTypeEnum.chatNode,
            moduleName: 'Log Chat',
            runningTime: 1.25,
            totalPoints: 4
          }
        }
      ]);
      await runPreparedRound(props);

      await vi.waitFor(() => expect(axiosPostMock).toHaveBeenCalledTimes(1));

      expect(axiosPostMock.mock.calls[0][0]).toBe('http://chat-log.test/api/chat/push');
      expect(axiosPostMock.mock.calls[0][1]).toMatchObject({
        chatId: props.chatId,
        responseTime: 1250,
        sourceId: `test-${testAppId}`
      });

      // 当 chatitems.durationSeconds 存在时优先直读，无需回查响应明细聚合。
      const directProps = createMockProps(
        {
          chatId: `${props.chatId}-direct`,
          durationSeconds: 2.5
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await runPreparedRound(directProps);
      await vi.waitFor(() => expect(axiosPostMock).toHaveBeenCalledTimes(2));
      expect(axiosPostMock.mock.calls[1][1]).toMatchObject({
        chatId: directProps.chatId,
        responseTime: 2500,
        sourceId: `test-${testAppId}`
      });
    });

    it('should merge metadata from existing chat', async () => {
      const props1 = createMockProps(
        {
          metadata: { source: 'web', version: '1.0' }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props1);

      const props2 = createMockProps(
        {
          chatId: props1.chatId,
          metadata: { user: 'test-user' }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props2);

      const chat = await findOneChatDoc({ appId: testAppId, chatId: props1.chatId });
      expect(chat?.metadata).toMatchObject({
        source: 'web',
        version: '1.0',
        user: 'test-user'
      });
    });

    it('should strip client appSandboxEnabled metadata on non-test chats while persisting token summary', async () => {
      const props = createMockProps(
        {
          chatId: 'sandbox-security-chat',
          source: ChatSourceEnum.api,
          publishSource: { type: ChatSourceEnum.api, id: testTmbId },
          metadata: {
            source: 'api',
            appSandboxEnabled: true
          },
          workflowRuntimeSummary: {
            ...createWorkflowRuntimeSummary(),
            citeCollectionIds: [],
            errorCount: 0,
            totalPoints: 0,
            llmInputTokens: 3,
            llmOutputTokens: 5
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props);

      const chat = await findOneChatDoc({ appId: testAppId, chatId: props.chatId });
      expect(chat?.metadata).toEqual({ source: 'api' });
      expect(chat?.summary).toEqual({
        llmInputTokens: 3,
        llmOutputTokens: 5
      });
    });

    it('should prioritize systemMetadata.originIp over client metadata and strip spoofed client originIp', async () => {
      const props1 = createMockProps(
        {
          chatId: 'system-metadata-origin-ip',
          source: ChatSourceEnum.api,
          publishSource: { type: ChatSourceEnum.api, id: testTmbId },
          metadata: {
            custom: 'keep',
            originIp: 12345
          },
          systemMetadata: {
            originIp: '139.162.20.230'
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await runPreparedRound(props1);

      const chat1 = await findOneChatDoc({ appId: testAppId, chatId: props1.chatId });
      expect(chat1?.metadata).toEqual({
        custom: 'keep',
        originIp: '139.162.20.230'
      });

      // 后续轮次显式传 systemMetadata 时，客户端 metadata.originIp 不得覆盖已保存的服务端 originIp。
      const props2 = createMockProps(
        {
          chatId: props1.chatId,
          source: ChatSourceEnum.api,
          publishSource: { type: ChatSourceEnum.api, id: testTmbId },
          metadata: {
            originIp: '8.8.8.8',
            extra: 'v2'
          },
          systemMetadata: {}
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await runPreparedRound(props2);

      const chat2 = await findOneChatDoc({ appId: testAppId, chatId: props1.chatId });
      expect(chat2?.metadata).toEqual({
        custom: 'keep',
        extra: 'v2',
        originIp: '139.162.20.230'
      });

      // 未传 systemMetadata 时，后续轮次仍保留历史已落库的 originIp，同时丢弃客户端伪造的 metadata.originIp。
      const propsFollowUpWithoutSystemMetadata = createMockProps(
        {
          chatId: props1.chatId,
          source: ChatSourceEnum.api,
          publishSource: { type: ChatSourceEnum.api, id: testTmbId },
          metadata: {
            originIp: '1.2.3.4',
            extra: 'v3'
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await runPreparedRound(propsFollowUpWithoutSystemMetadata);

      const chatFollowUp = await findOneChatDoc({ appId: testAppId, chatId: props1.chatId });
      expect(chatFollowUp?.metadata).toEqual({
        custom: 'keep',
        extra: 'v3',
        originIp: '139.162.20.230'
      });

      // 未传 systemMetadata 的新对话中，客户端 metadata.originIp 一律丢弃，不再兜底写入。
      const props3 = createMockProps(
        {
          chatId: 'client-metadata-origin-ip-ignored',
          source: ChatSourceEnum.online,
          metadata: {
            originIp: '139.162.20.230',
            custom: 'ok'
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await runPreparedRound(props3);

      const chat3 = await findOneChatDoc({ appId: testAppId, chatId: props3.chatId });
      expect(chat3?.metadata).toEqual({ custom: 'ok' });

      const props4 = createMockProps(
        {
          chatId: 'client-metadata-invalid-origin-ip',
          source: ChatSourceEnum.api,
          publishSource: { type: ChatSourceEnum.api, id: testTmbId },
          metadata: {
            originIp: { spoof: true },
            custom: 'ok'
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await runPreparedRound(props4);

      const chat4 = await findOneChatDoc({ appId: testAppId, chatId: props4.chatId });
      expect(chat4?.metadata).toEqual({ custom: 'ok' });
    });

    it('should track duration seconds', async () => {
      const props = createMockProps(
        {
          durationSeconds: 3.75
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await runPreparedRound(props);

      const aiItem = await findOneChatItemDoc({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (aiItem) {
        if ('durationSeconds' in aiItem) {
          expect(aiItem?.durationSeconds).toBe(3.75);
        } else {
          throw new Error('aiItem does not have durationSeconds');
        }
      }
    });
  });

  describe('prepared chat round finalization', () => {
    it('should finalize prepared round without creating duplicate chat items', async () => {
      const responseChatItemId = 'prepared-ai-finalize';
      const props = createMockProps(
        {
          userContent: {
            dataId: responseChatItemId,
            obj: ChatRoleEnum.Human,
            value: [
              {
                text: {
                  content: 'Hello, how are you?'
                }
              }
            ]
          },
          aiContent: {
            dataId: responseChatItemId,
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: {
                  content: 'Final answer'
                }
              }
            ]
          },
          workflowRuntimeSummary: {
            ...createWorkflowRuntimeSummary(),
            citeCollectionIds: [],
            errorCount: 0,
            totalPoints: 0,
            llmInputTokens: 13,
            llmOutputTokens: 17
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await insertChatDoc({
        appId: testAppId,
        chatId: props.chatId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: props.source,
        hasBeenRead: false
      });
      await insertChatItemDocs([
        {
          teamId: testTeamId,
          tmbId: testTmbId,
          sourceType: ChatSourceTypeEnum.app,
          appId: testAppId,
          chatId: props.chatId,
          dataId: responseChatItemId,
          obj: ChatRoleEnum.Human,
          value: []
        },
        {
          teamId: testTeamId,
          tmbId: testTmbId,
          sourceType: ChatSourceTypeEnum.app,
          appId: testAppId,
          chatId: props.chatId,
          dataId: responseChatItemId,
          obj: ChatRoleEnum.AI,
          value: []
        }
      ]);

      await finalizeChatRound(props);

      const chat = await findOneChatDoc({ appId: testAppId, chatId: props.chatId });
      expect(chat).not.toHaveProperty('chatGenerateStatus');
      expect(chat?.hasBeenRead).toBe(false);
      expect(chat?.summary).toEqual({
        llmInputTokens: 13,
        llmOutputTokens: 17
      });

      const chatItems = await findChatItemDocs({ appId: testAppId, chatId: props.chatId });
      expect(chatItems).toHaveLength(2);

      const aiItem = chatItems.find((item) => item.obj === ChatRoleEnum.AI);
      expect(aiItem?.dataId).toBe(responseChatItemId);
      expect(aiItem?.value[0].text?.content).toBe('Final answer');

      const responses = await findChatItemResponseDocs({
        appId: testAppId,
        chatId: props.chatId,
        chatItemDataId: responseChatItemId
      });
      expect(responses).toHaveLength(0);
      expect(aiItem?.responseData).toBeUndefined();

      const finalizedLog = await findOneAppChatLogDoc({ appId: testAppId, chatId: props.chatId });
      expect(finalizedLog).toMatchObject({
        chatItemCount: 1,
        errorCount: 0,
        totalPoints: 0,
        totalInputTokens: 13,
        totalOutputTokens: 17,
        isFirstChat: true
      });
    });

    it('should persist skill edit uploaded files by removing S3 TTL after finalization', async () => {
      const responseChatItemId = 'skill-edit-file-finalize';
      const fileKey = `chat/${ChatSourceTypeEnum.skillEdit}/${testAppId}/${testTmbId}/skill-chat-id/spec.md`;
      const props = createMockProps(
        {
          chatId: 'skill-chat-id',
          sourceType: ChatSourceTypeEnum.skillEdit,
          sourceId: testAppId,
          userContent: {
            dataId: responseChatItemId,
            obj: ChatRoleEnum.Human,
            value: [
              {
                file: {
                  type: ChatFileTypeEnum.file,
                  name: 'spec.md',
                  url: 'https://example.com/temp-preview',
                  key: fileKey
                }
              }
            ]
          },
          aiContent: {
            dataId: responseChatItemId,
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: {
                  content: 'Skill debug answer'
                }
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await injectRepo(S3TtlRepoToken).create({
        bucketName: S3Buckets.private,
        minioKey: fileKey,
        expiredTime: new Date(Date.now() + 60 * 60 * 1000)
      });
      await insertChatDoc({
        appId: testAppId,
        chatId: props.chatId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        source: props.source,
        hasBeenRead: false
      });
      await insertChatItemDocs([
        {
          teamId: testTeamId,
          tmbId: testTmbId,
          sourceType: ChatSourceTypeEnum.skillEdit,
          appId: testAppId,
          chatId: props.chatId,
          dataId: responseChatItemId,
          obj: ChatRoleEnum.Human,
          value: []
        },
        {
          teamId: testTeamId,
          tmbId: testTmbId,
          sourceType: ChatSourceTypeEnum.skillEdit,
          appId: testAppId,
          chatId: props.chatId,
          dataId: responseChatItemId,
          obj: ChatRoleEnum.AI,
          value: []
        }
      ]);

      await finalizeChatRound(props);

      expect(
        await injectRepo(S3TtlRepoToken).findPendingKeys({
          bucketName: S3Buckets.private,
          keys: [fileKey]
        })
      ).toEqual([]);

      const humanItem = await findOneChatItemDoc({
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.Human
      });
      if (humanItem?.obj !== ChatRoleEnum.Human) {
        throw new Error('Expected Human chat item');
      }
      expect(humanItem.value[0].file).toEqual({
        type: ChatFileTypeEnum.file,
        name: 'spec.md',
        url: '',
        key: fileKey
      });
    });

    it('should mark prepared round as error and keep ai placeholder', async () => {
      const responseChatItemId = 'prepared-ai-error';
      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });

      await insertChatDoc({
        appId: testAppId,
        chatId: props.chatId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: props.source,
        hasBeenRead: false
      });
      await insertChatItemDoc({
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        chatId: props.chatId,
        dataId: responseChatItemId,
        obj: ChatRoleEnum.AI,
        value: []
      });

      await failChatRound({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId: props.chatId,
        responseChatItemId,
        error: new Error('stream failed')
      });

      const chat = await findOneChatDoc({ appId: testAppId, chatId: props.chatId });
      expect(chat).not.toHaveProperty('chatGenerateStatus');
      expect(chat?.hasBeenRead).toBe(false);

      const aiItem = await findOneChatItemDoc({
        appId: testAppId,
        chatId: props.chatId,
        dataId: responseChatItemId,
        obj: ChatRoleEnum.AI
      });
      expect(aiItem?.value).toEqual([]);
      expect(aiItem?.errorMsg).toContain('stream failed');
    });
  });

  describe('updateInteractiveChat function', () => {
    const findActiveCkpt = (chatId: string) =>
      chatCheckpointService.findByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId
      });
    const createAiChatItem = async (
      chatId: string,
      dataId: string,
      value: any[],
      extra: Record<string, unknown> = {}
    ) => {
      if (
        !(await findOneChatDoc({ sourceType: ChatSourceTypeEnum.app, appId: testAppId, chatId }))
      ) {
        await insertChatDoc({
          sourceType: ChatSourceTypeEnum.app,
          appId: testAppId,
          chatId,
          teamId: testTeamId,
          tmbId: testTmbId,
          source: ChatSourceEnum.online,
          variables: {},
          summary: { llmInputTokens: 0, llmOutputTokens: 0 }
        });
      }
      return insertChatItemDoc({
        chatId,
        dataId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value,
        ...extra
      });
    };
    const createCheckpointAndInterrupt = async ({
      chatId = 'test-chat-id',
      aiChatItemDataId,
      interruptId = 'int-1',
      prompt,
      parentToolCallId,
      extraInterrupts = []
    }: {
      chatId?: string;
      aiChatItemDataId: string;
      interruptId?: string;
      prompt: PendingInterruptEntry['prompt'];
      parentToolCallId?: string;
      extraInterrupts?: PendingInterruptEntry[];
    }) => {
      const answeringInterrupt: PendingInterruptEntry = {
        interruptId,
        scopePath: 'root',
        priority: prompt.type === 'paymentPause' ? 0 : 1,
        rootEntryNodeId: 'node_1',
        sourceNodeId: 'node_1',
        ...(parentToolCallId ? { parentToolCallId } : {}),
        prompt
      };
      const pendingInterrupts = [answeringInterrupt, ...extraInterrupts];
      const activeCheckpoint = await chatCheckpointService.saveSuspendedCheckpoint({
        teamId: testTeamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        aiChatItemDataId,
        scopes: {},
        pendingInterrupts
      });
      const card: PersistedInteractiveCard = {
        ...prompt,
        interruptId,
        status: 'pending',
        ...(parentToolCallId ? { parentToolCallId } : {})
      };
      return { activeCheckpoint, answeringInterrupt, card };
    };

    it('preserves root canonical memories while cleaning legacy child memories on submit and physically deletes checkpoint', async () => {
      const rootKey = `app:${testAppId}:extract_1`;
      const recursiveKey = `node:reenter/app:${testAppId}:extract_1`;
      const legacyChildKey = 'app:child-app:extract_1';
      const scopedChildKey = 'node:child/app:child-app:extract_1';
      const rootMemory = { city: 'root-city' };
      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        aiChatItemDataId: 'memory-submit',
        interruptId: 'int-mem-1',
        prompt: {
          type: 'userSelect',
          params: { description: '', userSelectOptions: [{ key: 'continue', value: 'Continue' }] }
        }
      });
      await createAiChatItem('test-chat-id', 'memory-submit', [{ interactive: card }], {
        memories: {
          [rootKey]: rootMemory,
          [legacyChildKey]: { stale: true }
        }
      });
      const props = createMockProps(
        {
          userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Continue' } }] },
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [],
            memories: {
              [recursiveKey]: { city: 'recursive-city' },
              [scopedChildKey]: { updated: true }
            }
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await updateInteractiveChat({
        ...props,
        activeCheckpoint,
        answeringInterrupt
      });

      const saved = await findOneChatItemDoc({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (!saved || saved.obj !== ChatRoleEnum.AI) throw new Error('AI chat item was not saved');
      expect(saved.memories).toEqual({
        [rootKey]: rootMemory,
        [recursiveKey]: { city: 'recursive-city' },
        [scopedChildKey]: { updated: true }
      });
      // submit 完成后必须立即物理删除断点，DB 零残留
      expect(await findActiveCkpt(props.chatId)).toBeNull();
    });

    it('increments active app_chat_logs bucket metrics on interactive continuation without creating a new bucket', async () => {
      const chatId = 'interactive-log-merge-chat';
      const baseProps = createMockProps(
        {
          chatId,
          workflowRuntimeSummary: {
            citeCollectionIds: [],
            responseIds: [],
            finishedNodeIds: [],
            hasLoopRunBreak: false,
            hasToolStop: false,
            hasNestedEnd: false,
            errorCount: 0,
            totalPoints: 2,
            llmInputTokens: 10,
            llmOutputTokens: 20
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await runPreparedRound(baseProps);

      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        chatId,
        aiChatItemDataId: 'interactive-log-submit',
        interruptId: 'int-log-1',
        prompt: {
          type: 'userSelect',
          params: { description: '', userSelectOptions: [{ key: 'continue', value: 'Continue' }] }
        }
      });

      await insertChatItemDoc({
        chatId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'interactive-log-submit',
        value: [{ interactive: card }]
      });

      await updateInteractiveChat({
        ...createMockProps(
          {
            chatId,
            userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Continue' } }] },
            aiContent: { obj: ChatRoleEnum.AI, value: [] },
            durationSeconds: 1.5,
            workflowRuntimeSummary: {
              citeCollectionIds: [],
              responseIds: [],
              finishedNodeIds: [],
              hasLoopRunBreak: false,
              hasToolStop: false,
              hasNestedEnd: false,
              errorCount: 1,
              totalPoints: 3,
              llmInputTokens: 5,
              llmOutputTokens: 8
            }
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        ),
        activeCheckpoint,
        answeringInterrupt
      });

      const buckets = await findAppChatLogDocs({ appId: testAppId, chatId });
      expect(buckets).toHaveLength(1);
      expect(buckets[0]).toMatchObject({
        chatItemCount: 2,
        errorCount: 1,
        totalPoints: 5,
        totalInputTokens: 15,
        totalOutputTokens: 28,
        totalResponseTime: 4
      });
    });

    it.each(['agentAsk', 'workflowBuilderPreview'] as const)(
      'does not persist or reject an ephemeral %s reply',
      async (type) => {
        const prompt: PendingInterruptEntry['prompt'] =
          type === 'agentAsk'
            ? {
                type: 'agentAsk',
                params: {
                  toolCallId: 'interactive-call',
                  arguments: JSON.stringify({
                    reason: '',
                    blockerType: 'user_choice',
                    questions: [
                      {
                        question: 'Question',
                        options: [
                          { summary: 'A', value: 'A' },
                          { summary: 'B', value: 'B' }
                        ]
                      }
                    ]
                  })
                }
              }
            : {
                type: 'workflowBuilderPreview',
                params: {
                  toolCallId: 'interactive-call',
                  arguments: JSON.stringify({
                    title: 'Confirm?',
                    mermaid: 'flowchart LR; A --> B',
                    sections: [{ title: 'Goal', content: 'Build' }]
                  })
                }
              };
        const { activeCheckpoint, answeringInterrupt } = await createCheckpointAndInterrupt({
          chatId: 'NO_RECORD_HISTORIES',
          aiChatItemDataId: 'ephemeral-ai',
          interruptId: 'interactive-call',
          prompt
        });
        const props = createMockProps(
          { chatId: 'NO_RECORD_HISTORIES' },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        );
        await expect(
          updateInteractiveChat({
            ...props,
            activeCheckpoint,
            answeringInterrupt,
            shouldFinalizePreparedRound: false
          })
        ).resolves.toBeUndefined();
        expect(await countChatItemDocs({ appId: testAppId })).toBe(0);
      }
    );

    it.each([
      { label: 'chatId is empty', chatId: '', aiChatItemDataId: 'ai-empty', seedHuman: false },
      {
        label: 'no AI chat item exists',
        chatId: 'test-chat-id',
        aiChatItemDataId: 'missing-ai',
        seedHuman: false
      },
      {
        label: 'target chat item is not AI',
        chatId: 'test-chat-id',
        aiChatItemDataId: 'human-only',
        seedHuman: true
      }
    ])('should skip update when $label', async ({ chatId, aiChatItemDataId, seedHuman }) => {
      if (seedHuman) {
        await insertChatItemDoc({
          chatId,
          teamId: testTeamId,
          tmbId: testTmbId,
          sourceType: ChatSourceTypeEnum.app,
          appId: testAppId,
          dataId: aiChatItemDataId,
          obj: ChatRoleEnum.Human,
          value: [{ text: { content: 'Hello' } }]
        });
      }
      const props = createMockProps(
        { chatId },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      const { activeCheckpoint, answeringInterrupt } = await createCheckpointAndInterrupt({
        chatId: chatId || 'placeholder-chat',
        aiChatItemDataId,
        prompt: {
          type: 'userSelect',
          params: {
            description: '',
            userSelectOptions: [
              { key: 'opt1', value: 'Option 1' },
              { key: 'opt2', value: 'Option 2' }
            ]
          }
        }
      });

      await updateInteractiveChat({ activeCheckpoint, answeringInterrupt, ...props });

      expect(await findOneChatDoc({ appId: testAppId, chatId: props.chatId })).toBeNull();
    });

    it('should update userSelect interactive value by interruptId, merge AI values, accumulate duration, and leave zero runtime fields', async () => {
      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        aiChatItemDataId: 'data-id-1',
        interruptId: 'int-select-1',
        prompt: {
          type: 'userSelect',
          params: {
            description: '',
            userSelectOptions: [
              { key: 'opt1', value: 'Option 1' },
              { key: 'opt2', value: 'Option 2' }
            ]
          }
        }
      });
      await createAiChatItem(
        'test-chat-id',
        'data-id-1',
        [{ text: { content: 'First response' } }, { interactive: card }],
        { durationSeconds: 1.5 }
      );

      const props = createMockProps(
        {
          durationSeconds: 2.3,
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [{ text: { content: 'Option 1' } }]
          },
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [{ text: { content: 'Second response' } }]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await updateInteractiveChat({ activeCheckpoint, answeringInterrupt, ...props });

      const chatItem = await findOneChatItemDoc({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1'
      });
      if (!chatItem || chatItem.obj !== ChatRoleEnum.AI) {
        throw new Error('chatItem does not have AI value');
      }
      const updatedCard = chatItem.value[1].interactive;
      if (updatedCard?.type !== 'userSelect') {
        throw new Error('chatItem does not have userSelect interactive');
      }
      expect(updatedCard.status).toBe('submitted');
      expect(updatedCard.params.userSelectedVal).toBe('Option 1');
      expect(chatItem.durationSeconds).toBe(3.8);
      expect(chatItem.value.at(-1)?.text?.content).toBe('Second response');
      expect(JSON.stringify(updatedCard)).not.toContain('entryNodeIds');
      expect(JSON.stringify(updatedCard)).not.toContain('memoryEdges');
      expect(JSON.stringify(updatedCard)).not.toContain('nodeOutputs');
    });

    it('should update userInput interactive value and sanitize fileSelect values before storing', async () => {
      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        aiChatItemDataId: 'data-id-1',
        interruptId: 'int-input-1',
        prompt: {
          type: 'userInput',
          params: {
            description: '',
            inputForm: [
              {
                key: 'username',
                type: FlowNodeInputTypeEnum.input,
                label: 'Username',
                value: undefined,
                required: false
              },
              {
                key: 'upload',
                type: FlowNodeInputTypeEnum.fileSelect,
                label: 'Upload',
                value: [],
                required: false
              }
            ]
          }
        }
      });
      await createAiChatItem('test-chat-id', 'data-id-1', [{ interactive: card }]);

      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                text: {
                  content: JSON.stringify({
                    username: 'john_doe',
                    upload: [
                      {
                        id: 'runtime-id',
                        key: 'chat/files/invoice.png',
                        url: 'https://preview.example.com/invoice.png',
                        name: 'invoice.png',
                        type: ChatFileTypeEnum.image,
                        icon: 'https://preview.example.com/invoice.png',
                        status: 'done',
                        process: 100,
                        error: 'should not persist'
                      },
                      {
                        id: 'external-id',
                        url: 'https://external.example.com/report.pdf',
                        name: 'report.pdf',
                        type: ChatFileTypeEnum.file,
                        status: 'done'
                      },
                      {
                        url: 'data:image/png;base64,AAAA',
                        name: 'inline.png',
                        type: ChatFileTypeEnum.image
                      }
                    ]
                  })
                }
              }
            ]
          },
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: []
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await updateInteractiveChat({ activeCheckpoint, answeringInterrupt, ...props });

      const chatItem = await findOneChatItemDoc({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (chatItem?.obj !== ChatRoleEnum.AI) {
        throw new Error('chatItem does not have AI interactive value');
      }
      const lastValue = chatItem.value[chatItem.value.length - 1];
      if (lastValue.interactive?.type !== 'userInput') {
        throw new Error('chatItem does not have userInput interactive');
      }
      expect(lastValue.interactive.status).toBe('submitted');
      expect(lastValue.interactive.params).not.toHaveProperty('submitted');
      expect(lastValue.interactive.params.inputForm[0].value).toBe('john_doe');
      expect(lastValue.interactive.params.inputForm[1].value).toEqual([
        {
          key: 'chat/files/invoice.png',
          name: 'invoice.png',
          type: ChatFileTypeEnum.image
        },
        {
          url: 'https://external.example.com/report.pdf',
          name: 'report.pdf',
          type: ChatFileTypeEnum.document
        }
      ]);
    });

    it('should require a prepared round for agentAsk new records', async () => {
      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        aiChatItemDataId: 'plan-ask-data-id',
        interruptId: 'call_ask_agent',
        prompt: {
          type: 'agentAsk',
          params: {
            toolCallId: 'call_ask_agent',
            arguments: JSON.stringify({
              reason: '需要用户明确任务目标',
              blockerType: 'user_choice',
              questions: [
                {
                  question: '请补充目标',
                  options: [
                    { summary: '继续研究 Rust', value: '继续研究 Rust' },
                    { summary: '改为研究 Go', value: '改为研究 Go' },
                    { summary: '先给出学习路线', value: '先给出学习路线' }
                  ]
                }
              ]
            })
          }
        }
      });
      await createAiChatItem('test-chat-id', 'plan-ask-data-id', [{ interactive: card }]);

      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [{ text: { content: '深入了解 Rust 系统编程方向' } }]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await expect(
        updateInteractiveChat({ activeCheckpoint, answeringInterrupt, ...props })
      ).rejects.toThrow('Prepared chat round is required for interactive query');
    });

    it.each(['agentAsk', 'confirm', 'revise', 'cancel'] as const)(
      'saves %s as a normal structured user round without rewriting the original AI and marks checkpoint consumed',
      async (action) => {
        const prompt: PendingInterruptEntry['prompt'] =
          action === 'agentAsk'
            ? {
                type: 'agentAsk',
                params: {
                  toolCallId: 'ask-1',
                  arguments: JSON.stringify({
                    reason: '',
                    blockerType: 'user_choice',
                    questions: [
                      {
                        question: '方向？',
                        options: [
                          { summary: 'Rust', value: 'rust' },
                          { summary: 'Go', value: 'go' }
                        ]
                      }
                    ]
                  })
                }
              }
            : {
                type: 'workflowBuilderPreview',
                params: {
                  toolCallId: 'preview-1',
                  arguments: JSON.stringify({
                    title: '确认方案？',
                    mermaid: 'flowchart LR; A --> B',
                    sections: [{ title: 'Goal', content: 'Build the workflow' }],
                    actions: [
                      { value: 'confirm', label: 'Confirm', inputMode: 'none' },
                      { value: 'revise', label: 'Revise', inputMode: 'text' },
                      { value: 'cancel', label: 'Cancel', inputMode: 'none' }
                    ]
                  })
                }
              };
        const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
          aiChatItemDataId: 'previous-ai',
          interruptId: prompt.params.toolCallId,
          prompt
        });
        const select =
          action === 'agentAsk'
            ? { type: 'agentAsk' as const, questions: [{ question: '方向？', value: 'rust' }] }
            : action === 'revise'
              ? {
                  type: 'workflowBuilderPreview' as const,
                  action: 'revise' as const,
                  reviseText: '增加审核分支'
                }
              : { type: 'workflowBuilderPreview' as const, action };
        const props = createMockProps(
          {
            userContent: { obj: ChatRoleEnum.Human, value: [{ select }] },
            aiContent: {
              obj: ChatRoleEnum.AI,
              dataId: 'new-round',
              value: [{ text: { content: 'Continued' } }]
            }
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        );
        const source = {
          appId: testAppId,
          sourceType: props.sourceType,
          chatId: props.chatId,
          teamId: testTeamId,
          tmbId: testTmbId
        };
        await insertChatDoc({ ...source, source: props.source, title: 'Test' });
        await insertChatItemDoc({
          ...source,
          obj: ChatRoleEnum.AI,
          dataId: 'previous-ai',
          value: [{ interactive: card }]
        });
        const prepared = await preChatRound({
          ...props,
          userContent: props.userContent,
          responseChatItemId: 'new-round',
          interruptId: prompt.params.toolCallId
        });
        try {
          expect(prepared.shouldFinalizePreparedRound).toBe(true);
          await updateInteractiveChat({
            ...props,
            activeCheckpoint: prepared.activeCheckpoint ?? activeCheckpoint,
            answeringInterrupt: prepared.answeringInterrupt ?? answeringInterrupt,
            shouldFinalizePreparedRound: true
          });
          const records = await findChatItemDocs(
            { ...source, deleteTime: null },
            { sort: { _id: 1 } }
          );
          expect(records.map((item) => item.obj)).toEqual([
            ChatRoleEnum.AI,
            ChatRoleEnum.Human,
            ChatRoleEnum.AI
          ]);
          expect(records[0].value).toEqual([{ interactive: { ...card, status: 'submitted' } }]);
          expect(records[1].value).toEqual([{ select }]);
          expect(records[1].dataId).toBe('new-round');
          expect(records[2].value[0].text?.content).toBe('Continued');

          // query 完成后立即物理删除断点，DB 零残留
          expect(await findActiveCkpt(props.chatId)).toBeNull();
        } finally {
          await prepared.releaseGenerationLease?.();
        }
      }
    );

    const mkPlan = (planId: string, status: 'pending' | 'in_progress' | 'done') => ({
      planId,
      name: `Plan ${planId}`,
      description: null,
      steps: [{ id: `s_${planId}`, name: 'Step', status }]
    });
    const mkTool = (id: string, response: string, extra: Record<string, unknown> = {}) => ({
      id,
      toolName: id,
      toolAvatar: '',
      functionName: id,
      params: '{}',
      response,
      ...extra
    });

    it('should merge child interactive tool response and co-located plan:null into existing values', async () => {
      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        aiChatItemDataId: 'tool-child-data-id',
        interruptId: 'int-tool-child-1',
        parentToolCallId: 'call_select_1',
        prompt: {
          type: 'userSelect',
          params: { description: '请选择', userSelectOptions: [{ key: 'A', value: 'Option A' }] }
        }
      });
      await createAiChatItem('test-chat-id', 'tool-child-data-id', [
        {
          id: 'call_select_1',
          tools: [
            mkTool('call_select_1', 'none', { toolName: '收集问题', functionName: 'select_tool' })
          ]
        },
        { plan: mkPlan('plan_1', 'in_progress') },
        { interactive: card }
      ]);

      await updateInteractiveChat({
        activeCheckpoint,
        answeringInterrupt,
        ...createMockProps(
          {
            userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'A' } }] },
            aiContent: {
              obj: ChatRoleEnum.AI,
              value: [
                {
                  id: 'call_select_1',
                  tools: [
                    mkTool('call_select_1', 'A', { toolName: '', functionName: '', params: '' })
                  ],
                  plan: null
                },
                { text: { content: '已继续执行' } }
              ],
              responseData: []
            }
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      });

      const chatItem = await findOneChatItemDoc({
        appId: testAppId,
        chatId: 'test-chat-id',
        obj: ChatRoleEnum.AI,
        dataId: 'tool-child-data-id'
      });
      if (chatItem?.obj !== ChatRoleEnum.AI) throw new Error('chatItem does not have AI value');

      expect(chatItem.value).toHaveLength(5);
      expect(chatItem.value[0].tools?.[0]).toMatchObject({
        id: 'call_select_1',
        toolName: '收集问题',
        functionName: 'select_tool',
        response: 'A'
      });
      expect(chatItem.value[1].plan).toMatchObject({ planId: 'plan_1' });
      expect(chatItem.value[2].interactive).toMatchObject({
        type: 'userSelect',
        status: 'submitted',
        parentToolCallId: 'call_select_1',
        params: { userSelectedVal: 'A' }
      });
      expect(chatItem.value[3]).toEqual({ id: 'call_select_1', plan: null });
      expect(chatItem.value[4].text?.content).toBe('已继续执行');
    });

    it('should compact resumed plans by planId while preserving displayOnly, dropping empty-text shells, and hiding hidden tools', async () => {
      const chatId = 'plan-compact-interactive-chat';
      const [displayOnlyPlan, plan1Done, plan2] = [
        mkPlan('plan_1', 'pending'),
        mkPlan('plan_1', 'done'),
        mkPlan('plan_2', 'in_progress')
      ];
      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        chatId,
        aiChatItemDataId: 'plan-compact-data-id',
        interruptId: 'int-plan-compact',
        prompt: {
          type: 'userSelect',
          params: { description: 'Confirm?', userSelectOptions: [{ key: 'yes', value: 'Yes' }] }
        }
      });
      await createAiChatItem(chatId, 'plan-compact-data-id', [
        { plan: displayOnlyPlan, displayOnly: true },
        { id: 'call_empty', tools: [mkTool('call_empty', 'none')] },
        { id: 'call_mixed', tools: [mkTool('call_mixed', 'none')] },
        { plan: mkPlan('plan_1', 'in_progress') },
        { interactive: card }
      ]);

      await updateInteractiveChat({
        activeCheckpoint,
        answeringInterrupt,
        ...createMockProps(
          {
            chatId,
            userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'yes' } }] },
            aiContent: {
              obj: ChatRoleEnum.AI,
              value: [
                {
                  id: 'call_empty',
                  modelResponseId: 'r_empty_text',
                  text: { content: '' },
                  tools: [mkTool('call_empty', 'merged-empty')]
                },
                {
                  tools: [
                    mkTool('call_mixed', 'merged-mixed'),
                    mkTool('call_hidden_after_merge', 'hidden', { hideInUI: true })
                  ]
                },
                { plan: plan1Done, text: { content: '' }, modelResponseId: 'meta_only' },
                { plan: plan1Done, tools: [mkTool('call_plan_done', 'done', { hideInUI: true })] },
                { plan: plan2 }
              ],
              responseData: []
            }
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      });

      const updated = await findOneChatItemDoc({
        appId: testAppId,
        chatId,
        dataId: 'plan-compact-data-id'
      });
      if (updated?.obj !== ChatRoleEnum.AI) throw new Error('chatItem does not have AI value');

      expect(updated.value).toHaveLength(8);
      expect(updated.value[0]).toMatchObject({ plan: displayOnlyPlan, displayOnly: true });
      expect(updated.value[1].tools?.[0].response).toBe('merged-empty');
      expect(updated.value[2].tools?.[0].response).toBe('merged-mixed');
      expect(updated.value[3].plan).toEqual(plan1Done);
      expect(updated.value[3].hideInUI).not.toBe(true);
      expect(
        updated.value.some(
          (v) => v.modelResponseId === 'r_empty_text' || v.modelResponseId === 'meta_only'
        )
      ).toBe(false);
      expect(updated.value[5]).toMatchObject({
        hideInUI: true,
        tools: [{ id: 'call_hidden_after_merge', response: 'hidden', hideInUI: true }]
      });
      expect(updated.value[6]).toMatchObject({
        hideInUI: true,
        tools: [{ id: 'call_plan_done', response: 'done', hideInUI: true }]
      });
      expect(updated.value[7].plan).toEqual(plan2);
    });

    it('preserves ownership on cold out-of-order [B, A] call_0 resume and dual agentAsk(call_0) MongoDB readback', async () => {
      const chatId = `parallel-own-${Math.random().toString(36).slice(2, 8)}`;
      const refA = {
        subSessionId: '68ad85a7463006c963799c01',
        runSeq: 1,
        status: 'completed' as const
      };
      const refB = {
        subSessionId: '68ad85a7463006c963799c02',
        runSeq: 1,
        status: 'completed' as const
      };
      const entryA: PendingInterruptEntry = {
        interruptId: 'cold-int-a',
        scopePath: 'root/agentA/leaf',
        priority: 1,
        rootEntryNodeId: 'agentA',
        sourceNodeId: 'leaf',
        parentToolCallId: 'call_0',
        prompt: {
          type: 'userSelect',
          params: { description: 'A?', userSelectOptions: [{ key: 'a', value: 'A' }] }
        }
      };
      const entryB: PendingInterruptEntry = {
        interruptId: 'cold-int-b',
        scopePath: 'root/agentB/leaf',
        priority: 1,
        rootEntryNodeId: 'agentB',
        sourceNodeId: 'leaf',
        parentToolCallId: 'call_0',
        prompt: {
          type: 'userSelect',
          params: { description: 'B?', userSelectOptions: [{ key: 'b', value: 'B' }] }
        }
      };

      const checkpoint1 = await chatCheckpointService.saveSuspendedCheckpoint({
        teamId: testTeamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId,
        aiChatItemDataId: 'cold-own-ai-1',
        scopes: {},
        pendingInterrupts: [entryA, entryB]
      });
      await createAiChatItem(chatId, 'cold-own-ai-1', [
        {
          modelResponseId: 'resp-cold-a',
          toolCallIds: ['call_0'],
          tools: [
            {
              id: 'call_0',
              functionName: 'sub_worker',
              toolName: 'SubWorker',
              toolAvatar: '',
              params: '{"branch":"A"}'
            }
          ]
        },
        {
          modelResponseId: 'resp-cold-b',
          toolCallIds: ['call_0'],
          tools: [
            {
              id: 'call_0',
              functionName: 'sub_worker',
              toolName: 'SubWorker',
              toolAvatar: '',
              params: '{"branch":"B"}'
            }
          ]
        },
        {
          interactive: {
            ...entryA.prompt,
            interruptId: entryA.interruptId,
            parentToolCallId: 'call_0',
            status: 'pending'
          }
        },
        {
          interactive: {
            ...entryB.prompt,
            interruptId: entryB.interruptId,
            parentToolCallId: 'call_0',
            status: 'pending'
          }
        }
      ]);

      // Wave 2: 冷恢复先答 B
      await updateInteractiveChat({
        activeCheckpoint: checkpoint1,
        answeringInterrupt: entryB,
        workflowSuspendResult: {
          pendingInterrupts: [entryA],
          clientCard: { ...entryA.prompt, interruptId: entryA.interruptId, status: 'pending' },
          scopes: {}
        },
        ...createMockProps(
          {
            chatId,
            userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'b' } }] },
            aiContent: {
              obj: ChatRoleEnum.AI,
              value: [
                {
                  modelResponseId: 'resp-cold-b',
                  hideInUI: true,
                  toolResponses: [
                    {
                      id: 'call_0',
                      functionName: 'sub_worker',
                      response: 'cold-res-B',
                      subAgentRef: refB
                    }
                  ]
                }
              ]
            }
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      });

      const checkpoint2 = await chatCheckpointService.findByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId
      });
      expect(checkpoint2?.pendingInterrupts.map((i) => i.interruptId)).toEqual(['cold-int-a']);

      // Wave 3: 冷恢复再答 A
      await updateInteractiveChat({
        activeCheckpoint: checkpoint2!,
        answeringInterrupt: entryA,
        ...createMockProps(
          {
            chatId,
            userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'a' } }] },
            aiContent: {
              obj: ChatRoleEnum.AI,
              value: [
                {
                  modelResponseId: 'resp-cold-a',
                  hideInUI: true,
                  toolResponses: [
                    {
                      id: 'call_0',
                      functionName: 'sub_worker',
                      response: 'cold-res-A',
                      subAgentRef: refA
                    }
                  ]
                }
              ]
            }
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      });

      const coldSaved = await findOneChatItemDoc({ chatId, dataId: 'cold-own-ai-1' });
      if (coldSaved?.obj !== ChatRoleEnum.AI) throw new Error('expected AI item');
      expect(
        coldSaved.value.find((v) => v.modelResponseId === 'resp-cold-a')?.tools?.[0]
      ).toMatchObject({ id: 'call_0', response: 'cold-res-A', subAgentRef: refA });
      expect(
        coldSaved.value.find((v) => v.modelResponseId === 'resp-cold-b')?.tools?.[0]
      ).toMatchObject({ id: 'call_0', response: 'cold-res-B', subAgentRef: refB });

      // 并行双直调 agentAsk(call_0) 落 MongoDB 回读：双卡独立存活且对外剥离 parentModelResponseId
      const askChatId = `dual-ask-db-${Math.random().toString(36).slice(2, 8)}`;
      const mkAskPrompt = (q: string) => ({
        type: 'agentAsk' as const,
        params: {
          toolCallId: 'call_0',
          arguments: JSON.stringify({
            reason: q,
            blockerType: 'user_choice',
            questions: [
              {
                question: q,
                options: [
                  { summary: 'Yes', value: 'yes' },
                  { summary: 'No', value: 'no' }
                ]
              }
            ]
          })
        }
      });
      await createAiChatItem(askChatId, 'dual-ask-ai-1', [
        {
          modelResponseId: 'resp-db-ask-a',
          toolCallIds: ['call_0'],
          interactive: {
            ...mkAskPrompt('Ask A?'),
            interruptId: 'db-ask-int-a',
            parentModelResponseId: 'resp-db-ask-a',
            status: 'pending'
          }
        },
        {
          modelResponseId: 'resp-db-ask-b',
          toolCallIds: ['call_0'],
          interactive: {
            ...mkAskPrompt('Ask B?'),
            interruptId: 'db-ask-int-b',
            parentModelResponseId: 'resp-db-ask-b',
            status: 'pending'
          }
        }
      ]);

      const { histories } = await getChatItems({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId: askChatId,
        offset: 0,
        limit: 10,
        field: 'dataId obj value'
      });
      const publicHistories = stripInternalInteractiveFields(histories);
      const aiHistory = publicHistories.find((item) => item.obj === ChatRoleEnum.AI);
      if (aiHistory?.obj !== ChatRoleEnum.AI) throw new Error('expected AI history');
      expect(aiHistory.value).toHaveLength(2);
      expect(
        aiHistory.value.map((v) => ({
          resp: v.modelResponseId,
          interruptId: v.interactive?.interruptId
        }))
      ).toEqual([
        { resp: 'resp-db-ask-a', interruptId: 'db-ask-int-a' },
        { resp: 'resp-db-ask-b', interruptId: 'db-ask-int-b' }
      ]);
      expect(JSON.stringify(publicHistories)).not.toContain('parentModelResponseId');
    });

    it.each([
      {
        label: 'single-element value',
        initialValue: (card: ClientInteractiveCard) => [{ interactive: card }]
      },
      {
        label: 'multi-element value',
        initialValue: (card: ClientInteractiveCard) => [
          { text: { content: 'Prior text' } },
          { interactive: card }
        ]
      }
    ])(
      'cleanly removes paymentPause interactive card on $label without crashing or corrupting siblings',
      async ({ initialValue }) => {
        const chatId = `payment-pause-${Math.random().toString(36).slice(2, 8)}`;
        const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
          chatId,
          aiChatItemDataId: 'payment-ai-1',
          interruptId: 'int-payment-1',
          prompt: {
            type: 'paymentPause',
            params: { description: 'Payment required' }
          }
        });
        await createAiChatItem(chatId, 'payment-ai-1', initialValue(card));

        const props = createMockProps(
          {
            chatId,
            aiContent: {
              obj: ChatRoleEnum.AI,
              value: [{ text: { content: 'Resumed after top-up' } }]
            }
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        );

        await updateInteractiveChat({ activeCheckpoint, answeringInterrupt, ...props });

        const chatItem = await findOneChatItemDoc({
          appId: testAppId,
          chatId,
          obj: ChatRoleEnum.AI,
          dataId: 'payment-ai-1'
        });
        if (!chatItem || chatItem.obj !== ChatRoleEnum.AI) {
          throw new Error('Expected AI chatItem');
        }
        expect(chatItem.value.some((v) => v.interactive !== undefined)).toBe(false);
        expect(chatItem.value.at(-1)?.text?.content).toBe('Resumed after top-up');
        expect(await findActiveCkpt(chatId)).toBeNull();
      }
    );

    it('keeps ChatItem KB-sized across 10 loop userInput turns and deletes checkpoint upon completion', async () => {
      const chatId = 'ten-turn-loop-chat';
      const dataId = 'ten-turn-ai';
      const makeInputPrompt = (turn: number): PendingInterruptEntry['prompt'] => ({
        type: 'userInput',
        params: {
          description: `Step ${turn}`,
          inputForm: [
            {
              key: 'field',
              type: FlowNodeInputTypeEnum.input,
              label: `Field ${turn}`,
              value: undefined,
              required: true
            }
          ]
        }
      });

      const first = await createCheckpointAndInterrupt({
        chatId,
        aiChatItemDataId: dataId,
        interruptId: 'loop-int-1',
        prompt: makeInputPrompt(1)
      });
      await createAiChatItem(chatId, dataId, [{ interactive: first.card }]);

      let currentCheckpoint = first.activeCheckpoint;
      let currentInterrupt = first.answeringInterrupt;

      for (let turn = 1; turn <= 10; turn += 1) {
        const isLast = turn === 10;
        const nextPrompt = !isLast ? makeInputPrompt(turn + 1) : undefined;
        const nextInterrupt: PendingInterruptEntry | undefined = nextPrompt
          ? {
              interruptId: `loop-int-${turn + 1}`,
              scopePath: 'root/loop_1/body',
              priority: 1,
              rootEntryNodeId: 'loop_1',
              sourceNodeId: 'form_node',
              prompt: nextPrompt
            }
          : undefined;
        const nextCard: ClientInteractiveCard | undefined =
          nextPrompt && nextInterrupt
            ? {
                ...nextPrompt,
                interruptId: nextInterrupt.interruptId,
                status: 'pending'
              }
            : undefined;

        await updateInteractiveChat({
          ...createMockProps(
            {
              chatId,
              userContent: {
                obj: ChatRoleEnum.Human,
                value: [{ text: { content: JSON.stringify({ field: `val-${turn}` }) } }]
              },
              aiContent: {
                obj: ChatRoleEnum.AI,
                value: nextCard ? [{ interactive: nextCard }] : [{ text: { content: 'All done' } }]
              },
              ...(nextInterrupt && nextCard
                ? {
                    workflowSuspendResult: {
                      pendingInterrupts: [nextInterrupt],
                      clientCard: nextCard,
                      scopes: { 'root/loop_1': { nodeState: { iteration: turn } } }
                    }
                  }
                : {})
            },
            { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
          ),
          activeCheckpoint: currentCheckpoint,
          answeringInterrupt: currentInterrupt
        });

        if (!isLast) {
          const refreshed = await findActiveCkpt(chatId);
          expect(refreshed).not.toBeNull();
          currentCheckpoint = refreshed!;
          currentInterrupt = refreshed!.pendingInterrupts[0];
        }
      }

      // 10 轮完成后：断点彻底物理删除，单条 ChatItem 文档体积控制在几 KB 内且零运行态字段
      expect(await findActiveCkpt(chatId)).toBeNull();
      const finalAi = await findOneChatItemDoc({ appId: testAppId, chatId, dataId });
      if (!finalAi || finalAi.obj !== ChatRoleEnum.AI) throw new Error('Expected final AI');
      const serialized = JSON.stringify(finalAi.value);
      expect(serialized.length).toBeLessThan(8 * 1024);
      expect(serialized).not.toContain('entryNodeIds');
      expect(serialized).not.toContain('memoryEdges');
      expect(serialized).not.toContain('nodeOutputs');
      expect(serialized).not.toContain('loopHistory');
      expect(finalAi.value).toHaveLength(11);
    });

    it('refreshes aiChatItemDataId when a query resume suspends into a subsequent submit pause', async () => {
      const chatId = 'mixed-query-to-submit-chat';
      const askPrompt: PendingInterruptEntry['prompt'] = {
        type: 'agentAsk',
        params: {
          toolCallId: 'ask-mixed-1',
          arguments: JSON.stringify({
            reason: '',
            blockerType: 'user_choice',
            questions: [
              {
                question: 'Proceed?',
                options: [
                  { summary: 'Yes', value: 'yes' },
                  { summary: 'No', value: 'no' }
                ]
              }
            ]
          })
        }
      };
      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        chatId,
        aiChatItemDataId: 'ai-turn-1',
        interruptId: 'ask-mixed-1',
        prompt: askPrompt,
        extraInterrupts: [
          {
            interruptId: 'select-queued-sibling',
            scopePath: 'root/sibling',
            priority: 1,
            rootEntryNodeId: 'select_sibling',
            sourceNodeId: 'select_sibling',
            prompt: {
              type: 'userSelect',
              params: { description: 'Sibling', userSelectOptions: [{ key: 's', value: 'S' }] }
            }
          }
        ]
      });
      await createAiChatItem(chatId, 'ai-turn-1', [{ interactive: card }]);
      const baseProps = createMockProps(
        {
          chatId,
          userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'yes' } }] },
          aiContent: { obj: ChatRoleEnum.AI, dataId: 'ai-turn-2', value: [] }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      const prepared = await preChatRound({
        ...baseProps,
        responseChatItemId: 'ai-turn-2',
        interruptId: 'ask-mixed-1'
      });
      const submitInterrupt: PendingInterruptEntry = {
        interruptId: 'select-mixed-2',
        scopePath: 'root',
        priority: 1,
        rootEntryNodeId: 'select_2',
        sourceNodeId: 'select_2',
        prompt: {
          type: 'userSelect',
          params: { description: 'Confirm', userSelectOptions: [{ key: 'ok', value: 'OK' }] }
        }
      };
      try {
        await updateInteractiveChat({
          ...baseProps,
          activeCheckpoint: prepared.activeCheckpoint ?? activeCheckpoint,
          answeringInterrupt: prepared.answeringInterrupt ?? answeringInterrupt,
          shouldFinalizePreparedRound: true,
          workflowSuspendResult: {
            pendingInterrupts: [submitInterrupt],
            clientCard: {
              ...submitInterrupt.prompt,
              interruptId: submitInterrupt.interruptId,
              status: 'pending'
            },
            scopes: {}
          }
        });
      } finally {
        await prepared.releaseGenerationLease?.();
      }

      const scope = { sourceType: ChatSourceTypeEnum.app, sourceId: testAppId, chatId };
      expect(await chatCheckpointService.findByChat(scope)).toMatchObject({
        aiChatItemDataId: 'ai-turn-2',
        pendingInterrupts: [expect.objectContaining({ interruptId: 'select-mixed-2' })]
      });
      const readAiTurn1Card = async () => {
        const doc = await findOneChatItemDoc({
          appId: testAppId,
          chatId,
          dataId: 'ai-turn-1',
          obj: ChatRoleEnum.AI
        });
        return doc?.obj === ChatRoleEnum.AI ? doc.value[0]?.interactive : undefined;
      };
      expect(await readAiTurn1Card()).toMatchObject({ status: 'submitted' });

      // 软删回答轮次（ai-turn-2）：物理删除会话断点，并将退回到末尾的原 Ask 卡片置为 expired
      await softDeleteChatItems({ ...scope, contentIds: ['ai-turn-2'] });
      expect(await chatCheckpointService.findByChat(scope)).toBeNull();
      expect(await readAiTurn1Card()).toMatchObject({
        status: 'expired'
      });
    });

    it('seals pre-upgrade unanswered legacy Ask as expired across reads while keeping pre-upgrade answered Ask submitted', async () => {
      const legacyAsk = {
        type: 'agentAsk',
        entryNodeIds: ['agent_legacy'],
        params: {
          toolCallId: 'legacy-ask-1',
          arguments: JSON.stringify({
            reason: '',
            blockerType: 'user_choice',
            questions: [
              {
                question: 'Env?',
                options: [
                  { summary: 'Prod', value: 'prod' },
                  { summary: 'Dev', value: 'dev' }
                ]
              }
            ]
          })
        }
      };
      const seed = (
        chatId: string,
        rows: Array<{ dataId: string; obj: ChatRoleEnum; value: unknown[] }>
      ) =>
        insertChatItemDocs(
          rows.map((r) => ({
            teamId: testTeamId,
            tmbId: testTmbId,
            sourceType: ChatSourceTypeEnum.app,
            appId: testAppId,
            chatId,
            ...r
          }))
        );
      const appendRound = async (chatId: string, dataId: string, text: string) => {
        const props = createMockProps(
          {
            chatId,
            userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: text } }] },
            aiContent: { obj: ChatRoleEnum.AI, dataId, value: [{ text: { content: 'Answer' } }] }
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        );
        const prepared = await preChatRound({ ...props, responseChatItemId: dataId });
        try {
          await finalizeChatRound(props);
        } finally {
          await prepared.releaseGenerationLease?.();
        }
      };
      const load = async (chatId: string) => {
        const { histories } = await getChatItems({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: testAppId,
          chatId,
          field: 'obj value',
          limit: 10
        });
        return {
          histories,
          status:
            histories[0]?.obj === ChatRoleEnum.AI
              ? histories[0].value.find((v) => v.interactive)?.interactive?.status
              : undefined
        };
      };

      // 1) 未回答旧尾卡（preChatRound）：窄投影读回且按下标更新保留兄弟元素与兄弟字段
      await seed('legacy-exp', [
        {
          dataId: 'old-ai',
          obj: ChatRoleEnum.AI,
          value: [
            {
              tools: [
                {
                  id: 'tc-sibling',
                  toolName: 'search',
                  params: '{}',
                  response: 'sibling-tool-result'
                }
              ]
            },
            { text: { content: 'sibling-text' }, interactive: legacyAsk }
          ]
        }
      ]);
      expect((await load('legacy-exp')).status).toBe('expired');
      const tailCalls: Array<Parameters<ChatItemRepository['findLatestActiveInteractiveTail']>[0]> =
        [];
      chatItemRepoOverrides.findLatestActiveInteractiveTail = async (params) => {
        tailCalls.push(params);
        delete chatItemRepoOverrides.findLatestActiveInteractiveTail;
        return injectRepo(ChatItemRepoToken).findLatestActiveInteractiveTail(params);
      };
      try {
        await appendRound('legacy-exp', 'r2', 'New normal question');
      } finally {
        expect(tailCalls).toEqual([
          expect.objectContaining({
            sourceType: ChatSourceTypeEnum.app,
            sourceId: testAppId,
            chatId: 'legacy-exp'
          })
        ]);
        resetDalRepoOverrides(chatItemRepoOverrides);
      }
      const after = await load('legacy-exp');
      expect(after.status).toBe('expired');
      expect(
        after.histories[0]?.obj === ChatRoleEnum.AI && after.histories[0].value[0]
      ).toMatchObject({
        tools: [expect.objectContaining({ id: 'tc-sibling', response: 'sibling-tool-result' })]
      });
      expect(
        after.histories[0]?.obj === ChatRoleEnum.AI && after.histories[0].value[1]?.text
      ).toEqual({
        content: 'sibling-text'
      });
      const gptMsgs = chats2GPTMessages({
        messages: after.histories,
        reserveId: false,
        reserveTool: true
      });
      expect(gptMsgs).toContainEqual(
        expect.objectContaining({
          role: 'tool',
          tool_call_id: 'legacy-ask-1',
          content: 'Prompt expired before user replied.'
        })
      );
      expect(gptMsgs).toContainEqual(
        expect.objectContaining({ role: 'user', content: 'New normal question' })
      );

      // 2) 升级前已回答旧 Ask：追加新普通轮后仍保持 submitted
      await seed('legacy-ans', [
        { dataId: 'old-ai', obj: ChatRoleEnum.AI, value: [{ interactive: legacyAsk }] },
        { dataId: 'old-r2', obj: ChatRoleEnum.Human, value: [{ text: { content: 'prod' } }] },
        { dataId: 'old-r2', obj: ChatRoleEnum.AI, value: [{ text: { content: 'Done' } }] }
      ]);
      await appendRound('legacy-ans', 'r3', 'Follow-up');
      expect((await load('legacy-ans')).status).toBe('submitted');
    });

    it('deletes checkpoint on stopped=true and never rebuilds checkpoints on soft-deleted chats across save boundaries', async () => {
      const selectPrompt: PendingInterruptEntry['prompt'] = {
        type: 'userSelect',
        params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
      };
      const makeSuspend = (interruptId: string) => {
        const entry: PendingInterruptEntry = {
          interruptId,
          scopePath: 'root/select_1',
          priority: 1,
          rootEntryNodeId: 'select_1',
          sourceNodeId: 'select_1',
          prompt: selectPrompt
        };
        return {
          pendingInterrupts: [entry],
          clientCard: {
            ...selectPrompt,
            interruptId,
            status: 'pending' as const
          },
          scopes: {}
        };
      };

      // 1) stopped=true：立即物理删除断点，已提交的本轮卡片保持 submitted，尚未回答的挂起卡片收口为 expired
      const carryoverInterrupt: PendingInterruptEntry = {
        interruptId: 'int-stop-carryover',
        scopePath: 'root/select_2',
        priority: 1,
        rootEntryNodeId: 'select_2',
        sourceNodeId: 'select_2',
        prompt: selectPrompt
      };
      const stoppedSeed = await createCheckpointAndInterrupt({
        chatId: 'stopped-resume-chat',
        aiChatItemDataId: 'ai-stop-1',
        interruptId: 'int-stop-1',
        prompt: selectPrompt,
        extraInterrupts: [carryoverInterrupt]
      });
      const carryoverCard = {
        ...selectPrompt,
        interruptId: 'int-stop-carryover',
        status: 'pending' as const
      };
      const lateStreamPendingCard = {
        ...selectPrompt,
        interruptId: 'int-stop-stream',
        status: 'pending' as const
      };
      await createAiChatItem('stopped-resume-chat', 'ai-stop-1', [
        { interactive: stoppedSeed.card },
        { interactive: carryoverCard }
      ]);
      await updateInteractiveChat({
        ...createMockProps(
          {
            chatId: 'stopped-resume-chat',
            stopped: true,
            aiContent: {
              obj: ChatRoleEnum.AI,
              dataId: 'ai-stop-1',
              value: [{ interactive: lateStreamPendingCard }]
            }
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        ),
        activeCheckpoint: stoppedSeed.activeCheckpoint,
        answeringInterrupt: stoppedSeed.answeringInterrupt
      });
      expect(await findActiveCkpt('stopped-resume-chat')).toBeNull();
      const stoppedAi = await findOneChatItemDoc({
        appId: testAppId,
        chatId: 'stopped-resume-chat',
        dataId: 'ai-stop-1'
      });
      expect(
        stoppedAi?.obj === ChatRoleEnum.AI &&
          stoppedAi.value.map((v) => [v.interactive?.interruptId, v.interactive?.status])
      ).toEqual([
        ['int-stop-1', 'submitted'],
        ['int-stop-carryover', 'expired'],
        ['int-stop-stream', 'expired']
      ]);

      // 2) 软删后迟到暂停：finalizeChatRound / updateInteractiveChat 均不得重建断点
      for (const boundary of ['finalize', 'updateInteractive'] as const) {
        const chatId = `deleted-late-${boundary}`;
        const dataId = `ai-late-${boundary}`;
        const props = createMockProps(
          {
            chatId,
            aiContent: { obj: ChatRoleEnum.AI, dataId, value: [] },
            workflowSuspendResult: makeSuspend(`int-late-${boundary}`)
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        );
        if (boundary === 'finalize') {
          const prepared = await preChatRound({ ...props, responseChatItemId: dataId });
          try {
            await updateOneChatDoc(
              { appId: testAppId, chatId },
              { $set: { deleteTime: new Date() } }
            );
            await finalizeChatRound(props);
          } finally {
            await prepared.releaseGenerationLease?.();
          }
        } else {
          const seeded = await createCheckpointAndInterrupt({
            chatId,
            aiChatItemDataId: dataId,
            interruptId: 'int-before-del',
            prompt: selectPrompt
          });
          await createAiChatItem(chatId, dataId, [{ interactive: seeded.card }]);
          await updateOneChatDoc(
            { appId: testAppId, chatId },
            { $set: { deleteTime: new Date() } }
          );
          await updateInteractiveChat({
            ...props,
            activeCheckpoint: seeded.activeCheckpoint,
            answeringInterrupt: seeded.answeringInterrupt
          });
        }
        expect(await findActiveCkpt(chatId)).toBeNull();
      }

      // 3) 正常未删除新会话 finalizeChatRound 仍正常写入活跃断点
      await runPreparedRound(
        createMockProps(
          {
            chatId: 'active-upsert-suspend-chat',
            aiContent: { obj: ChatRoleEnum.AI, dataId: 'ai-upsert-1', value: [] },
            workflowSuspendResult: makeSuspend('int-upsert-1')
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      );
      expect(await findActiveCkpt('active-upsert-suspend-chat')).toMatchObject({
        aiChatItemDataId: 'ai-upsert-1'
      });
    });

    it('should update interactive chat with node responses already owned by the existing AI item', async () => {
      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        aiChatItemDataId: 'data-id-1',
        interruptId: 'int-node-resp-1',
        prompt: {
          type: 'userSelect',
          params: {
            description: '',
            userSelectOptions: [
              { key: 'a', value: 'A' },
              { key: 'b', value: 'B' }
            ]
          }
        }
      });
      await createAiChatItem('test-chat-id', 'data-id-1', [{ interactive: card }]);

      // Create an existing response
      await insertChatItemResponseDocs([
        {
          teamId: testTeamId,
          sourceType: ChatSourceTypeEnum.app,
          appId: testAppId,
          chatId: 'test-chat-id',
          chatItemDataId: 'data-id-1',
          data: {
            id: 'existing-root',
            nodeId: 'existing-root',
            moduleType: FlowNodeTypeEnum.chatNode,
            moduleName: 'Chat',
            runningTime: 1.0,
            totalPoints: 10
          }
        },
        {
          teamId: testTeamId,
          sourceType: ChatSourceTypeEnum.app,
          appId: testAppId,
          chatId: 'test-chat-id',
          chatItemDataId: 'data-id-1',
          data: {
            id: 'new-root',
            nodeId: 'new-root',
            moduleType: FlowNodeTypeEnum.agent,
            moduleName: 'New Agent',
            runningTime: 0.5,
            totalPoints: 5
          }
        }
      ]);

      const props = createMockProps(
        {
          aiContent: {
            dataId: 'data-id-1',
            obj: ChatRoleEnum.AI,
            value: [],
            responseData: [
              {
                nodeId: 'xx',
                id: 'xx',
                moduleType: FlowNodeTypeEnum.datasetSearchNode,
                moduleName: 'Dataset Search',
                runningTime: 0.5,
                totalPoints: 5,
                childrenResponses: [
                  {
                    nodeId: 'xx-child',
                    id: 'xx-child',
                    moduleType: FlowNodeTypeEnum.agent,
                    moduleName: 'Child Agent',
                    runningTime: 0.2,
                    totalPoints: 2
                  }
                ]
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await updateInteractiveChat({ activeCheckpoint, answeringInterrupt, ...props });

      const responses = await findChatItemResponseDocs(
        {
          appId: testAppId,
          chatId: props.chatId
        },
        { sort: { _id: 1 } }
      );

      expect(responses).toHaveLength(2);
      const existingResponse = responses.find((item) => item.data?.id === 'existing-root');
      expect(existingResponse?.data?.moduleType).toBe(FlowNodeTypeEnum.chatNode);
      expect(responses.map((item) => item.chatItemDataId)).toEqual(['data-id-1', 'data-id-1']);
      expect(responses.map((item) => item.data?.id)).toEqual(['existing-root', 'new-root']);

      const records = await getChatItems({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: testAppId,
        chatId: props.chatId,
        offset: 0,
        limit: 10,
        field: 'obj value',
        nodeResponseMode: 'full'
      });
      const aiRecord = records.histories.find((item) => item.obj === ChatRoleEnum.AI);

      expect(aiRecord?.responseData?.map((item) => item.id)).toEqual(['existing-root', 'new-root']);
    });

    it('aborts transaction without overwriting committed continuation when interactive item snapshot is stale', async () => {
      const chatId = 'interactive-stale-snapshot-chat';
      const dataId = 'stale-ai-1';
      await runPreparedRound(
        createMockProps(
          {
            chatId,
            workflowRuntimeSummary: {
              citeCollectionIds: [],
              responseIds: [],
              finishedNodeIds: [],
              hasLoopRunBreak: false,
              hasToolStop: false,
              hasNestedEnd: false,
              errorCount: 0,
              totalPoints: 1,
              llmInputTokens: 10,
              llmOutputTokens: 20
            }
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      );

      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        chatId,
        aiChatItemDataId: dataId,
        interruptId: 'int-stale-1',
        prompt: {
          type: 'userSelect',
          params: { description: '', userSelectOptions: [{ key: 'go', value: 'Go' }] }
        }
      });

      await injectRepo(ChatItemRepoToken).createMany({
        items: [
          {
            teamId: testTeamId,
            tmbId: testTmbId,
            sourceType: ChatSourceTypeEnum.app,
            sourceId: testAppId,
            chatId,
            dataId,
            obj: ChatRoleEnum.AI,
            value: [{ interactive: card }]
          }
        ]
      });

      const loserFileKey = `chat/${ChatSourceTypeEnum.app}/${testAppId}/${testTmbId}/${chatId}/loser.md`;
      await injectRepo(S3TtlRepoToken).create({
        bucketName: S3Buckets.private,
        minioKey: loserFileKey,
        expiredTime: new Date(Date.now() + 60 * 60 * 1000)
      });

      // 两次续跑均先读出同一版本快照（version=0），再顺序提交以复现并发过期快照写保护。
      let firstReadResolve!: () => void;
      const firstReadPromise = new Promise<void>((resolve) => {
        firstReadResolve = resolve;
      });
      let bothReadResolve!: () => void;
      const bothReadPromise = new Promise<void>((resolve) => {
        bothReadResolve = resolve;
      });
      let firstCommittedResolve!: () => void;
      const firstCommittedPromise = new Promise<void>((resolve) => {
        firstCommittedResolve = resolve;
      });
      let readCount = 0;

      const realRepo = injectRepo(ChatItemRepoToken);
      const realFindActiveAi = realRepo.findActiveAiForInteractiveUpdate.bind(realRepo);

      chatItemRepoOverrides.findActiveAiForInteractiveUpdate = async (params) => {
        const snapshot = await realFindActiveAi(params);
        readCount += 1;
        if (readCount === 1) {
          // 显式等待首个调用完成读快照后再发起第二个并发调用，避免微任务调度反超造成自等待死锁。
          firstReadResolve();
          await bothReadPromise;
        } else {
          bothReadResolve();
          await firstCommittedPromise;
        }
        return snapshot;
      };

      try {
        const firstPromise = updateInteractiveChat({
          ...createMockProps(
            {
              chatId,
              userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Go' } }] },
              aiContent: {
                obj: ChatRoleEnum.AI,
                value: [{ text: { content: 'winner-reply' } }]
              },
              durationSeconds: 1.5,
              workflowRuntimeSummary: {
                citeCollectionIds: [],
                responseIds: [],
                finishedNodeIds: [],
                hasLoopRunBreak: false,
                hasToolStop: false,
                hasNestedEnd: false,
                errorCount: 0,
                totalPoints: 2,
                llmInputTokens: 5,
                llmOutputTokens: 7
              }
            },
            { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
          ),
          activeCheckpoint,
          answeringInterrupt
        }).finally(() => {
          firstCommittedResolve();
        });

        await firstReadPromise;

        const secondPromise = updateInteractiveChat({
          ...createMockProps(
            {
              chatId,
              userContent: {
                obj: ChatRoleEnum.Human,
                value: [
                  { text: { content: 'Go' } },
                  {
                    file: {
                      type: ChatFileTypeEnum.file,
                      name: 'loser.md',
                      url: 'https://example.com/loser',
                      key: loserFileKey
                    }
                  }
                ]
              },
              aiContent: {
                obj: ChatRoleEnum.AI,
                value: [{ text: { content: 'loser-reply' } }]
              },
              durationSeconds: 9.5,
              workflowRuntimeSummary: {
                citeCollectionIds: [],
                responseIds: [],
                finishedNodeIds: [],
                hasLoopRunBreak: false,
                hasToolStop: false,
                hasNestedEnd: false,
                errorCount: 1,
                totalPoints: 99,
                llmInputTokens: 100,
                llmOutputTokens: 200
              }
            },
            { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
          ),
          activeCheckpoint,
          answeringInterrupt
        });

        await expect(firstPromise).resolves.toBeUndefined();
        await expect(secondPromise).rejects.toThrow(/version conflict or deleted/);
      } finally {
        firstReadResolve();
        bothReadResolve();
        firstCommittedResolve();
        resetDalRepoOverrides(chatItemRepoOverrides);
      }

      const savedAi = await findOneChatItemDoc({ appId: testAppId, chatId, dataId });
      expect(savedAi?.value).toEqual([
        {
          interactive: expect.objectContaining({ status: 'submitted' })
        },
        { text: { content: 'winner-reply' } }
      ]);
      expect(savedAi?.durationSeconds).toBe(1.5);

      const savedChat = await findOneChatDoc({ appId: testAppId, chatId });
      expect(savedChat?.summary).toMatchObject({
        llmInputTokens: 15,
        llmOutputTokens: 27
      });
      expect(savedChat?.errorCount ?? 0).toBe(0);

      // 失败方未转正附件且未重复累加应用日志桶
      expect(
        await injectRepo(S3TtlRepoToken).findPendingKeys({
          bucketName: S3Buckets.private,
          keys: [loserFileKey]
        })
      ).toEqual([loserFileKey]);
      const buckets = await findAppChatLogDocs({ appId: testAppId, chatId });
      expect(buckets).toHaveLength(1);
      expect(buckets[0]).toMatchObject({
        totalPoints: 3,
        totalInputTokens: 15,
        totalOutputTokens: 27,
        errorCount: 0
      });
    });

    it('aborts transaction and skips side effects when interactive item is hard-deleted after read', async () => {
      const chatId = 'interactive-hard-delete-race-chat';
      const dataId = 'deleted-ai-1';

      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        chatId,
        aiChatItemDataId: dataId,
        interruptId: 'int-del-1',
        prompt: {
          type: 'userSelect',
          params: { description: '', userSelectOptions: [{ key: 'go', value: 'Go' }] }
        }
      });

      await createAiChatItem(chatId, dataId, [{ interactive: card }]);

      const fileKey = `chat/${ChatSourceTypeEnum.app}/${testAppId}/${testTmbId}/${chatId}/abort.md`;
      await injectRepo(S3TtlRepoToken).create({
        bucketName: S3Buckets.private,
        minioKey: fileKey,
        expiredTime: new Date(Date.now() + 60 * 60 * 1000)
      });

      const realRepo = injectRepo(ChatItemRepoToken);
      const realFindActiveAi = realRepo.findActiveAiForInteractiveUpdate.bind(realRepo);

      chatItemRepoOverrides.findActiveAiForInteractiveUpdate = async (params) => {
        const snapshot = await realFindActiveAi(params);
        await clearChatItemCollection({ appId: testAppId, chatId });
        delete chatItemRepoOverrides.findActiveAiForInteractiveUpdate;
        return snapshot;
      };

      try {
        await expect(
          updateInteractiveChat({
            ...createMockProps(
              {
                chatId,
                userContent: {
                  obj: ChatRoleEnum.Human,
                  value: [
                    { text: { content: 'Go' } },
                    {
                      file: {
                        type: ChatFileTypeEnum.file,
                        name: 'abort.md',
                        url: 'https://example.com/abort',
                        key: fileKey
                      }
                    }
                  ]
                },
                aiContent: {
                  obj: ChatRoleEnum.AI,
                  value: [{ text: { content: 'should-not-commit' } }]
                },
                variables: { leaked: true },
                durationSeconds: 4,
                workflowRuntimeSummary: {
                  citeCollectionIds: [],
                  responseIds: [],
                  finishedNodeIds: [],
                  hasLoopRunBreak: false,
                  hasToolStop: false,
                  hasNestedEnd: false,
                  errorCount: 1,
                  totalPoints: 10,
                  llmInputTokens: 50,
                  llmOutputTokens: 60
                }
              },
              { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
            ),
            activeCheckpoint,
            answeringInterrupt
          })
        ).rejects.toThrow(/version conflict or deleted/);
      } finally {
        resetDalRepoOverrides(chatItemRepoOverrides);
      }

      // 事务回滚：ChatDocument、S3 TTL、WorkflowCheckpoint 与 AppChatLog 均未产生副作用
      const chatDoc = await findOneChatDoc({ appId: testAppId, chatId });
      expect(chatDoc).toBeTruthy();
      expect(chatDoc?.variables).toEqual({});
      expect(chatDoc?.summary).toMatchObject({ llmInputTokens: 0, llmOutputTokens: 0 });
      expect(chatDoc?.errorCount ?? 0).toBe(0);

      expect(
        await injectRepo(S3TtlRepoToken).findPendingKeys({
          bucketName: S3Buckets.private,
          keys: [fileKey]
        })
      ).toEqual([fileKey]);

      const activeCkpt = await findActiveCkpt(chatId);
      expect(activeCkpt?.pendingInterrupts[0]?.interruptId).toBe('int-del-1');
      expect(await findAppChatLogDocs({ appId: testAppId, chatId })).toEqual([]);
    });

    it('should backfill response, content, and subAgentRef from both resumed toolResponses[] and tools[] without persisting BSON nulls', async () => {
      const chatId = 'chat-subagent-ref-resume';
      const dataId = 'ai-subagent-resume-1';
      const subAgentRef = {
        subSessionId: '507f1f77bcf86cd799439015',
        runSeq: 1,
        status: 'completed' as const
      };
      const resumedContent = [{ type: 'text' as const, text: 'Structured resumed payload' }];
      const { activeCheckpoint, answeringInterrupt, card } = await createCheckpointAndInterrupt({
        chatId,
        aiChatItemDataId: dataId,
        interruptId: 'int-subagent-1',
        prompt: {
          type: 'userInput',
          params: { description: 'Confirm', inputForm: [] }
        }
      });
      await createAiChatItem(chatId, dataId, [
        {
          tools: [
            {
              id: 'call_sub_1',
              functionName: 'researcher',
              toolName: 'Researcher',
              toolAvatar: '',
              params: '{}',
              response: 'none'
            },
            {
              id: 'call_sub_2',
              functionName: 'reviewer',
              toolName: 'Reviewer',
              toolAvatar: '',
              params: '{}'
            },
            {
              id: 'call_plain_3',
              functionName: 'plain_form',
              toolName: 'PlainForm',
              toolAvatar: '',
              params: '{}',
              response: 'none'
            }
          ]
        },
        { interactive: card }
      ]);

      const props = createMockProps(
        {
          chatId,
          aiContent: {
            dataId,
            obj: ChatRoleEnum.AI,
            value: [
              {
                // eventCollector 在 event.resumed === true 时的真实产出形态：
                // 1) 无 content 的子 Agent 恢复；2) 无 content 且无 subAgentRef 的普通工具恢复
                toolResponses: [
                  {
                    id: 'call_sub_1',
                    response: 'Final sub-agent answer',
                    subAgentRef
                  },
                  {
                    id: 'call_plain_3',
                    response: 'Plain resumed result'
                  }
                ],
                hideInUI: true
              },
              {
                tools: [
                  {
                    id: 'call_sub_2',
                    functionName: 'reviewer',
                    toolName: 'Reviewer',
                    toolAvatar: '',
                    params: '{}',
                    response: 'Direct tools merge',
                    content: resumedContent,
                    subAgentRef: { ...subAgentRef, runSeq: 2 }
                  }
                ]
              },
              { text: { content: 'Done' } }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await updateInteractiveChat({ activeCheckpoint, answeringInterrupt, ...props });

      const updated = await findOneChatItemDoc({
        appId: testAppId,
        chatId,
        dataId,
        obj: ChatRoleEnum.AI
      });
      // 落库重读必须严格通过 Zod 校验（拦截 Mixed 对象 undefined -> BSON null 导致 getRecords_v2 500）
      const parsedValue = AIChatItemValueSchema.array().parse(updated?.value);
      const tools = parsedValue.flatMap((v) => v.tools ?? []);
      const sub1 = tools.find((t) => t.id === 'call_sub_1');
      const sub2 = tools.find((t) => t.id === 'call_sub_2');
      const plain3 = tools.find((t) => t.id === 'call_plain_3');

      expect(sub1).toMatchObject({
        id: 'call_sub_1',
        response: 'Final sub-agent answer',
        subAgentRef
      });
      expect(sub1).not.toHaveProperty('content');
      expect(sub2).toMatchObject({
        id: 'call_sub_2',
        response: 'Direct tools merge',
        content: resumedContent,
        subAgentRef: { ...subAgentRef, runSeq: 2 }
      });
      expect(plain3).toMatchObject({
        id: 'call_plain_3',
        response: 'Plain resumed result'
      });
      expect(plain3).not.toHaveProperty('content');
      expect(plain3).not.toHaveProperty('subAgentRef');
      // 已回填的隐藏 toolResponses 包装行不应再冗余落盘
      expect(parsedValue.some((v) => v.toolResponses?.length)).toBe(false);
    });

    it('backfills hot-submitted AI_1 sibling card onto AI_1 and deduplicates it from AI_2 on query resume', async () => {
      const chatId = 'chat-hot-cross-ai-backfill';
      const ai1DataId = 'ai-turn-1';
      const ai2DataId = 'ai-turn-2';
      const selectCard: PersistedInteractiveCard = {
        type: 'userSelect',
        interruptId: 'int-sibling-select',
        status: 'pending',
        params: {
          description: 'Approve?',
          userSelectOptions: [{ key: 'y', value: 'Yes' }]
        }
      };
      const askCard: PersistedInteractiveCard = {
        type: 'agentAsk',
        interruptId: 'int-query-ask',
        status: 'submitted',
        params: {
          toolCallId: 'call_0',
          arguments: JSON.stringify({
            reason: 'Need city',
            blockerType: 'user_choice',
            questions: [
              {
                question: 'City?',
                options: [
                  { value: 'SH', summary: 'Shanghai' },
                  { value: 'BJ', summary: 'Beijing' }
                ]
              }
            ]
          })
        }
      };

      const siblingEntry: PendingInterruptEntry = {
        interruptId: 'int-sibling-select',
        scopePath: 'root/select1',
        priority: 1,
        rootEntryNodeId: 'select1',
        sourceNodeId: 'select1',
        prompt: {
          type: 'userSelect',
          params: selectCard.params
        }
      };
      const { activeCheckpoint: baseCheckpoint } = await createCheckpointAndInterrupt({
        chatId,
        aiChatItemDataId: ai1DataId,
        interruptId: 'int-query-ask',
        prompt: {
          type: 'agentAsk',
          params: askCard.params
        }
      });
      const activeCheckpoint = {
        ...baseCheckpoint,
        pendingInterrupts: [...baseCheckpoint.pendingInterrupts, siblingEntry]
      };
      await createAiChatItem(chatId, ai1DataId, [
        { interactive: askCard },
        { interactive: selectCard }
      ]);

      const submittedSiblingCard: PersistedInteractiveCard = {
        ...selectCard,
        status: 'submitted',
        params: {
          ...selectCard.params,
          userSelectedVal: 'Yes'
        }
      };

      await runPreparedRound(
        createMockProps(
          {
            chatId,
            activeCheckpoint,
            aiContent: {
              dataId: ai2DataId,
              obj: ChatRoleEnum.AI,
              value: [{ interactive: submittedSiblingCard }, { text: { content: 'All done' } }]
            }
          },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        )
      );

      const ai1Doc = await findOneChatItemDoc({
        appId: testAppId,
        chatId,
        dataId: ai1DataId,
        obj: ChatRoleEnum.AI
      });
      const ai2Doc = await findOneChatItemDoc({
        appId: testAppId,
        chatId,
        dataId: ai2DataId,
        obj: ChatRoleEnum.AI
      });

      const ai1Values = AIChatItemValueSchema.array().parse(ai1Doc?.value ?? []);
      const ai2Values = AIChatItemValueSchema.array().parse(ai2Doc?.value ?? []);

      const ai1Sibling = ai1Values.find(
        (v) => v.interactive?.interruptId === 'int-sibling-select'
      )?.interactive;
      expect(ai1Sibling).toMatchObject({
        interruptId: 'int-sibling-select',
        status: 'submitted',
        params: expect.objectContaining({ userSelectedVal: 'Yes' })
      });
      expect(ai2Values.some((v) => v.interactive?.interruptId === 'int-sibling-select')).toBe(
        false
      );
      expect(ai2Values.some((v) => v.text?.content === 'All done')).toBe(true);
    });

    it('converts S3TtlClaimedForDeletionError during finalizeChatRound (file variables) into chatFileExpired 404 while preserving unknown transaction outcomes', async () => {
      const chatId = 'finalize-claimed-var-file-chat';
      const dataId = 'finalize-claimed-var-round-1';
      const claimedVarKey = `chat/${ChatSourceTypeEnum.app}/${testAppId}/${testTmbId}/${chatId}/file/var-expired.pdf`;
      const variableConfig = [
        {
          id: 'var-docs',
          key: 'docs',
          label: '文档',
          description: '',
          type: VariableInputEnum.file,
          required: false,
          valueType: WorkflowIOValueTypeEnum.arrayAny,
          enums: []
        }
      ];
      const roundProps = createMockProps(
        {
          chatId,
          appChatConfig: { variables: variableConfig },
          variables: {
            docs: [
              {
                type: ChatFileTypeEnum.document,
                name: 'report.pdf',
                key: claimedVarKey,
                url: ''
              }
            ]
          },
          userContent: {
            dataId,
            obj: ChatRoleEnum.Human,
            value: [{ text: { content: '处理文件变量' } }]
          },
          aiContent: {
            dataId,
            obj: ChatRoleEnum.AI,
            value: [{ text: { content: '已完成处理' } }]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      // 1. 先预创建轮次（preChatRound 仅转正 Human 附件，不转正文件变量）。
      const prepared = await preChatRound({
        ...roundProps,
        responseChatItemId: dataId
      });

      try {
        // 2. 模拟定时清理任务认领文件变量的 TTL（deleting: true）。
        const ttlDoc = await injectRepo(S3TtlRepoToken).create({
          bucketName: S3Buckets.private,
          minioKey: claimedVarKey,
          expiredTime: new Date(Date.now() - 60_000)
        });
        expect(await injectRepo(S3TtlRepoToken).claimForDeletion({ id: ttlDoc._id })).toBe(true);

        // 3. 普通收尾转正文件变量命中认领异常，对外映射为 404 chatFileExpired（不泄露桶名与对象 key）。
        let caughtError: unknown;
        try {
          await finalizeChatRound({
            ...roundProps,
            chatId: prepared.chatId
          });
        } catch (error) {
          caughtError = error;
        }

        expect(caughtError).toMatchObject({
          name: 'UserError',
          message: ChatErrEnum.chatFileExpired
        });
        const response = processError({ error: caughtError });
        expect(response.httpStatus).toBe(404);
        expect(response.statusText).toBe(ChatErrEnum.chatFileExpired);
        expect(response.message).toBe('chat:file_expired_reupload');
        expect(response.message).not.toContain(S3Buckets.private);
        expect(response.message).not.toContain(claimedVarKey);

        // 4. 事务提交结果未知（如 OceanBase 6225）仍原样上抛，不被错误转换。
        const unknownErr = new DbTransactionOutcomeUnknownError('commit outcome unknown');
        chatItemRepoOverrides.finalizePreparedItem = async () => {
          throw unknownErr;
        };
        try {
          await expect(
            finalizeChatRound({
              ...roundProps,
              chatId: prepared.chatId
            })
          ).rejects.toBe(unknownErr);
        } finally {
          resetDalRepoOverrides(chatItemRepoOverrides);
        }
      } finally {
        await prepared.releaseGenerationLease?.();
      }
    });

    it('converts S3TtlClaimedForDeletionError during updateInteractiveChat (submit fileSelect) into chatFileExpired 404 and rolls back', async () => {
      const chatId = 'interactive-claimed-file-chat';
      const dataId = 'interactive-claimed-ai-1';
      const claimedFileKey = `chat/${ChatSourceTypeEnum.app}/${testAppId}/${testTmbId}/${chatId}/file/interactive-expired.pdf`;
      const inputCard: PersistedInteractiveCard = {
        type: 'userInput',
        interruptId: 'int-file-submit',
        status: 'pending',
        params: {
          description: '请上传附件',
          inputForm: [
            {
              key: 'attachments',
              label: '附件',
              required: true,
              type: FlowNodeInputTypeEnum.fileSelect,
              value: []
            }
          ]
        }
      };

      const { activeCheckpoint, answeringInterrupt } = await createCheckpointAndInterrupt({
        chatId,
        aiChatItemDataId: dataId,
        interruptId: 'int-file-submit',
        prompt: {
          type: 'userInput',
          params: inputCard.params
        }
      });
      await createAiChatItem(chatId, dataId, [{ interactive: inputCard }]);

      const ttlDoc = await injectRepo(S3TtlRepoToken).create({
        bucketName: S3Buckets.private,
        minioKey: claimedFileKey,
        expiredTime: new Date(Date.now() - 60_000)
      });
      expect(await injectRepo(S3TtlRepoToken).claimForDeletion({ id: ttlDoc._id })).toBe(true);

      let caughtError: unknown;
      try {
        await updateInteractiveChat({
          ...createMockProps(
            {
              chatId,
              userContent: {
                obj: ChatRoleEnum.Human,
                value: [
                  {
                    text: {
                      content: JSON.stringify({
                        attachments: [
                          {
                            type: ChatFileTypeEnum.document,
                            name: 'form.pdf',
                            key: claimedFileKey,
                            url: ''
                          }
                        ]
                      })
                    }
                  }
                ]
              },
              aiContent: {
                obj: ChatRoleEnum.AI,
                value: [{ text: { content: '表单已处理' } }]
              }
            },
            { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
          ),
          activeCheckpoint,
          answeringInterrupt
        });
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toMatchObject({
        name: 'UserError',
        message: ChatErrEnum.chatFileExpired
      });
      const response = processError({ error: caughtError });
      expect(response.httpStatus).toBe(404);
      expect(response.statusText).toBe(ChatErrEnum.chatFileExpired);
      expect(response.message).toBe('chat:file_expired_reupload');

      // 事务回滚：原 AI 卡片保持 pending，活跃断点未被删除。
      const aiDoc = await findOneChatItemDoc({
        appId: testAppId,
        chatId,
        dataId,
        obj: ChatRoleEnum.AI
      });
      const aiValues = AIChatItemValueSchema.array().parse(aiDoc?.value ?? []);
      expect(aiValues[0]?.interactive).toMatchObject({
        interruptId: 'int-file-submit',
        status: 'pending'
      });
      expect(
        await chatCheckpointService.findByChat({
          sourceType: ChatSourceTypeEnum.app,
          sourceId: testAppId,
          chatId
        })
      ).not.toBeNull();
    });
  });
});
