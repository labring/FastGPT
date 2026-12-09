import { afterEach, describe, expect, it, beforeEach, vi } from 'vitest';
import {
  type Props,
  failChatRound,
  finalizeChatRound,
  pushChatRecords,
  updateInteractiveChat
} from '@fastgpt/service/core/chat/saveChat';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { buildAgentLoopCoreRequestMessages } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/application/context/messages';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import type { WorkflowInteractiveResponseType } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { serviceEnv } from '@fastgpt/service/env';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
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
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import {
  ChatSourceEnum,
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import {
  FlowNodeTypeEnum,
  FlowNodeInputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
import { MongoTeam } from '@fastgpt/service/support/user/team/teamSchema';
import { MongoUser } from '@fastgpt/service/support/user/schema';
import { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';

const axiosPostMock = vi.hoisted(() => vi.fn());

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
  overrides?: Partial<Props>,
  ids?: { appId?: string; teamId?: string; tmbId?: string }
): Props => ({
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
  source: 'online' as any,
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
  ...overrides
});

describe('pushChatRecords', () => {
  let testAppId: string;
  let testTeamId: string;
  let testTmbId: string;

  beforeEach(async () => {
    axiosPostMock.mockReset();

    // Create test user
    const user = await MongoUser.create({
      username: 'test-user',
      password: 'test-password'
    });
    // Create test team
    const team = await MongoTeam.create({
      name: 'Test Team',
      ownerId: user._id,
      avatar: 'test-avatar',
      createTime: new Date(),
      balance: 0
    });
    testTeamId = String(team._id);

    // Create team member
    const teamMember = await MongoTeamMember.create({
      teamId: team._id,
      userId: user._id,
      name: 'Test Member',
      role: TeamMemberRoleEnum.owner,
      status: 'active',
      createTime: new Date(),
      defaultTeam: true
    });
    testTmbId = String(teamMember._id);

    // Create a test app for use in tests
    const app = await MongoApp.create({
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
    serviceEnv.CHAT_LOG_URL = originalChatLogUrl;
    serviceEnv.CHAT_LOG_INTERVAL = originalChatLogInterval;
    serviceEnv.CHAT_LOG_SOURCE_ID_PREFIX = originalChatLogSourceIdPrefix;
  });

  describe('publishSource 保存边界', () => {
    it.each(['finalize', 'fail', 'legacy'] as const)(
      '%s 尾部保存不回写旧来源和兼容字段',
      async (kind) => {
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
        await MongoChat.create({
          appId: testAppId,
          sourceType: ChatSourceTypeEnum.app,
          teamId: testTeamId,
          tmbId: testTmbId,
          chatId: props.chatId,
          ...latest
        });
        await MongoChatItem.create(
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
        if (kind === 'legacy') await pushChatRecords(props);
        const saved = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId }).lean();
        expect(saved?.source).toBe(latest.source);
        expect(saved?.sourceName).toBe(latest.sourceName);
        expect(saved).not.toHaveProperty('shareId');
        expect(saved?.publishSource?.type).toBe(latest.publishSource.type);
        expect(String(saved?.publishSource?.id)).toBe(testAppId);
      }
    );

    it('同一统计桶保留首条来源，新桶记录本次来源', async () => {
      const props = createMockProps(
        {
          source: 'api',
          publishSource: { type: ChatSourceEnum.api, id: testTmbId },
          sourceName: '首条渠道'
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await pushChatRecords(props);
      await pushChatRecords({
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
      await pushChatRecords({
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
  describe('pushChatRecords function', () => {
    it('should skip saving if chatId is empty', async () => {
      const props = createMockProps(
        { chatId: '' },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await pushChatRecords(props);

      const chatItems = await MongoChatItem.find({ appId: testAppId });
      expect(chatItems).toHaveLength(0);
    });

    it('should skip saving if chatId is NO_RECORD_HISTORIES', async () => {
      const props = createMockProps(
        { chatId: 'NO_RECORD_HISTORIES' },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await pushChatRecords(props);

      const chatItems = await MongoChatItem.find({ appId: testAppId });
      expect(chatItems).toHaveLength(0);
    });

    it('should remove file URLs from user content before processing', async () => {
      const props = createMockProps({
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
      });

      await pushChatRecords(props);

      // Verify that the URL was removed
      expect(props.userContent.value[0].file?.url).toBe('');
    });

    it('should create chat items and update chat record', async () => {
      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });

      await pushChatRecords(props);

      // Check chat items were created
      const chatItems = await MongoChatItem.find({ appId: testAppId, chatId: props.chatId });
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
      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat).toBeDefined();
      expect(chat?.title).toBe('');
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

      await pushChatRecords(props);

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId }).lean();
      expect(chat?.variableList?.[0].valueType).toBe(WorkflowIOValueTypeEnum.string);
    });

    it('should prevent malformed variableList from being saved', async () => {
      const props = createMockProps(
        {
          chatId: 'chat-variable-list-invalid',
          appChatConfig: {
            variables: [{ key: 'broken', type: VariableInputEnum.input }]
          } as any
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props);
      expect(await MongoChat.exists({ appId: testAppId, chatId: props.chatId })).toBeNull();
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

      await pushChatRecords(props);

      const aiItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      }).lean();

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

      await pushChatRecords(props);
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

      await pushChatRecords(props);

      const [aiItem, responseCount, log] = await Promise.all([
        MongoChatItem.findOne({ appId: testAppId, chatId: props.chatId, obj: ChatRoleEnum.AI }),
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

      await pushChatRecords(props);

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
            citeCollectionIds: [],
            errorCount: 0,
            totalPoints: 15,
            llmInputTokens: 0,
            llmOutputTokens: 0
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props);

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
            citeCollectionIds: ['collection-summary'],
            errorCount: 1,
            totalPoints: 9,
            llmInputTokens: 120,
            llmOutputTokens: 34
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props);

      const [chat, aiItem, log, responseCount] = await Promise.all([
        MongoChat.findOne({ appId: testAppId, chatId: props.chatId }),
        MongoChatItem.findOne({ appId: testAppId, chatId: props.chatId, obj: ChatRoleEnum.AI }),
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
            citeCollectionIds: [],
            errorCount: 0,
            totalPoints: 3,
            llmInputTokens: 7,
            llmOutputTokens: 11
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await pushChatRecords(firstProps);

      await pushChatRecords({
        ...firstProps,
        workflowRuntimeSummary: {
          ...firstProps.workflowRuntimeSummary,
          llmInputTokens: 3,
          llmOutputTokens: 5
        }
      });

      const chat = await MongoChat.findOne({
        appId: testAppId,
        chatId: firstProps.chatId
      }).lean();
      expect(chat?.summary).toEqual({
        llmInputTokens: 10,
        llmOutputTokens: 16
      });
    });

    it('should push chat log response time from persisted response rows', async () => {
      serviceEnv.CHAT_LOG_URL = 'http://chat-log.test';
      serviceEnv.CHAT_LOG_INTERVAL = 50;
      serviceEnv.CHAT_LOG_SOURCE_ID_PREFIX = 'test-';

      const aiDataId = 'log-push-ai-data-id';
      const props = createMockProps(
        {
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

      // 预设 aiContent.dataId 并在 pushChatRecords 启动日志推送定时器之前先落库响应明细，消除 50ms 竞态。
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
      await pushChatRecords(props);

      await vi.waitFor(() => expect(axiosPostMock).toHaveBeenCalledTimes(1));

      expect(axiosPostMock.mock.calls[0][0]).toBe('http://chat-log.test/api/chat/push');
      expect(axiosPostMock.mock.calls[0][1]).toMatchObject({
        chatId: props.chatId,
        responseTime: 1250,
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

      await pushChatRecords(props1);

      const props2 = createMockProps(
        {
          chatId: props1.chatId,
          metadata: { user: 'test-user' }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props2);

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props1.chatId });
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
          metadata: {
            source: 'api',
            appSandboxEnabled: true
          },
          workflowRuntimeSummary: {
            citeCollectionIds: [],
            errorCount: 0,
            totalPoints: 0,
            llmInputTokens: 3,
            llmOutputTokens: 5
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props);

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId }).lean();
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
      await pushChatRecords(props1);

      const chat1 = await MongoChat.findOne({ appId: testAppId, chatId: props1.chatId }).lean();
      expect(chat1?.metadata).toEqual({
        custom: 'keep',
        originIp: '139.162.20.230'
      });

      // 后续轮次显式传 systemMetadata 时，客户端 metadata.originIp 不得覆盖已保存的服务端 originIp。
      const props2 = createMockProps(
        {
          chatId: props1.chatId,
          source: ChatSourceEnum.api,
          metadata: {
            originIp: '8.8.8.8',
            extra: 'v2'
          },
          systemMetadata: {}
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await pushChatRecords(props2);

      const chat2 = await MongoChat.findOne({ appId: testAppId, chatId: props1.chatId }).lean();
      expect(chat2?.metadata).toEqual({
        custom: 'keep',
        extra: 'v2',
        originIp: '139.162.20.230'
      });

      // 未传 systemMetadata 的旧内部调用方（如滚动期 pro）传合法字符串 originIp 仍兼容保留，非字符串则丢弃。
      const props3 = createMockProps(
        {
          chatId: 'legacy-caller-origin-ip',
          source: ChatSourceEnum.online,
          metadata: {
            originIp: '139.162.20.230',
            custom: 'ok'
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await pushChatRecords(props3);

      const chat3 = await MongoChat.findOne({ appId: testAppId, chatId: props3.chatId }).lean();
      expect(chat3?.metadata).toEqual({ custom: 'ok', originIp: '139.162.20.230' });

      const props4 = createMockProps(
        {
          chatId: 'legacy-caller-invalid-origin-ip',
          source: ChatSourceEnum.api,
          metadata: {
            originIp: { spoof: true },
            custom: 'ok'
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await pushChatRecords(props4);

      const chat4 = await MongoChat.findOne({ appId: testAppId, chatId: props4.chatId }).lean();
      expect(chat4?.metadata).toEqual({ custom: 'ok' });
    });

    it('should track duration seconds', async () => {
      const props = createMockProps(
        {
          durationSeconds: 3.75
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await pushChatRecords(props);

      const aiItem = await MongoChatItem.findOne({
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
            citeCollectionIds: [],
            errorCount: 0,
            totalPoints: 0,
            llmInputTokens: 13,
            llmOutputTokens: 17
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      await MongoChat.create({
        appId: testAppId,
        chatId: props.chatId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: props.source,
        hasBeenRead: false
      });
      await MongoChatItem.create([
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

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId }).lean();
      expect(chat).not.toHaveProperty('chatGenerateStatus');
      expect(chat?.hasBeenRead).toBe(false);
      expect(chat?.summary).toEqual({
        llmInputTokens: 13,
        llmOutputTokens: 17
      });

      const chatItems = await MongoChatItem.find({ appId: testAppId, chatId: props.chatId });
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
      await MongoChat.create({
        appId: testAppId,
        chatId: props.chatId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        source: props.source,
        hasBeenRead: false
      });
      await MongoChatItem.create([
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

      const humanItem = await MongoChatItem.findOne({
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.Human
      }).lean();
      expect(humanItem?.value[0].file).toEqual({
        type: ChatFileTypeEnum.file,
        name: 'spec.md',
        url: '',
        key: fileKey
      });
    });

    it('should mark prepared round as error and keep ai placeholder', async () => {
      const responseChatItemId = 'prepared-ai-error';
      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });

      await MongoChat.create({
        appId: testAppId,
        chatId: props.chatId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: props.source,
        hasBeenRead: false
      });
      await MongoChatItem.create({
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

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat).not.toHaveProperty('chatGenerateStatus');
      expect(chat?.hasBeenRead).toBe(false);

      const aiItem = await MongoChatItem.findOne({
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
    it('preserves root canonical memories while cleaning legacy child memories on submit', async () => {
      const rootKey = `app:${testAppId}:extract_1`;
      const recursiveKey = `node:reenter/app:${testAppId}:extract_1`;
      const legacyChildKey = 'app:child-app:extract_1';
      const scopedChildKey = 'node:child/app:child-app:extract_1';
      const rootMemory = { city: 'root-city' };
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'memory-submit',
        memories: {
          [rootKey]: rootMemory,
          [legacyChildKey]: { stale: true },
          'agentLoopMemory-child_agent': { providerState: { old: true } }
        },
        value: [
          {
            interactive: {
              type: 'userSelect',
              params: { userSelectedVal: undefined, options: ['Continue'] }
            }
          }
        ]
      });
      const props = createMockProps(
        {
          userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Continue' } }] },
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [],
            memories: {
              [recursiveKey]: { city: 'recursive-city' },
              [scopedChildKey]: { updated: true },
              'node:child/app:child-app:child_agent': undefined
            }
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      await updateInteractiveChat({
        ...props,
        interactive: {
          type: 'userSelect',
          entryNodeIds: [],
          memoryEdges: [],
          nodeOutputs: [],
          params: { description: '', userSelectOptions: [{ key: 'continue', value: 'Continue' }] }
        }
      });

      const saved = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      }).lean();
      if (!saved || saved.obj !== ChatRoleEnum.AI) throw new Error('AI chat item was not saved');
      expect(saved.memories).toEqual({
        [rootKey]: rootMemory,
        [recursiveKey]: { city: 'recursive-city' },
        [scopedChildKey]: { updated: true }
      });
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
      await pushChatRecords(baseProps);

      await MongoChatItem.create({
        chatId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'interactive-log-submit',
        value: [
          {
            interactive: {
              type: 'userSelect',
              params: { userSelectedVal: undefined, options: ['Continue'] }
            }
          }
        ]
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
        interactive: {
          type: 'userSelect',
          entryNodeIds: [],
          memoryEdges: [],
          nodeOutputs: [],
          params: { description: '', userSelectOptions: [{ key: 'continue', value: 'Continue' }] }
        }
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
        const interactive: WorkflowInteractiveResponseType = {
          type,
          entryNodeIds: [],
          memoryEdges: [],
          nodeOutputs: [],
          params: {
            toolCallId: 'interactive-call',
            arguments: JSON.stringify(
              type === 'agentAsk'
                ? {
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
                  }
                : {
                    title: 'Confirm?',
                    mermaid: 'flowchart LR; A --> B',
                    sections: [{ title: 'Goal', content: 'Build' }]
                  }
            )
          }
        };
        const props = createMockProps(
          { chatId: 'NO_RECORD_HISTORIES' },
          { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
        );
        await expect(
          updateInteractiveChat({ ...props, interactive, shouldFinalizePreparedRound: false })
        ).resolves.toBeUndefined();
        expect(await MongoChatItem.countDocuments({ appId: testAppId })).toBe(0);
      }
    );

    it('should skip update if chatId is empty', async () => {
      const props = createMockProps(
        { chatId: '' },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );
      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'opt1', value: 'Option 1' },
            { key: 'opt2', value: 'Option 2' }
          ],
          userSelectedVal: undefined
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };
      await updateInteractiveChat({ interactive, ...props });

      const chatItems = await MongoChatItem.find({ appId: testAppId });
      expect(chatItems).toHaveLength(0);
    });

    it('should skip update if no AI chat item found', async () => {
      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });
      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'opt1', value: 'Option 1' },
            { key: 'opt2', value: 'Option 2' }
          ],
          userSelectedVal: undefined
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };
      await updateInteractiveChat({ interactive, ...props });

      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat).toBeNull();
    });

    it('should skip update if chat item is not from AI', async () => {
      // Create a human chat item
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: { content: 'Hello' }
          }
        ]
      });

      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });
      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'opt1', value: 'Option 1' },
            { key: 'opt2', value: 'Option 2' }
          ],
          userSelectedVal: undefined
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };
      await updateInteractiveChat({ interactive, ...props });

      // Should not create a chat record
      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat).toBeNull();
    });

    it('should skip update if no interactive value found', async () => {
      // Create an AI chat item without interactive
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value: [
          {
            text: { content: 'Hello' }
          }
        ]
      });

      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });
      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'opt1', value: 'Option 1' },
            { key: 'opt2', value: 'Option 2' }
          ],
          userSelectedVal: undefined
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };
      await updateInteractiveChat({ interactive, ...props });

      // Should not create a chat record
      const chat = await MongoChat.findOne({ appId: testAppId, chatId: props.chatId });
      expect(chat).toBeNull();
    });

    it('should update userSelect interactive value', async () => {
      // Create an AI chat item with userSelect interactive
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            interactive: {
              type: 'userSelect',
              params: {
                userSelectedVal: undefined,
                options: ['Option 1', 'Option 2']
              }
            }
          }
        ]
      });

      const props = createMockProps(
        {
          appId: testAppId,
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                text: { content: 'Option 1' }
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

      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'opt1', value: 'Option 1' },
            { key: 'opt2', value: 'Option 2' }
          ],
          userSelectedVal: undefined
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (chatItem) {
        if (chatItem.obj === ChatRoleEnum.AI) {
          const lastValue = chatItem.value[chatItem.value.length - 1];
          if (lastValue.interactive?.type === 'userSelect') {
            expect(lastValue.interactive?.params.userSelectedVal).toBe('Option 1');
          } else {
            throw new Error('chatItem does not have userSelect interactive');
          }
        } else {
          throw new Error('chatItem does not have value');
        }
      }
    });

    it('should update userInput interactive value', async () => {
      // Create an AI chat item with userInput interactive
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            interactive: {
              type: 'userInput',
              params: {
                submitted: false,
                inputForm: [
                  {
                    key: 'username',
                    type: 'input',
                    label: 'Username',
                    value: undefined
                  }
                ]
              }
            }
          }
        ]
      });

      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                text: { content: JSON.stringify({ username: 'john_doe' }) }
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

      const interactive = {
        type: 'userInput' as const,
        params: {
          description: '',
          submitted: false,
          inputForm: [
            {
              key: 'username',
              type: FlowNodeInputTypeEnum.input,
              label: 'Username',
              value: undefined,
              valueType: WorkflowIOValueTypeEnum.string,
              required: false
            }
          ]
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (chatItem) {
        if (chatItem.obj === ChatRoleEnum.AI) {
          const lastValue = chatItem.value[chatItem.value.length - 1];
          if (lastValue.interactive?.type === 'userInput') {
            expect(lastValue.interactive?.params.submitted).toBe(true);
            expect(lastValue.interactive?.params.inputForm[0].value).toBe('john_doe');
          } else {
            throw new Error('chatItem does not have userInput interactive');
          }
        } else {
          throw new Error('chatItem does not have value');
        }
      }
    });

    it('should sanitize fileSelect form value before storing interactive history', async () => {
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            interactive: {
              type: 'userInput',
              params: {
                submitted: false,
                inputForm: [
                  {
                    key: 'upload',
                    type: FlowNodeInputTypeEnum.fileSelect,
                    label: 'Upload',
                    value: []
                  }
                ]
              }
            }
          }
        ]
      });

      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                text: {
                  content: JSON.stringify({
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

      const interactive = {
        type: 'userInput' as const,
        params: {
          description: '',
          submitted: false,
          inputForm: [
            {
              key: 'upload',
              type: FlowNodeInputTypeEnum.fileSelect,
              label: 'Upload',
              value: [],
              valueType: WorkflowIOValueTypeEnum.arrayString,
              required: false
            }
          ]
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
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

      expect(lastValue.interactive.params.inputForm[0].value).toEqual([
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
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'plan-ask-data-id',
        value: [
          {
            interactive: {
              type: 'agentAsk' as const,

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
          }
        ]
      });

      const props = createMockProps(
        {
          userContent: {
            obj: ChatRoleEnum.Human,
            value: [
              {
                text: { content: '深入了解 Rust 系统编程方向' }
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      const interactive: WorkflowInteractiveResponseType = {
        type: 'agentAsk',

        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: [],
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
      };

      await expect(updateInteractiveChat({ interactive, ...props })).rejects.toThrow(
        'Prepared chat round is required for interactive query'
      );
    });

    it.each(['agentAsk', 'confirm', 'revise', 'cancel'] as const)(
      'saves %s as a normal structured user round without rewriting the original AI',
      async (action) => {
        const runtime = { entryNodeIds: [], memoryEdges: [], nodeOutputs: [] };
        const interactive: WorkflowInteractiveResponseType =
          action === 'agentAsk'
            ? {
                ...runtime,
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
                ...runtime,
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
        const select = {
          type: interactive.type,
          questions: [
            {
              question: action === 'agentAsk' ? '方向？' : '确认方案？',
              value: {
                agentAsk: 'rust',
                confirm: 'Confirm',
                revise: '增加审核分支',
                cancel: 'Cancel'
              }[action]
            }
          ]
        };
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
        await MongoChat.create({ ...source, source: props.source, title: 'Test' });
        const previous = await MongoChatItem.create({
          ...source,
          obj: ChatRoleEnum.AI,
          dataId: 'previous-ai',
          value: [{ interactive }]
        });
        const original = structuredClone(previous.toObject().value);
        const prepared = await preChatRound({
          ...props,
          userContent: props.userContent,
          responseChatItemId: 'new-round',
          interactive
        });
        try {
          expect(prepared.shouldFinalizePreparedRound).toBe(true);
          await updateInteractiveChat({ ...props, interactive, shouldFinalizePreparedRound: true });
          const records = await MongoChatItem.find({ ...source, deleteTime: null })
            .sort({ _id: 1 })
            .lean();
          expect(records.map((item) => item.obj)).toEqual([
            ChatRoleEnum.AI,
            ChatRoleEnum.Human,
            ChatRoleEnum.AI
          ]);
          expect(records[0].value).toEqual(original);
          expect(records[1].value).toEqual([{ select }]);
          expect(records[1].dataId).toBe('new-round');
          expect(records[2].value[0].text?.content).toBe('Continued');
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
    const createAiChatItem = (chatId: string, dataId: string, value: any[]) =>
      MongoChatItem.create({
        chatId,
        dataId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value
      });

    it('should merge child interactive tool response and co-located plan:null into existing values', async () => {
      const interactive = {
        type: 'toolChildrenInteractive' as const,
        params: {
          childrenResponse: {
            type: 'userSelect' as const,
            params: { description: '请选择', userSelectOptions: [{ key: 'A', value: 'Option A' }] },
            entryNodeIds: [],
            memoryEdges: [],
            nodeOutputs: []
          },
          toolCallId: 'call_select_1'
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };
      await createAiChatItem('test-chat-id', 'tool-child-data-id', [
        {
          id: 'call_select_1',
          tools: [
            mkTool('call_select_1', 'none', { toolName: '收集问题', functionName: 'select_tool' })
          ]
        },
        { plan: mkPlan('plan_1', 'in_progress') },
        { interactive }
      ]);

      await updateInteractiveChat({
        interactive,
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

      const chatItem = await MongoChatItem.findOne({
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
      const interactive = {
        type: 'userSelect' as const,
        params: { description: 'Confirm?', userSelectOptions: [{ key: 'yes', value: 'Yes' }] },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };
      await createAiChatItem(chatId, 'plan-compact-data-id', [
        { plan: displayOnlyPlan, displayOnly: true },
        { id: 'call_empty', tools: [mkTool('call_empty', 'pending')] },
        { id: 'call_mixed', tools: [mkTool('call_mixed', 'pending')] },
        { plan: mkPlan('plan_1', 'in_progress') },
        { interactive }
      ]);

      await updateInteractiveChat({
        interactive,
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

      const updated = await MongoChatItem.findOne({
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

    it('should remove paymentPause interactive value', async () => {
      // Create an AI chat item with paymentPause interactive
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            text: { content: 'Payment required' }
          },
          {
            interactive: {
              type: 'paymentPause',
              params: {}
            }
          }
        ]
      });

      const props = createMockProps({}, { appId: testAppId, teamId: testTeamId, tmbId: testTmbId });

      const interactive = {
        type: 'paymentPause' as const,
        params: {
          description: 'Payment required',
          continue: false
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      // PaymentPause is removed, and AI response is appended
      expect(chatItem?.value.length).toBeGreaterThan(0);
    });

    it('should merge AI response values', async () => {
      // Create an AI chat item with interactive
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            text: { content: 'First response' }
          },
          {
            interactive: {
              type: 'userSelect',
              params: {
                description: '',
                userSelectOptions: [
                  { key: 'a', value: 'A' },
                  { key: 'b', value: 'B' }
                ]
              }
            }
          }
        ]
      });

      const props = createMockProps(
        {
          aiContent: {
            obj: ChatRoleEnum.AI,
            value: [
              {
                text: { content: 'Second response' }
              }
            ]
          }
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'a', value: 'A' },
            { key: 'b', value: 'B' }
          ]
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      // Original has 2 values (text + interactive), AI adds 1 more (text)
      expect(chatItem?.value.length).toBeGreaterThanOrEqual(3);
      expect(chatItem?.value[chatItem.value.length - 1].text?.content).toBe('Second response');
    });

    it('should accumulate duration seconds', async () => {
      // Create an AI chat item
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        durationSeconds: 1.5,
        value: [
          {
            interactive: {
              type: 'userSelect',
              params: { options: ['A', 'B'] }
            }
          }
        ]
      });

      const props = createMockProps(
        {
          durationSeconds: 2.3
        },
        { appId: testAppId, teamId: testTeamId, tmbId: testTmbId }
      );

      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'a', value: 'A' },
            { key: 'b', value: 'B' }
          ]
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

      const chatItem = await MongoChatItem.findOne({
        appId: testAppId,
        chatId: props.chatId,
        obj: ChatRoleEnum.AI
      });
      if (chatItem) {
        if (chatItem.obj === ChatRoleEnum.AI) {
          expect(chatItem?.durationSeconds).toBe(3.8);
        } else {
          throw new Error('chatItem does not have durationSeconds');
        }
      }
    });

    it('should update interactive chat with node responses already owned by the existing AI item', async () => {
      // Create an AI chat item
      await MongoChatItem.create({
        chatId: 'test-chat-id',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        dataId: 'data-id-1',
        value: [
          {
            interactive: {
              type: 'userSelect',
              params: {
                description: '',
                userSelectOptions: [
                  { key: 'a', value: 'A' },
                  { key: 'b', value: 'B' }
                ]
              }
            }
          }
        ]
      });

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

      const interactive = {
        type: 'userSelect' as const,
        params: {
          description: '',
          userSelectOptions: [
            { key: 'a', value: 'A' },
            { key: 'b', value: 'B' }
          ]
        },
        entryNodeIds: [],
        memoryEdges: [],
        nodeOutputs: []
      };

      await updateInteractiveChat({ interactive, ...props });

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
  });
});
