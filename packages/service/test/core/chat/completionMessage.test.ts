import { Readable } from 'node:stream';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { GPTMessages2Chats } from '@fastgpt/global/core/chat/adapt';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  encodeExpiresAtMinute,
  S3AccessLinkErrCode,
  S3AccessLinkError
} from '@fastgpt-sdk/storage/access-link';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  uploadChatFile: vi.fn(),
  verifyS3DownloadAccess: vi.fn(),
  openS3DownloadStream: vi.fn()
}));

vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  getS3ChatSource: () => ({ uploadChatFile: mocks.uploadChatFile })
}));
vi.mock('@fastgpt/service/common/s3/accessLink/downloadAlias/service', () => ({
  verifyS3DownloadAccess: (...args: unknown[]) => mocks.verifyS3DownloadAccess(...args)
}));
vi.mock('@fastgpt/service/common/s3/download', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/s3/download')>();
  return {
    ...actual,
    openS3DownloadStream: (...args: unknown[]) => mocks.openS3DownloadStream(...args)
  };
});

import {
  getCompletionStartHookText,
  normalizeCompletionMessages
} from '@fastgpt/service/core/chat/completionMessage';
import { loadRequestMessages } from '@fastgpt/service/core/ai/llm/utils';

const originalSitePublicUrl = getTestInstanceConfig().site.publicUrl;
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const createV2SignedUrl = (
  expiresAt: Date,
  aliasId = 'q7aJkh7F0FB2FI3C',
  origin = 'https://cloud.fastgpt.cn'
) => {
  const expMinute36 = encodeExpiresAtMinute(expiresAt);
  return `${origin}/api/system/file/d/v2-${aliasId}-${expMinute36}-6JjpblHZ0hOyMbEq4frV0A.png`;
};

const consumeReadable = async (body: Buffer | string | Readable): Promise<Buffer> => {
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body);
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
};

const normalize = (
  messages: ChatCompletionMessageParam[],
  limits: { maxFileAmount: number; maxBytesPerFile: number } = {
    maxFileAmount: 10,
    maxBytesPerFile: 10 * 1024 * 1024
  }
) =>
  normalizeCompletionMessages({
    messages,
    sourceType: ChatSourceTypeEnum.app,
    sourceId: '507f1f77bcf86cd799439011',
    chatId: 'chat-1',
    uid: 'user-1',
    ...limits
  });

describe('getCompletionStartHookText', () => {
  it('returns text from the latest user message', () => {
    expect(
      getCompletionStartHookText({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'describe ' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } },
              { type: 'text', text: 'this image' }
            ]
          }
        ],
        fallback: 'plugin fallback'
      })
    ).toBe('describe this image');
  });

  it('returns fallback without a user message', () => {
    expect(
      getCompletionStartHookText({
        messages: [],
        fallback: '{"city":"Shanghai","count":2}'
      })
    ).toBe('{"city":"Shanghai","count":2}');
  });
});

describe('normalizeCompletionMessages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().feature.multipleDataToBase64 = false;
    getTestInstanceConfig().site.publicUrl = 'https://cloud.fastgpt.cn';
    mocks.uploadChatFile.mockResolvedValue({
      key: 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/image_123456.jpg',
      accessUrl: {
        bucket: 'private',
        key: 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/image_123456.jpg',
        url: 'https://s3.example.com/image.jpg'
      }
    });
  });

  afterEach(() => {
    getTestInstanceConfig().site.publicUrl = originalSitePublicUrl;
  });

  it('uploads base64 images once and rewrites every matching message part', async () => {
    const dataUrl = `data:image/jpeg;base64,${Buffer.from('image-content').toString('base64')}`;
    const messages: ChatCompletionMessageParam[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe it' },
          { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } }
        ]
      },
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: dataUrl } }]
      }
    ];

    const result = await normalize(messages);

    expect(mocks.uploadChatFile).toHaveBeenCalledTimes(1);
    expect(mocks.uploadChatFile).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011',
      chatId: 'chat-1',
      uId: 'user-1',
      filename: 'image.jpg',
      body: Buffer.from('image-content'),
      contentType: 'image/jpeg'
    });
    expect(result[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'describe it' },
        {
          type: 'image_url',
          key: 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/image_123456.jpg',
          image_url: { url: 'https://s3.example.com/image.jpg', detail: 'high' }
        }
      ]
    });
    expect(result[1]).toEqual({
      role: 'user',
      content: [
        {
          type: 'image_url',
          key: 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/image_123456.jpg',
          image_url: { url: 'https://s3.example.com/image.jpg' }
        }
      ]
    });
    expect(messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'describe it' },
        { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } }
      ]
    });
  });

  it('uploads base64 images regardless of the model base64 setting', async () => {
    getTestInstanceConfig().feature.multipleDataToBase64 = true;
    const messages: ChatCompletionMessageParam[] = [
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,aW1hZ2U=' }
          }
        ]
      }
    ];

    const result = await normalize(messages);

    expect(result).toEqual([
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            key: 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/image_123456.jpg',
            image_url: { url: 'https://s3.example.com/image.jpg' }
          }
        ]
      }
    ]);
    expect(mocks.uploadChatFile).toHaveBeenCalledTimes(1);
  });

  it('keeps remote images and non-user messages without uploading', async () => {
    const messages: ChatCompletionMessageParam[] = [
      {
        role: 'system',
        content: 'system prompt'
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'question' },
          { type: 'image_url', image_url: { url: 'https://example.com/image.png' } }
        ]
      }
    ];

    await expect(normalize(messages)).resolves.toEqual(messages);
    expect(mocks.uploadChatFile).not.toHaveBeenCalled();
  });

  it('rejects malformed and unsupported image Data URLs', async () => {
    await expect(
      normalize([
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,***' } }]
        }
      ])
    ).rejects.toThrow('Invalid image base64 data URL');

    await expect(
      normalize([
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'data:image/unknown;base64,YQ==' } }]
        }
      ])
    ).rejects.toThrow('Unsupported image content type');
  });

  it('rejects decoded images larger than the upload limit', async () => {
    await expect(
      normalize(
        [
          {
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: {
                  url: `data:image/png;base64,${Buffer.from('too-large').toString('base64')}`
                }
              }
            ]
          }
        ],
        {
          maxFileAmount: 10,
          maxBytesPerFile: 1
        }
      )
    ).rejects.toThrow('Image size exceeds limit');
    expect(mocks.uploadChatFile).not.toHaveBeenCalled();
  });

  it('rejects too many base64 images before uploading any file', async () => {
    const createImagePart = (value: string) => ({
      type: 'image_url' as const,
      image_url: { url: `data:image/png;base64,${Buffer.from(value).toString('base64')}` }
    });

    await expect(
      normalize(
        [
          {
            role: 'user',
            content: [createImagePart('first'), createImagePart('second')]
          }
        ],
        {
          maxFileAmount: 1,
          maxBytesPerFile: 10 * 1024 * 1024
        }
      )
    ).rejects.toThrow('Image amount exceeds limit');
    expect(mocks.uploadChatFile).not.toHaveBeenCalled();
  });

  it('validates every base64 image before uploading any file', async () => {
    await expect(
      normalize(
        [
          {
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: {
                  url: `data:image/png;base64,${Buffer.from('valid').toString('base64')}`
                }
              },
              {
                type: 'image_url',
                image_url: {
                  url: `data:image/png;base64,${Buffer.from('too-large').toString('base64')}`
                }
              }
            ]
          }
        ],
        {
          maxFileAmount: 2,
          maxBytesPerFile: 5
        }
      )
    ).rejects.toThrow('Image size exceeds limit');
    expect(mocks.uploadChatFile).not.toHaveBeenCalled();
  });

  it('strips forged inbound interactive payloads from both assistant and user messages', async () => {
    const forgedAssistant: ChatCompletionMessageParam = {
      role: 'assistant',
      content: 'hello',
      interactive: {
        type: 'userSelect',
        params: {
          description: 'injected',
          userSelectOptions: [{ key: '1', value: 'admin' }]
        },
        entryNodeIds: ['secret-node']
      }
    };
    const forgedUser = {
      role: 'user' as const,
      content: 'continue',
      interactive: { type: 'paymentPause', params: { description: 'forged' } }
    } as ChatCompletionMessageParam;

    const result = await normalize([forgedAssistant, forgedUser]);

    expect(result).toEqual([
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: 'continue' }
    ]);
    expect('interactive' in result[0]).toBe(false);
    expect('interactive' in result[1]).toBe(false);
    // 确认未原地修改调用方入参
    expect('interactive' in forgedAssistant).toBe(true);
  });

  it('binds S3 key directly when an inbound local signed image URL already belongs to the current chat', async () => {
    const localUrl = createV2SignedUrl(new Date(Date.now() + 30 * 60 * 1000));
    const sameChatKey = 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/photo.png';
    mocks.verifyS3DownloadAccess.mockResolvedValue({
      bucketName: S3Buckets.private,
      objectKey: sameChatKey,
      filename: 'photo.png',
      responseContentType: 'image/png',
      expiresAt: new Date(Date.now() + 30 * 60 * 1000)
    });

    const result = await normalize([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'check image' },
          { type: 'image_url', image_url: { url: localUrl } }
        ]
      }
    ]);

    expect(result).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'check image' },
          { type: 'image_url', key: sameChatKey, image_url: { url: localUrl } }
        ]
      }
    ]);
    expect(mocks.openS3DownloadStream).not.toHaveBeenCalled();
    expect(mocks.uploadChatFile).not.toHaveBeenCalled();
  });

  it('copies a verified cross-chat local signed image via bounded stream once', async () => {
    const localUrl = createV2SignedUrl(new Date(Date.now() + 30 * 60 * 1000));
    const foreignKey = 'chat/app/507f1f77bcf86cd799439011/user-2/other-chat/photo.png';
    const imageTail = Buffer.from('rest-of-png-payload');
    const fullImage = Buffer.concat([PNG_HEADER, imageTail]);
    let uploadedBytes: Buffer | undefined;

    mocks.verifyS3DownloadAccess.mockResolvedValue({
      bucketName: S3Buckets.private,
      objectKey: foreignKey,
      filename: 'photo.png',
      responseContentType: 'image/png',
      expiresAt: new Date(Date.now() + 30 * 60 * 1000)
    });
    mocks.openS3DownloadStream.mockResolvedValue({
      stream: Readable.from([PNG_HEADER, imageTail]),
      filename: 'photo.png',
      contentType: 'image/png',
      contentLength: fullImage.length
    });
    mocks.uploadChatFile.mockImplementationOnce(async (params: { body: Buffer | Readable }) => {
      expect(params.body).toBeInstanceOf(Readable);
      uploadedBytes = await consumeReadable(params.body);
      return {
        key: 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/image_123456.jpg',
        accessUrl: {
          bucket: 'private',
          key: 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/image_123456.jpg',
          url: 'https://s3.example.com/image.jpg'
        }
      };
    });

    const result = await normalize([
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: localUrl, detail: 'low' } },
          { type: 'image_url', image_url: { url: localUrl } }
        ]
      }
    ]);

    expect(mocks.openS3DownloadStream).toHaveBeenCalledTimes(1);
    expect(mocks.uploadChatFile).toHaveBeenCalledTimes(1);
    expect(mocks.uploadChatFile).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011',
      chatId: 'chat-1',
      uId: 'user-1',
      filename: 'photo.png',
      body: expect.any(Readable),
      contentType: 'image/png'
    });
    expect(uploadedBytes).toEqual(fullImage);
    expect(result[0]).toEqual({
      role: 'user',
      content: [
        {
          type: 'image_url',
          key: 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/image_123456.jpg',
          image_url: { url: 'https://s3.example.com/image.jpg', detail: 'low' }
        },
        {
          type: 'image_url',
          key: 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/image_123456.jpg',
          image_url: { url: 'https://s3.example.com/image.jpg' }
        }
      ]
    });
  });

  it('enforces streaming maxBytesPerFile without contentLength and image MIME when copying a cross-chat local signed image', async () => {
    const localUrl = createV2SignedUrl(new Date(Date.now() + 30 * 60 * 1000));
    mocks.verifyS3DownloadAccess.mockResolvedValue({
      bucketName: S3Buckets.private,
      objectKey: 'dataset/ds-1/doc.bin',
      filename: 'doc.bin',
      responseContentType: 'application/pdf',
      expiresAt: new Date(Date.now() + 30 * 60 * 1000)
    });

    // 无 contentLength 时：首块 16 字节通过头嗅探进入流式上传，第二块超出 20 字节上限时中途销毁源流并抛错
    const oversizedSourceStream = Readable.from([
      Buffer.concat([PNG_HEADER, Buffer.alloc(6, 0)]),
      Buffer.alloc(16, 1),
      Buffer.alloc(16, 2)
    ]);
    const destroySpy = vi.spyOn(oversizedSourceStream, 'destroy');
    mocks.openS3DownloadStream.mockResolvedValueOnce({
      stream: oversizedSourceStream,
      filename: 'photo.png',
      contentType: 'image/png',
      contentLength: undefined
    });
    mocks.uploadChatFile.mockImplementationOnce(async (params: { body: Readable }) => {
      await consumeReadable(params.body);
      return {
        key: 'unused',
        accessUrl: { bucket: 'private', key: 'unused', url: 'https://s3.example.com/unused' }
      };
    });

    await expect(
      normalize(
        [{ role: 'user', content: [{ type: 'image_url', image_url: { url: localUrl } }] }],
        { maxFileAmount: 5, maxBytesPerFile: 20 }
      )
    ).rejects.toThrow('Image size exceeds limit');
    expect(destroySpy).toHaveBeenCalled();

    mocks.openS3DownloadStream.mockResolvedValueOnce({
      stream: Readable.from([Buffer.from('%PDF-1.7')]),
      filename: 'doc.pdf',
      contentType: 'application/pdf',
      contentLength: 8
    });

    await expect(
      normalize([{ role: 'user', content: [{ type: 'image_url', image_url: { url: localUrl } }] }])
    ).rejects.toThrow('Unsupported image content type');
    expect(mocks.uploadChatFile).toHaveBeenCalledTimes(1);
  });

  it('bounds concurrent verifications and transfers and stops dispatching on fatal error', async () => {
    const urls = Array.from({ length: 10 }, (_, idx) =>
      createV2SignedUrl(
        new Date(Date.now() + 30 * 60 * 1000),
        `alias${String(idx).padStart(11, '0')}`
      )
    );
    let inFlightVerify = 0;
    let maxInFlightVerify = 0;
    let inFlightTransfer = 0;
    let maxInFlightTransfer = 0;

    mocks.verifyS3DownloadAccess.mockImplementation(async (alias: string) => {
      inFlightVerify += 1;
      maxInFlightVerify = Math.max(maxInFlightVerify, inFlightVerify);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlightVerify -= 1;
      return {
        bucketName: S3Buckets.private,
        objectKey: `chat/app/507f1f77bcf86cd799439011/user-2/other-chat/${alias}.png`,
        filename: `${alias}.png`,
        responseContentType: 'image/png',
        expiresAt: new Date(Date.now() + 30 * 60 * 1000)
      };
    });

    mocks.openS3DownloadStream.mockImplementation(async () => {
      inFlightTransfer += 1;
      maxInFlightTransfer = Math.max(maxInFlightTransfer, inFlightTransfer);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlightTransfer -= 1;
      return {
        stream: Readable.from([PNG_HEADER]),
        filename: 'photo.png',
        contentType: 'image/png',
        contentLength: PNG_HEADER.length
      };
    });

    mocks.uploadChatFile.mockImplementation(async (params: { body: Readable }) => {
      await consumeReadable(params.body);
      return {
        key: 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/image_123456.jpg',
        accessUrl: {
          bucket: 'private',
          key: 'chat/app/507f1f77bcf86cd799439011/user-1/chat-1/image_123456.jpg',
          url: 'https://s3.example.com/image.jpg'
        }
      };
    });

    await normalize([
      {
        role: 'user',
        content: urls.map((url) => ({ type: 'image_url', image_url: { url } }))
      }
    ]);

    expect(maxInFlightVerify).toBeLessThanOrEqual(4);
    expect(maxInFlightTransfer).toBeLessThanOrEqual(4);
    expect(mocks.uploadChatFile).toHaveBeenCalledTimes(10);

    // 基础设施异常时停止继续派发剩余验签并向上抛出
    mocks.verifyS3DownloadAccess.mockReset();
    let verifyStarted = 0;
    const infraError = new Error('Mongo down');
    mocks.verifyS3DownloadAccess.mockImplementation(async () => {
      verifyStarted += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw infraError;
    });

    await expect(
      normalize([
        {
          role: 'user',
          content: urls.map((url) => ({ type: 'image_url', image_url: { url } }))
        }
      ])
    ).rejects.toBe(infraError);
    expect(verifyStarted).toBeLessThan(urls.length);
  });

  it('drops confirmed-invalid local signed URLs (expired, revoked, missing object) while keeping text and external URLs', async () => {
    const expiredUrl = createV2SignedUrl(new Date(Date.now() - 10 * 60 * 1000), 'expiredAlias0001');
    const revokedUrl = createV2SignedUrl(new Date(Date.now() + 30 * 60 * 1000), 'revokedAlias0002');
    const missingObjectUrl = createV2SignedUrl(
      new Date(Date.now() + 30 * 60 * 1000),
      'missingAlias0003'
    );
    const externalUrl = 'https://example.com/public-photo.png';

    mocks.verifyS3DownloadAccess.mockImplementation(async (alias: string) => {
      if (alias.includes('revokedAlias0002')) {
        throw new S3AccessLinkError(S3AccessLinkErrCode.downloadAliasRevoked);
      }
      return {
        bucketName: S3Buckets.private,
        objectKey: 'chat/app/507f1f77bcf86cd799439011/user-2/other-chat/missing.png',
        filename: 'missing.png',
        responseContentType: 'image/png',
        expiresAt: new Date(Date.now() + 30 * 60 * 1000)
      };
    });
    mocks.openS3DownloadStream.mockRejectedValueOnce(CommonErrEnum.fileNotFound);

    const normalized = await normalize([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'history' },
          { type: 'image_url', image_url: { url: expiredUrl } },
          { type: 'image_url', image_url: { url: revokedUrl } },
          { type: 'image_url', image_url: { url: missingObjectUrl } },
          { type: 'image_url', image_url: { url: externalUrl } }
        ]
      },
      {
        role: 'assistant',
        content: 'ack'
      },
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: revokedUrl } }]
      }
    ]);

    expect(normalized).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'history' },
          { type: 'image_url', image_url: { url: externalUrl } }
        ]
      },
      {
        role: 'assistant',
        content: 'ack'
      },
      {
        role: 'user',
        content: [{ type: 'text', text: 'null' }]
      }
    ]);
    // 已过期短链纯本地跳过不查库；吊销与缺失对象各验签一次（跨消息按别名去重）
    expect(mocks.verifyS3DownloadAccess).toHaveBeenCalledTimes(2);
    expect(mocks.uploadChatFile).not.toHaveBeenCalled();

    // 经真实 API 转换 GPTMessages2Chats：带历史多轮与单轮纯失效图请求均保留最后的 Human 轮次，不会 pop 错位
    const multiTurnChats = GPTMessages2Chats({ messages: normalized });
    expect(multiTurnChats).toHaveLength(3);
    expect(multiTurnChats.at(-1)?.obj).toBe(ChatRoleEnum.Human);

    mocks.verifyS3DownloadAccess.mockRejectedValueOnce(
      new S3AccessLinkError(S3AccessLinkErrCode.downloadAliasRevoked)
    );
    const singleTurnNormalized = await normalize([
      {
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: revokedUrl } }]
      }
    ]);
    const singleTurnChats = GPTMessages2Chats({ messages: singleTurnNormalized });
    expect(singleTurnChats).toHaveLength(1);
    expect(singleTurnChats.at(-1)?.obj).toBe(ChatRoleEnum.Human);

    // 透传模式与 base64 模式下经 loadRequestMessages 出站：失效本地短链均已清除，纯图占位退化为 'null'
    getTestInstanceConfig().feature.multipleDataToBase64 = false;
    const passthroughOutbound = await loadRequestMessages({
      messages: normalized,
      useVision: true
    });
    expect(passthroughOutbound).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'history' },
          { type: 'image_url', image_url: { url: externalUrl } }
        ]
      },
      { role: 'assistant', content: 'ack' },
      { role: 'user', content: 'null' }
    ]);

    // 仅含失效本地短链的消息在 multipleDataToBase64=true 下也不会触发 Cannot load image 报错
    getTestInstanceConfig().feature.multipleDataToBase64 = true;
    const base64Outbound = await loadRequestMessages({
      messages: [normalized[2]],
      useVision: true
    });
    expect(base64Outbound).toEqual([{ role: 'user', content: 'null' }]);
  });
});
