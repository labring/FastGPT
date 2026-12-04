import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forwardOffiaccount } from '@fastgpt/service/thirdProvider/fastgptPro/api';
import handler from '@/pages/api/support/outLink/offiaccount/[token]';

const mocks = vi.hoisted(() => ({
  forwardOffiaccount: vi.fn()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPro/api', () => ({
  forwardOffiaccount: mocks.forwardOffiaccount
}));

describe('Official account outlink proxy', () => {
  beforeEach(() => vi.clearAllMocks());

  it('forwards an encrypted passive reply exactly once', async () => {
    mocks.forwardOffiaccount.mockResolvedValue({
      data: { data: { message: 'encrypted-response' } }
    });
    const req = {
      method: 'POST',
      query: {
        token: 'share-id',
        msg_signature: 'signature',
        timestamp: 'timestamp',
        nonce: 'nonce'
      },
      body: '<xml><Encrypt>encrypted-body</Encrypt></xml>'
    };
    const res = { send: vi.fn() };

    await Reflect.apply(handler, undefined, [req, res]);

    expect(forwardOffiaccount).toHaveBeenCalledWith({
      token: 'share-id',
      method: 'POST',
      params: req.query,
      data: req.body
    });
    expect(res.send).toHaveBeenCalledTimes(1);
    expect(res.send).toHaveBeenCalledWith('encrypted-response');
  });
});
