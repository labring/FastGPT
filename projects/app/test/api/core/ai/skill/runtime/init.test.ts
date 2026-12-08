import { describe, expect, it, vi } from 'vitest';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import { createNextHttpContext } from '@test/utils/httpFixture';

// 运行真实 NextAPI 及响应出口，验证 SSE 结束后不会被补写统一 JSON。
vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
vi.unmock('@fastgpt/service/common/logger');

import handler from '@/pages/api/core/ai/skill/runtime/init';

const createInitContext = ({
  method = 'POST',
  body = {},
  headers = {}
}: {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
} = {}) => {
  const { req, res } = createNextHttpContext({
    method,
    url: '/api/core/ai/skill/runtime/init',
    body,
    headers
  });
  vi.mocked(res.json).mockImplementation((payload) => {
    res.end(JSON.stringify(payload));
  });
  const writeSpy = vi.spyOn(res, 'write').mockReturnValue(true);
  return { req, res, writeSpy };
};

describe('Skill runtime init NextAPI entry', () => {
  it.each([
    ['zh-CN', '无效的技能 ID'],
    ['en', 'Invalid skill ID']
  ])('preserves the localized SSE error and ends the response in %s', async (locale, message) => {
    const { req, res, writeSpy } = createInitContext({
      body: { skillId: 'invalid' },
      headers: { 'x-fastgpt-language': locale }
    });

    await handler(req, res);

    expect(res.getHeader('x-request-id')).toEqual(expect.any(String));
    expect(res.getHeader('Content-Type')).toBe('text/event-stream');
    expect(res.statusCode).toBe(200);
    expect(res.writableEnded).toBe(true);
    expect(res.json).not.toHaveBeenCalled();
    const output = writeSpy.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(output).toContain('event: error\n');
    expect(JSON.parse(output.split('data: ')[1].trim())).toMatchObject({
      code: 509011,
      statusText: 'invalidSkillId',
      message
    });
  });

  it('keeps the original 405 response and writes it once for unsupported methods', async () => {
    const { req, res } = createInitContext({ method: 'PUT' });

    await handler(req, res);

    expect(res.statusCode).toBe(405);
    expect(res.json).toHaveBeenCalledExactlyOnceWith({ error: 'Method not allowed' });
  });

  it('preserves registered session auth errors in the SSE error frame', async () => {
    vi.mocked(parseHeaderCert).mockRejectedValueOnce(new Error(SessionErrEnum.accessExpired));
    const { req, res, writeSpy } = createInitContext({
      body: { skillId: '67f000000000000000000001' }
    });

    await handler(req, res);

    expect(res.getHeader('Content-Type')).toBe('text/event-stream');
    expect(res.writableEnded).toBe(true);
    const output = writeSpy.mock.calls.map(([chunk]) => String(chunk)).join('');
    expect(output).toContain('event: error\n');
    expect(JSON.parse(output.split('data: ')[1].trim())).toMatchObject({
      code: 401,
      statusText: SessionErrEnum.accessExpired
    });
  });
});
