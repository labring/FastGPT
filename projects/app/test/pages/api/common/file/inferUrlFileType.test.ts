import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { classifyUrlMediaType } from '@fastgpt/service/common/file/classification';
import { assertFileUrlInferRateLimit } from '@fastgpt/service/common/rateLimit/interface/file';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { serviceEnv } from '@fastgpt/service/env';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { authOutLink } from '@fastgpt/service/support/permission/publish/authChat';
import { getUserIdByTmbId } from '@fastgpt/service/support/user/team/utils';
import handler from '@/pages/api/common/file/inferUrlFileType';

vi.mock('@fastgpt/service/common/file/classification', () => ({
  classifyUrlMediaType: vi.fn()
}));

vi.mock('@fastgpt/service/common/rateLimit/interface/file', () => ({
  assertFileUrlInferRateLimit: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/publish/authChat', () => ({
  authOutLink: vi.fn()
}));

vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getUserIdByTmbId: vi.fn()
}));

const createAuthContext = (overrides: Partial<parseHeaderCertRet> = {}): parseHeaderCertRet => ({
  userId: 'user-1',
  teamId: 'team-1',
  tmbId: 'tmb-1',
  appId: '',
  authType: AuthUserTypeEnum.token,
  sourceName: undefined,
  apikey: '',
  isRoot: false,
  sessionId: 'session-1',
  ...overrides
});

const createOutLinkAuthResult = ({
  id,
  shareId,
  uid,
  allowAnonymous
}: {
  id: string;
  shareId: string;
  uid: string;
  allowAnonymous: boolean;
}): Awaited<ReturnType<typeof authOutLink>> => ({
  uid,
  appId: 'app-1',
  outLinkConfig: {
    _id: id,
    shareId,
    teamId: 'team-1',
    tmbId: 'tmb-owner',
    appId: 'app-1',
    name: 'share-link',
    usagePoints: 0,
    lastTime: new Date('2026-01-01T00:00:00.000Z'),
    type: PublishChannelEnum.share,
    showCite: false,
    showRunningStatus: false,
    showSkillReferences: false,
    showFullText: false,
    canDownloadSource: false,
    showWholeResponse: false,
    allowAnonymous,
    app: undefined
  }
});

describe('POST /api/common/file/inferUrlFileType', () => {
  const originalTrustedProxyEnable = serviceEnv.TRUSTED_PROXY_ENABLE;
  const originalTrustedProxyIps = serviceEnv.TRUSTED_PROXY_IPS;

  beforeEach(() => {
    vi.clearAllMocks();
    serviceEnv.TRUSTED_PROXY_ENABLE = false;
    serviceEnv.TRUSTED_PROXY_IPS = undefined;
    vi.mocked(assertFileUrlInferRateLimit).mockResolvedValue(undefined);
  });

  afterEach(() => {
    serviceEnv.TRUSTED_PROXY_ENABLE = originalTrustedProxyEnable;
    serviceEnv.TRUSTED_PROXY_IPS = originalTrustedProxyIps;
  });

  it('登录用户请求合法外链时按 userId 限流并返回探测结果', async () => {
    const url = 'https://example.com/download?token=abc';
    vi.mocked(classifyUrlMediaType).mockResolvedValue({
      type: ChatFileTypeEnum.document,
      filename: 'report.pdf',
      name: url,
      url
    });

    const result = await Call(handler, {
      body: { url },
      auth: createAuthContext({ userId: 'user-1' })
    });

    expect(result.code).toBe(200);
    expect(authCert).toHaveBeenCalledWith(
      expect.objectContaining({
        authToken: true
      })
    );
    expect(assertFileUrlInferRateLimit).toHaveBeenCalledWith({
      type: 'user',
      userId: 'user-1'
    });
    expect(classifyUrlMediaType).toHaveBeenCalledWith({ url });
    expect(result.data).toEqual({
      type: ChatFileTypeEnum.document,
      filename: 'report.pdf'
    });
  });

  it('匿名外链在默认部署下忽略伪造转发头，稳定按 outLinkId 与连接对端 IP 限流', async () => {
    const url = 'https://example.com/opaque';
    const outLinkAuthData = { shareId: 'share-1', outLinkUid: 'visitor-1' };
    vi.mocked(authOutLink).mockResolvedValue(
      createOutLinkAuthResult({
        id: 'outlink-id-1',
        shareId: 'share-1',
        uid: 'visitor-1',
        allowAnonymous: true
      })
    );
    vi.mocked(classifyUrlMediaType).mockResolvedValue({
      type: ChatFileTypeEnum.audio,
      filename: 'opaque.mp3',
      name: url,
      url
    });

    const first = await Call(handler, {
      body: { url, outLinkAuthData },
      headers: { 'x-forwarded-for': '203.0.113.1', 'x-real-ip': '203.0.113.2' },
      socket: { remoteAddress: '198.51.100.77' }
    });
    const second = await Call(handler, {
      body: { url, outLinkAuthData: { shareId: 'share-1', outLinkUid: 'visitor-2' } },
      headers: { 'x-forwarded-for': '203.0.113.99', 'x-real-ip': '203.0.113.100' },
      socket: { remoteAddress: '198.51.100.77' }
    });

    expect(first.code).toBe(200);
    expect(second.code).toBe(200);
    expect(authCert).not.toHaveBeenCalled();
    expect(assertFileUrlInferRateLimit).toHaveBeenNthCalledWith(1, {
      type: 'outLink',
      outLinkId: 'outlink-id-1',
      ip: '198.51.100.77'
    });
    expect(assertFileUrlInferRateLimit).toHaveBeenNthCalledWith(2, {
      type: 'outLink',
      outLinkId: 'outlink-id-1',
      ip: '198.51.100.77'
    });
    expect(first.data).toEqual({
      type: ChatFileTypeEnum.audio,
      filename: 'opaque.mp3'
    });
  });

  it('受保护外链解析成员对应的 userId 共享用户级配额', async () => {
    const url = 'https://example.com/opaque';
    const outLinkAuthData = { shareId: 'share-2', outLinkUid: 'visitor-2' };
    vi.mocked(authOutLink).mockResolvedValue(
      createOutLinkAuthResult({
        id: 'outlink-id-2',
        shareId: 'share-2',
        uid: 'tmb-protected',
        allowAnonymous: false
      })
    );
    vi.mocked(getUserIdByTmbId).mockResolvedValue('user-protected');
    vi.mocked(classifyUrlMediaType).mockResolvedValue({
      type: ChatFileTypeEnum.image,
      filename: 'opaque.png',
      name: url,
      url
    });

    const result = await Call(handler, {
      body: { url, outLinkAuthData }
    });

    expect(result.code).toBe(200);
    expect(getUserIdByTmbId).toHaveBeenCalledWith('tmb-protected');
    expect(assertFileUrlInferRateLimit).toHaveBeenCalledWith({
      type: 'user',
      userId: 'user-protected'
    });
    expect(result.data).toEqual({
      type: ChatFileTypeEnum.image,
      filename: 'opaque.png'
    });
  });

  it('超限时直接抛出 tooManyRequest 且不执行外部探测', async () => {
    vi.mocked(assertFileUrlInferRateLimit).mockRejectedValue(ERROR_ENUM.tooManyRequest);

    const result = await Call(handler, {
      body: { url: 'https://example.com/download?token=abc' },
      auth: createAuthContext()
    });

    expect(result.code).toBe(500);
    expect(result.error).toBe(ERROR_ENUM.tooManyRequest);
    expect(classifyUrlMediaType).not.toHaveBeenCalled();
  });

  it('远端未识别出明确扩展名时省略 filename，避免用路径段覆盖展示名', async () => {
    const url = 'https://example.com/download?token=abc';
    vi.mocked(classifyUrlMediaType).mockResolvedValue({
      type: ChatFileTypeEnum.unknown,
      filename: 'download',
      name: url,
      url
    });

    const result = await Call(handler, {
      body: { url },
      auth: createAuthContext()
    });

    expect(result.code).toBe(200);
    expect(result.data).toEqual({
      type: ChatFileTypeEnum.unknown
    });
  });

  it.each(['ftp://example.com/file.pdf', 'javascript:alert(1)', 'not-a-url'])(
    '拒绝非 HTTP(S) 链接入参：%s',
    async (url) => {
      const result = await Call(handler, {
        body: { url },
        auth: createAuthContext()
      });

      expect(result.code).toBe(500);
      expect(result.error).toBeInstanceOf(ApiRequestInputParseError);
      expect(authCert).not.toHaveBeenCalled();
      expect(assertFileUrlInferRateLimit).not.toHaveBeenCalled();
      expect(classifyUrlMediaType).not.toHaveBeenCalled();
    }
  );
});
