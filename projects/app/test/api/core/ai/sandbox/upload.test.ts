import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import * as sandboxEventsModule from '@fastgpt/service/core/ai/sandbox/observability/events';

const mocks = vi.hoisted(() => ({
  assertDockerSandboxWorkspaceWritable: vi.fn(),
  authSandboxRuntimeSession: vi.fn(),
  buildSandboxClientQueryFromChatSource: vi.fn(),
  createDirectories: vi.fn(),
  enqueueSandboxDiskCheck: vi.fn(),
  getAgentSandboxDiskBytes: vi.fn(),
  getSandboxClient: vi.fn(),
  resolveRuntimePath: vi.fn(),
  writeFiles: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: vi.fn((handler) => handler)
}));

vi.mock('@/service/core/sandbox/access', () => ({
  authSandboxRuntimeSession: mocks.authSandboxRuntimeSession
}));

vi.mock('@fastgpt/service/core/ai/sandbox/config', () => ({
  getAgentSandboxDiskBytes: mocks.getAgentSandboxDiskBytes
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/quota', async () => {
  const actual = await vi.importActual<
    typeof import('@fastgpt/service/core/ai/sandbox/application/quota')
  >('@fastgpt/service/core/ai/sandbox/application/quota');
  return {
    ...actual,
    assertDockerSandboxWorkspaceWritable: mocks.assertDockerSandboxWorkspaceWritable
  };
});

vi.mock('@fastgpt/service/core/ai/sandbox/application/diskCheck', () => ({
  enqueueSandboxDiskCheck: mocks.enqueueSandboxDiskCheck
}));

vi.mock('@fastgpt/service/core/ai/sandbox/interface/runtime', () => ({
  buildSandboxClientQueryFromChatSource: mocks.buildSandboxClientQueryFromChatSource
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/client', () => ({
  getSandboxClient: mocks.getSandboxClient
}));

import handler from '@/pages/api/core/ai/sandbox/upload';

const createReq = (headers: Record<string, string> = {}) =>
  Object.assign(Readable.from([new Uint8Array([1, 2]), new Uint8Array([3, 4])]), {
    body: undefined,
    query: {
      appId: '507f1f77bcf86cd799439011',
      chatId: 'chat-1',
      path: 'uploads/a.txt'
    },
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': '4',
      ...headers
    }
  }) as any;

/** 消费 provider 收到的 Web Stream，验证路由传递的是实际文件字节。 */
const readWebStream = async (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
};

describe('sandbox upload API', () => {
  let uploadedContent: Buffer;

  beforeEach(() => {
    vi.clearAllMocks();
    uploadedContent = Buffer.alloc(0);
    mocks.getAgentSandboxDiskBytes.mockReturnValue(10 * 1024 * 1024);
    mocks.assertDockerSandboxWorkspaceWritable.mockResolvedValue(undefined);
    mocks.authSandboxRuntimeSession.mockResolvedValue({
      uid: 'user-1',
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011'
    });
    mocks.buildSandboxClientQueryFromChatSource.mockReturnValue({ sandboxId: 'sandbox-1' });
    mocks.writeFiles.mockImplementation(async ([entry]) => {
      uploadedContent = await readWebStream(entry.data);
      return [{ path: entry.path, bytesWritten: uploadedContent.length, error: null }];
    });
    mocks.resolveRuntimePath.mockImplementation(
      (path: string, options?: { allowAbsolutePath?: boolean }) => {
        if (path.startsWith('/') && !options?.allowAbsolutePath) {
          throw new Error('Absolute sandbox paths are not allowed');
        }
        return `/workspace/sessions/chat-1/${path}`;
      }
    );
    mocks.getSandboxClient.mockResolvedValue({
      opensandbox: {
        sandboxId: 'sandbox-1',
        workspaceClaimName: 'claim-1',
        sourceType: ChatSourceTypeEnum.app,
        createDirectories: mocks.createDirectories,
        writeFiles: mocks.writeFiles
      },
      getEventContext: () => ({
        sandboxId: 'sandbox-1',
        instanceId: 'remote-1',
        claimName: 'claim-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439011',
        teamId: 'team-1',
        userId: 'user-1'
      }),
      runWithRecovery: vi.fn(async (fn: () => Promise<unknown>) => fn()),
      resolveRuntimePath: mocks.resolveRuntimePath
    });
  });

  it('streams the raw request body to the sandbox after write auth', async () => {
    const req = createReq();

    await expect(handler(req, {} as any)).resolves.toEqual({
      path: 'uploads/a.txt',
      bytesWritten: 4
    });

    expect(mocks.authSandboxRuntimeSession).toHaveBeenCalledWith({
      req,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011',
      chatId: 'chat-1',
      outLinkAuthData: undefined,
      per: WritePermissionVal
    });
    expect(mocks.getAgentSandboxDiskBytes).toHaveBeenCalledWith(ChatSourceTypeEnum.app);
    expect(mocks.buildSandboxClientQueryFromChatSource).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011',
      userId: 'user-1',
      chatId: 'chat-1'
    });
    expect(mocks.assertDockerSandboxWorkspaceWritable).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sandboxId: 'sandbox-1',
        instanceId: 'remote-1',
        claimName: 'claim-1',
        teamId: 'team-1',
        userId: 'user-1'
      })
    );
    expect(mocks.createDirectories).toHaveBeenCalledWith(['/workspace/sessions/chat-1/uploads']);
    expect(mocks.writeFiles).toHaveBeenCalledWith([
      {
        path: '/workspace/sessions/chat-1/uploads/a.txt',
        data: expect.any(ReadableStream)
      }
    ]);
    expect(uploadedContent).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(mocks.authSandboxRuntimeSession.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.writeFiles.mock.invocationCallOrder[0]
    );
    expect(mocks.createDirectories.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.writeFiles.mock.invocationCallOrder[0]
    );
    expect(mocks.enqueueSandboxDiskCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: 'sandbox-1',
        workspaceClaimName: 'claim-1',
        sourceType: ChatSourceTypeEnum.app
      })
    );
    expect(mocks.resolveRuntimePath).toHaveBeenCalledWith('uploads/a.txt', {
      allowAbsolutePath: false
    });
  });

  it('fails fast with HTTP 400 before getSandboxClient on invalid app paths while preserving skillEdit behavior', async () => {
    for (const invalidPath of [
      '/home/sandbox/workspace/sessions/chat-1/a.txt',
      '../other/a.txt',
      'a\\b.txt',
      'a\x00.txt'
    ]) {
      const appReq = createReq();
      appReq.query.path = invalidPath;
      await expect(handler(appReq, createReq())).rejects.toMatchObject({
        statusCode: 400
      });
    }
    expect(mocks.getSandboxClient).not.toHaveBeenCalled();
    expect(mocks.writeFiles).not.toHaveBeenCalled();

    mocks.authSandboxRuntimeSession.mockResolvedValueOnce({
      uid: 'skillEdit',
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: '507f1f77bcf86cd799439012'
    });
    const skillReq = createReq();
    skillReq.query = {
      skillId: '507f1f77bcf86cd799439012',
      chatId: 'edit-debug',
      path: '/home/sandbox/workspace/SKILL.md'
    };
    await expect(handler(skillReq, createReq())).resolves.toEqual({
      path: '/home/sandbox/workspace/SKILL.md',
      bytesWritten: 4
    });
    expect(mocks.resolveRuntimePath).toHaveBeenLastCalledWith('/home/sandbox/workspace/SKILL.md', {
      allowAbsolutePath: true
    });
  });

  it('rejects an oversized Content-Length after auth with HTTP 413', async () => {
    mocks.getAgentSandboxDiskBytes.mockReturnValue(3);
    const req = createReq();

    await expect(handler(req, {} as any)).rejects.toMatchObject({
      statusCode: 413,
      message: 'File exceeds maximum allowed size'
    });

    expect(mocks.authSandboxRuntimeSession).toHaveBeenCalledTimes(1);
    expect(mocks.getSandboxClient).not.toHaveBeenCalled();
    expect(mocks.writeFiles).not.toHaveBeenCalled();
    expect(mocks.enqueueSandboxDiskCheck).not.toHaveBeenCalled();
  });

  it('rejects upload before writing when Docker disk quota is exceeded', async () => {
    mocks.assertDockerSandboxWorkspaceWritable.mockRejectedValueOnce(
      new Error('disk quota exceeded')
    );
    const req = createReq();

    await expect(handler(req, {} as any)).rejects.toThrow('disk quota exceeded');

    expect(mocks.createDirectories).not.toHaveBeenCalled();
    expect(mocks.writeFiles).not.toHaveBeenCalled();
    expect(mocks.enqueueSandboxDiskCheck).not.toHaveBeenCalled();
  });

  it('maps ENOSPC on mkdir and write failure to agentSandboxDiskQuotaExceeded with full attribution context', async () => {
    const recordSpy = vi
      .spyOn(sandboxEventsModule, 'recordSandboxDiskQuotaEvent')
      .mockImplementation(() => undefined);
    const expectedContext = {
      sandboxId: 'sandbox-1',
      claimName: 'claim-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011',
      teamId: 'team-1',
      userId: 'user-1'
    };

    try {
      mocks.createDirectories.mockRejectedValueOnce(
        new Error('mkdir /workspace/sessions/chat-1/uploads: no space left on device')
      );
      await expect(handler(createReq(), {} as any)).rejects.toThrowError(
        new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded)
      );
      expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining(expectedContext));

      recordSpy.mockClear();
      mocks.writeFiles.mockResolvedValueOnce([
        {
          path: '/workspace/sessions/chat-1/uploads/a.txt',
          bytesWritten: 0,
          error: new Error('write error: no space left on device')
        }
      ]);

      await expect(handler(createReq(), {} as any)).rejects.toThrowError(
        new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded)
      );
      expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining(expectedContext));
      expect(mocks.enqueueSandboxDiskCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          sandboxId: 'sandbox-1',
          workspaceClaimName: 'claim-1',
          sourceType: ChatSourceTypeEnum.app
        })
      );
    } finally {
      recordSpy.mockRestore();
    }
  });
});
