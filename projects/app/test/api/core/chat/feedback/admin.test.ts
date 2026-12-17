import type { AIChatItemType } from '@fastgpt/global/core/chat/type';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { MongoOutLink } from '@fastgpt/service/support/outLink/schema';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import {
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { AppReadChatLogRoleVal } from '@fastgpt/global/support/permission/app/constant';
import handler from '@/pages/api/core/chat/feedback/adminUpdate';
import getRecordsV2Handler from '@/pages/api/core/chat/record/getRecords_v2';
import getPaginationRecordsHandler from '@/pages/api/core/chat/record/getPaginationRecords';
import {
  type AdminUpdateFeedbackBodyType,
  type AdminUpdateFeedbackResponseType
} from '@fastgpt/global/openapi/core/chat/feedback/api';
import type {
  GetPaginationRecordsBodyType,
  GetPaginationRecordsResponseType,
  GetRecordsV2BodyType,
  GetRecordsV2ResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { getZodParseErrorInputSource } from '@fastgpt/service/common/zod/requestParseError';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it, beforeEach } from 'vitest';

type EmptyQuery = Record<string, never>;

describe('adminUpdate api test', () => {
  let testUser: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let chatId: string;
  let dataId: string;

  beforeEach(async () => {
    testUser = await getUser('test-user-admin-feedback');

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
    dataId = getNanoid();

    // Create chat
    await MongoChat.create({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId,
      source: ChatSourceEnum.test
    });

    // Create chat item
    await MongoChatItem.create({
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
          type: 'text',
          text: {
            content: 'Test response'
          }
        }
      ]
    });
  });

  it('should update admin feedback and remain readable by record endpoints', async () => {
    const datasetId = new Types.ObjectId().toString();
    const collectionId = new Types.ObjectId().toString();
    const feedbackDataId = new Types.ObjectId().toString();
    const q = 'What is AI?';
    const a = 'AI stands for Artificial Intelligence';

    const res = await Call<
      AdminUpdateFeedbackBodyType,
      EmptyQuery,
      AdminUpdateFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        datasetId,
        collectionId,
        feedbackDataId,
        q,
        a
      }
    });

    expect(res.code).toBe(200);
    expect(res.error).toBeUndefined();

    const updatedChatItem = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId
    }).lean();

    expect(updatedChatItem?.adminFeedback).toMatchObject({
      datasetId,
      collectionId,
      feedbackDataId,
      q,
      a
    });

    const recordsV2Res = await Call<GetRecordsV2BodyType, EmptyQuery, GetRecordsV2ResponseType>(
      getRecordsV2Handler,
      {
        auth: testUser,
        body: { appId, chatId, pageSize: 10 }
      }
    );
    expect(recordsV2Res.code).toBe(200);
    expect(recordsV2Res.data?.list[0]).toMatchObject({
      obj: ChatRoleEnum.AI,
      adminFeedback: {
        datasetId,
        collectionId,
        feedbackDataId,
        q,
        a
      }
    });

    const paginationRes = await Call<
      GetPaginationRecordsBodyType,
      EmptyQuery,
      GetPaginationRecordsResponseType
    >(getPaginationRecordsHandler, {
      auth: testUser,
      body: { appId, chatId, offset: 0, pageSize: 10 }
    });
    expect(paginationRes.code).toBe(200);
    expect(paginationRes.data?.list[0]).toMatchObject({
      obj: ChatRoleEnum.AI,
      adminFeedback: {
        datasetId,
        collectionId,
        feedbackDataId,
        q,
        a
      }
    });
  });

  it('normalizes legacy persisted adminFeedback records without failing record queries', async () => {
    await MongoChatItem.collection.updateOne(
      { chatId, dataId, obj: ChatRoleEnum.AI },
      {
        $set: {
          adminFeedback: {
            datasetId: 'legacy-dataset',
            dataId: 'legacy-feedback-data-id',
            q: 'legacy question',
            a: 'legacy answer'
          }
        }
      }
    );

    const recordsV2Res = await Call<GetRecordsV2BodyType, EmptyQuery, GetRecordsV2ResponseType>(
      getRecordsV2Handler,
      {
        auth: testUser,
        body: { appId, chatId, pageSize: 10 }
      }
    );

    expect(recordsV2Res.code).toBe(200);
    expect(recordsV2Res.data?.list[0]).toMatchObject({
      obj: ChatRoleEnum.AI,
      adminFeedback: {
        datasetId: 'legacy-dataset',
        collectionId: '',
        feedbackDataId: 'legacy-feedback-data-id',
        q: 'legacy question',
        a: 'legacy answer'
      }
    });
  });

  it('rejects invalid collectionId when provided', async () => {
    const res = await Call<
      AdminUpdateFeedbackBodyType,
      EmptyQuery,
      AdminUpdateFeedbackResponseType
    >(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        datasetId: new Types.ObjectId().toString(),
        collectionId: 'collection123',
        feedbackDataId: new Types.ObjectId().toString(),
        q: 'invalid collection test'
      }
    });

    expect(getZodParseErrorInputSource(res.error)).toEqual({ inputSource: 'body' });
  });

  it('should fail when user does not have permission', async () => {
    const unauthorizedUser = await getUser('unauthorized-user-admin');

    const res = await Call<
      AdminUpdateFeedbackBodyType,
      EmptyQuery,
      AdminUpdateFeedbackResponseType
    >(handler, {
      auth: unauthorizedUser,
      body: {
        appId,
        chatId,
        dataId,
        datasetId: getNanoid(),
        feedbackDataId: getNanoid(),
        q: 'test',
        a: 'test'
      }
    });

    expect(res.code).toBe(500);
    expect(res.error).toBeDefined();
  });
  it('only updates AI when Human and AI share the round dataId', async () => {
    const original = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId,
      obj: ChatRoleEnum.AI
    }).lean();
    await MongoChatItem.deleteOne({ _id: original!._id });
    const human = await MongoChatItem.create({
      ...original,
      _id: undefined,
      obj: ChatRoleEnum.Human,
      adminFeedback: undefined,
      customFeedbacks: ['human-keep']
    });
    const ai = await MongoChatItem.create({ ...original, _id: undefined });
    const res = await Call(handler, {
      auth: testUser,
      body: {
        appId,
        chatId,
        dataId,
        datasetId: 'fixture-dataset',
        feedbackDataId: 'fixture-reference',
        q: 'question',
        a: 'answer'
      }
    });
    expect(res.code).toBe(200);
    const afterHuman = await MongoChatItem.findById(human._id).lean();
    expect(afterHuman?.adminFeedback).toBeUndefined();
    expect(afterHuman?.customFeedbacks).toEqual(['human-keep']);
    expect((await MongoChatItem.findById(ai._id).lean())?.adminFeedback?.feedbackDataId).toBe(
      'fixture-reference'
    );
  });

  it('rejects outLink share visitors and read-only collaborators even on their own chats', async () => {
    const shareId = getNanoid();
    const outLinkUid = 'visitor-1';
    const visitorChatId = getNanoid();
    const visitorDataId = getNanoid();
    const link = await MongoOutLink.create({
      shareId,
      appId,
      teamId: String(testUser.teamId),
      tmbId: String(testUser.tmbId),
      type: PublishChannelEnum.share,
      name: 'Feedback OutLink',
      allowAnonymous: true
    });
    await MongoChat.create({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: visitorChatId,
      source: ChatSourceEnum.share,
      outLinkUid
    });
    await MongoChat.updateOne(
      { appId, chatId: visitorChatId },
      { $set: { publishSource: { type: 'share', id: link._id }, outLinkUid } }
    );
    const visitorAi = await MongoChatItem.create({
      teamId: testUser.teamId,
      tmbId: testUser.tmbId,
      userId: testUser.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: visitorChatId,
      dataId: visitorDataId,
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'Share response' } }]
    });

    const outLinkRes = await Call(handler, {
      body: {
        appId,
        chatId: visitorChatId,
        dataId: visitorDataId,
        datasetId: 'fixture-dataset',
        feedbackDataId: 'outlink-tamper',
        q: 'q',
        a: 'a',
        outLinkAuthData: { shareId, outLinkUid }
      }
    });
    expect(outLinkRes.code).toBe(500);
    expect(outLinkRes.error).toBe(ChatErrEnum.unAuthChat);
    expect(
      (await MongoChatItem.findById(visitorAi._id).lean<AIChatItemType | null>())?.adminFeedback
    ).toBeUndefined();

    const readMember = await getUser(`read-member-${Math.random()}`, String(testUser.teamId));
    await MongoResourcePermission.create({
      teamId: testUser.teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      tmbId: readMember.tmbId,
      permission: ReadRoleVal
    });
    const memberChatId = getNanoid();
    const memberDataId = getNanoid();
    await MongoChat.create({
      teamId: testUser.teamId,
      tmbId: readMember.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: memberChatId,
      source: ChatSourceEnum.online
    });
    const memberAi = await MongoChatItem.create({
      teamId: testUser.teamId,
      tmbId: readMember.tmbId,
      userId: readMember.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: memberChatId,
      dataId: memberDataId,
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'Member response' } }]
    });

    const readMemberRes = await Call(handler, {
      auth: readMember,
      body: {
        appId,
        chatId: memberChatId,
        dataId: memberDataId,
        datasetId: 'fixture-dataset',
        feedbackDataId: 'member-tamper',
        q: 'q',
        a: 'a'
      }
    });
    expect(readMemberRes.code).toBe(500);
    expect(readMemberRes.error).toBe(ChatErrEnum.unAuthChat);
    expect(
      (await MongoChatItem.findById(memberAi._id).lean<AIChatItemType | null>())?.adminFeedback
    ).toBeUndefined();
  });

  it('allows collaborators with write permission on own chat and readChatLog permission on app chats', async () => {
    const writeMember = await getUser(`write-member-${Math.random()}`, String(testUser.teamId));
    await MongoResourcePermission.create({
      teamId: testUser.teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      tmbId: writeMember.tmbId,
      permission: WriteRoleVal
    });
    const writerChatId = getNanoid();
    const writerDataId = getNanoid();
    await MongoChat.create({
      teamId: testUser.teamId,
      tmbId: writeMember.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: writerChatId,
      source: ChatSourceEnum.test
    });
    const writerAi = await MongoChatItem.create({
      teamId: testUser.teamId,
      tmbId: writeMember.tmbId,
      userId: writeMember.userId,
      sourceType: ChatSourceTypeEnum.app,
      appId,
      chatId: writerChatId,
      dataId: writerDataId,
      obj: ChatRoleEnum.AI,
      value: [{ type: 'text', text: { content: 'Writer test response' } }]
    });

    const writeRes = await Call<
      AdminUpdateFeedbackBodyType,
      EmptyQuery,
      AdminUpdateFeedbackResponseType
    >(handler, {
      auth: writeMember,
      body: {
        appId,
        chatId: writerChatId,
        dataId: writerDataId,
        datasetId: 'writer-dataset',
        feedbackDataId: 'writer-feedback',
        q: 'q',
        a: 'a'
      }
    });
    expect(writeRes.code).toBe(200);
    expect(
      (await MongoChatItem.findById(writerAi._id).lean<AIChatItemType | null>())?.adminFeedback
        ?.feedbackDataId
    ).toBe('writer-feedback');

    const writeOtherChatRes = await Call<
      AdminUpdateFeedbackBodyType,
      EmptyQuery,
      AdminUpdateFeedbackResponseType
    >(handler, {
      auth: writeMember,
      body: {
        appId,
        chatId,
        dataId,
        datasetId: 'writer-dataset',
        feedbackDataId: 'writer-other-tamper',
        q: 'q',
        a: 'a'
      }
    });
    expect(writeOtherChatRes.code).toBe(500);
    expect(writeOtherChatRes.error).toBe(ChatErrEnum.unAuthChat);
    expect(
      (await MongoChatItem.findOne({ appId, chatId, dataId }).lean<AIChatItemType | null>())
        ?.adminFeedback
    ).toBeUndefined();

    const logViewer = await getUser(`log-viewer-${Math.random()}`, String(testUser.teamId));
    await MongoResourcePermission.create({
      teamId: testUser.teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      tmbId: logViewer.tmbId,
      permission: AppReadChatLogRoleVal
    });

    const logViewerRes = await Call<
      AdminUpdateFeedbackBodyType,
      EmptyQuery,
      AdminUpdateFeedbackResponseType
    >(handler, {
      auth: logViewer,
      body: {
        appId,
        chatId,
        dataId,
        datasetId: 'log-dataset',
        feedbackDataId: 'log-feedback',
        q: 'q',
        a: 'a'
      }
    });
    expect(logViewerRes.code).toBe(200);
    const updatedOwnerAi = await MongoChatItem.findOne({
      appId,
      chatId,
      dataId
    }).lean<AIChatItemType | null>();
    expect(updatedOwnerAi?.adminFeedback?.feedbackDataId).toBe('log-feedback');
  });
});
