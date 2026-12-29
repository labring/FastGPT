import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { StreamCall } from '@test/utils/request';
import { withDownloadTicket } from '@test/utils/exportDownload';
import download from '@/pages/api/core/ai/sandbox/download';
import sign from '@/pages/api/core/ai/sandbox/export/getDownloadTicket';
import { createStreamingNextHttpContext } from '@test/utils/httpFixture';
import { createTestSandboxPair } from '@fastgpt/service/test/core/ai/sandbox/application/runtime/testFixtures';
import type { addDirectoryToArchive } from '@fastgpt/service/core/ai/sandbox/application/file';
import exportDirectory, { writeDirectoryArchiveResponse } from '@/pages/api/core/ai/sandbox/export';
import { ZipArchive } from 'archiver';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getClient: vi.fn(),
  resolveTarget: vi.fn(),
  addDirectoryToArchive: vi.fn<typeof addDirectoryToArchive>()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: vi.fn((handler) => handler)
}));

vi.mock('@/service/core/sandbox/runtime', () => ({ getAuthorizedSandboxClient: mocks.getClient }));

vi.mock('@fastgpt/service/core/ai/sandbox/application/file', () => ({
  addDirectoryToArchive: mocks.addDirectoryToArchive,
  resolveSandboxDownloadTarget: mocks.resolveTarget
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe('writeDirectoryArchiveResponse', () => {
  function createDownload() {
    const { res, getRawResponseText } = createStreamingNextHttpContext();
    const { sandboxClient: sandbox } = createTestSandboxPair();
    const archive = new ZipArchive();
    const write = () =>
      writeDirectoryArchiveResponse({ sandbox, archive, res, path: '/workspace' });
    return { res, archive, write, getRawResponseText };
  }

  it('streams a finalized ZIP through the HTTP response', async () => {
    const { res, write, getRawResponseText } = createDownload();
    mocks.addDirectoryToArchive.mockImplementationOnce(async ({ archive, dirPath }) => {
      expect(dirPath).toBe('/workspace');
      archive.append(Readable.from(['hello']), { name: 'sample.txt' });
    });
    await write();
    expect(res.writableFinished).toBe(true);
    expect(getRawResponseText()).toContain('sample.txt');
    expect(getRawResponseText()).toContain('PK\x05\x06');
  });

  it.each(['error', 'close'])(
    'cancels the directory reader on response %s and removes listeners',
    async (event) => {
      const { res, archive, write } = createDownload();
      const finalize = vi.spyOn(archive, 'finalize');
      const outputError = new Error('connection failed');
      const errorListeners = res.listenerCount('error');
      const closeListeners = res.listenerCount('close');
      mocks.addDirectoryToArchive.mockImplementationOnce(async ({ signal }) => {
        if (event === 'error') {
          expect(() => res.emit('error', outputError)).not.toThrow();
          expect(signal?.reason).toBe(outputError);
        } else {
          const closed = once(res, 'close');
          res.destroy();
          await closed;
          expect(signal?.aborted).toBe(true);
        }
      });
      if (event === 'error') await expect(write()).rejects.toBe(outputError);
      else await expect(write()).rejects.toMatchObject({ name: 'AbortError' });
      expect(finalize).not.toHaveBeenCalled();
      expect(archive.destroyed).toBe(true);
      expect(res.listenerCount('error')).toBe(errorListeners);
      expect(res.listenerCount('close')).toBe(closeListeners);
    }
  );

  it('rejects archive errors instead of throwing from the event listener', async () => {
    const { archive, write } = createDownload();
    const archiveError = new Error('zip failed');
    mocks.addDirectoryToArchive.mockImplementationOnce(async ({ signal }) => {
      expect(() => archive.emit('error', archiveError)).not.toThrow();
      expect(signal?.reason).toBe(archiveError);
    });
    await expect(write()).rejects.toBe(archiveError);
    expect(archive.destroyed).toBe(true);
  });
});

const body = { appId: '507f1f77bcf86cd799439013', chatId: 'session', path: 'sample' };
it('returns exact single file bytes and refuses directories on the original POST', async () => {
  const bytes = Buffer.from([255, 0, 1, 128, 13, 10]);
  const readFileStream = vi.fn(() => [bytes]);
  mocks.getClient.mockResolvedValue({ sandbox: { opensandbox: { readFileStream } } });
  mocks.resolveTarget
    .mockResolvedValueOnce({ providerPath: 'sample', isDirectory: false, size: bytes.length })
    .mockResolvedValueOnce({ providerPath: 'sample', isDirectory: true });
  const result = await StreamCall(download, { method: 'POST', body });
  expect(result.buffer).toEqual(bytes);
  expect(result.headers['Content-Type']).toBe('application/octet-stream');
  await expect(StreamCall(download, { method: 'POST', body })).rejects.toMatchObject({
    statusCode: 400
  });
  expect(readFileStream).toHaveBeenCalledOnce();
});
it('rejects unsupported methods and missing file metadata before opening a download', async () => {
  await expect(StreamCall(download, { method: 'GET', body })).rejects.toMatchObject({
    statusCode: 405
  });
  expect(mocks.getClient).not.toHaveBeenCalled();
  mocks.getClient.mockResolvedValue({ sandbox: {} });
  mocks.resolveTarget.mockResolvedValue({ providerPath: 'sample' });
  for (const route of [download, sign]) {
    await expect(StreamCall(route, { method: 'POST', body })).rejects.toMatchObject({
      statusCode: 404
    });
  }
  expect(mocks.addDirectoryToArchive).not.toHaveBeenCalled();
});

describe('directory download tickets', () => {
  beforeEach(() => {
    let payload: string | null = null;
    vi.spyOn(redisCacheAdapter, 'set').mockImplementation(async ({ value }) => {
      payload = value;
    });
    vi.spyOn(redisCacheAdapter, 'getAndDelete').mockImplementation(async () => {
      const saved = payload;
      payload = null;
      return saved;
    });
    return () => vi.restoreAllMocks();
  });

  it.each([
    ['/work/sessions/session/', '/work/sessions/session', 'workspace'],
    ['./reports/.', '/work/sessions/session/reports', 'reports']
  ])(
    'uses the verified directory for the ZIP name and contents of %s',
    async (path, providerPath, name) => {
      const session = { teamId: 'team', uid: 'user', sourceType: 'app', sourceId: body.appId };
      const sandbox = {
        getSandboxId: () => 'same',
        getRuntimePaths: () => ({
          workspaceRoot: '/work',
          sessionWorkDirectory: '/work/sessions/session'
        })
      };
      mocks.getClient.mockResolvedValue({ session, sandbox });
      mocks.resolveTarget.mockResolvedValue({ providerPath, isDirectory: true });
      const result = await StreamCall(withDownloadTicket(sign, exportDirectory), {
        body: { ...body, path }
      });
      expect(result.headers['Content-Disposition']).toContain(name + '-');
      expect(mocks.addDirectoryToArchive).toHaveBeenCalledWith(
        expect.objectContaining({ dirPath: providerPath })
      );
    }
  );

  it('downloads an anonymous directory with a stale site cookie using only the verified visitor on GET', async () => {
    const { sandboxClient: sandbox } = createTestSandboxPair();
    const session = {
      teamId: 'team',
      tmbId: 'publisher',
      uid: 'visitor',
      shareId: 'link',
      sourceType: 'app',
      sourceId: body.appId
    };
    mocks.getClient.mockResolvedValue({ session, sandbox });
    mocks.resolveTarget.mockResolvedValue({ providerPath: 'sample', isDirectory: true });
    const result = await StreamCall(withDownloadTicket(sign, exportDirectory), {
      headers: { cookie: 'fastgpt_access_token=expired' },
      body: {
        chatId: body.chatId,
        path: body.path,
        outLinkAuthData: { shareId: 'share', outLinkUid: 'raw-uid' }
      }
    });
    expect(mocks.getClient).toHaveBeenCalledTimes(2);
    expect(mocks.getClient.mock.calls[1][0]).toMatchObject({
      verifiedShare: { shareId: 'share', uid: session.uid },
      exportDirectory: true
    });
    expect(mocks.getClient.mock.calls[1][0]).not.toHaveProperty('outLinkAuthData');
    expect(result.headers['Content-Type']).toBe('application/zip');
    expect(result.buffer.includes(Buffer.from('PK\x05\x06'))).toBe(true);
  });

  it('rejects sandbox replacement between signing and download', async () => {
    const session = { teamId: 'team', uid: 'user', sourceType: 'app', sourceId: body.appId };
    for (const id of ['first', 'replacement'])
      mocks.getClient.mockResolvedValueOnce({ session, sandbox: { getSandboxId: () => id } });
    mocks.resolveTarget.mockResolvedValue({ providerPath: 'sample', isDirectory: true });
    await expect(StreamCall(withDownloadTicket(sign, exportDirectory), { body })).rejects.toBe(
      'archiveInvalidTicket'
    );
    expect(redisCacheAdapter.getAndDelete).toHaveBeenCalledOnce();
    expect(mocks.addDirectoryToArchive).not.toHaveBeenCalled();
  });
});
