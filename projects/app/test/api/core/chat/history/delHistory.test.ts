import handler from '@/pages/api/core/chat/history/delHistory';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { findOneChatDoc, insertChatDoc, updateOneChatDoc } from '@test/utils/chatFixture';
import { workflowCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it, beforeEach } from 'vitest';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { AppReadChatLogPerVal } from '@fastgpt/global/support/permission/app/constant';
import {
  PerResourceTypeEnum,
  ReadPermissionVal
} from '@fastgpt/global/support/permission/constant';
import { insertAgentSkillDoc } from '@test/utils/agentSkillFixture';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';

describe('delHistory api test', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatId: string;

  const seedActiveCheckpoint = (params: {
    sourceType: ChatSourceTypeEnum;
    sourceId: string;
    chatId: string;
  }) =>
    workflowCheckpointService.saveSuspendedCheckpoint({
      teamId: testUser.teamId,
      ...params,
      aiChatItemDataId: getNanoid(),
      scopes: {},
      pendingInterrupts: [
        {
          interruptId: getNanoid(),
          scopePath: 'root/select_1',
          continuationMode: 'submit',
          priority: 1,
          rootEntryNodeId: 'select_1',
          sourceNodeId: 'select_1',
          prompt: {
            type: 'userSelect',
            params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
          }
        }
      ]
    });

  beforeEach(async () => {
    testUser = await getUser('test-user-del-history');

    const app = await MongoApp.create({
      name: 'Test App',
      type: AppTypeEnum.simple,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      modules: []
    });
    appId = String(app._id);
    await insertResourcePermissionDoc({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      resourceId: appId,
      permission: AppReadChatLogPerVal,
      resourceType: PerResourceTypeEnum.app
    });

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

  it('should soft delete chat history and its active checkpoint without affecting sibling chats', async () => {
    const siblingChatId = getNanoid();
    await Promise.all([
      insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId,
        chatId: siblingChatId,
        source: ChatSourceEnum.test
      }),
      seedActiveCheckpoint({ sourceType: ChatSourceTypeEnum.app, sourceId: appId, chatId }),
      seedActiveCheckpoint({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: siblingChatId
      })
    ]);

    const res = await Call<any, { appId: string; chatId: string }, any>(handler, {
      auth: testUser,
      query: { appId, chatId }
    });
    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    const [deletedChat, deletedCkpt, siblingChat, siblingCkpt] = await Promise.all([
      findOneChatDoc({ appId, chatId }, { projection: { deleteTime: 1 } }),
      workflowCheckpointService.findActiveByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId
      }),
      findOneChatDoc({ appId, chatId: siblingChatId }, { projection: { deleteTime: 1 } }),
      workflowCheckpointService.findActiveByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: siblingChatId
      })
    ]);
    expect(deletedChat?.deleteTime).toBeInstanceOf(Date);
    expect(deletedCkpt).toBeNull();
    expect(siblingChat?.deleteTime).toBeNull();
    expect(siblingCkpt).not.toBeNull();
  });

  it.each([
    { label: 'chatId', getQuery: () => ({ appId }) },
    { label: 'appId', getQuery: () => ({ chatId }) }
  ])('should fail when $label is missing', async ({ getQuery }) => {
    const res = await Call<any, Record<string, string>, any>(handler, {
      auth: testUser,
      query: getQuery()
    });
    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });

  it('should fail when user does not have permission and preserve active checkpoint', async () => {
    await seedActiveCheckpoint({ sourceType: ChatSourceTypeEnum.app, sourceId: appId, chatId });
    const unauthorizedUser = await getUser('unauthorized-user-del-history');

    const res = await Call<any, { appId: string; chatId: string }, any>(handler, {
      auth: unauthorizedUser,
      query: { appId, chatId }
    });
    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
    expect(
      await workflowCheckpointService.findActiveByChat({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId
      })
    ).not.toBeNull();
  });

  it('should succeed even if chat does not exist', async () => {
    const res = await Call<any, { appId: string; chatId: string }, any>(handler, {
      auth: testUser,
      query: { appId, chatId: getNanoid() }
    });
    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();
  });

  it('should soft delete skill edit history and its checkpoint by skillId with write permission', async () => {
    const skill = await insertAgentSkillDoc({
      name: 'Delete Skill History',
      source: AgentSkillSourceEnum.personal,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });
    const skillId = String(skill._id);
    const skillChatId = getNanoid();
    const legacyChatId = getNanoid();

    await Promise.all([
      insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: skillChatId,
        source: ChatSourceEnum.test
      }),
      insertChatDoc({
        teamId: testUser.teamId,
        tmbId: testUser.tmbId,
        sourceType: ChatSourceTypeEnum.skillEdit,
        appId: skillId,
        chatId: legacyChatId,
        source: ChatSourceEnum.test
      }),
      seedActiveCheckpoint({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        chatId: skillChatId
      })
    ]);
    await updateOneChatDoc(
      { sourceType: ChatSourceTypeEnum.skillEdit, appId: skillId, chatId: legacyChatId },
      { $unset: { sourceType: '' } }
    );

    const res = await Call<any, { skillId: string; chatId: string }, any>(handler, {
      auth: testUser,
      query: { skillId, chatId: skillChatId }
    });
    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    const [deletedSkillChat, legacyChat, deletedSkillCkpt] = await Promise.all([
      findOneChatDoc(
        { sourceType: ChatSourceTypeEnum.skillEdit, appId: skillId, chatId: skillChatId },
        { projection: { deleteTime: 1 } }
      ),
      findOneChatDoc({ appId: skillId, chatId: legacyChatId }, { projection: { deleteTime: 1 } }),
      workflowCheckpointService.findActiveByChat({
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: skillId,
        chatId: skillChatId
      })
    ]);
    expect(deletedSkillChat?.deleteTime).toBeInstanceOf(Date);
    expect(legacyChat?.deleteTime).toBeNull();
    expect(deletedSkillCkpt).toBeNull();
  });

  it('should reject read-only skill collaborator when deleting skill edit history', async () => {
    const readonlyUser = await getUser(`readonly-del-history-${getNanoid(6)}`, testUser.teamId);
    const skill = await insertAgentSkillDoc({
      name: 'Readonly Delete Skill History',
      source: AgentSkillSourceEnum.personal,
      teamId: testUser.teamId,
      tmbId: testUser.tmbId
    });
    const skillId = String(skill._id);
    const skillChatId = getNanoid();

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
      })
    ]);

    const res = await Call<any, { skillId: string; chatId: string }, any>(handler, {
      auth: readonlyUser,
      query: { skillId, chatId: skillChatId }
    });
    expect(res.code).not.toBe(200);

    const chat = await findOneChatDoc(
      { sourceType: ChatSourceTypeEnum.skillEdit, appId: skillId, chatId: skillChatId },
      { projection: { deleteTime: 1 } }
    );
    expect(chat?.deleteTime).toBeNull();
  });
});
