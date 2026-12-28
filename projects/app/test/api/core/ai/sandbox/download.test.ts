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
  const result = await StreamCall(download, { body });
  expect(result.buffer).toEqual(bytes);
  expect(result.headers['Content-Type']).toBe('application/octet-stream');
  await expect(StreamCall(download, { body })).rejects.toMatchObject({ statusCode: 400 });
  expect(readFileStream).toHaveBeenCalledOnce();
});
it('rejects sandbox replacement between signing and download', async () => {
  const session = { teamId: 'team', uid: 'user', sourceType: 'app', sourceId: body.appId };
  for (const id of ['first', 'replacement'])
    mocks.getClient.mockResolvedValueOnce({ session, sandbox: { getSandboxId: () => id } });
  mocks.resolveTarget.mockResolvedValue({ providerPath: 'sample', isDirectory: true });
  let payload: string | null = null;
  const save = vi.spyOn(redisCacheAdapter, 'set').mockImplementation(async ({ value }) => {
    payload = value;
  });
  const consume = vi
    .spyOn(redisCacheAdapter, 'getAndDelete')
    .mockImplementation(async () => payload);
  try {
    await expect(StreamCall(withDownloadTicket(sign, exportDirectory), { body })).rejects.toBe(
      'archiveInvalidTicket'
    );
    expect(consume).toHaveBeenCalledOnce();
    expect(mocks.addDirectoryToArchive).not.toHaveBeenCalled();
  } finally {
    save.mockRestore();
    consume.mockRestore();
  }
});
