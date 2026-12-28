import type { NextApiRequest, NextApiResponse } from '@fastgpt/next/type';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { StreamCall } from '@test/utils/request';
import { withDownloadTicket } from '@test/utils/exportDownload';
import download from '@/pages/api/core/ai/sandbox/download';
import sign from '@/pages/api/core/ai/sandbox/export/getDownloadTicket';
import { createNextHttpContext, createStreamingNextHttpContext } from '@test/utils/httpFixture';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { createTestSandboxPair } from '@fastgpt/service/test/core/ai/sandbox/application/runtime/testFixtures';
import type { addDirectoryToArchive } from '@fastgpt/service/core/ai/sandbox/application/file';
import exportDirectory, { writeDirectoryArchiveResponse } from '@/pages/api/core/ai/sandbox/export';
import { createApiEntry } from '@fastgpt/service/common/http/entry';
import { apiI18n } from '@/service/middleware/i18n';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  APP_SANDBOX_ENABLED_CHAT_METADATA_KEY,
  SANDBOX_USER_ID_CHAT_METADATA_KEY
} from '@fastgpt/global/core/ai/sandbox/constants';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
import { ZipArchive } from 'archiver';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  authSession: vi.fn(),
  authApp: vi.fn(),
  findChat: vi.fn(),
  getSandboxClient: vi.fn(),
  resolveTarget: vi.fn(),
  addDirectoryToArchive: vi.fn<typeof addDirectoryToArchive>()
}));

vi.unmock('@fastgpt/service/common/logger');
vi.mock('@/service/middleware/entry', () => ({ NextAPI: vi.fn((handler) => handler) }));
vi.mock('@/service/core/sandbox/access', () => ({ authSandboxRuntimeSession: mocks.authSession }));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({ authApp: mocks.authApp }));
vi.mock('@fastgpt/service/support/permission/teamLimit', () => ({
  checkTeamSandboxPermission: vi.fn(async () => undefined)
}));
vi.mock('@fastgpt/dal/db/container', async (i) => {
  const actual = await i<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: (t: Parameters<typeof actual.injectRepo>[0]) =>
      'name' in t && t.name === 'ChatRepository'
        ? { findInitDetailBySourceChatId: mocks.findChat }
        : actual.injectRepo(t)
  };
});
vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/client', async (importOriginal) => ({
  ...(await importOriginal()),
  getSandboxClient: mocks.getSandboxClient
}));
vi.mock('@fastgpt/service/core/ai/sandbox/application/file', async (importOriginal) => ({
  ...(await importOriginal()),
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
const baseSession = { teamId: 'team', uid: 'user', sourceType: 'app', sourceId: body.appId };
it('returns exact single file bytes and refuses directories on the original POST', async () => {
  const bytes = Buffer.from([255, 0, 1, 128, 13, 10]);
  const readFileStream = vi.fn(() => [bytes]);
  mocks.authSession.mockResolvedValue(baseSession);
  mocks.getSandboxClient.mockResolvedValue({ opensandbox: { readFileStream } });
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
  expect(mocks.authSession).not.toHaveBeenCalled();
  expect(mocks.getSandboxClient).not.toHaveBeenCalled();
  mocks.authSession.mockResolvedValue(baseSession);
  mocks.getSandboxClient.mockResolvedValue({});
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
    ['.', '/work/sessions/session', 'workspace'],
    ['./reports/.', '/work/sessions/session/reports', 'reports']
  ])(
    'uses the verified directory for the ZIP name and contents of %s',
    async (path, providerPath, name) => {
      const sandbox = {
        getSandboxId: () => 'same',
        getRuntimePaths: () => ({
          workspaceRoot: '/work',
          sessionWorkDirectory: '/work/sessions/session'
        })
      };
      mocks.authSession.mockResolvedValue(baseSession);
      mocks.getSandboxClient.mockResolvedValue(sandbox);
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
      ...baseSession,
      tmbId: 'publisher',
      uid: 'outlink:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      shareUid: 'visitor',
      shareId: 'link'
    };
    mocks.authSession.mockResolvedValue(session);
    mocks.getSandboxClient.mockResolvedValue(sandbox);
    mocks.resolveTarget.mockResolvedValue({ providerPath: 'sample', isDirectory: true });
    const shareBody = {
      chatId: body.chatId,
      path: body.path,
      outLinkAuthData: { shareId: 'share', outLinkUid: 'raw-uid' }
    };
    const result = await StreamCall(withDownloadTicket(sign, exportDirectory), {
      headers: { cookie: 'fastgpt_access_token=expired' },
      body: shareBody
    });
    expect(mocks.authSession).toHaveBeenCalledTimes(2);
    expect(mocks.authSession.mock.calls[1][0]).toMatchObject({
      verifiedShare: { shareId: 'share', uid: session.shareUid },
      exportDirectory: true
    });
    expect(mocks.authSession.mock.calls[1][0].verifiedShare.uid).not.toBe(session.uid);
    expect(mocks.authSession.mock.calls[1][0]).not.toHaveProperty('outLinkAuthData');
    expect(result.headers['Content-Type']).toBe('application/zip');
    expect(result.buffer.includes(Buffer.from('PK\x05\x06'))).toBe(true);

    // 登录外链正常导出；缺 shareUid fail-closed；走真实 NextAPI + authSandboxRuntimeSession + authChatTargetCrud 验证 4 类错误码。
    const mId = '507f1f77bcf86cd799439099';
    mocks.authSession.mockClear();
    mocks.authSession.mockResolvedValue({ ...session, uid: mId, shareUid: mId });
    const loginRes = await StreamCall(withDownloadTicket(sign, exportDirectory), {
      body: shareBody
    });
    const loginCall = mocks.authSession.mock.calls[1][0];
    expect(loginCall.verifiedShare).toEqual({ shareId: 'share', uid: mId });
    expect(loginRes.buffer.includes(Buffer.from('PK\x05\x06'))).toBe(true);
    mocks.authSession.mockResolvedValueOnce({ ...session, shareUid: undefined });
    const missShare = StreamCall(sign, { method: 'POST', body: shareBody });
    await expect(missShare).rejects.toBe(AppErrEnum.unAuthApp);

    type AccessMod = typeof import('@/service/core/sandbox/access');
    const { authSandboxRuntimeSession } = await vi.importActual<AccessMod>(
      '@/service/core/sandbox/access'
    );
    const cfg = getTestInstanceConfig().subservice.agentSandbox;
    const prevEnabled = cfg.enabled;
    cfg.enabled = true;
    mocks.authSession.mockImplementation(authSandboxRuntimeSession);
    mocks.getSandboxClient.mockClear();
    const teamId = '507f1f77bcf86cd799439011';
    const perm = new AppPermission({ isOwner: true });
    const okAuth = {
      teamId,
      tmbId: mId,
      appId: body.appId,
      app: { _id: body.appId },
      permission: perm,
      authType: AuthUserTypeEnum.token,
      isRoot: false
    };
    const keyAuth = {
      ...okAuth,
      authType: AuthUserTypeEnum.apikey,
      apiKeyType: ApiKeyTypeEnum.personal
    };
    const meta = {
      [APP_SANDBOX_ENABLED_CHAT_METADATA_KEY]: true,
      [SANDBOX_USER_ID_CHAT_METADATA_KEY]: mId
    };
    const chatDoc = { teamId, tmbId: mId, source: ChatSourceEnum.test, metadata: meta };
    const wrap = createApiEntry<NextApiRequest, NextApiResponse>({ requestI18n: apiI18n });
    const routes = [wrap(download), wrap(sign)];
    const errCases: Array<[Record<string, unknown>, unknown, unknown, number]> = [
      [{ chatId: '', path: '.' }, null, null, 401],
      [{ ...body, chatId: '', path: 'a.txt' }, okAuth, null, 400],
      [{ ...body, chatId: 'missing-chat', path: 'a.txt' }, okAuth, null, 403],
      [{ ...body, path: 'a.txt' }, keyAuth, chatDoc, 403],
      [{ ...body, path: '/work/sessions/session/' }, okAuth, chatDoc, 400],
      [{ ...body, path: '../secret' }, okAuth, chatDoc, 400]
    ];
    try {
      for (const [reqBody, authVal, doc, status] of errCases) {
        if (authVal) mocks.authApp.mockResolvedValue(authVal);
        else mocks.authApp.mockRejectedValue(ERROR_ENUM.unAuthorization);
        mocks.findChat.mockResolvedValue(doc);
        for (const route of routes) {
          const { req, res } = createNextHttpContext({ method: 'POST', body: reqBody });
          await route(req, res);
          expect(res.statusCode).toBe(status);
          const unAuth = expect.objectContaining({ statusText: 'unAuthChat' });
          if (status === 403) expect(res.json).toHaveBeenCalledWith(unAuth);
        }
      }
      expect(mocks.getSandboxClient).not.toHaveBeenCalled();
    } finally {
      cfg.enabled = prevEnabled;
    }
  });

  it('rejects sandbox replacement between signing and download', async () => {
    mocks.authSession.mockResolvedValue(baseSession);
    for (const id of ['first', 'replacement'])
      mocks.getSandboxClient.mockResolvedValueOnce({ getSandboxId: () => id });
    mocks.resolveTarget.mockResolvedValue({ providerPath: 'sample', isDirectory: true });
    await expect(StreamCall(withDownloadTicket(sign, exportDirectory), { body })).rejects.toBe(
      'archiveInvalidTicket'
    );
    expect(redisCacheAdapter.getAndDelete).toHaveBeenCalledOnce();
    expect(mocks.addDirectoryToArchive).not.toHaveBeenCalled();
  });
});
