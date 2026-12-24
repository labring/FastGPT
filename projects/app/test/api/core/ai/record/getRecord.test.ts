import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { getLLMRequestRecord } from '@fastgpt/service/core/ai/record/controller';
import { getFakeUsers } from '@test/datas/users';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { afterEach, expect, it, vi } from 'vitest';
import handler from '@/pages/api/core/ai/record/getRecord';

// 保留真实的限流和错误响应链路，避免请求替身把所有异常都转成 500。
vi.unmock('@fastgpt/service/common/http/entry');
vi.unmock('@fastgpt/service/common/response');
vi.unmock('@fastgpt/service/common/logger');
vi.mock('@fastgpt/service/core/ai/record/controller', () => ({
  getLLMRequestRecord: vi.fn()
}));

afterEach(() => {
  vi.useRealTimers();
});

it('allows five record lookups per second per member and returns HTTP 429 before the sixth lookup', async () => {
  const {
    owner,
    members: [member]
  } = await getFakeUsers(1);
  vi.mocked(getLLMRequestRecord).mockImplementation(async (requestId, teamId) => ({
    _id: '60f6b3b3b3b3b3b3b3b3b3b3',
    teamId,
    requestId,
    body: {},
    response: {}
  }));

  const request = async (auth: typeof owner, requestId: string) => {
    const { req, res } = createNextHttpContext({
      method: 'GET',
      url: '/api/core/ai/record/getRecord',
      query: { requestId }
    });
    await handler(Object.assign(req, { auth }), res);
    return res;
  };

  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Date.now();
  for (let i = 1; i <= 5; i++) {
    const requestId = `request-${i}`;
    const res = await request(owner, requestId);
    expect(res.statusCode, requestId).toBe(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ requestId }) })
    );
  }

  vi.setSystemTime(start + 999);
  const limited = await request(owner, 'request-6');
  expect(limited.statusCode).toBe(429);
  expect(limited.json).toHaveBeenCalledWith(
    expect.objectContaining({ code: 429, statusText: ERROR_ENUM.tooManyRequest })
  );
  expect(getLLMRequestRecord).toHaveBeenCalledTimes(5);
  expect((await request(member, 'request-6')).statusCode).toBe(200);

  vi.setSystemTime(start + 1001);
  expect((await request(owner, 'request-6')).statusCode).toBe(200);
});
