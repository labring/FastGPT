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
import {
  clearChatItemCollection,
  findChatItemDocById,
  findOneChatItemDoc,
  insertChatItemDoc,
  updateOneChatItemDoc
} from '@test/utils/chatItemFixture';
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
    await insertChatItemDoc({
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

    const updatedChatItem = await findOneChatItemDoc({
      appId,
      chatId,
      dataId
    });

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
    await updateOneChatItemDoc(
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
    const original = await findOneChatItemDoc({
      appId,
      chatId,
      dataId,
      obj: ChatRoleEnum.AI
    });
    await clearChatItemCollection({ _id: original!._id });
    const human = await insertChatItemDoc({
      ...original!,
      _id: undefined,
      obj: ChatRoleEnum.Human,
      adminFeedback: undefined,
      customFeedbacks: ['human-keep']
    });
    const ai = await insertChatItemDoc({ ...original!, _id: undefined });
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
    const afterHuman = await findChatItemDocById(human._id);
    expect(afterHuman?.adminFeedback).toBeUndefined();
    expect(afterHuman?.customFeedbacks).toEqual(['human-keep']);
    expect((await findChatItemDocById(ai._id))?.adminFeedback?.feedbackDataId).toBe(
      'fixture-reference'
    );
  });
});
