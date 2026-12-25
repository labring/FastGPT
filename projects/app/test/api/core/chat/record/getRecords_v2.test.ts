import handler from '@/pages/api/core/chat/record/getRecords_v2';
import paginationHandler from '@/pages/api/core/chat/record/getPaginationRecords';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatFileTypeEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import type {
  GetRecordsV2BodyType,
  GetRecordsV2ResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { chatCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import { insertAppDoc } from '@test/utils/appFixture';
import { insertChatDoc } from '@test/utils/chatFixture';
import { insertChatItemDoc, updateOneChatItemDoc } from '@test/utils/chatItemFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { insertChatItemResponseDocs } from '@test/utils/chatItemResponseFixture';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it } from 'vitest';

describe('getRecords_v2 skill edit target', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let skillId: string;
  let chatId: string;

  const createSkillItem = async ({
    dataId = getNanoid(),
    sourceType = ChatSourceTypeEnum.skillEdit,
    sourceId = skillId,
    targetChatId = chatId,
    text = dataId,
    deleteTime
  }: {
    dataId?: string;
    sourceType?: ChatSourceTypeEnum;
    sourceId?: string;
    targetChatId?: string;
    text?: string;
    deleteTime?: Date | null;
  } = {}) =>
    insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType,
      appId: sourceId,
      chatId: targetChatId,
      dataId,
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: text } }],
      ...(deleteTime !== undefined ? { deleteTime } : {})
    });

  beforeEach(async () => {
    testUser = await getUser(`skill-records-v2-${getNanoid(6)}`);
    const skill = await insertAgentSkillDoc({
      name: 'Records Skill',
      source: AgentSkillSourceEnum.personal,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });
    skillId = String(skill._id);
    chatId = getNanoid();

    await insertChatDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.skillEdit,
      appId: skillId,
      chatId,
      source: ChatSourceEnum.test,
      title: 'Skill Records'
    });
  });

  it('should read skill edit records through skillId target only', async () => {
    const keepId = getNanoid();
    const deletedId = getNanoid();
    const otherChatId = getNanoid();
    const otherSkill = await insertAgentSkillDoc({
      name: 'Other Records Skill',
      source: AgentSkillSourceEnum.personal,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });

    await Promise.all([
      createSkillItem({ dataId: keepId, text: 'visible skill item' }),
      createSkillItem({ dataId: deletedId, deleteTime: new Date() }),
      createSkillItem({ targetChatId: otherChatId }),
      createSkillItem({ sourceId: String(otherSkill._id) }),
      insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId,
        dataId: getNanoid(),
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: 'legacy item' } }]
      })
    ]);
    await updateOneChatItemDoc(
      {
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId,
        'value.0.text.content': 'legacy item'
      },
      { $unset: { sourceType: '' } }
    );

    const res = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: {
        skillId,
        chatId,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.total).toBe(1);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0]).toMatchObject({
      id: keepId,
      dataId: keepId
    });
    expect(res.data.prevCursor).toBeNull();
    expect(res.data.nextCursor).toBeNull();
  });

  it('returns null cursors when no conversation is selected', async () => {
    const res = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: { skillId }
    });
    expect(res.code).toBe(200);
    expect(res.data).toEqual({
      list: [],
      total: 0,
      hasMorePrev: false,
      hasMoreNext: false,
      prevCursor: null,
      nextCursor: null
    });
  });

  it('returns readable history when a persisted Preview reply has no recognized action', async () => {
    const human = await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.skillEdit,
      appId: skillId,
      chatId,
      dataId: getNanoid(),
      obj: ChatRoleEnum.Human,
      value: [
        {
          text: { content: 'Continue with the previous plan' },
          select: {
            type: 'workflowBuilderPreview',
            questions: [{ question: 'Continue?', value: 'confirm' }]
          }
        }
      ]
    });
    await createSkillItem({ text: 'Existing answer' });

    const res = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: { skillId, chatId, pageSize: 10 }
    });

    expect(res.code).toBe(200);
    expect(res.data.total).toBe(2);
    const message = res.data.list.find((item) => item.dataId === human.dataId);
    expect(message?.value).toEqual([{ text: { content: 'Continue with the previous plan' } }]);
  });

  it('should support linked pagination for skill edit records', async () => {
    const items = [];
    for (let index = 0; index < 5; index++) {
      items.push(await createSkillItem({ text: `message ${index}` }));
    }

    const res = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: {
        skillId,
        chatId,
        pageSize: 3,
        initialId: items[items.length - 1].dataId
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.total).toBe(5);
    expect(res.data.list.length).toBeLessThanOrEqual(3);
    expect(res.data.hasMorePrev).toBe(true);
    expect(res.data.prevCursor).toBe(res.data.list[0].dataId);
    expect(res.data.nextCursor).toBeNull();
  });

  it('should read chatAgentHelper records through generic records api', async () => {
    const app = await insertAppDoc({
      name: 'ChatAgentHelper Records App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    const helperChatId = getNanoid();
    const [, humanItem, aiItem] = await Promise.all([
      insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        appId: String(app._id),
        chatId: helperChatId,
        source: ChatSourceEnum.test
      }),
      insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        appId: String(app._id),
        chatId: helperChatId,
        dataId: 'helper-round-1',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'build an app' } }]
      }),
      insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        appId: String(app._id),
        chatId: helperChatId,
        dataId: 'helper-round-1',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'agent draft' } }]
      })
    ]);

    const res = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: {
        appId: String(app._id),
        sourceType: ChatSourceTypeEnum.chatAgentHelper,
        chatId: helperChatId,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.total).toBe(2);
    expect(res.data.list.map((item) => item.id)).toEqual([humanItem.dataId, aiItem.dataId]);
    expect(res.data.list.map((item) => item.dataId)).toEqual(['helper-round-1', 'helper-round-1']);

    // 锚点角色由方向决定，pageSize=1 也需返回完整轮次。
    for (const direction of ['nextId', 'prevId', 'initialId'] as const) {
      const page = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
        auth: testUser,
        body: {
          appId: String(app._id),
          sourceType: ChatSourceTypeEnum.chatAgentHelper,
          chatId: helperChatId,
          pageSize: 1,
          [direction]: 'helper-round-1'
        }
      });
      expect(page.code).toBe(200);
      expect(page.data.list.map((item) => item.obj)).toEqual(
        direction === 'initialId' ? [ChatRoleEnum.Human, ChatRoleEnum.AI] : []
      );
      expect(page.data.prevCursor).toBeNull();
      expect(page.data.nextCursor).toBeNull();
    }
  });

  it('sanitizes public/nested errors and hides internal diagnostics for outLink share history', async () => {
    const app = await insertAppDoc({
      name: 'Share Error Records App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    const shareId = `share_${getNanoid(8)}`;
    const outLinkUid = `uid_${getNanoid(8)}`;
    const shareChatId = getNanoid();
    const outLink = await injectRepo(OutLinkRepoToken).create({
      data: {
        teamId: String(testUser.teamId),
        tmbId: String(testUser.tmbId),
        appId: String(app._id),
        shareId,
        type: PublishChannelEnum.share,
        name: 'Share Error Test',
        allowAnonymous: true
      }
    });

    const base = {
      teamId: testUser.teamId,
      sourceType: ChatSourceTypeEnum.app,
      appId: String(app._id),
      chatId: shareChatId
    };
    await Promise.all([
      insertChatDoc({
        ...base,
        tmbId: testUser.tmbId,
        source: ChatSourceEnum.share,
        shareId,
        outLinkUid,
        publishSource: { type: ChatSourceEnum.share, id: String(outLink._id) }
      }),
      insertChatItemDoc({
        ...base,
        tmbId: testUser.tmbId,
        dataId: 'nested',
        obj: ChatRoleEnum.AI,
        value: []
      }),
      insertChatItemResponseDocs([
        {
          ...base,
          chatItemDataId: 'nested',
          data: {
            id: 'run-app-err',
            nodeId: 'run-app-node',
            moduleName: '子应用',
            moduleType: FlowNodeTypeEnum.runApp,
            errorText: '500\n{"secret":"nested-leak"}'
          }
        }
      ]),
      insertChatItemDoc({
        ...base,
        tmbId: testUser.tmbId,
        dataId: 'internal',
        obj: ChatRoleEnum.AI,
        value: []
      }),
      insertChatItemResponseDocs([
        {
          ...base,
          chatItemDataId: 'internal',
          data: {
            id: 'http-err',
            nodeId: 'http-node',
            moduleName: 'HTTP 请求',
            moduleType: FlowNodeTypeEnum.httpRequest468,
            errorText: '500\n{"secret":"http-leak"}'
          }
        }
      ])
    ]);

    const outLinkAuthData = { shareId, outLinkUid };
    const [v2Res, pageRes] = await Promise.all([
      Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
        body: { chatId: shareChatId, outLinkAuthData, pageSize: 10 }
      }),
      Call<any, any, { list: any[] }>(paginationHandler, {
        body: { chatId: shareChatId, outLinkAuthData, offset: 0, pageSize: 10 }
      })
    ]);

    for (const res of [v2Res, pageRes]) {
      expect(res.code).toBe(200);
      expect(res.data.list.find((item: any) => item.dataId === 'nested')?.errorText).toEqual({
        moduleName: '子应用',
        errorText: 'common:core.chat.error.Chat error'
      });
      expect(
        res.data.list.find((item: any) => item.dataId === 'internal')?.errorText
      ).toBeUndefined();
      expect(JSON.stringify(res.data)).not.toContain('nested-leak');
      expect(JSON.stringify(res.data)).not.toContain('http-leak');
    }
  });

  it('normalizes legacy interactive inputForm valueType on read', async () => {
    const legacyApp = await insertAppDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      name: 'Legacy Workflow Tool',
      type: AppTypeEnum.workflowTool
    });
    const legacyChatId = `legacy-zod-${Date.now()}`;
    const base = {
      teamId: testUser.teamId,
      sourceType: ChatSourceTypeEnum.app,
      appId: String(legacyApp._id),
      chatId: legacyChatId
    };

    await insertChatDoc({
      ...base,
      tmbId: testUser.tmbId,
      source: ChatSourceEnum.online
    });

    await Promise.all([
      insertChatItemDoc({
        ...base,
        tmbId: testUser.tmbId,
        dataId: 'legacy-q',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: '[]' } }]
      }),
      insertChatItemDoc({
        ...base,
        tmbId: testUser.tmbId,
        dataId: 'legacy-a',
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              entryNodeIds: ['node-1'],
              memoryEdges: [],
              nodeOutputs: [],
              type: 'userInput',
              params: {
                description: 'top-level legacy form',
                inputForm: [
                  {
                    type: 'numberInput',
                    key: 'count',
                    label: 'Count',
                    min: '',
                    max: 0,
                    required: false
                  },
                  {
                    type: 'input',
                    key: 'remark',
                    label: 'Remark',
                    valueType: 'legacyUnknown',
                    required: false
                  }
                ]
              }
            }
          },
          {
            interactive: {
              entryNodeIds: ['node-2'],
              memoryEdges: [],
              nodeOutputs: [],
              type: 'childrenInteractive',
              params: {
                childrenResponse: {
                  entryNodeIds: ['child-1'],
                  memoryEdges: [],
                  nodeOutputs: [],
                  type: 'userInput',
                  params: {
                    description: 'nested legacy form',
                    inputForm: [
                      {
                        type: 'switch',
                        key: 'flag',
                        label: 'Flag',
                        required: false
                      }
                    ]
                  }
                }
              }
            }
          }
        ]
      })
    ]);

    const res = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: {
        appId: String(legacyApp._id),
        chatId: legacyChatId,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    const aiItem = res.data.list.find((item) => item.dataId === 'legacy-a');
    expect(aiItem).toBeDefined();
    const topInteractive = (aiItem as any).value[0].interactive;
    const nestedInteractive = (aiItem as any).value[1].interactive;
    const topForm = topInteractive.params.inputForm;
    const nestedForm = nestedInteractive.params.inputForm;
    expect(topForm[0]).not.toHaveProperty('valueType');
    expect(topForm[1]).not.toHaveProperty('valueType');
    expect(topForm[0].min).toBeUndefined();
    expect(topForm[0].max).toBe(0);
    // 存量 childrenInteractive 包装在读边界扁平投影为 ClientInteractiveCard，零运行态/画布态字段泄漏；
    // 非 pending 的 userInput 卡片出站派生已弃用兼容字段 params.submitted: true
    expect(topInteractive.status).toBe('submitted');
    expect(topInteractive.params.submitted).toBe(true);
    expect(nestedInteractive.type).toBe('userInput');
    expect(nestedInteractive.status).toBe('expired');
    expect(nestedInteractive.params.submitted).toBe(true);
    expect(nestedInteractive.params).not.toHaveProperty('childrenResponse');
    expect(nestedInteractive).not.toHaveProperty('entryNodeIds');
    expect(nestedInteractive).not.toHaveProperty('memoryEdges');
    expect(nestedInteractive).not.toHaveProperty('nodeOutputs');
    expect(nestedForm[0]).not.toHaveProperty('valueType');
  });

  it('preserves legacy numeric quote scores in getRecords_v2 preview totalQuoteList across sparse increments', async () => {
    const app = await insertAppDoc({
      name: 'Legacy Quote Score Records App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    const quoteChatId = getNanoid();
    const quoteId = '68ad85a7463006c963799a31';
    const datasetId = '68ad85a7463006c963799a32';
    const collectionId = '68ad85a7463006c963799a33';
    const base = {
      teamId: testUser.teamId,
      sourceType: ChatSourceTypeEnum.app,
      appId: String(app._id),
      chatId: quoteChatId
    };

    await Promise.all([
      insertChatDoc({
        ...base,
        tmbId: testUser.tmbId,
        source: ChatSourceEnum.online
      }),
      insertChatItemDoc({
        ...base,
        tmbId: testUser.tmbId,
        dataId: 'ai-quote',
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: `Answer [${quoteId}](CITE)` } }]
      }),
      insertChatItemResponseDocs([
        {
          ...base,
          chatItemDataId: 'ai-quote',
          data: {
            id: 'ds-node-1',
            nodeId: 'ds-node-1',
            moduleName: '知识库检索',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            quoteList: [
              {
                id: quoteId,
                datasetId,
                collectionId,
                sourceId: 'src-legacy',
                sourceName: 'legacy.md',
                chunkIndex: 0,
                score: 0.9
              }
            ]
          }
        },
        {
          ...base,
          chatItemDataId: 'ai-quote',
          data: {
            id: 'ds-node-1',
            runningTime: 0.5
          }
        }
      ])
    ]);

    const res = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: {
        appId: String(app._id),
        chatId: quoteChatId,
        pageSize: 10
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0].totalQuoteList).toEqual([
      expect.objectContaining({
        id: quoteId,
        score: 0.9
      })
    ]);
  });

  it('reconciles tail pending cards against active checkpoint for getRecords_v2 and getPaginationRecords', async () => {
    const app = await insertAppDoc({
      name: 'Reconcile App',
      type: AppTypeEnum.workflow,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });
    const appId = String(app._id);
    const reconcileChatId = getNanoid();
    await insertChatDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: reconcileChatId,
      source: ChatSourceEnum.online,
      title: 'Reconcile Chat'
    });
    const pendingForm = {
      type: 'userInput',
      interruptId: 'form-open',
      status: 'pending',
      params: { description: 'Open', inputForm: [] }
    };
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: reconcileChatId,
      dataId: 'turn-0',
      obj: ChatRoleEnum.AI,
      value: [
        {
          interactive: {
            type: 'userSelect',
            interruptId: 'old-turn-select',
            status: 'pending',
            parentToolCallId: 'internal-old-tool',
            params: { description: 'Old', userSelectOptions: [{ key: 'o', value: 'Old' }] }
          }
        }
      ]
    });
    await insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: reconcileChatId,
      dataId: 'turn-1',
      obj: ChatRoleEnum.AI,
      value: [
        {
          interactive: {
            type: 'userSelect',
            interruptId: 'select-active',
            status: 'pending',
            parentToolCallId: 'internal-parent-tool-1',
            params: { description: 'Pick', userSelectOptions: [{ key: 'x', value: 'X' }] }
          }
        },
        { interactive: pendingForm }
      ]
    });

    await chatCheckpointService.saveSuspendedCheckpoint({
      teamId: testUser.teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: reconcileChatId,
      aiChatItemDataId: 'turn-1',
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: 'select-active',
          scopePath: 'root/select1',
          priority: 1,
          rootEntryNodeId: 'select1',
          sourceNodeId: 'select1',
          prompt: {
            type: 'userSelect',
            params: { description: 'Pick', userSelectOptions: [{ key: 'x', value: 'X' }] }
          }
        },
        {
          interruptId: 'form-open',
          scopePath: 'root/form1',
          priority: 1,
          rootEntryNodeId: 'form1',
          sourceNodeId: 'form1',
          prompt: {
            type: 'userInput',
            params: { description: 'Open', inputForm: [] }
          }
        }
      ]
    });

    const [v2Active, paginatedActive] = await Promise.all([
      Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
        auth: testUser,
        body: { appId, chatId: reconcileChatId, pageSize: 10 }
      }),
      Call<any, any, any>(paginationHandler, {
        auth: testUser,
        body: { appId, chatId: reconcileChatId, offset: 0, pageSize: 10 }
      })
    ]);
    expect(v2Active.code).toBe(200);
    const v2Old = v2Active.data.list[0];
    const v2Tail = v2Active.data.list[1];
    // 历史轮次中的未决卡片应自动过期并剥离内部字段
    for (const oldValues of [
      v2Old?.obj === ChatRoleEnum.AI ? v2Old.value : [],
      paginatedActive.data.list[0].value
    ]) {
      expect(oldValues[0].interactive).toEqual(
        expect.objectContaining({ interruptId: 'old-turn-select', status: 'expired' })
      );
      expect(oldValues[0].interactive).not.toHaveProperty('parentToolCallId');
    }
    // 末尾同一 AI 消息中的并行兄弟未决卡片在活跃断点存在时均保留 pending，同时剥离内部字段且不派生 submitted
    for (const tailValues of [
      v2Tail?.obj === ChatRoleEnum.AI ? v2Tail.value : [],
      paginatedActive.data.list[1].value
    ]) {
      expect(tailValues.map((v: { interactive?: unknown }) => v.interactive)).toEqual([
        expect.objectContaining({ interruptId: 'select-active', status: 'pending' }),
        pendingForm
      ]);
      expect(tailValues[0].interactive).not.toHaveProperty('parentToolCallId');
      expect('submitted' in tailValues[1].interactive.params).toBe(false);
    }

    // 断点被 TTL 清理或删除后，尾条未决卡片在 getRecords_v2 与 getPaginationRecords 中均自动收敛为 expired
    await chatCheckpointService.deleteByChat({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: reconcileChatId
    });
    const [v2Expired, paginatedExpired] = await Promise.all([
      Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
        auth: testUser,
        body: { appId, chatId: reconcileChatId, pageSize: 10 }
      }),
      Call<any, any, any>(paginationHandler, {
        auth: testUser,
        body: { appId, chatId: reconcileChatId, offset: 0, pageSize: 10 }
      })
    ]);
    const v2ExpiredTail = v2Expired.data.list[1];
    for (const tailValues of [
      v2ExpiredTail?.obj === ChatRoleEnum.AI ? v2ExpiredTail.value : [],
      paginatedExpired.data.list[1].value
    ]) {
      expect(
        tailValues.map((v: { interactive?: { interruptId?: string; status?: string } }) => ({
          id: v.interactive?.interruptId,
          status: v.interactive?.status
        }))
      ).toEqual([
        { id: 'select-active', status: 'expired' },
        { id: 'form-open', status: 'expired' }
      ]);
    }
  });

  it('normalizes legacy non-record AI value entries (string/null) without failing getRecords_v2', async () => {
    const app = await insertAppDoc({
      name: 'Legacy Non-Record Value App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    const appId = String(app._id);
    const legacyChatId = getNanoid();

    await Promise.all([
      insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: legacyChatId,
        source: ChatSourceEnum.online,
        title: 'Legacy Mixed Value Chat'
      }),
      insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: legacyChatId,
        dataId: 'legacy-mixed-ai',
        obj: ChatRoleEnum.AI,
        value: [
          'corrupted-string-entry',
          null,
          { type: 'text', text: { content: 'Preserved valid answer' } }
        ]
      })
    ]);

    const res = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: { appId, chatId: legacyChatId, pageSize: 10 }
    });

    expect(res.code).toBe(200);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0].dataId).toBe('legacy-mixed-ai');
    expect((res.data.list[0] as any).value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: { content: 'Preserved valid answer' } })
      ])
    );
  });

  it('preserves persisted null userGoodFeedback/userBadFeedback in getPaginationRecords', async () => {
    const app = await insertAppDoc({
      name: 'Nullable Feedback Records App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    const appId = String(app._id);
    const fbChatId = getNanoid();

    await Promise.all([
      insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: fbChatId,
        source: ChatSourceEnum.online,
        title: 'Nullable Feedback Chat'
      }),
      insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: fbChatId,
        dataId: 'ai-null-fb-paginated',
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: 'Feedback cleared answer' } }],
        userGoodFeedback: null,
        userBadFeedback: null
      })
    ]);

    const res = await Call<any, any, any>(paginationHandler, {
      auth: testUser,
      body: { appId, chatId: fbChatId, offset: 0, pageSize: 10 }
    });

    expect(res.code).toBe(200);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0].dataId).toBe('ai-null-fb-paginated');
    expect(res.data.list[0].userGoodFeedback).toBeNull();
    expect(res.data.list[0].userBadFeedback).toBeNull();
  });

  it('preserves cross-version unknown attachment metadata and falls back type to unknown in getRecords_v2 and getPaginationRecords', async () => {
    const app = await insertAppDoc({
      name: 'Cross Version File Records App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    const appId = String(app._id);
    const fileChatId = getNanoid();

    await Promise.all([
      insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: fileChatId,
        source: ChatSourceEnum.online,
        title: 'Unknown File Type Chat'
      }),
      insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: fileChatId,
        dataId: 'human-future-file',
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
      })
    ]);

    const v2Res = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: { appId, chatId: fileChatId, pageSize: 10 }
    });
    expect(v2Res.code).toBe(200);
    expect(v2Res.data.list).toHaveLength(1);
    const v2Item = v2Res.data.list[0];
    expect(v2Item.obj).toBe(ChatRoleEnum.Human);
    if (v2Item.obj === ChatRoleEnum.Human) {
      expect(v2Item.value[0]).toEqual({
        file: {
          type: ChatFileTypeEnum.unknown,
          name: 'cross-version.bin',
          url: 'https://example.com/cross-version.bin'
        }
      });
    }

    const pageRes = await Call<any, any, any>(paginationHandler, {
      auth: testUser,
      body: { appId, chatId: fileChatId, offset: 0, pageSize: 10 }
    });
    expect(pageRes.code).toBe(200);
    expect(pageRes.data.list).toHaveLength(1);
    expect(pageRes.data.list[0].value[0]).toMatchObject({
      type: 'file',
      file: {
        type: ChatFileTypeEnum.unknown,
        name: 'cross-version.bin',
        url: 'https://example.com/cross-version.bin'
      }
    });
  });

  it('keeps consecutive getPaginationRecords pages duplicate-free with unknown role rows and isolates corrupted initialId anchors in getRecords_v2', async () => {
    const app = await insertAppDoc({
      name: 'Corrupted Pagination & Anchor App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    const appId = String(app._id);
    const edgeChatId = getNanoid();
    const base = {
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: edgeChatId
    };

    await insertChatDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: edgeChatId,
      source: ChatSourceEnum.online,
      title: 'Corrupted Pagination Chat'
    });

    // 顺序插入：[h1, a1, bad-anchor(AI, value非数组), h2, bad-role(未知obj), a2]
    await insertChatItemDoc({
      ...base,
      dataId: 'h1',
      obj: ChatRoleEnum.Human,
      value: [{ type: 'text', text: { content: 'q1' } }]
    });
    await insertChatItemDoc({
      ...base,
      dataId: 'a1',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'ans1' } }]
    });
    const badAnchor = await insertChatItemDoc({
      ...base,
      dataId: 'bad-anchor',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'will-be-corrupted' } }]
    });
    await updateOneChatItemDoc({ _id: badAnchor._id }, { $set: { value: 'corrupted-non-array' } });
    await insertChatItemDoc({
      ...base,
      dataId: 'h2',
      obj: ChatRoleEnum.Human,
      value: [{ type: 'text', text: { content: 'q2' } }]
    });
    await insertChatItemDoc({
      ...base,
      dataId: 'bad-role',
      obj: 'FutureUnknownRole',
      value: [{ type: 'text', text: { content: 'future' } }]
    });
    await insertChatItemDoc({
      ...base,
      dataId: 'a2',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'ans2' } }]
    });

    // 1. getPaginationRecords 连续两页（pageSize=2）：第一页含 bad-role，第二页不得重复返回 h2，total 仅计入 4 条可读消息
    const page1 = await Call<any, any, any>(paginationHandler, {
      auth: testUser,
      body: { appId, chatId: edgeChatId, offset: 0, pageSize: 2 }
    });
    const page2 = await Call<any, any, any>(paginationHandler, {
      auth: testUser,
      body: { appId, chatId: edgeChatId, offset: 2, pageSize: 2 }
    });
    expect(page1.code).toBe(200);
    expect(page2.code).toBe(200);
    expect(page1.data.total).toBe(4);
    expect(page2.data.total).toBe(4);
    expect(page1.data.list.map((item: { dataId: string }) => item.dataId)).toEqual(['h2', 'a2']);
    expect(page2.data.list.map((item: { dataId: string }) => item.dataId)).toEqual(['h1', 'a1']);

    // 2. getRecords_v2 以损坏 value 的 bad-anchor 作为 initialId：不得 500，正常隔离锚点并返回周边合法消息
    const aroundCorruptedAnchor = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(
      handler,
      {
        auth: testUser,
        body: {
          appId,
          chatId: edgeChatId,
          initialId: 'bad-anchor',
          pageSize: 4
        }
      }
    );
    expect(aroundCorruptedAnchor.code).toBe(200);
    expect(aroundCorruptedAnchor.data.total).toBe(4);
    expect(aroundCorruptedAnchor.data.list.map((item) => item.dataId)).toEqual([
      'h1',
      'a1',
      'h2',
      'a2'
    ]);

    // 3. 损坏锚点位于会话尾部：pageSize=1 与 pageSize=2 均不得返回空页或断游标，且可通过 prevCursor 续翻前页
    const tailChatId = getNanoid();
    const tailBase = { ...base, chatId: tailChatId };
    await insertChatDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: tailChatId,
      source: ChatSourceEnum.online,
      title: 'Corrupted Tail Anchor Chat'
    });
    await insertChatItemDoc({
      ...tailBase,
      dataId: 'th1',
      obj: ChatRoleEnum.Human,
      value: [{ type: 'text', text: { content: 'tq1' } }]
    });
    await insertChatItemDoc({
      ...tailBase,
      dataId: 'ta1',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'tans1' } }]
    });
    await insertChatItemDoc({
      ...tailBase,
      dataId: 'th2',
      obj: ChatRoleEnum.Human,
      value: [{ type: 'text', text: { content: 'tq2' } }]
    });
    const tailBadAnchor = await insertChatItemDoc({
      ...tailBase,
      dataId: 'tail-bad-ai',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'corrupt-me' } }]
    });
    await updateOneChatItemDoc(
      { _id: tailBadAnchor._id },
      { $set: { value: 'corrupted-tail-non-array' } }
    );

    const tailPage1 = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: { appId, chatId: tailChatId, initialId: 'tail-bad-ai', pageSize: 1 }
    });
    expect(tailPage1.code).toBe(200);
    expect(tailPage1.data.total).toBe(3);
    expect(tailPage1.data.list.map((item) => item.dataId)).toEqual(['th2']);
    expect(tailPage1.data.hasMorePrev).toBe(true);
    expect(tailPage1.data.hasMoreNext).toBe(false);
    expect(tailPage1.data.prevCursor).toBe('th2');

    const tailPage1Prev = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: {
        appId,
        chatId: tailChatId,
        prevId: tailPage1.data.prevCursor!,
        pageSize: 2
      }
    });
    expect(tailPage1Prev.code).toBe(200);
    expect(tailPage1Prev.data.list.map((item) => item.dataId)).toEqual(['th1', 'ta1']);
    expect(tailPage1Prev.data.hasMorePrev).toBe(false);

    const tailPageSize2 = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: { appId, chatId: tailChatId, initialId: 'tail-bad-ai', pageSize: 2 }
    });
    expect(tailPageSize2.code).toBe(200);
    expect(tailPageSize2.data.total).toBe(3);
    expect(tailPageSize2.data.list.map((item) => item.dataId)).toEqual(['th1', 'ta1', 'th2']);
    expect(tailPageSize2.data.hasMorePrev).toBe(false);
    expect(tailPageSize2.data.hasMoreNext).toBe(false);

    // 4. 损坏锚点位于会话头部：pageSize=1 与 pageSize=2 均返回可读后续消息与有效 nextCursor，并可续翻后续页
    const headChatId = getNanoid();
    const headBase = { ...base, chatId: headChatId };
    await insertChatDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: headChatId,
      source: ChatSourceEnum.online,
      title: 'Corrupted Head Anchor Chat'
    });
    const headBadAnchor = await insertChatItemDoc({
      ...headBase,
      dataId: 'head-bad-ai',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'corrupt-me' } }]
    });
    await updateOneChatItemDoc(
      { _id: headBadAnchor._id },
      { $set: { value: 'corrupted-head-non-array' } }
    );
    await insertChatItemDoc({
      ...headBase,
      dataId: 'hh1',
      obj: ChatRoleEnum.Human,
      value: [{ type: 'text', text: { content: 'hq1' } }]
    });
    await insertChatItemDoc({
      ...headBase,
      dataId: 'ha1',
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'hans1' } }]
    });
    await insertChatItemDoc({
      ...headBase,
      dataId: 'hh2',
      obj: ChatRoleEnum.Human,
      value: [{ type: 'text', text: { content: 'hq2' } }]
    });

    const headPage1 = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: { appId, chatId: headChatId, initialId: 'head-bad-ai', pageSize: 1 }
    });
    expect(headPage1.code).toBe(200);
    expect(headPage1.data.total).toBe(3);
    expect(headPage1.data.list.map((item) => item.dataId)).toEqual(['hh1', 'ha1']);
    expect(headPage1.data.hasMorePrev).toBe(false);
    expect(headPage1.data.hasMoreNext).toBe(true);
    expect(headPage1.data.nextCursor).toBe('ha1');

    const headPage1Next = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: {
        appId,
        chatId: headChatId,
        nextId: headPage1.data.nextCursor!,
        pageSize: 2
      }
    });
    expect(headPage1Next.code).toBe(200);
    expect(headPage1Next.data.list.map((item) => item.dataId)).toEqual(['hh2']);
    expect(headPage1Next.data.hasMoreNext).toBe(false);

    const headPageSize2 = await Call<GetRecordsV2BodyType, any, GetRecordsV2ResponseType>(handler, {
      auth: testUser,
      body: { appId, chatId: headChatId, initialId: 'head-bad-ai', pageSize: 2 }
    });
    expect(headPageSize2.code).toBe(200);
    expect(headPageSize2.data.total).toBe(3);
    expect(headPageSize2.data.list.map((item) => item.dataId)).toEqual(['hh1', 'ha1']);
    expect(headPageSize2.data.hasMorePrev).toBe(false);
    expect(headPageSize2.data.hasMoreNext).toBe(true);
    expect(headPageSize2.data.nextCursor).toBe('ha1');
  });
});
