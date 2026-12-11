import { describe, expect, it, beforeEach } from 'vitest';
import { getChatItems, updateChatFeedbackCount } from '@fastgpt/service/core/chat/controller';
import {
  findChatItemDocById,
  insertChatItemDoc,
  insertChatItemDocs,
  updateChatItemDocs,
  updateOneChatItemDoc,
  type ChatItemStoredDoc
} from '@test/utils/chatItemFixture';
import { insertChatDoc, findOneChatDoc } from '@test/utils/chatFixture';
import { insertChatItemResponseDocs } from '@test/utils/chatItemResponseFixture';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { getUser } from '@test/datas/users';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { Types } from '@fastgpt/service/common/mongo';
import {
  AIChatItemSchema,
  UserChatItemSchema,
  type HistoricalAIChatItemType,
  type HistoricalAIChatItemWithResponsesType,
  type HistoricalChatItemType,
  type HistoricalChatItemWithResponsesType
} from '@fastgpt/global/core/chat/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { getUserChatSelect } from '@fastgpt/global/core/chat/input/utils';

type FixtureChatItem = ChatItemStoredDoc;

describe('getChatItems', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatId: string;

  const chatSource = () => ({
    sourceType: ChatSourceTypeEnum.app,
    sourceId: appId
  });

  /** 这些断言读取 AI 专有字段，先验证角色，避免依赖已移除类型或隐式 any。 */
  function requireAIItem(
    item: HistoricalChatItemWithResponsesType
  ): HistoricalAIChatItemWithResponsesType;
  function requireAIItem(item: HistoricalChatItemType): HistoricalAIChatItemType;
  function requireAIItem(item: HistoricalChatItemType | HistoricalChatItemWithResponsesType) {
    if (item.obj !== ChatRoleEnum.AI) throw new Error('Expected an AI history item');
    return item;
  }

  beforeEach(async () => {
    testUser = await getUser('test-user');

    // Create test app
    const app = await MongoApp.create({
      name: 'Test App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    appId = String(app._id);
    chatId = getNanoid();
  });

  // Helper function to create chat items
  const createChatItems = async (count: number): Promise<FixtureChatItem[]> => {
    const items: FixtureChatItem[] = [];
    for (let i = 0; i < count; i++) {
      const item = await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: getNanoid(),
        obj: i % 2 === 0 ? ChatRoleEnum.Human : ChatRoleEnum.AI,
        value: [
          {
            type: 'text',
            text: {
              content: `Message ${i + 1}`
            }
          }
        ]
      });
      items.push(item);
    }
    return items;
  };

  it('restores the continuous checkpoint tail and a preceding null plan marker', async () => {
    const items = await createChatItems(26);
    await updateOneChatItemDoc({ dataId: items[1].dataId }, { $set: { value: [{ plan: null }] } });
    await updateOneChatItemDoc(
      { dataId: items[21].dataId },
      { $set: { value: [{ contextCheckpoint: 'Summary', hideInUI: true }] } }
    );
    await updateOneChatItemDoc(
      { dataId: items[25].dataId },
      { $set: { value: [{ displayOnly: true, contextCheckpoint: 'Child summary', plan: null }] } }
    );
    const result = await getChatItems({
      ...chatSource(),
      chatId,
      offset: 0,
      limit: 0,
      field: 'obj value'
    });
    expect(result.histories.map((item) => item.dataId)).toEqual([
      items[1].dataId,
      ...items.slice(21).map((item) => item.dataId)
    ]);
    expect(result.histories[0].value[0]).toHaveProperty('plan', null);
    expect(result.total).toBe(26);
  });

  it('keeps internal tool context for recovery and redacts it from ordinary history reads', async () => {
    const items = await createChatItems(2);
    const tool = {
      id: 'private',
      functionName: 'sandbox_read_file',
      params: '{"path":"/private/state"}',
      response: 'private fact',
      content: [
        {
          type: 'image_url',
          image_url: { url: 'data:image/png;base64,private' }
        }
      ],
      internalOnly: true,
      hideInUI: true,
      toolName: 'Read',
      toolAvatar: ''
    };
    await updateOneChatItemDoc(
      { dataId: items[1].dataId },
      {
        $set: {
          value: [
            {
              modelResponseId: 'response',
              tools: [tool],
              toolResponses: [
                {
                  id: 'private-resume',
                  response: 'private resumed fact',
                  content: [
                    {
                      type: 'image_url',
                      image_url: { url: 'data:image/png;base64,resumed-private' }
                    }
                  ]
                }
              ],
              inputContext: { content: 'Private prepared input' },
              contextCheckpointTail: [{ role: 'user', content: 'private retained tail' }],
              contextPrunedToolCalls: { private: '[Tool output pruned to save context.]' }
            }
          ]
        }
      }
    );
    const restored = await getChatItems({
      ...chatSource(),
      chatId,
      offset: 0,
      limit: 0,
      field: 'obj value'
    });
    expect(restored.histories[1].value[0]).toMatchObject({
      tools: [tool],
      toolResponses: [
        {
          id: 'private-resume',
          content: [
            {
              type: 'image_url',
              image_url: { url: 'data:image/png;base64,resumed-private' }
            }
          ]
        }
      ],
      inputContext: { content: 'Private prepared input' },
      contextCheckpointTail: [{ role: 'user', content: 'private retained tail' }],
      contextPrunedToolCalls: { private: '[Tool output pruned to save context.]' }
    });
    const displayed = await getChatItems({
      ...chatSource(),
      chatId,
      offset: 0,
      limit: 20,
      field: 'obj value'
    });
    const displayedAi = requireAIItem(displayed.histories[1]);
    expect(displayedAi.value[0]).toMatchObject({
      tools: [{ params: '', response: '', hideDetails: true }]
    });
    expect(displayedAi.value[0].tools?.[0]).not.toHaveProperty('content');
    expect(displayedAi.value[0].toolResponses?.[0]).not.toHaveProperty('content');
    expect(displayedAi.value[0]).not.toHaveProperty('inputContext');
    expect(displayedAi.value[0]).not.toHaveProperty('contextCheckpointTail');
    expect(displayedAi.value[0]).not.toHaveProperty('contextPrunedToolCalls');
  });

  it('ignores invalid persisted selects in display and recovery without rewriting stored messages', async () => {
    const invalidSelects = [
      { type: 'workflowBuilderPreview', questions: [{ question: 'Continue?', value: 'confirm' }] },
      { type: 'workflowBuilderPreview', action: 'unknown' },
      { type: 'workflowBuilderPreview', action: 'revise' },
      { type: 'agentAsk', questions: [] },
      {},
      null
    ];
    const validSelects = [
      { type: 'agentAsk', questions: [{ question: 'Continue?', value: '' }] },
      { type: 'workflowBuilderPreview', action: 'confirm' },
      { type: 'workflowBuilderPreview', action: 'cancel' },
      { type: 'workflowBuilderPreview', action: 'revise', reviseText: 'Add a review step' }
    ];
    const selects = [...invalidSelects, ...validSelects, undefined];
    const messages = await insertChatItemDocs(
      selects.map((select, index) => ({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: getNanoid(),
        obj: ChatRoleEnum.Human,
        value: [
          { text: { content: `Message ${index}` }, ...(select === undefined ? {} : { select }) }
        ]
      }))
    );

    for (const limit of [20, 0]) {
      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit,
        field: 'obj value'
      });

      expect(result.histories).toHaveLength(selects.length);
      result.histories.forEach((item, index) => {
        expect(item.value[0].text?.content).toBe(`Message ${index}`);
        expect(() => UserChatItemSchema.parse(item)).not.toThrow();
        if (index < invalidSelects.length || selects[index] === undefined) {
          expect(item.value[0]).not.toHaveProperty('select');
          expect(getUserChatSelect(item.value)).toBeUndefined();
        } else {
          expect(getUserChatSelect(item.value)).toEqual(selects[index]);
        }
      });
    }

    const stored = await findChatItemDocById(messages[0]._id);
    expect(stored?.value[0]).toMatchObject({ select: invalidSelects[0] });
  });

  describe('complete round pagination', () => {
    it.each([1, 2, 3])(
      'walks both directions without gaps or duplicates when page size is %i and round IDs are shared',
      async (limit) => {
        const items = await createChatItems(6);
        for (let round = 0; round < 3; round++) {
          const dataId = `shared-round-${round}`;
          await updateChatItemDocs(
            { _id: { $in: [items[round * 2]._id, items[round * 2 + 1]._id] } },
            { $set: { dataId } }
          );
          items[round * 2].dataId = dataId;
          items[round * 2 + 1].dataId = dataId;
        }
        const label = (item: { value: unknown }) => JSON.stringify(item.value);
        const expected = items.map(label);
        const options = {
          ...chatSource(),
          chatId,
          field: 'obj value' as const,
          limit,
          completeRound: true
        };
        const backwards: string[] = [];
        let page = await getChatItems(options);
        let steps = 0;
        while (true) {
          backwards.unshift(...page.histories.map(label));
          if (!page.hasMorePrev) break;
          expect(++steps).toBeLessThan(7);
          page = await getChatItems({
            ...options,
            prevId: page.histories[0].dataId
          });
        }
        expect(backwards).toEqual(expected);

        const forwards = items.slice(0, 2).map(label);
        let cursor = items[1].dataId;
        steps = 0;
        while (true) {
          page = await getChatItems({ ...options, nextId: cursor });
          forwards.push(...page.histories.map(label));
          if (!page.hasMoreNext) break;
          expect(++steps).toBeLessThan(7);
          const last = page.histories.at(-1)!;
          const next = last.dataId!;
          expect(next).not.toBe(cursor);
          cursor = next;
        }
        expect(forwards).toEqual(expected);

        const around = await getChatItems({
          ...options,
          initialId: items[3].dataId,
          limit: 1
        });
        expect(around.histories.map(label)).toEqual(items.slice(2, 4).map(label));
        expect(around.hasMorePrev).toBe(true);
        expect(around.hasMoreNext).toBe(true);
      }
    );

    it('preserves independent legacy IDs and unpaired visible messages in both directions', async () => {
      const items = await createChatItems(8);
      const removed = [0, 2, 7];
      await updateChatItemDocs(
        { _id: { $in: removed.map((index) => items[index]._id) } },
        { $set: { deleteTime: new Date() } }
      );
      const expected = items
        .filter((_, index) => !removed.includes(index))
        .map((item) => item.dataId);
      const options = {
        ...chatSource(),
        chatId,
        field: 'obj value',
        limit: 1,
        completeRound: true
      };
      const backwards: (string | undefined)[] = [];
      let page = await getChatItems(options);
      expect(page.hasMoreNext).toBe(false);
      let steps = 0;
      while (true) {
        backwards.unshift(...page.histories.map((item) => item.dataId));
        if (!page.hasMorePrev) break;
        expect(++steps).toBeLessThan(8);
        page = await getChatItems({ ...options, prevId: page.histories[0].dataId });
      }
      expect(backwards).toEqual(expected);
      const forwards = [expected[0]];
      let cursor = expected[0];
      steps = 0;
      while (true) {
        page = await getChatItems({ ...options, nextId: cursor });
        forwards.push(...page.histories.map((item) => item.dataId!));
        if (!page.hasMoreNext) break;
        expect(++steps).toBeLessThan(8);
        cursor = page.histories.at(-1)!.dataId!;
      }
      expect(forwards).toEqual(expected);
    });

    it('keeps anchors scoped to the source, conversation and deletion filter, with initial positioning on AI', async () => {
      const items = await createChatItems(2);
      const cursor = items[1].dataId;
      const options = {
        ...chatSource(),
        chatId,
        field: 'obj value',
        limit: 1,
        completeRound: true
      };
      await expect(
        getChatItems({ ...options, chatId: 'other-chat', nextId: cursor })
      ).rejects.toThrow('Next item not found');
      await expect(
        getChatItems({ ...options, sourceId: String(new Types.ObjectId()), prevId: cursor })
      ).rejects.toThrow('Prev item not found');
      await updateOneChatItemDoc({ _id: items[1]._id }, { $set: { deleteTime: new Date() } });
      await expect(getChatItems({ ...options, initialId: cursor })).rejects.toThrow(
        'Target item not found'
      );
      const included = await getChatItems({ ...options, initialId: cursor, includeDeleted: true });
      expect(included.histories.some((item) => item.dataId === items[1].dataId)).toBe(true);
    });
  });

  describe('Normal Pagination Mode', () => {
    it('should return empty array when chatId is not provided', async () => {
      const result = await getChatItems({
        ...chatSource(),
        chatId: undefined,
        offset: 0,
        limit: 10,
        field: 'obj value'
      });

      expect(result.histories).toEqual([]);
      expect(result.total).toBe(0);
    });

    it('should return empty array when no chat items exist', async () => {
      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value'
      });

      expect(result.histories).toEqual([]);
      expect(result.total).toBe(0);
    });

    it('should fetch chat items with pagination correctly', async () => {
      await createChatItems(20);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 5,
        field: 'obj value'
      });

      expect(result.histories).toHaveLength(5);
      expect(result.total).toBe(20);
      // Should be in chronological order (oldest first)
      expect(result.histories[0].value[0].text?.content).toContain('Message 1');
    });

    it('should normalize legacy persisted plans to the current response shape', async () => {
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: getNanoid(),
        obj: ChatRoleEnum.AI,
        value: [
          {
            plan: {
              planId: 'legacy-plan',
              task: 'Legacy plan',
              description: 'Legacy description',
              background: 'Legacy background',
              steps: [
                {
                  id: 'legacy-step',
                  title: 'Legacy step',
                  description: 'Legacy step description',
                  status: 'in_progress',
                  acceptanceCriteria: ['Legacy criterion']
                }
              ]
            }
          }
        ]
      });

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value'
      });

      expect(requireAIItem(result.histories[0]).value[0].plan).toEqual({
        planId: 'legacy-plan',
        name: 'Legacy plan',
        description: 'Legacy description',
        steps: [
          {
            id: 'legacy-step',
            name: 'Legacy step',
            description: 'Legacy step description',
            status: 'in_progress'
          }
        ]
      });
    });

    it('should omit a malformed persisted plan without blocking chat history', async () => {
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: getNanoid(),
        obj: ChatRoleEnum.AI,
        value: [
          {
            plan: {
              planId: 'malformed-plan',
              name: 'Malformed plan',
              steps: []
            },
            text: {
              content: 'Visible answer'
            }
          }
        ]
      });

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value'
      });

      expect(requireAIItem(result.histories[0]).value[0].plan).toBeUndefined();
      expect(result.histories[0].value[0].text?.content).toBe('Visible answer');
    });

    it('ignores malformed legacy Ask metadata and keeps readable text without converting ids', async () => {
      await insertChatItemDocs([
        {
          teamId: testUser.teamId,
          tmbId: testUser.tmbId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId,
          dataId: getNanoid(),
          obj: ChatRoleEnum.AI,
          value: [
            {
              agentAsk: {
                id: 'call_ask',
                functionName: 'ask_agent',
                params: '{}',
                planId: 'legacy-plan'
              }
            }
          ]
        },
        {
          teamId: testUser.teamId,
          tmbId: testUser.tmbId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId,
          dataId: getNanoid(),
          obj: ChatRoleEnum.Human,
          value: [
            {
              planId: 'legacy-plan',
              text: { content: 'A' }
            }
          ]
        }
      ]);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value'
      });
      if (result.histories[0].obj !== ChatRoleEnum.AI) throw new Error('Expected AI history');
      const aiValue = result.histories[0].value;
      const humanValue = result.histories[1].value[0];

      expect(aiValue[0].agentAsk).toBeUndefined();
      expect(humanValue.text?.content).toBe('A');
      expect(humanValue).not.toHaveProperty('askId');
      expect(() => AIChatItemSchema.parse(result.histories[0])).not.toThrow();
      expect(() => UserChatItemSchema.parse(result.histories[1])).not.toThrow();
    });

    it('projects legacy nested interactive records into flat ClientInteractiveCard on DB reads', async () => {
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: 'legacy-nested-ai',
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'childrenInteractive',
              entryNodeIds: ['app_1'],
              nodeOutputs: [{ nodeId: 'secret', key: 'token', value: 'TOP_SECRET' }],
              params: {
                childrenResponse: {
                  type: 'userSelect',
                  entryNodeIds: ['select_1'],
                  params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
                }
              }
            }
          }
        ]
      });

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value'
      });

      const aiItem = requireAIItem(result.histories[0]);
      const card = aiItem.value[0].interactive;
      expect(card).toMatchObject({
        type: 'userSelect',
        status: 'expired'
      });
      expect(JSON.stringify(card)).not.toContain('TOP_SECRET');
      expect(JSON.stringify(card)).not.toContain('entryNodeIds');
      expect(() => AIChatItemSchema.parse(aiItem)).not.toThrow();
    });

    it('should handle pagination offset correctly', async () => {
      await createChatItems(20);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 5,
        limit: 5,
        field: 'obj value'
      });

      expect(result.histories).toHaveLength(5);
      expect(result.total).toBe(20);
      // The function gets items in reverse order then reverses them back
      // So offset 5 should skip the first 5 newest items and get items 6-10 (from newest)
      // After reversing, these would be items 11-15 from oldest (Message 11-15)
      expect(result.histories[0].value[0].text?.content).toContain('Message 11');
    });

    it('should return remaining items when limit exceeds available items', async () => {
      await createChatItems(5);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value'
      });

      expect(result.histories).toHaveLength(5);
      expect(result.total).toBe(5);
    });

    it('should only return specified fields', async () => {
      await createChatItems(5);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 5,
        field: 'obj'
      });

      expect(result.histories).toHaveLength(5);
      // Should have dataId (always included) and obj
      expect(result.histories[0].dataId).toBeDefined();
      expect(result.histories[0].obj).toBeDefined();
      // Should not have other optional fields
      expect(result.histories[0].value).toBeUndefined();
      expect(Object.hasOwn(result.histories[0], 'value')).toBe(false);
    });
  });

  describe('Field Selection', () => {
    it('should always include dataId field even if not specified', async () => {
      await createChatItems(3);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 3,
        field: 'obj value'
      });

      expect(result.histories).toHaveLength(3);
      result.histories.forEach((item) => {
        expect(item.dataId).toBeDefined();
        expect(typeof item.dataId).toBe('string');
      });
    });

    it('should include custom fields when specified', async () => {
      // Create AI items to support customFeedbacks
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: getNanoid(),
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: 'AI response' } }],
        customFeedbacks: ['good', 'helpful']
      });

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 3,
        field: 'obj value customFeedbacks'
      });

      const aiHistory = result.histories.find((h) => h.obj === ChatRoleEnum.AI);
      expect(aiHistory).toBeDefined();
      // Type assertion to access customFeedbacks on AI item
      if (aiHistory && aiHistory.obj === ChatRoleEnum.AI) {
        expect(aiHistory.customFeedbacks).toEqual(['good', 'helpful']);
      }
    });

    it('preserves projected feedback fields on Human rows without dropping sparse keys', async () => {
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: 'human-fb-row',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Human question' } }],
        userGoodFeedback: 'human-good'
      });

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 5,
        field: 'obj value userGoodFeedback'
      });

      const humanHistory = result.histories.find((h) => h.dataId === 'human-fb-row');
      expect(humanHistory).toMatchObject({
        obj: ChatRoleEnum.Human,
        userGoodFeedback: 'human-good'
      });
    });

    it('normalizes legacy non-record value entries in getChatItems without throwing', async () => {
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: 'ai-legacy-value-entry',
        obj: ChatRoleEnum.AI,
        value: ['corrupted-entry', [1, 2], null, { text: { content: 'valid reply' } }]
      });

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 5,
        field: 'obj value'
      });

      const aiHistory = result.histories.find((h) => h.dataId === 'ai-legacy-value-entry');
      expect(aiHistory).toMatchObject({
        obj: ChatRoleEnum.AI,
        value: [
          Object.assign<Record<string, unknown>, unknown>({}, 'corrupted-entry'),
          Object.assign<Record<string, unknown>, unknown>({}, [1, 2]),
          {},
          { text: { content: 'valid reply' } }
        ]
      });
    });

    it('preserves persisted null userGoodFeedback/userBadFeedback, responseData: null, and legacy tool/file fields while degrading malformed inner value shapes without throwing', async () => {
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: 'ai-null-feedback-row',
        obj: ChatRoleEnum.AI,
        value: [
          { text: { content: 'cleared feedback' } },
          { tool: { id: 'legacy-single-tool', hideDetails: true } }
        ],
        responseData: null,
        userGoodFeedback: null,
        userBadFeedback: null
      });

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 5,
        field: 'obj value responseData userGoodFeedback userBadFeedback'
      });

      const aiHistory = result.histories.find((h) => h.dataId === 'ai-null-feedback-row');
      expect(aiHistory?.obj).toBe(ChatRoleEnum.AI);
      if (aiHistory?.obj === ChatRoleEnum.AI) {
        const good: string | null | undefined = aiHistory.userGoodFeedback;
        const bad: string | null | undefined = aiHistory.userBadFeedback;
        expect(good).toBeNull();
        expect(bad).toBeNull();
        expect(aiHistory.responseData).toBeNull();
        expect(aiHistory.value[1]).toEqual({
          tool: { id: 'legacy-single-tool', hideDetails: true }
        });
      }

      const legacyAndDirtyChatId = getNanoid();
      await Promise.all([
        insertChatItemDoc({
          teamId: testUser.teamId,
          tmbId: testUser.tmbId,
          userId: testUser.userId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId: legacyAndDirtyChatId,
          dataId: 'human-file-without-url',
          obj: ChatRoleEnum.Human,
          value: [
            {
              type: 'file',
              file: { type: 'file', key: 'chat/files/doc.pdf', name: 'doc.pdf' }
            }
          ]
        }),
        insertChatItemDoc({
          teamId: testUser.teamId,
          tmbId: testUser.tmbId,
          userId: testUser.userId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId: legacyAndDirtyChatId,
          dataId: 'human-future-file-type',
          obj: ChatRoleEnum.Human,
          value: [
            {
              type: 'file',
              file: {
                type: 'future_file',
                name: 'cross-version.bin',
                url: 'https://example.com/cross-version.bin'
              }
            }
          ]
        }),
        insertChatItemDoc({
          teamId: testUser.teamId,
          tmbId: testUser.tmbId,
          userId: testUser.userId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId: legacyAndDirtyChatId,
          dataId: 'ai-invalid-inner-value',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 12 } }, { text: { content: 'Kept valid text' } }]
        })
      ]);

      const mixedResult = await getChatItems({
        ...chatSource(),
        chatId: legacyAndDirtyChatId,
        offset: 0,
        limit: 10,
        field: 'obj value'
      });

      const humanRow = mixedResult.histories.find((h) => h.dataId === 'human-file-without-url');
      expect(humanRow?.value[0]).toEqual({
        type: 'file',
        file: { type: 'file', key: 'chat/files/doc.pdf', name: 'doc.pdf' }
      });

      const unknownFileRow = mixedResult.histories.find(
        (h) => h.dataId === 'human-future-file-type'
      );
      expect(unknownFileRow?.value[0]).toEqual({
        type: 'file',
        file: {
          type: ChatFileTypeEnum.unknown,
          name: 'cross-version.bin',
          url: 'https://example.com/cross-version.bin'
        }
      });

      const dirtyAiRow = mixedResult.histories.find((h) => h.dataId === 'ai-invalid-inner-value');
      expect(dirtyAiRow?.obj).toBe(ChatRoleEnum.AI);
      expect(dirtyAiRow?.value[0]).not.toHaveProperty('text');
      expect(dirtyAiRow?.value[1]).toEqual({ text: { content: 'Kept valid text' } });
    });
  });

  describe('Edge Cases', () => {
    it('should handle single item correctly', async () => {
      await createChatItems(1);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value'
      });

      expect(result.histories).toHaveLength(1);
      expect(result.total).toBe(1);
    });

    it('should handle offset beyond total items', async () => {
      await createChatItems(5);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 10,
        limit: 5,
        field: 'obj value'
      });

      expect(result.histories).toHaveLength(0);
      expect(result.total).toBe(5);
    });

    it('should handle zero limit gracefully', async () => {
      await createChatItems(5);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 0,
        field: 'obj value'
      });

      // MongoDB's limit(0) returns all documents, so we should get all 5
      expect(result.histories).toHaveLength(5);
      expect(result.total).toBe(5);
    });

    it('should filter by appId and chatId correctly', async () => {
      const otherChatId = getNanoid();

      // Create items in target chat
      await createChatItems(5);

      // Create items in another chat
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: otherChatId,
        dataId: getNanoid(),
        obj: ChatRoleEnum.Human,
        value: [{ type: 'text', text: { content: 'Other chat' } }]
      });

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value'
      });

      // Should only return items from target chat
      expect(result.histories).toHaveLength(5);
      expect(result.total).toBe(5);
    });
  });

  describe('Order Verification', () => {
    it('should return items in chronological order (oldest first)', async () => {
      const items = await createChatItems(10);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value'
      });

      // Verify order by comparing dataId with original items
      expect(result.histories).toHaveLength(10);
      result.histories.forEach((history, index) => {
        expect(history.dataId).toBe(items[index].dataId);
      });
    });
  });

  describe('initialId Mode - Get items around target', () => {
    it('should return items around the target item when initialId is provided', async () => {
      const items = await createChatItems(10);
      const targetItem = items[4]; // Middle item

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        initialId: targetItem.dataId,
        limit: 5,
        field: 'obj value'
      });

      // With limit 5: halfLimit=2, ceilLimit=3
      // Returns 2 items before + target + 3 items after = 6 items
      expect(result.histories).toHaveLength(6);
      expect(result.histories[2].dataId).toBe(targetItem.dataId);
      expect(result.total).toBe(10);
    });

    it('should handle initialId at the beginning of chat history', async () => {
      const items = await createChatItems(10);
      const firstItem = items[0];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        initialId: firstItem.dataId,
        limit: 5,
        field: 'obj value'
      });

      // Should get first item and 4 items after it
      expect(result.histories[0].dataId).toBe(firstItem.dataId);
      expect(result.hasMorePrev).toBe(false);
      expect(result.hasMoreNext).toBe(true);
    });

    it('should handle initialId at the end of chat history', async () => {
      const items = await createChatItems(10);
      const lastItem = items[9];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        initialId: lastItem.dataId,
        limit: 5,
        field: 'obj value'
      });

      // Should get last item and items before it
      expect(result.histories[result.histories.length - 1].dataId).toBe(lastItem.dataId);
      expect(result.hasMorePrev).toBe(true);
      expect(result.hasMoreNext).toBe(false);
    });

    it('should set hasMorePrev and hasMoreNext correctly with initialId', async () => {
      const items = await createChatItems(20);
      const middleItem = items[10];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        initialId: middleItem.dataId,
        limit: 5,
        field: 'obj value'
      });

      expect(result.hasMorePrev).toBe(true);
      expect(result.hasMoreNext).toBe(true);
      expect(result.total).toBe(20);
    });

    it('should throw error when initialId does not exist', async () => {
      await createChatItems(5);

      await expect(
        getChatItems({
          ...chatSource(),
          chatId,
          initialId: 'non-existent-id',
          limit: 5,
          field: 'obj value'
        })
      ).rejects.toThrow('Target item not found');
    });

    it('should handle small limit with initialId', async () => {
      const items = await createChatItems(10);
      const middleItem = items[5];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        initialId: middleItem.dataId,
        limit: 3,
        field: 'obj value'
      });

      // With limit 3: halfLimit=1, ceilLimit=2
      // Returns 1 item before + target + 2 items after = 4 items
      expect(result.histories).toHaveLength(4);
      expect(result.histories[1].dataId).toBe(middleItem.dataId);
    });

    it('should handle odd limit with initialId', async () => {
      const items = await createChatItems(15);
      const middleItem = items[7];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        initialId: middleItem.dataId,
        limit: 7,
        field: 'obj value'
      });

      // With limit 7: halfLimit=3, ceilLimit=4
      // Returns 3 items before + target + 4 items after = 8 items
      expect(result.histories).toHaveLength(8);
      expect(result.histories[3].dataId).toBe(middleItem.dataId);
    });

    it('should handle even limit with initialId', async () => {
      const items = await createChatItems(15);
      const middleItem = items[7];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        initialId: middleItem.dataId,
        limit: 6,
        field: 'obj value'
      });

      // With limit 6: halfLimit=3, ceilLimit=3
      // Returns 3 items before + target + 3 items after = 7 items
      expect(result.histories).toHaveLength(7);
      expect(result.histories[3].dataId).toBe(middleItem.dataId);
    });

    it('should return latest items when no initialId provided', async () => {
      const items = await createChatItems(20);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        limit: 5,
        field: 'obj value'
      });

      // Should return the 5 latest items (items 16-20)
      expect(result.histories).toHaveLength(5);
      expect(result.histories[0].dataId).toBe(items[15].dataId);
      expect(result.hasMorePrev).toBe(true);
      expect(result.hasMoreNext).toBe(false);
    });
  });

  describe('prevId Mode - Get items before target', () => {
    it('should return items before the target item when prevId is provided', async () => {
      const items = await createChatItems(10);
      const targetItem = items[5];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        prevId: targetItem.dataId,
        limit: 3,
        field: 'obj value'
      });

      // Should return 3 items before the target (items 2, 3, 4)
      expect(result.histories).toHaveLength(3);
      expect(result.histories[0].dataId).toBe(items[2].dataId);
      expect(result.histories[2].dataId).toBe(items[4].dataId);
      expect(result.hasMoreNext).toBe(true); // Target item and items after exist
      expect(result.total).toBe(10);
    });

    it('should set hasMorePrev correctly with prevId', async () => {
      const items = await createChatItems(20);
      const targetItem = items[15];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        prevId: targetItem.dataId,
        limit: 5,
        field: 'obj value'
      });

      // Should return 5 items before item 15 (items 10-14)
      expect(result.histories).toHaveLength(5);
      expect(result.hasMorePrev).toBe(true); // Items 0-9 still exist
      expect(result.hasMoreNext).toBe(true); // Target and items after exist
    });

    it('should handle prevId at the beginning of chat history', async () => {
      const items = await createChatItems(10);
      const earlyItem = items[2];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        prevId: earlyItem.dataId,
        limit: 5,
        field: 'obj value'
      });

      // Should only return 2 items (items 0 and 1)
      expect(result.histories).toHaveLength(2);
      expect(result.histories[0].dataId).toBe(items[0].dataId);
      expect(result.hasMorePrev).toBe(false);
      expect(result.hasMoreNext).toBe(true);
    });

    it('should throw error when prevId does not exist', async () => {
      await createChatItems(5);

      await expect(
        getChatItems({
          ...chatSource(),
          chatId,
          prevId: 'non-existent-id',
          limit: 5,
          field: 'obj value'
        })
      ).rejects.toThrow('Prev item not found');
    });

    it('should return empty array when prevId is the first item', async () => {
      const items = await createChatItems(10);
      const firstItem = items[0];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        prevId: firstItem.dataId,
        limit: 5,
        field: 'obj value'
      });

      // No items before the first item
      expect(result.histories).toHaveLength(0);
      expect(result.hasMorePrev).toBe(false);
      expect(result.hasMoreNext).toBe(true);
    });

    it('should maintain chronological order with prevId', async () => {
      const items = await createChatItems(10);
      const targetItem = items[7];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        prevId: targetItem.dataId,
        limit: 4,
        field: 'obj value'
      });

      // Should return items 3, 4, 5, 6 in order
      expect(result.histories).toHaveLength(4);
      for (let i = 0; i < result.histories.length; i++) {
        expect(result.histories[i].dataId).toBe(items[3 + i].dataId);
      }
    });
  });

  describe('nextId Mode - Get items after target', () => {
    it('should return items after the target item when nextId is provided', async () => {
      const items = await createChatItems(10);
      const targetItem = items[4];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        nextId: targetItem.dataId,
        limit: 3,
        field: 'obj value'
      });

      // Should return 3 items after the target (items 5, 6, 7)
      expect(result.histories).toHaveLength(3);
      expect(result.histories[0].dataId).toBe(items[5].dataId);
      expect(result.histories[2].dataId).toBe(items[7].dataId);
      expect(result.hasMorePrev).toBe(true); // Target item and items before exist
      expect(result.total).toBe(10);
    });

    it('should set hasMoreNext correctly with nextId', async () => {
      const items = await createChatItems(20);
      const targetItem = items[5];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        nextId: targetItem.dataId,
        limit: 5,
        field: 'obj value'
      });

      // Should return 5 items after item 5 (items 6-10)
      expect(result.histories).toHaveLength(5);
      expect(result.hasMorePrev).toBe(true); // Target and items before exist
      expect(result.hasMoreNext).toBe(true); // Items 11-19 still exist
    });

    it('should handle nextId at the end of chat history', async () => {
      const items = await createChatItems(10);
      const lateItem = items[7];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        nextId: lateItem.dataId,
        limit: 5,
        field: 'obj value'
      });

      // Should only return 2 items (items 8 and 9)
      expect(result.histories).toHaveLength(2);
      expect(result.histories[0].dataId).toBe(items[8].dataId);
      expect(result.hasMorePrev).toBe(true);
      expect(result.hasMoreNext).toBe(false);
    });

    it('should throw error when nextId does not exist', async () => {
      await createChatItems(5);

      await expect(
        getChatItems({
          ...chatSource(),
          chatId,
          nextId: 'non-existent-id',
          limit: 5,
          field: 'obj value'
        })
      ).rejects.toThrow('Next item not found');
    });

    it('should return empty array when nextId is the last item', async () => {
      const items = await createChatItems(10);
      const lastItem = items[9];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        nextId: lastItem.dataId,
        limit: 5,
        field: 'obj value'
      });

      // No items after the last item
      expect(result.histories).toHaveLength(0);
      expect(result.hasMorePrev).toBe(true);
      expect(result.hasMoreNext).toBe(false);
    });

    it('should maintain chronological order with nextId', async () => {
      const items = await createChatItems(10);
      const targetItem = items[2];

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        nextId: targetItem.dataId,
        limit: 4,
        field: 'obj value'
      });

      // Should return items 3, 4, 5, 6 in order
      expect(result.histories).toHaveLength(4);
      for (let i = 0; i < result.histories.length; i++) {
        expect(result.histories[i].dataId).toBe(items[3 + i].dataId);
      }
    });
  });

  describe('Pagination Mode Priorities', () => {
    it('should use offset mode when offset is provided with other params', async () => {
      const items = await createChatItems(10);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        initialId: items[5].dataId,
        limit: 5,
        field: 'obj value'
      });

      // Offset mode should take precedence - returns latest items
      expect(result.histories).toHaveLength(5);
      expect(result.hasMoreNext).toBe(false); // Offset mode starts from newest
    });

    it('should use prevId mode when both prevId and nextId are provided', async () => {
      const items = await createChatItems(10);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        prevId: items[5].dataId,
        nextId: items[7].dataId,
        limit: 3,
        field: 'obj value'
      });

      // prevId mode should take precedence (checked before nextId in code)
      expect(result.hasMoreNext).toBe(true);
      // Should return items before items[5]
      expect(result.histories.every((h) => h.dataId !== items[5].dataId)).toBe(true);
    });
  });

  describe('Node Response Detail', () => {
    it('composes v2 flat chat item responses into childrenResponses', async () => {
      const aiItem = await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: 'ai-data-id',
        obj: ChatRoleEnum.AI,
        value: []
      });

      await insertChatItemResponseDocs([
        {
          teamId: testUser.teamId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId,
          chatItemDataId: aiItem.dataId,
          data: {
            id: 'root-response',
            nodeId: 'root-node',
            moduleName: 'Agent',
            moduleType: FlowNodeTypeEnum.agent,
            childTotalPoints: 2,
            childResponseCount: 1
          }
        },
        {
          teamId: testUser.teamId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId,
          chatItemDataId: aiItem.dataId,
          data: {
            id: 'child-response',
            parentId: 'root-response',
            nodeId: 'child-node',
            moduleName: 'Dataset',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            totalPoints: 2
          }
        }
      ]);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value',
        nodeResponseMode: 'full'
      });

      expect(result.histories).toHaveLength(1);
      expect(requireAIItem(result.histories[0]).responseData?.[0]).toMatchObject({
        id: 'root-response',
        childResponseCount: 1
      });
      expect(
        Reflect.get(requireAIItem(result.histories[0]).responseData?.[0] ?? {}, 'childTotalPoints')
      ).toBeUndefined();
      expect(
        requireAIItem(result.histories[0]).responseData?.[0].childrenResponses?.[0]
      ).toMatchObject({
        id: 'child-response',
        parentId: 'root-response',
        moduleType: FlowNodeTypeEnum.datasetSearchNode
      });
    });

    it('reads persisted rows even when chat item still has legacy inline responseData', async () => {
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: 'fallback-ai-data-id',
        obj: ChatRoleEnum.AI,
        value: [],
        responseData: [
          {
            id: 'fallback-root',
            nodeId: 'fallback-root',
            moduleName: 'Fallback',
            moduleType: FlowNodeTypeEnum.chatNode
          }
        ]
      });

      await insertChatItemResponseDocs([
        {
          teamId: testUser.teamId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId,
          chatItemDataId: 'fallback-ai-data-id',
          data: {
            id: 'persisted-root',
            nodeId: 'persisted-root',
            moduleName: 'Persisted',
            moduleType: FlowNodeTypeEnum.agent
          }
        }
      ]);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value',
        nodeResponseMode: 'full'
      });

      expect(requireAIItem(result.histories[0]).responseData?.map((item) => item.id)).toEqual([
        'persisted-root'
      ]);
    });

    it('does not use empty legacy chat item responseData as a fallback', async () => {
      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: 'empty-inline-ai-data-id',
        obj: ChatRoleEnum.AI,
        value: [],
        responseData: []
      });

      await insertChatItemResponseDocs([
        {
          teamId: testUser.teamId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId,
          chatItemDataId: 'empty-inline-ai-data-id',
          data: {
            id: 'persisted-root',
            nodeId: 'persisted-root',
            moduleName: 'Persisted',
            moduleType: FlowNodeTypeEnum.agent
          }
        }
      ]);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value',
        nodeResponseMode: 'full'
      });

      expect(requireAIItem(result.histories[0]).responseData?.map((item) => item.id)).toEqual([
        'persisted-root'
      ]);
    });

    it('loads lightweight preview response rows without composing responseData tree', async () => {
      const citedQuoteId = '0123456789abcdef01234567';
      const uncitedQuoteId = 'fedcba9876543210fedcba98';
      const aiDataId = 'preview-ai-data-id';

      await insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId,
        dataId: aiDataId,
        obj: ChatRoleEnum.AI,
        value: [
          {
            type: 'text',
            text: {
              content: `Answer with cite [${citedQuoteId}](CITE)`
            }
          }
        ],
        responseData: [
          {
            id: 'legacy-root',
            moduleName: 'Legacy',
            moduleType: FlowNodeTypeEnum.chatNode,
            errorText: 'legacy error'
          }
        ]
      });

      await insertChatItemResponseDocs([
        {
          teamId: testUser.teamId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId,
          chatItemDataId: aiDataId,
          data: {
            id: 'dataset-response',
            moduleName: 'Dataset',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            quoteList: [
              {
                id: citedQuoteId,
                datasetId: 'dataset-1',
                collectionId: 'collection-1',
                sourceId: 'source-1',
                sourceName: 'source.md',
                chunkIndex: 0,
                score: 0.9
              },
              {
                id: uncitedQuoteId,
                datasetId: 'dataset-1',
                collectionId: 'collection-1',
                sourceId: 'source-2',
                sourceName: 'unused.md',
                chunkIndex: 1,
                score: 0.5
              }
            ]
          }
        },
        {
          teamId: testUser.teamId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId,
          chatItemDataId: aiDataId,
          data: {
            id: 'tool-response',
            moduleName: 'Tool',
            moduleType: FlowNodeTypeEnum.tool,
            isToolCall: false,
            toolRes: {
              citeLinks: [
                {
                  name: 'Tool Ref',
                  url: 'https://example.com/ref'
                },
                {
                  name: 'Tool Ref',
                  url: 'https://example.com/ref'
                }
              ]
            },
            errorText: 'tool failed'
          }
        },
        {
          teamId: testUser.teamId,
          sourceType: ChatSourceTypeEnum.app,
          appId,
          chatId,
          chatItemDataId: aiDataId,
          data: {
            id: 'large-response',
            moduleName: 'LLM',
            moduleType: FlowNodeTypeEnum.chatNode,
            historyPreview: 'large preview should not be projected',
            toolRes: {
              result: 'large result should not be projected'
            }
          }
        }
      ]);

      const result = await getChatItems({
        ...chatSource(),
        chatId,
        offset: 0,
        limit: 10,
        field: 'obj value responseData',
        nodeResponseMode: 'preview'
      });

      const item = result.histories[0];
      if (item.obj !== ChatRoleEnum.AI) throw new Error('Expected an AI chat item');
      expect(item.responseData?.map((response) => response.id)).toEqual([
        'dataset-response',
        'tool-response',
        'large-response'
      ]);
      expect(item.responseData?.[0].quoteList?.map((quote) => quote.id)).toEqual([
        citedQuoteId,
        uncitedQuoteId
      ]);
      expect(item.responseData?.[0].quoteList?.map((quote) => quote.score)).toEqual([0.9, 0.5]);
      expect(item.responseData?.[1].toolRes).toEqual({
        citeLinks: [
          {
            name: 'Tool Ref',
            url: 'https://example.com/ref'
          },
          {
            name: 'Tool Ref',
            url: 'https://example.com/ref'
          }
        ]
      });
      expect(item.responseData?.[1].errorText).toBe('tool failed');
      expect(item.responseData?.[1].isToolCall).toBe(false);
      expect(item.responseData?.[2].historyPreview).toBeUndefined();
      expect(item.responseData?.[2].toolRes?.result).toBeUndefined();
    });
  });

  it('keeps prevId and nextId cursor pagination advancing when unknown-role rows sit inside the page or on the limit+1 probe slot', async () => {
    // 构造 7 条递增 _id 文档：[H1, A1, H2, A2, slot4, H3, A3]
    // 场景 A：把 slot4 改成未知角色 -> 向前翻页（prevId=H3, limit=2）脏行在页内；向后翻页（nextId=A1, limit=2）脏行恰好落在 limit+1 探针位！
    const itemsA = await createChatItems(7);
    const [h1, a1, h2, a2, badA, h3, a3] = itemsA;
    // 调整后两条角色为完整轮次 [H3, A3]
    await updateOneChatItemDoc({ _id: h3._id }, { $set: { obj: ChatRoleEnum.Human } });
    await updateOneChatItemDoc({ _id: a3._id }, { $set: { obj: ChatRoleEnum.AI } });
    await updateOneChatItemDoc({ _id: badA._id }, { $set: { obj: 'FutureUnknownRole' } });

    const prevPageInsideBad = await getChatItems({
      ...chatSource(),
      chatId,
      field: 'obj value',
      prevId: h3.dataId,
      limit: 2
    });
    expect(prevPageInsideBad.histories.map((item) => item.dataId)).toEqual([h2.dataId, a2.dataId]);
    expect(prevPageInsideBad.hasMorePrev).toBe(true);

    const prevPageFurther = await getChatItems({
      ...chatSource(),
      chatId,
      field: 'obj value',
      prevId: prevPageInsideBad.histories[0].dataId,
      limit: 2
    });
    expect(prevPageFurther.histories.map((item) => item.dataId)).toEqual([h1.dataId, a1.dataId]);
    expect(prevPageFurther.hasMorePrev).toBe(false);

    const nextPageProbeBad = await getChatItems({
      ...chatSource(),
      chatId,
      field: 'obj value',
      nextId: a1.dataId,
      limit: 2
    });
    expect(nextPageProbeBad.histories.map((item) => item.dataId)).toEqual([h2.dataId, a2.dataId]);
    expect(nextPageProbeBad.hasMoreNext).toBe(true);

    const nextPageFurther = await getChatItems({
      ...chatSource(),
      chatId,
      field: 'obj value',
      nextId: nextPageProbeBad.histories[nextPageProbeBad.histories.length - 1].dataId,
      limit: 2
    });
    expect(nextPageFurther.histories.map((item) => item.dataId)).toEqual([h3.dataId, a3.dataId]);
    expect(nextPageFurther.hasMoreNext).toBe(false);

    // 场景 B（对称位置）：新会话 [H1, A1, badB, H2, A2, H3, A3] -> prevId=H3 时 badB 恰好在 limit+1 探针位；nextId=A1 时 badB 在页内！
    chatId = getNanoid();
    const itemsB = await createChatItems(7);
    const [bh1, ba1, badB, bh2, ba2, bh3, ba3] = itemsB;
    await updateOneChatItemDoc({ _id: badB._id }, { $set: { obj: 'FutureUnknownRole' } });
    await updateOneChatItemDoc({ _id: bh2._id }, { $set: { obj: ChatRoleEnum.Human } });
    await updateOneChatItemDoc({ _id: ba2._id }, { $set: { obj: ChatRoleEnum.AI } });
    await updateOneChatItemDoc({ _id: bh3._id }, { $set: { obj: ChatRoleEnum.Human } });
    await updateOneChatItemDoc({ _id: ba3._id }, { $set: { obj: ChatRoleEnum.AI } });

    const prevPageProbeBad = await getChatItems({
      ...chatSource(),
      chatId,
      field: 'obj value',
      prevId: bh3.dataId,
      limit: 2
    });
    expect(prevPageProbeBad.histories.map((item) => item.dataId)).toEqual([bh2.dataId, ba2.dataId]);
    expect(prevPageProbeBad.hasMorePrev).toBe(true);

    const prevPageAfterProbeBad = await getChatItems({
      ...chatSource(),
      chatId,
      field: 'obj value',
      prevId: prevPageProbeBad.histories[0].dataId,
      limit: 2
    });
    expect(prevPageAfterProbeBad.histories.map((item) => item.dataId)).toEqual([
      bh1.dataId,
      ba1.dataId
    ]);
    expect(prevPageAfterProbeBad.hasMorePrev).toBe(false);

    const nextPageInsideBad = await getChatItems({
      ...chatSource(),
      chatId,
      field: 'obj value',
      nextId: ba1.dataId,
      limit: 2
    });
    expect(nextPageInsideBad.histories.map((item) => item.dataId)).toEqual([
      bh2.dataId,
      ba2.dataId
    ]);
    expect(nextPageInsideBad.hasMoreNext).toBe(true);

    const nextPageAfterInsideBad = await getChatItems({
      ...chatSource(),
      chatId,
      field: 'obj value',
      nextId: nextPageInsideBad.histories[nextPageInsideBad.histories.length - 1].dataId,
      limit: 2
    });
    expect(nextPageAfterInsideBad.histories.map((item) => item.dataId)).toEqual([
      bh3.dataId,
      ba3.dataId
    ]);
    expect(nextPageAfterInsideBad.hasMoreNext).toBe(false);
  });
});

describe('updateChatFeedbackCount', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatId: string;

  const chatSource = () => ({
    sourceType: ChatSourceTypeEnum.app,
    sourceId: appId
  });

  beforeEach(async () => {
    testUser = await getUser('test-user-feedback-count');

    // Create test app
    const app = await MongoApp.create({
      name: 'Test App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    appId = String(app._id);
    chatId = getNanoid();

    // Create chat record
    await insertChatDoc({
      chatId,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      source: ChatSourceEnum.online
    });
  });

  // Helper function to create chat item with feedback
  const createChatItemWithFeedback = async (
    feedback: {
      userGoodFeedback?: string;
      userBadFeedback?: string;
      isFeedbackRead?: boolean;
    },
    obj: ChatRoleEnum = ChatRoleEnum.AI
  ) => {
    return await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId: getNanoid(),
      obj,
      value: [{ type: 'text', text: { content: 'Test message' } }],
      ...feedback
    });
  };

  it('should not set feedback flags when no feedback exists', async () => {
    // Create AI items without feedback
    await createChatItemWithFeedback({}, ChatRoleEnum.AI);
    await createChatItemWithFeedback({}, ChatRoleEnum.AI);

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBeUndefined();
    expect(chat?.hasBadFeedback).toBeUndefined();
    expect(chat?.hasUnreadGoodFeedback).toBeUndefined();
    expect(chat?.hasUnreadBadFeedback).toBeUndefined();
  });

  it('should set hasGoodFeedback to true when good feedback exists', async () => {
    await createChatItemWithFeedback({
      userGoodFeedback: 'Great response!'
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBe(true);
    expect(chat?.hasBadFeedback).toBeUndefined();
  });

  it('should set hasBadFeedback to true when bad feedback exists', async () => {
    await createChatItemWithFeedback({
      userBadFeedback: 'Incorrect answer'
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBeUndefined();
    expect(chat?.hasBadFeedback).toBe(true);
  });

  it('should set both feedback flags when both types exist', async () => {
    await createChatItemWithFeedback({
      userGoodFeedback: 'Great response!'
    });
    await createChatItemWithFeedback({
      userBadFeedback: 'Incorrect answer'
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBe(true);
    expect(chat?.hasBadFeedback).toBe(true);
  });

  it('should set hasUnreadGoodFeedback when good feedback is unread', async () => {
    await createChatItemWithFeedback({
      userGoodFeedback: 'Great response!',
      isFeedbackRead: false
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBe(true);
    expect(chat?.hasUnreadGoodFeedback).toBe(true);
  });

  it('should not set hasUnreadGoodFeedback when good feedback is read', async () => {
    await createChatItemWithFeedback({
      userGoodFeedback: 'Great response!',
      isFeedbackRead: true
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBe(true);
    expect(chat?.hasUnreadGoodFeedback).toBeUndefined();
  });

  it('should set hasUnreadBadFeedback when bad feedback is unread', async () => {
    await createChatItemWithFeedback({
      userBadFeedback: 'Incorrect answer',
      isFeedbackRead: false
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasBadFeedback).toBe(true);
    expect(chat?.hasUnreadBadFeedback).toBe(true);
  });

  it('should not set hasUnreadBadFeedback when bad feedback is read', async () => {
    await createChatItemWithFeedback({
      userBadFeedback: 'Incorrect answer',
      isFeedbackRead: true
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasBadFeedback).toBe(true);
    expect(chat?.hasUnreadBadFeedback).toBeUndefined();
  });

  it('should handle mixed read/unread feedback correctly', async () => {
    // Unread good feedback
    await createChatItemWithFeedback({
      userGoodFeedback: 'Great!',
      isFeedbackRead: false
    });
    // Read good feedback
    await createChatItemWithFeedback({
      userGoodFeedback: 'Nice!',
      isFeedbackRead: true
    });
    // Unread bad feedback
    await createChatItemWithFeedback({
      userBadFeedback: 'Wrong',
      isFeedbackRead: false
    });
    // Read bad feedback
    await createChatItemWithFeedback({
      userBadFeedback: 'Incorrect',
      isFeedbackRead: true
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBe(true);
    expect(chat?.hasBadFeedback).toBe(true);
    expect(chat?.hasUnreadGoodFeedback).toBe(true);
    expect(chat?.hasUnreadBadFeedback).toBe(true);
  });

  it('should only count AI messages, not Human messages', async () => {
    // Human message with feedback (should be ignored)
    await createChatItemWithFeedback(
      {
        userGoodFeedback: 'Great!'
      },
      ChatRoleEnum.Human
    );

    // AI message without feedback
    await createChatItemWithFeedback({}, ChatRoleEnum.AI);

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBeUndefined();
    expect(chat?.hasBadFeedback).toBeUndefined();
  });

  it('should handle multiple feedbacks of the same type', async () => {
    // Create 3 good feedbacks
    await createChatItemWithFeedback({
      userGoodFeedback: 'Great response 1!'
    });
    await createChatItemWithFeedback({
      userGoodFeedback: 'Great response 2!'
    });
    await createChatItemWithFeedback({
      userGoodFeedback: 'Great response 3!'
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBe(true);
    expect(chat?.hasBadFeedback).toBeUndefined();
  });

  it('should update flags correctly when feedback is removed', async () => {
    // Create item with good feedback
    const item = await createChatItemWithFeedback({
      userGoodFeedback: 'Great response!'
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    let chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBe(true);

    // Remove feedback
    await updateOneChatItemDoc({ _id: item._id }, { $unset: { userGoodFeedback: '' } });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBeUndefined();
  });

  it('should handle chat with no AI messages', async () => {
    // Create only human messages
    await createChatItemWithFeedback({}, ChatRoleEnum.Human);

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBeUndefined();
    expect(chat?.hasBadFeedback).toBeUndefined();
    expect(chat?.hasUnreadGoodFeedback).toBeUndefined();
    expect(chat?.hasUnreadBadFeedback).toBeUndefined();
  });

  it('should handle isFeedbackRead undefined as unread', async () => {
    // When isFeedbackRead is undefined, it should be treated as unread
    await createChatItemWithFeedback({
      userGoodFeedback: 'Great response!'
      // isFeedbackRead is undefined
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBe(true);
    expect(chat?.hasUnreadGoodFeedback).toBe(true);
  });

  it('should correctly aggregate large number of feedbacks', async () => {
    // Create 10 good feedbacks (5 unread, 5 read)
    for (let i = 0; i < 10; i++) {
      await createChatItemWithFeedback({
        userGoodFeedback: `Good ${i}`,
        isFeedbackRead: i >= 5
      });
    }

    // Create 8 bad feedbacks (3 unread, 5 read)
    for (let i = 0; i < 8; i++) {
      await createChatItemWithFeedback({
        userBadFeedback: `Bad ${i}`,
        isFeedbackRead: i >= 3
      });
    }

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBe(true);
    expect(chat?.hasBadFeedback).toBe(true);
    expect(chat?.hasUnreadGoodFeedback).toBe(true);
    expect(chat?.hasUnreadBadFeedback).toBe(true);
  });

  it('should work correctly within a transaction session', async () => {
    await createChatItemWithFeedback({
      userGoodFeedback: 'Great response!'
    });

    // Test that it works with session parameter (session will be undefined in this test)
    await updateChatFeedbackCount({ ...chatSource(), chatId, session: undefined });

    const chat = await findOneChatDoc({ appId, chatId });
    expect(chat?.hasGoodFeedback).toBe(true);
  });

  it('should handle edge case with empty feedback strings', async () => {
    // Create items with empty strings
    await createChatItemWithFeedback({
      userGoodFeedback: ''
    });

    await updateChatFeedbackCount({ ...chatSource(), chatId });

    const chat = await findOneChatDoc({ appId, chatId });
    // Empty string is still truthy in MongoDB's $ifNull check, so it counts as feedback
    expect(chat?.hasGoodFeedback).toBe(true);
  });
});
