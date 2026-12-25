import readHandler from '@/pages/api/core/dataset/collection/read';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { insertAppDoc } from '@test/utils/appFixture';
import { insertChatDoc } from '@test/utils/chatFixture';
import { insertChatItemDoc } from '@test/utils/chatItemFixture';
import { createDatasetCollectionSource } from '#fastgpt/app/test/utils/datasetCollectionSourceFixture';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { addAuditLog, mockCreateGetDatasetFileURL } = vi.hoisted(() => ({
  addAuditLog: vi.fn(),
  mockCreateGetDatasetFileURL: vi.fn()
}));

// delCollection 之外的 fileId 签发入口需要本地提供 createGetDatasetFileURL。
vi.mock('@fastgpt/service/support/user/audit/util', () => ({ addAuditLog }));

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    createGetDatasetFileURL: mockCreateGetDatasetFileURL
  })
}));

describe('read collection source S3 binding', () => {
  beforeEach(() => {
    addAuditLog.mockReset();
    mockCreateGetDatasetFileURL.mockReset();
    mockCreateGetDatasetFileURL.mockResolvedValue({ url: 'https://files.test/signed' });
  });

  it('signs the collection fileId when it belongs to the collection dataset', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { dataset, collection } = await createDatasetCollectionSource({
      teamId: users.owner.teamId,
      tmbId: member.tmbId,
      datasetName: 'read-source',
      fileName: 'own.pdf'
    });
    const ownFileId = `dataset/${dataset._id}/own.pdf`;

    const response = await Call(readHandler, {
      auth: member,
      body: { collectionId: String(collection._id) }
    });

    expect(response.code).toBe(200);
    expect(mockCreateGetDatasetFileURL).toHaveBeenCalledWith(
      expect.objectContaining({ key: ownFileId, datasetId: String(dataset._id) })
    );
    expect(response.data.value).toBe('https://files.test/signed');
  });

  it.each([
    {},
    { chatId: 'chat-1' },
    { chatItemDataId: 'message-1' },
    { appId: '507f1f77bcf86cd799439013', chatId: 'chat-1' },
    { appId: '507f1f77bcf86cd799439013', chatItemDataId: 'message-1' }
  ])('audits reads authenticated by collection permission with context %j', async (chatContext) => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { dataset, collection } = await createDatasetCollectionSource({
      teamId: member.teamId,
      tmbId: member.tmbId,
      datasetName: 'read-source',
      fileName: 'source.pdf'
    });

    const response = await Call(readHandler, {
      auth: member,
      body: { collectionId: String(collection._id), ...chatContext }
    });

    expect(response.code).toBe(200);
    expect(response.data.value).toBe('https://files.test/signed');
    expect(addAuditLog).toHaveBeenCalledTimes(1);
    expect(addAuditLog).toHaveBeenCalledWith({
      teamId: member.teamId,
      tmbId: member.tmbId,
      event: DatasetAuditEventEnum.DATASET_COLLECTION_SOURCE_READ,
      resources: [
        {
          type: 'collection',
          id: String(collection._id),
          name: 'file',
          datasetId: String(dataset._id),
          collectionType: DatasetCollectionTypeEnum.file
        }
      ],
      params: {}
    });
  });

  it('rejects a complete chat context without a source type', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { collection } = await createDatasetCollectionSource({
      teamId: member.teamId,
      tmbId: member.tmbId,
      datasetName: 'read-source'
    });

    const response = await Call(readHandler, {
      auth: member,
      body: {
        collectionId: String(collection._id),
        chatId: 'chat-1',
        chatItemDataId: 'message-1'
      }
    });

    expect(response).toMatchObject({
      code: 500,
      error: ChatErrEnum.unAuthChat
    });
    expect(mockCreateGetDatasetFileURL).not.toHaveBeenCalled();
    expect(addAuditLog).not.toHaveBeenCalled();
  });

  it('does not audit source reads authenticated by a complete chat context', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { collection } = await createDatasetCollectionSource({
      teamId: member.teamId,
      tmbId: member.tmbId,
      datasetName: 'read-source',
      fileName: 'source.pdf'
    });
    const app = await insertAppDoc({
      teamId: member.teamId,
      tmbId: member.tmbId,
      name: 'source-read-app'
    });
    const chatId = 'source-read-chat';
    const chatItemDataId = 'source-read-message';
    await insertChatDoc({
      teamId: member.teamId,
      tmbId: member.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId: app._id,
      chatId,
      source: ChatSourceEnum.online
    });
    await insertChatItemDoc({
      teamId: member.teamId,
      tmbId: member.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId: app._id,
      chatId,
      dataId: chatItemDataId,
      obj: ChatRoleEnum.AI,
      citeCollectionIds: [String(collection._id)]
    });

    const response = await Call(readHandler, {
      auth: member,
      body: { collectionId: String(collection._id), appId: String(app._id), chatId, chatItemDataId }
    });

    expect(response.code).toBe(200);
    expect(response.data.value).toBe('https://files.test/signed');
    expect(mockCreateGetDatasetFileURL).toHaveBeenCalledTimes(1);
    expect(addAuditLog).not.toHaveBeenCalled();
  });

  it('does not audit collection source reads authenticated by an API key', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { collection } = await createDatasetCollectionSource({
      teamId: member.teamId,
      tmbId: member.tmbId,
      datasetName: 'read-source',
      fileName: 'source.pdf'
    });

    const response = await Call(readHandler, {
      auth: { ...member, authType: AuthUserTypeEnum.apikey, apikey: 'source-read-api-key' },
      body: { collectionId: String(collection._id), chatId: 'unused-chat-id' }
    });

    expect(response.code).toBe(200);
    expect(response.data.value).toBe('https://files.test/signed');
    expect(addAuditLog).not.toHaveBeenCalled();
  });

  it('does not sign a fileId that belongs to another dataset', async () => {
    const users = await getFakeUsers(1);
    const member = users.members[0];
    const { collection } = await createDatasetCollectionSource({
      teamId: users.owner.teamId,
      tmbId: member.tmbId,
      datasetName: 'read-source',
      fileId: 'dataset/507f1f77bcf86cd799439099/foreign.pdf'
    });

    const response = await Call(readHandler, {
      auth: member,
      body: { collectionId: String(collection._id) }
    });

    expect(response.code).toBe(200);
    expect(mockCreateGetDatasetFileURL).not.toHaveBeenCalled();
    expect(response.data.value).toBe('');
  });
});
