import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import { classifyUrlMediaType } from '@fastgpt/service/common/file/classification';
import { assertFileUrlInferRateLimit } from '@fastgpt/service/common/rateLimit/interface/file';
import { getClientIpFromRequest } from '@fastgpt/service/common/security/clientIp';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import { authOutLink } from '@fastgpt/service/support/permission/publish/authChat';
import { getUserIdByTmbId } from '@fastgpt/service/support/user/team/utils';
import handler from '@/pages/api/common/file/inferUrlFileType';

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: unknown) => fn
}));

vi.mock('@fastgpt/service/common/file/classification', () => ({
  classifyUrlMediaType: vi.fn()
}));

vi.mock('@fastgpt/service/common/rateLimit/interface/file', () => ({
  assertFileUrlInferRateLimit: vi.fn()
}));

vi.mock('@fastgpt/service/common/security/clientIp', () => ({
  getClientIpFromRequest: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/publish/authChat', () => ({
  authOutLink: vi.fn()
}));

vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getUserIdByTmbId: vi.fn()
}));

describe('POST /api/common/file/inferUrlFileType', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authCert).mockResolvedValue({
      userId: 'user-1',
      tmbId: 'tmb-1',
      teamId: 'team-1'
    } as any);
    vi.mocked(assertFileUrlInferRateLimit).mockResolvedValue(undefined);
    vi.mocked(getClientIpFromRequest).mockReturnValue('203.0.113.10');
  });

  it('登录用户请求合法外链时按 userId 限流并返回探测结果', async () => {
    const url = 'https://example.com/download?token=abc';
    vi.mocked(classifyUrlMediaType).mockResolvedValue({
      type: ChatFileTypeEnum.document,
      filename: 'report.pdf',
      name: url,
      url
    });

    const result = await handler({ body: { url } } as any);

    expect(authCert).toHaveBeenCalledWith({ req: { body: { url } }, authToken: true });
    expect(assertFileUrlInferRateLimit).toHaveBeenCalledWith({
      type: 'user',
      userId: 'user-1'
    });
    expect(classifyUrlMediaType).toHaveBeenCalledWith({ url });
    expect(result).toEqual({
      type: ChatFileTypeEnum.document,
      filename: 'report.pdf'
    });
  });

  it('匿名外链走 authOutLink 并按 outLinkId 与客户端 IP 限流', async () => {
    const url = 'https://example.com/opaque';
    const outLinkAuthData = { shareId: 'share-1', outLinkUid: 'visitor-1' };
    vi.mocked(authOutLink).mockResolvedValue({
      uid: 'visitor-1',
      appId: 'app-1',
      outLinkConfig: { _id: 'outlink-id-1', allowAnonymous: true }
    } as any);
    vi.mocked(classifyUrlMediaType).mockResolvedValue({
      type: ChatFileTypeEnum.audio,
      filename: 'opaque.mp3',
      name: url,
      url
    });

    const result = await handler({ body: { url, outLinkAuthData } } as any);

    expect(authCert).not.toHaveBeenCalled();
    expect(assertFileUrlInferRateLimit).toHaveBeenCalledWith({
      type: 'outLink',
      outLinkId: 'outlink-id-1',
      ip: '203.0.113.10'
    });
    expect(result).toEqual({
      type: ChatFileTypeEnum.audio,
      filename: 'opaque.mp3'
    });
  });

  it('受保护外链解析成员对应的 userId 共享用户级配额', async () => {
    const url = 'https://example.com/opaque';
    const outLinkAuthData = { shareId: 'share-2', outLinkUid: 'visitor-2' };
    vi.mocked(authOutLink).mockResolvedValue({
      uid: 'tmb-protected',
      appId: 'app-2',
      outLinkConfig: { _id: 'outlink-id-2', allowAnonymous: false }
    } as any);
    vi.mocked(getUserIdByTmbId).mockResolvedValue('user-protected');
    vi.mocked(classifyUrlMediaType).mockResolvedValue({
      type: ChatFileTypeEnum.image,
      filename: 'opaque.png',
      name: url,
      url
    });

    const result = await handler({ body: { url, outLinkAuthData } } as any);

    expect(getUserIdByTmbId).toHaveBeenCalledWith('tmb-protected');
    expect(assertFileUrlInferRateLimit).toHaveBeenCalledWith({
      type: 'user',
      userId: 'user-protected'
    });
    expect(result).toEqual({
      type: ChatFileTypeEnum.image,
      filename: 'opaque.png'
    });
  });

  it('超限时直接抛出 tooManyRequest 且不执行外部探测', async () => {
    vi.mocked(assertFileUrlInferRateLimit).mockRejectedValue(ERROR_ENUM.tooManyRequest);

    await expect(
      handler({ body: { url: 'https://example.com/download?token=abc' } } as any)
    ).rejects.toBe(ERROR_ENUM.tooManyRequest);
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

    await expect(handler({ body: { url } } as any)).resolves.toEqual({
      type: ChatFileTypeEnum.unknown
    });
  });

  it.each(['ftp://example.com/file.pdf', 'javascript:alert(1)', 'not-a-url'])(
    '拒绝非 HTTP(S) 链接入参：%s',
    async (url) => {
      await expect(handler({ body: { url } } as any)).rejects.toBeInstanceOf(
        ApiRequestInputParseError
      );
      expect(authCert).not.toHaveBeenCalled();
      expect(assertFileUrlInferRateLimit).not.toHaveBeenCalled();
      expect(classifyUrlMediaType).not.toHaveBeenCalled();
    }
  );
});
