import { afterEach, describe, expect, it, vi } from 'vitest';
import { serviceEnv } from '@fastgpt/service/env';
import type { NodeHttpRequest } from '@fastgpt/service/types/http';
import { assertSessionRequestOrigin } from '@fastgpt/service/support/user/session/http';

vi.mock('@fastgpt/service/common/system/systemInstanceConfig/runtime', () => ({
  getSystemInstanceConfig: () => ({ site: { publicUrl: '' } })
}));

const mutableEnv = serviceEnv as { TRUSTED_PROXY_ENABLE: boolean };

const makeReq = (
  headers: Record<string, string | undefined>,
  remoteAddress = '127.0.0.1'
): NodeHttpRequest => {
  const partial: Partial<NodeHttpRequest> = {
    headers: {
      'fastgpt-web-request': '1',
      ...headers
    } as NodeHttpRequest['headers'],
    socket: { remoteAddress } as NodeHttpRequest['socket']
  };
  return partial as NodeHttpRequest;
};

describe('assertSessionRequestOrigin trusted proxy host handling', () => {
  const prev = mutableEnv.TRUSTED_PROXY_ENABLE;
  afterEach(() => {
    mutableEnv.TRUSTED_PROXY_ENABLE = prev;
  });

  it('passes when browser Origin host matches x-forwarded-host from a trusted loopback proxy', () => {
    mutableEnv.TRUSTED_PROXY_ENABLE = true;
    expect(() =>
      assertSessionRequestOrigin(
        makeReq({
          origin: 'http://localhost:3010',
          host: 'localhost:3001',
          'x-forwarded-host': 'localhost:3010'
        })
      )
    ).not.toThrow();
  });

  it('rejects mismatched Origin even when x-forwarded-host differs from Origin', () => {
    mutableEnv.TRUSTED_PROXY_ENABLE = true;
    expect(() =>
      assertSessionRequestOrigin(
        makeReq({
          origin: 'http://evil.example',
          host: 'localhost:3001',
          'x-forwarded-host': 'localhost:3010'
        })
      )
    ).toThrow();
  });

  it('ignores spoofed x-forwarded-host when TRUSTED_PROXY_ENABLE is false or peer is untrusted', () => {
    mutableEnv.TRUSTED_PROXY_ENABLE = false;
    expect(() =>
      assertSessionRequestOrigin(
        makeReq({
          origin: 'http://localhost:3010',
          host: 'localhost:3001',
          'x-forwarded-host': 'localhost:3010'
        })
      )
    ).toThrow();

    mutableEnv.TRUSTED_PROXY_ENABLE = true;
    expect(() =>
      assertSessionRequestOrigin(
        makeReq(
          {
            origin: 'http://localhost:3010',
            host: 'localhost:3001',
            'x-forwarded-host': 'localhost:3010'
          },
          '203.0.113.10'
        )
      )
    ).toThrow();
  });
});
