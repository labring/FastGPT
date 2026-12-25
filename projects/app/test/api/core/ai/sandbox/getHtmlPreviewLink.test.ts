import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authSandboxRuntimeSession: vi.fn(),
  buildSandboxClientQueryFromChatSource: vi.fn(),
  createSandboxPreviewFileUrl: vi.fn(),
  getFileInfo: vi.fn(),
  getSandboxClient: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: vi.fn((handler) => handler)
}));

vi.mock('@/service/core/sandbox/access', () => ({
  authSandboxRuntimeSession: mocks.authSandboxRuntimeSession
}));

vi.mock('@fastgpt/service/core/ai/sandbox/interface/runtime', () => ({
  buildSandboxClientQueryFromChatSource: mocks.buildSandboxClientQueryFromChatSource
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/client', () => ({
  getSandboxClient: mocks.getSandboxClient
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/preview', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@fastgpt/service/core/ai/sandbox/application/preview')
  >()),
  createSandboxPreviewFileUrl: mocks.createSandboxPreviewFileUrl
}));

import apiHandler from '@/pages/api/core/ai/sandbox/getHtmlPreviewLink';
import { SandboxPreviewSessionLimitError } from '@fastgpt/service/core/ai/sandbox/application/preview';

const handler = apiHandler as (
  req: Parameters<typeof apiHandler>[0]
) => ReturnType<typeof apiHandler>;
const sandboxId = 'app-0123456789abcdef';

const createReq = (filePath = 'dist/index.html') =>
  ({
    body: {
      appId: '507f1f77bcf86cd799439011',
      chatId: 'chat-1',
      filePath
    }
  }) as any;

describe('sandbox getHtmlPreviewLink API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authSandboxRuntimeSession.mockResolvedValue({
      uid: 'user-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011'
    });
    mocks.buildSandboxClientQueryFromChatSource.mockReturnValue({
      sandboxId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011',
      userId: 'user-1',
      chatId: 'chat-1'
    });
    mocks.getFileInfo.mockResolvedValue(
      new Map([
        [
          '/home/sandbox/workspace/sessions/chat-1/dist/index.html',
          { isDirectory: false, isFile: true }
        ],
        ['/home/sandbox/workspace/dist/index.html', { isDirectory: false, isFile: true }]
      ])
    );
    mocks.getSandboxClient.mockResolvedValue({
      runWithRecovery: vi.fn(async (fn: () => Promise<unknown>) => fn()),
      opensandbox: { getFileInfo: mocks.getFileInfo }
    });
    mocks.createSandboxPreviewFileUrl.mockResolvedValue(
      'https://agent-proxy.example.com/preview/a12345678901234567890123/dist/index.html'
    );
  });

  it('returns a direct proxy URL without reading or uploading the HTML file', async () => {
    const req = createReq();

    const result = await handler(req);

    expect(mocks.authSandboxRuntimeSession).toHaveBeenCalledWith({
      req,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011',
      chatId: 'chat-1',
      outLinkAuthData: undefined,
      per: ReadPermissionVal
    });
    expect(mocks.getFileInfo).toHaveBeenCalledWith([
      '/home/sandbox/workspace/sessions/chat-1/dist/index.html'
    ]);
    expect(mocks.createSandboxPreviewFileUrl).toHaveBeenCalledWith({
      context: {
        sandboxId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439011',
        userId: 'user-1',
        chatId: 'chat-1'
      },
      relativePath: 'sessions/chat-1/dist/index.html'
    });
    expect(result).toBe(
      'https://agent-proxy.example.com/preview/a12345678901234567890123/dist/index.html'
    );
  });

  it.each([
    {
      target: { skillId: '507f1f77bcf86cd799439012' },
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: '507f1f77bcf86cd799439012',
      expectedRelativePath: 'dist/index.html'
    },
    {
      target: { appId: '507f1f77bcf86cd799439011', sourceType: ChatSourceTypeEnum.workflowBuilder },
      sourceType: ChatSourceTypeEnum.workflowBuilder,
      sourceId: '507f1f77bcf86cd799439011',
      expectedRelativePath: 'sessions/chat-1/dist/index.html'
    },
    {
      target: { outLinkAuthData: { shareId: 'share-1', outLinkUid: 'visitor-1' } },
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'authorized-shared-app',
      expectedRelativePath: 'sessions/chat-1/dist/index.html'
    }
  ])(
    'uses authorized $sourceType identity when creating preview sessions',
    async ({ target, sourceType, sourceId, expectedRelativePath }) => {
      const req = {
        ...createReq(),
        body: { ...target, chatId: 'chat-1', filePath: 'dist/index.html' }
      } as any;
      mocks.authSandboxRuntimeSession.mockResolvedValueOnce({
        uid: 'authorized-owner',
        sourceType,
        sourceId
      });
      const query = {
        sandboxId,
        sourceType,
        sourceId,
        userId: 'authorized-owner',
        chatId: 'chat-1'
      };
      mocks.buildSandboxClientQueryFromChatSource.mockReturnValueOnce(query);
      await handler(req);
      expect(mocks.authSandboxRuntimeSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceType,
          sourceId: 'outLinkAuthData' in target ? undefined : sourceId
        })
      );
      expect(mocks.buildSandboxClientQueryFromChatSource).toHaveBeenCalledExactlyOnceWith({
        sourceType,
        sourceId,
        userId: 'authorized-owner',
        chatId: 'chat-1'
      });
      expect(mocks.getSandboxClient).toHaveBeenCalledExactlyOnceWith(query);
      expect(mocks.createSandboxPreviewFileUrl).toHaveBeenCalledWith({
        context: query,
        relativePath: expectedRelativePath
      });
    }
  );

  it('does not access a sandbox or issue a token when authorization fails', async () => {
    const error = new Error('unAuthChat');
    mocks.authSandboxRuntimeSession.mockRejectedValueOnce(error);
    await expect(handler(createReq())).rejects.toBe(error);
    expect(mocks.buildSandboxClientQueryFromChatSource).not.toHaveBeenCalled();
    expect(mocks.getSandboxClient).not.toHaveBeenCalled();
    expect(mocks.getFileInfo).not.toHaveBeenCalled();
    expect(mocks.createSandboxPreviewFileUrl).not.toHaveBeenCalled();
  });

  it('fails fast with HTTP 400 before getSandboxClient on malformed, absolute, traversal or root preview paths', async () => {
    for (const invalidPath of [
      '/home/sandbox/workspace/sessions/chat-1/index.html',
      '../other-chat/index.html',
      'a\\b.html',
      'dist//index.html',
      'dist/./index.html',
      'a\x00.html'
    ]) {
      await expect(handler(createReq(invalidPath))).rejects.toMatchObject({
        statusCode: 400
      });
    }

    // skillEdit 下 '.' 或空相对路径解析为工作区根，也必须在唤醒沙盒前以 HTTP 400 拒绝。
    for (const skillRootPath of ['.', '']) {
      mocks.authSandboxRuntimeSession.mockResolvedValueOnce({
        uid: 'skillEdit',
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: '507f1f77bcf86cd799439012'
      });
      const skillCtx = createNextHttpContext({
        body: {
          skillId: '507f1f77bcf86cd799439012',
          chatId: 'edit-debug',
          filePath: skillRootPath
        }
      });
      await expect(handler(skillCtx.req)).rejects.toMatchObject({
        statusCode: 400
      });
    }

    expect(mocks.getSandboxClient).not.toHaveBeenCalled();
    expect(mocks.getFileInfo).not.toHaveBeenCalled();
  });

  it('rejects missing files, directories and non-HTML file extensions', async () => {
    mocks.getFileInfo.mockResolvedValueOnce(new Map());
    await expect(handler(createReq())).rejects.toMatchObject({
      statusCode: 400,
      message: 'HTML file does not exist'
    });

    mocks.getFileInfo.mockResolvedValueOnce(
      new Map([['/home/sandbox/workspace/sessions/chat-1/dist/index.html', { isDirectory: true }]])
    );
    await expect(handler(createReq())).rejects.toMatchObject({
      statusCode: 400,
      message: 'HTML file does not exist'
    });

    mocks.getFileInfo.mockResolvedValueOnce(
      new Map([
        [
          '/home/sandbox/workspace/sessions/chat-1/dist/readme.txt',
          { isDirectory: false, isFile: true }
        ]
      ])
    );
    await expect(handler(createReq('dist/readme.txt'))).rejects.toMatchObject({
      statusCode: 400,
      message: 'File is not an HTML file'
    });
    expect(mocks.createSandboxPreviewFileUrl).not.toHaveBeenCalled();
  });

  it('returns 429 when the sandbox already has 500 active preview sessions', async () => {
    mocks.createSandboxPreviewFileUrl.mockRejectedValueOnce(new SandboxPreviewSessionLimitError());

    await expect(handler(createReq())).rejects.toMatchObject({
      statusCode: 429,
      message: 'Too many active preview links for this sandbox'
    });
  });
});
