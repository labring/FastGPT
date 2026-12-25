import { EventEmitter } from 'node:events';
import type { NextApiResponse } from 'next';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { SandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import { createNextHttpContext, createStreamingNextHttpContext } from '@test/utils/httpFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  addDirectoryToArchive: vi.fn(),
  authSandboxRuntimeSession: vi.fn(),
  buildSandboxClientQueryFromChatSource: vi.fn(),
  getSandboxClient: vi.fn(),
  resolveSandboxDownloadTarget: vi.fn()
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

vi.mock('@fastgpt/service/core/ai/sandbox/application/file', () => ({
  addDirectoryToArchive: mocks.addDirectoryToArchive,
  resolveSandboxDownloadTarget: mocks.resolveSandboxDownloadTarget
}));

class FakeArchive extends EventEmitter {
  pipe = vi.fn();
  finalize = vi.fn(async () => undefined);
  destroy = vi.fn();
}

import downloadHandler, {
  writeDirectoryArchiveResponse
} from '@/pages/api/core/ai/sandbox/download';

describe('writeDirectoryArchiveResponse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('pipes and finalizes the directory archive', async () => {
    const archive = new FakeArchive();
    const res = {} as NextApiResponse;
    const sandbox = {} as SandboxClient;
    mocks.addDirectoryToArchive.mockResolvedValueOnce(undefined);

    await writeDirectoryArchiveResponse({
      sandbox,
      archive: archive as any,
      res,
      path: '/workspace'
    });

    expect(archive.pipe).toHaveBeenCalledWith(res);
    expect(mocks.addDirectoryToArchive).toHaveBeenCalledWith({
      sandbox,
      archive,
      dirPath: '/workspace',
      archivePath: ''
    });
    expect(archive.finalize).toHaveBeenCalledTimes(1);
    expect(archive.destroy).not.toHaveBeenCalled();
  });

  it('rejects archive errors instead of throwing from the event listener', async () => {
    const archive = new FakeArchive();
    const res = {} as NextApiResponse;
    const sandbox = {} as SandboxClient;
    const archiveError = new Error('zip failed');
    mocks.addDirectoryToArchive.mockImplementationOnce(async () => {
      archive.emit('error', archiveError);
    });

    await expect(
      writeDirectoryArchiveResponse({
        sandbox,
        archive: archive as any,
        res,
        path: '/workspace'
      })
    ).rejects.toThrow('zip failed');

    expect(archive.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('sandbox download handler path boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.buildSandboxClientQueryFromChatSource.mockReturnValue({
      sandboxId: 'sandbox-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011',
      userId: 'user-1',
      chatId: 'chat-1'
    });
    mocks.getSandboxClient.mockResolvedValue({
      opensandbox: {
        readFileStream: vi.fn(() =>
          (async function* () {
            yield new TextEncoder().encode('ok');
          })()
        )
      }
    });
  });

  it('fails fast with HTTP 400 before getSandboxClient on invalid app paths and enforces allowAbsolutePath on files and directories', async () => {
    for (const invalidPath of [
      '/home/sandbox/workspace/sessions/chat-1/secret.txt',
      '../other-chat/secret.txt',
      'a\\b.txt',
      'a\x00.txt'
    ]) {
      mocks.authSandboxRuntimeSession.mockResolvedValueOnce({
        uid: 'user-1',
        teamId: 'team-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439011'
      });
      const appCtx = createNextHttpContext({
        body: {
          appId: '507f1f77bcf86cd799439011',
          chatId: 'chat-1',
          path: invalidPath
        }
      });
      await expect(downloadHandler(appCtx.req, appCtx.res)).rejects.toMatchObject({
        statusCode: 400
      });
    }
    expect(mocks.getSandboxClient).not.toHaveBeenCalled();

    // App 目录打包路径同样向 addDirectoryToArchive 透传 allowAbsolutePath: false
    mocks.authSandboxRuntimeSession.mockResolvedValueOnce({
      uid: 'user-1',
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011'
    });
    mocks.resolveSandboxDownloadTarget.mockResolvedValueOnce({
      providerPath: '/home/sandbox/workspace/sessions/chat-1/reports',
      isDirectory: true
    });
    mocks.addDirectoryToArchive.mockResolvedValueOnce(undefined);
    const dirCtx = createStreamingNextHttpContext({
      body: {
        appId: '507f1f77bcf86cd799439011',
        chatId: 'chat-1',
        path: 'reports'
      }
    });
    await downloadHandler(dirCtx.req, dirCtx.res);
    expect(mocks.resolveSandboxDownloadTarget).toHaveBeenLastCalledWith({
      sandbox: expect.anything(),
      path: 'reports',
      allowAbsolutePath: false
    });
    expect(mocks.addDirectoryToArchive).toHaveBeenLastCalledWith(
      expect.objectContaining({
        dirPath: 'reports',
        allowAbsolutePath: false
      })
    );

    // skillEdit 允许工作区内绝对路径
    mocks.authSandboxRuntimeSession.mockResolvedValueOnce({
      uid: 'skillEdit',
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: '507f1f77bcf86cd799439012'
    });
    mocks.resolveSandboxDownloadTarget.mockResolvedValueOnce({
      providerPath: '/home/sandbox/workspace/SKILL.md',
      isDirectory: false,
      size: 2
    });
    const skillCtx = createStreamingNextHttpContext({
      body: {
        skillId: '507f1f77bcf86cd799439012',
        chatId: 'edit-debug',
        path: '/home/sandbox/workspace/SKILL.md'
      }
    });
    await downloadHandler(skillCtx.req, skillCtx.res);
    expect(mocks.resolveSandboxDownloadTarget).toHaveBeenLastCalledWith({
      sandbox: expect.anything(),
      path: '/home/sandbox/workspace/SKILL.md',
      allowAbsolutePath: true
    });
  });
});
