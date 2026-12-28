import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { StreamCall } from '@test/utils/request';
import { withDownloadTicket } from '@test/utils/exportDownload';
import download from '@/pages/api/core/ai/sandbox/download';
import sign from '@/pages/api/core/ai/sandbox/export/getDownloadTicket';
import type { NextApiResponse } from 'next';
import type { SandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import { Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getClient: vi.fn(),
  resolveTarget: vi.fn(),
  addDirectoryToArchive: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: vi.fn((handler) => handler)
}));

vi.mock('@/service/core/sandbox/runtime', () => ({ getAuthorizedSandboxClient: mocks.getClient }));

vi.mock('@fastgpt/service/core/ai/sandbox/application/file', () => ({
  addDirectoryToArchive: mocks.addDirectoryToArchive,
  resolveSandboxDownloadTarget: mocks.resolveTarget
}));

class FakeArchive extends EventEmitter {
  pipe = vi.fn((res: Writable) => res.end());
  unpipe = vi.fn();
  finalize = vi.fn(async () => undefined);
  destroy = vi.fn();
}

import exportDirectory, { writeDirectoryArchiveResponse } from '@/pages/api/core/ai/sandbox/export';

beforeEach(() => {
  vi.clearAllMocks();
});
describe('writeDirectoryArchiveResponse', () => {
  it('pipes and finalizes the directory archive', async () => {
    const archive = new FakeArchive();
    const res = new Writable() as NextApiResponse;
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
      archivePath: '',
      signal: expect.any(AbortSignal)
    });
    expect(archive.finalize).toHaveBeenCalledTimes(1);
    expect(archive.destroy).not.toHaveBeenCalled();
  });

  it('cancels the directory reader on response errors and removes its listeners', async () => {
    const archive = new FakeArchive();
    const res = new Writable() as NextApiResponse;
    const outputError = new Error('connection failed');
    mocks.addDirectoryToArchive.mockImplementationOnce(async ({ signal }) => {
      res.emit('error', outputError);
      expect(signal.reason).toBe(outputError);
    });
    await expect(
      writeDirectoryArchiveResponse({
        sandbox: {} as SandboxClient,
        archive: archive as any,
        res,
        path: '/workspace'
      })
    ).rejects.toBe(outputError);
    expect(archive.finalize).not.toHaveBeenCalled();
    expect(res.listenerCount('error')).toBe(0);
  });

  it('rejects archive errors instead of throwing from the event listener', async () => {
    const archive = new FakeArchive();
    const res = new Writable() as NextApiResponse;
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
