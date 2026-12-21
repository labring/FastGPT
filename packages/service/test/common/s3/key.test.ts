import { describe, expect, it } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  isAuthorizedChatFileS3Key,
  isChatFileS3KeyForChat,
  parseChatFileS3Key
} from '@fastgpt/service/common/s3/sources/chat/key';
import {
  createDatasetFileS3KeyFilter,
  isAuthorizedDatasetFileS3Key,
  parseDatasetFileS3Key
} from '@fastgpt/service/common/s3/sources/dataset/key';
import { isAuthorizedTempFileS3Key } from '@fastgpt/service/common/s3/sources/temp/key';
import { encodeS3ObjectKey } from '@fastgpt/service/common/s3/keySanitizer';

describe('authorized S3 object key helpers', () => {
  it('parses and authorizes legacy chat file keys by app source and uid', () => {
    const key = 'chat/app-1/user-1/chat-1/folder/demo.pdf';

    expect(parseChatFileS3Key(key)).toEqual({
      sourceType: 'app',
      sourceId: 'app-1',
      uid: 'user-1',
      chatId: 'chat-1',
      filename: 'folder/demo.pdf',
      legacyAppKey: true
    });
    expect(
      isAuthorizedChatFileS3Key({
        key,
        sourceType: 'app',
        sourceId: 'app-1',
        uid: 'user-1',
        chatId: 'chat-1'
      })
    ).toBe(true);
    expect(
      isAuthorizedChatFileS3Key({
        key,
        sourceType: 'app',
        sourceId: 'app-2',
        uid: 'user-1',
        chatId: 'chat-1'
      })
    ).toBe(false);
    expect(
      isAuthorizedChatFileS3Key({
        key,
        sourceType: 'app',
        sourceId: 'app-1',
        uid: 'user-2',
        chatId: 'chat-1'
      })
    ).toBe(false);
    expect(
      isAuthorizedChatFileS3Key({
        key,
        sourceType: 'app',
        sourceId: 'app-1',
        uid: 'user-1',
        chatId: 'chat-2'
      })
    ).toBe(false);
    expect(parseChatFileS3Key('temp/app-1/user-1/chat-1/demo.pdf')).toBeNull();
  });

  it('parses and authorizes source-aware chat file keys by source and uid', () => {
    const appKey = 'chat/app/app-1/user-1/chat-1/demo.pdf';
    const skillKey = 'chat/skillEdit/skill-1/user-1/chat-1/folder/demo.pdf';

    expect(parseChatFileS3Key(appKey)).toEqual({
      sourceType: 'app',
      sourceId: 'app-1',
      uid: 'user-1',
      chatId: 'chat-1',
      filename: 'demo.pdf',
      legacyAppKey: false
    });
    expect(parseChatFileS3Key(skillKey)).toEqual({
      sourceType: 'skillEdit',
      sourceId: 'skill-1',
      uid: 'user-1',
      chatId: 'chat-1',
      filename: 'folder/demo.pdf',
      legacyAppKey: false
    });
    expect(
      isAuthorizedChatFileS3Key({
        key: skillKey,
        sourceType: 'skillEdit',
        sourceId: 'skill-1',
        uid: 'user-1',
        chatId: 'chat-1'
      })
    ).toBe(true);
    expect(
      isAuthorizedChatFileS3Key({
        key: skillKey,
        sourceType: 'app',
        sourceId: 'skill-1',
        uid: 'user-1',
        chatId: 'chat-1'
      })
    ).toBe(false);
    expect(
      isAuthorizedChatFileS3Key({
        key: skillKey,
        sourceType: 'skillEdit',
        sourceId: 'skill-1',
        uid: 'user-1',
        chatId: 'chat-2'
      })
    ).toBe(false);
    expect(
      isChatFileS3KeyForChat({
        key: skillKey,
        sourceType: 'skillEdit',
        sourceId: 'skill-1',
        chatId: 'chat-1'
      })
    ).toBe(true);
    expect(
      isChatFileS3KeyForChat({
        key: skillKey,
        sourceType: 'skillEdit',
        sourceId: 'skill-1',
        chatId: 'chat-2'
      })
    ).toBe(false);
  });

  it('parses and authorizes opaque chat keys without treating the id as a scope segment', () => {
    const key = 'chat/app/app-1/user-1/chat-1/file/0123456789abcdef0123456789abcdef.pdf';

    expect(parseChatFileS3Key(key)).toEqual({
      sourceType: 'app',
      sourceId: 'app-1',
      uid: 'user-1',
      chatId: 'chat-1',
      filename: 'file/0123456789abcdef0123456789abcdef.pdf',
      legacyAppKey: false
    });
    expect(
      isAuthorizedChatFileS3Key({
        key,
        sourceType: 'app',
        sourceId: 'app-1',
        uid: 'user-1',
        chatId: 'chat-1'
      })
    ).toBe(true);
  });

  it('authorizes encoded chat identity segments without changing the storage key', () => {
    const chatId = 'cidJo/BfvcOoMYekj5GBYfwUw==';
    const key = `chat/app/app-1/user-1/${encodeURIComponent(chatId)}/report%20%28final%29.pdf`;

    expect(parseChatFileS3Key(key)).toMatchObject({
      sourceType: 'app',
      sourceId: 'app-1',
      uid: 'user-1',
      chatId
    });
    expect(
      isAuthorizedChatFileS3Key({
        key,
        sourceType: 'app',
        sourceId: 'app-1',
        uid: 'user-1',
        chatId
      })
    ).toBe(true);
  });

  it('authorizes legacy keys encoded after chat identity segments were joined', () => {
    const chatId = 'cidJo/BfvcOoMYekj5GBYfwUw==';
    const key = `${encodeS3ObjectKey(`chat/app/app-1/user-1/${chatId}`)}/report.pdf`;

    expect(
      isAuthorizedChatFileS3Key({
        key,
        sourceType: 'app',
        sourceId: 'app-1',
        uid: 'user-1',
        chatId
      })
    ).toBe(true);
  });

  it('parses and authorizes dataset file keys by datasetId', () => {
    const key = 'dataset/dataset-1/folder/demo.pdf';

    expect(parseDatasetFileS3Key(key)).toEqual({
      datasetId: 'dataset-1',
      filename: 'folder/demo.pdf'
    });
    expect(isAuthorizedDatasetFileS3Key({ key, datasetId: 'dataset-1' })).toBe(true);
    expect(isAuthorizedDatasetFileS3Key({ key, datasetId: 'dataset-2' })).toBe(false);
    expect(isAuthorizedDatasetFileS3Key({ key, datasetId: ['dataset-1', 'dataset-2'] })).toBe(true);
    expect(isAuthorizedDatasetFileS3Key({ key, datasetId: ['dataset-2', 'dataset-3'] })).toBe(
      false
    );

    const filter = createDatasetFileS3KeyFilter('dataset-1');
    expect(filter(key)).toBe(true);
    expect(filter('dataset/dataset-2/folder/demo.pdf')).toBe(false);
    expect(filter('chat/app-1/user-1/chat-1/demo.pdf')).toBe(false);
    expect(filter('temp/team-1/demo.pdf')).toBe(false);

    expect(parseDatasetFileS3Key('dataset/dataset-1')).toBeNull();
  });

  it('authorizes opaque dataset file keys by datasetId', () => {
    const key = 'dataset/dataset-1/file/0123456789abcdef0123456789abcdef.pdf';

    expect(parseDatasetFileS3Key(key)).toEqual({
      datasetId: 'dataset-1',
      filename: 'file/0123456789abcdef0123456789abcdef.pdf'
    });
    expect(isAuthorizedDatasetFileS3Key({ key, datasetId: 'dataset-1' })).toBe(true);
    expect(isAuthorizedDatasetFileS3Key({ key, datasetId: 'dataset-2' })).toBe(false);

    const hexDatasetId = '6b23a389681a1ecb8ac18a73';
    expect(
      isAuthorizedDatasetFileS3Key({
        key: `dataset/${hexDatasetId}/file/demo.png`,
        datasetId: [hexDatasetId.toUpperCase()]
      })
    ).toBe(true);
  });

  it('authorizes temp file keys by exact team path segment', () => {
    expect(isAuthorizedTempFileS3Key({ key: 'temp/team-1/demo.pdf', teamId: 'team-1' })).toBe(true);
    expect(isAuthorizedTempFileS3Key({ key: 'temp/team-11/demo.pdf', teamId: 'team-1' })).toBe(
      false
    );
    expect(isAuthorizedTempFileS3Key({ key: 'dataset/team-1/demo.pdf', teamId: 'team-1' })).toBe(
      false
    );

    const hexTeamId = '6b23a389681a1ecb8ac18a01';
    expect(
      isAuthorizedTempFileS3Key({
        key: `temp/${hexTeamId}/query.png`,
        teamId: hexTeamId.toUpperCase()
      })
    ).toBe(true);
    expect(
      isAuthorizedTempFileS3Key({
        key: `temp/${hexTeamId}/query.png`,
        teamId: '6b23a389681a1ecb8ac18a02'
      })
    ).toBe(false);
  });

  it('normalizes 24-hex sourceId and uid in chat file S3 key checks while keeping non-hex case-sensitive', () => {
    const appId = '6b23a389681a1ecb8ac18b01';
    const uid = '6b23a389681a1ecb8ac18b02';
    const key = `chat/app/${appId}/${uid}/chat-1/demo.png`;

    expect(
      isAuthorizedChatFileS3Key({
        key,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId.toUpperCase(),
        uid: uid.toUpperCase(),
        chatId: 'chat-1'
      })
    ).toBe(true);
    expect(
      isChatFileS3KeyForChat({
        key: `chat/app/${appId.toUpperCase()}/${uid}/chat-1/demo.png`,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'chat-1'
      })
    ).toBe(true);
    expect(
      isAuthorizedChatFileS3Key({
        key: 'chat/app/Share-Id/OutLink-User/chat-1/demo.png',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'share-id',
        uid: 'outlink-user',
        chatId: 'chat-1'
      })
    ).toBe(false);
  });
});
