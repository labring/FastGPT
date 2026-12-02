import { beforeEach, describe, expect, it, vi } from 'vitest';
import { forwardWecom } from '@fastgpt/service/thirdProvider/fastgptPro/api';
import handler from '@/pages/api/support/outLink/wecom/[token]';

const mocks = vi.hoisted(() => ({
  forwardWecom: vi.fn()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPro/api', () => ({
  forwardWecom: mocks.forwardWecom
}));

describe('WeCom outlink proxy', () => {
  beforeEach(() => vi.clearAllMocks());

  it('forwards callback method and sends encrypted response once', async () => {
    mocks.forwardWecom.mockResolvedValue({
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
      body: { encrypt: 'encrypted-body' }
    };
    const res = { send: vi.fn() };

    await Reflect.apply(handler, undefined, [req, res]);

    expect(forwardWecom).toHaveBeenCalledWith({
      token: 'share-id',
      method: 'POST',
      params: req.query,
      data: req.body
    });
    expect(res.send).toHaveBeenCalledTimes(1);
    expect(res.send).toHaveBeenCalledWith('encrypted-response');
  });
});
