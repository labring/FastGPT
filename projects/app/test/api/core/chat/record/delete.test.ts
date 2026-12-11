import handler from '@/pages/api/core/chat/record/delete';
import type { DeleteChatRecordBodyType } from '@fastgpt/global/openapi/core/chat/record/api';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { insertChatDoc, updateOneChatDoc } from '@test/utils/chatFixture';
import {
  countChatItemDocs,
  findChatItemDocById,
  findChatItemDocs,
  findOneChatItemDoc,
  insertChatItemDoc,
  updateOneChatItemDoc
} from '@test/utils/chatItemFixture';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it } from 'vitest';
import { insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';

describe('delete chat record api', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatId: string;

  const createChatItem = async (dataId: string) =>
    insertChatItemDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      dataId,
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: `Response ${dataId}`
          }
        }
      ]
    });

  beforeEach(async () => {
    testUser = await getUser(`test-user-delete-chat-record-${Math.random()}`);

    const app = await MongoApp.create({
      name: 'Test App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    appId = String(app._id);
    chatId = getNanoid();

    await insertChatDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      source: ChatSourceEnum.test
    });
  });

  it('deletes anonymous outlink messages through Body while rejecting another visitor', async () => {
    const shareId = getNanoid();
    const outLinkUid = 'current-visitor';
    const link = await injectRepo(OutLinkRepoToken).create({
      data: {
        shareId,
        appId,
        teamId: String(testUser.teamId),
        tmbId: String(testUser.tmbId),
        type: PublishChannelEnum.share,
        name: 'Anonymous chat',
        allowAnonymous: true
      }
    });
    await updateOneChatDoc(
      { appId, chatId },
      { $set: { publishSource: { type: 'share', id: link._id }, outLinkUid } }
    );
    await Promise.all([createChatItem('delete-1'), createChatItem('keep-1')]);

    const request = (visitor: string) => ({
      body: { chatId, contentIds: ['delete-1'], outLinkAuthData: { shareId, outLinkUid: visitor } }
    });

    const denied = await Call(handler, request('another-visitor'));
    expect(denied.code).not.toBe(200);
    expect(await countChatItemDocs({ appId, chatId, deleteTime: null })).toBe(2);

    const res = await Call(handler, request(outLinkUid));
    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();
    expect(
      (await findOneChatItemDoc({ appId, chatId, dataId: 'delete-1' }))?.deleteTime
    ).toBeInstanceOf(Date);
    expect((await findOneChatItemDoc({ appId, chatId, dataId: 'keep-1' }))?.deleteTime).toBeNull();
  });

  it.each([
    {
      name: 'serialized outlink auth',
      input: { outLinkAuthData: JSON.stringify({ shareId: 'share', outLinkUid: 'uid' }) }
    },
    { name: 'comma-separated message IDs', input: { contentIds: 'keep-invalid-input,other' } }
  ] as const)('rejects $name in Body without falling back to Query', async ({ input }) => {
    await createChatItem('keep-invalid-input');
    const params = { appId, chatId, contentId: 'keep-invalid-input' };
    const res = await Call(handler, {
      auth: testUser,
      query: params,
      body: { ...params, ...input }
    });

    expect(res.code).not.toBe(200);
    expect(res.error).toBeInstanceOf(ApiRequestInputParseError);
    expect(res.error.context.inputSource).toBe('body');
    expect(
      (await findOneChatItemDoc({ appId, chatId, dataId: 'keep-invalid-input' }))?.deleteTime
    ).toBeNull();
  });

  it('should soft delete body contentIds and de-duplicate repeated ids', async () => {
    await Promise.all([
      createChatItem('delete-1'),
      createChatItem('delete-2'),
      createChatItem('keep-1')
    ]);

    const res = await Call<DeleteChatRecordBodyType, Record<string, never>>(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        contentIds: ['delete-1', 'delete-1', 'delete-2']
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    const deletedItems = await findChatItemDocs({
      appId,
      chatId,
      dataId: { $in: ['delete-1', 'delete-2'] }
    });
    expect(deletedItems).toHaveLength(2);
    deletedItems.forEach((item) => {
      expect(item.deleteTime).toBeInstanceOf(Date);
    });

    const keptItem = await findOneChatItemDoc({ appId, chatId, dataId: 'keep-1' });
    expect(keptItem?.deleteTime).toBeNull();
  });

  it('uses only Body when Query contains different message IDs', async () => {
    await Promise.all([createChatItem('body-id'), createChatItem('query-id')]);

    const res = await Call<DeleteChatRecordBodyType, DeleteChatRecordBodyType>(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        contentId: 'body-id'
      },
      query: {
        appId,
        chatId,
        contentId: 'query-id'
      }
    });

    expect(res.code).toBe(200);

    const bodyItem = await findOneChatItemDoc({ appId, chatId, dataId: 'body-id' });
    const queryItem = await findOneChatItemDoc({ appId, chatId, dataId: 'query-id' });
    expect(bodyItem?.deleteTime).toBeInstanceOf(Date);
    expect(queryItem?.deleteTime).toBeNull();
  });

  it('soft deletes an Ask reply and seals the exposed previous Ask card as expired', async () => {
    const source = {
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId
    };
    const interactiveParams = {
      toolCallId: 'ask-1',
      arguments: JSON.stringify({
        reason: '',
        blockerType: 'user_choice',
        questions: [
          {
            question: 'Choose?',
            options: [
              { summary: 'A', value: 'A' },
              { summary: 'B', value: 'B' }
            ]
          }
        ]
      })
    };
    const interactive = {
      type: 'agentAsk',
      entryNodeIds: [],
      memoryEdges: [],
      nodeOutputs: [],
      params: interactiveParams
    };
    const previousAi = await insertChatItemDoc({
      ...source,
      obj: ChatRoleEnum.AI,
      dataId: 'question-round',
      value: [{ interactive }]
    });
    await insertChatItemDoc({
      ...source,
      obj: ChatRoleEnum.Human,
      dataId: 'answer-round',
      value: [
        {
          select: {
            type: 'agentAsk',
            questions: [{ question: 'Choose?', value: 'A' }]
          }
        }
      ]
    });
    await createChatItem('answer-round');
    const res = await Call<DeleteChatRecordBodyType, Record<string, never>>(handler, {
      auth: testUser,
      body: { appId, chatId, contentIds: ['answer-round'] }
    });
    expect(res.code).toBe(200);
    const remaining = await findChatItemDocById(previousAi._id);
    expect(remaining?.value).toEqual([
      {
        interactive: {
          type: 'agentAsk',
          interruptId: 'ask-1',
          status: 'expired',
          params: interactiveParams
        }
      }
    ]);
    expect(await countChatItemDocs({ appId, chatId, deleteTime: null })).toBe(1);
  });

  it('rejects Query-only deletion without changing messages', async () => {
    await createChatItem('keep-query-only');

    const res = await Call<Record<string, never>, DeleteChatRecordBodyType>(handler, {
      auth: testUser,
      query: {
        appId,
        chatId,
        contentId: 'keep-query-only'
      }
    });

    expect(res.code).not.toBe(200);
    expect(res.error).toBeInstanceOf(ApiRequestInputParseError);
    expect(res.error.context.inputSource).toBe('body');
    expect(
      (await findOneChatItemDoc({ appId, chatId, dataId: 'keep-query-only' }))?.deleteTime
    ).toBeNull();
  });

  it('should authorize but skip update when no content id is provided', async () => {
    await createChatItem('keep-empty-target');

    const res = await Call<DeleteChatRecordBodyType, Record<string, never>>(handler, {
      auth: testUser,
      body: {
        appId,
        chatId
      }
    });

    expect(res.code).toBe(200);

    const item = await findOneChatItemDoc({ appId, chatId, dataId: 'keep-empty-target' });
    expect(item?.deleteTime).toBeNull();
  });

  it('should delete skill edit chat item by skillId without touching legacy skill debug rows', async () => {
    const skill = await insertAgentSkillDoc({
      name: 'Delete Skill Chat Item',
      source: AgentSkillSourceEnum.personal,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });
    const skillId = String(skill._id);
    const skillChatId = getNanoid();
    const contentId = getNanoid();

    const [, , legacyItem] = await Promise.all([
      insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: skillChatId,
        source: ChatSourceEnum.test
      }),
      insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: skillChatId,
        dataId: contentId,
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: 'skill answer' } }]
      }),
      insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: skillChatId,
        dataId: contentId,
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: 'legacy answer' } }]
      })
    ]);
    await updateOneChatItemDoc({ _id: legacyItem._id }, { $unset: { sourceType: '' } });
    await updateOneChatItemDoc(
      {
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: skillChatId,
        dataId: contentId,
        'value.0.text.content': 'legacy answer'
      },
      { $unset: { sourceType: '' } }
    );

    const res = await Call<DeleteChatRecordBodyType, Record<string, never>>(handler, {
      auth: testUser,
      body: {
        skillId,
        chatId: skillChatId,
        contentId
      }
    });

    expect(res.code).toBe(200);

    const [skillItem, legacyResultItem] = await Promise.all([
      findOneChatItemDoc({
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: skillChatId,
        dataId: contentId
      }),
      findOneChatItemDoc({
        sourceType: { $exists: false },
        appId: skillId,
        chatId: skillChatId,
        dataId: contentId
      })
    ]);
    expect(skillItem?.deleteTime).toBeInstanceOf(Date);
    expect(legacyResultItem?.deleteTime).toBeNull();
  });

  it('should reject read-only skill collaborator when deleting skill edit chat item', async () => {
    const readonlyUser = await getUser(`readonly-record-delete-${getNanoid(6)}`, testUser.teamId);
    const skill = await insertAgentSkillDoc({
      name: 'Readonly Delete Skill Chat Item',
      source: AgentSkillSourceEnum.personal,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });
    const skillId = String(skill._id);
    const skillChatId = getNanoid();
    const contentId = getNanoid();

    await Promise.all([
      insertResourcePermissionDoc({
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId: testUser.teamId,
        resourceId: skillId,
        tmbId: readonlyUser.tmbId,
        permission: ReadPermissionVal
      }),
      insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: skillChatId,
        source: ChatSourceEnum.test
      }),
      insertChatItemDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        userId: testUser.userId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: skillChatId,
        dataId: contentId,
        obj: ChatRoleEnum.AI,
        value: [{ type: 'text', text: { content: 'debug answer' } }]
      })
    ]);

    const res = await Call<DeleteChatRecordBodyType, Record<string, never>>(handler, {
      auth: readonlyUser,
      body: {
        skillId,
        chatId: skillChatId,
        contentId
      }
    });

    expect(res.code).not.toBe(200);

    const item = await findOneChatItemDoc({
      sourceType: ChatSourceTypeEnum.skillEdit,
      appId: skillId,
      chatId: skillChatId,
      dataId: contentId
    });
    expect(item?.deleteTime).toBeNull();
  });
});
