import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import {
  FASTGPT_WEB_REQUEST_HEADER,
  FASTGPT_WEB_REQUEST_VALUE
} from '@fastgpt/global/common/system/constants';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { serviceEnv } from '@fastgpt/service/env';
import { assertSessionRequestOrigin } from '@fastgpt/service/support/user/session/http';

vi.mock('@fastgpt/service/common/system/systemInstanceConfig/runtime', () => ({
  getSystemInstanceConfig: () => ({ site: { publicUrl: '' } })
}));

const mutableEnv = serviceEnv as { TRUSTED_PROXY_ENABLE: boolean };

/** 用共享 HTTP 夹具构造真实请求，并在真实 socket 上设置连接对端地址。 */
const assertSessionRequestOriginWithHeaders = ({
  headers,
  remoteAddress = '127.0.0.1'
}: {
  headers: Record<string, string>;
  remoteAddress?: string;
}) => {
  const { req } = createNextHttpContext({
    headers: { [FASTGPT_WEB_REQUEST_HEADER]: FASTGPT_WEB_REQUEST_VALUE, ...headers }
  });
  Object.defineProperty(req.socket, 'remoteAddress', { value: remoteAddress });
  assertSessionRequestOrigin(req);
};

describe('assertSessionRequestOrigin trusted proxy host handling', () => {
  const prev = mutableEnv.TRUSTED_PROXY_ENABLE;
  afterEach(() => {
    mutableEnv.TRUSTED_PROXY_ENABLE = prev;
  });

  it('passes when browser Origin host matches x-forwarded-host from a trusted loopback proxy', () => {
    mutableEnv.TRUSTED_PROXY_ENABLE = true;
    expect(() =>
      assertSessionRequestOriginWithHeaders({
        headers: {
          origin: 'http://localhost:3010',
          host: 'localhost:3001',
          'x-forwarded-host': 'localhost:3010'
        }
      })
    ).not.toThrow();
  });

  it('passes when a trusted proxy forwards the default port of the source protocol', () => {
    mutableEnv.TRUSTED_PROXY_ENABLE = true;

    expect(() =>
      assertSessionRequestOriginWithHeaders({
        headers: {
          origin: 'https://app.example.com',
          host: 'app.example.com',
          'x-forwarded-host': 'app.example.com:443'
        }
      })
    ).not.toThrow();

    expect(() =>
      assertSessionRequestOriginWithHeaders({
        headers: {
          origin: 'http://app.example.com',
          host: 'app.example.com',
          'x-forwarded-host': 'app.example.com:80'
        }
      })
    ).not.toThrow();
  });

  it('rejects a forwarded non-default port that differs from the Origin', () => {
    mutableEnv.TRUSTED_PROXY_ENABLE = true;
    expect(() =>
      assertSessionRequestOriginWithHeaders({
        headers: {
          origin: 'https://app.example.com',
          host: 'app.example.com',
          'x-forwarded-host': 'app.example.com:8443'
        }
      })
    ).toThrow(SessionErrEnum.csrfInvalid);
  });

  it('rejects mismatched Origin even when x-forwarded-host differs from Origin', () => {
    mutableEnv.TRUSTED_PROXY_ENABLE = true;
    expect(() =>
      assertSessionRequestOriginWithHeaders({
        headers: {
          origin: 'http://evil.example',
          host: 'localhost:3001',
          'x-forwarded-host': 'localhost:3010'
        }
      })
    ).toThrow(SessionErrEnum.csrfInvalid);
  });

  it('ignores spoofed x-forwarded-host when TRUSTED_PROXY_ENABLE is false or peer is untrusted', () => {
    mutableEnv.TRUSTED_PROXY_ENABLE = false;
    expect(() =>
      assertSessionRequestOriginWithHeaders({
        headers: {
          origin: 'http://localhost:3010',
          host: 'localhost:3001',
          'x-forwarded-host': 'localhost:3010'
        }
      })
    ).toThrow(SessionErrEnum.csrfInvalid);

    mutableEnv.TRUSTED_PROXY_ENABLE = true;
    expect(() =>
      assertSessionRequestOriginWithHeaders({
        headers: {
          origin: 'http://localhost:3010',
          host: 'localhost:3001',
          'x-forwarded-host': 'localhost:3010'
        },
        remoteAddress: '203.0.113.10'
      })
    ).toThrow(SessionErrEnum.csrfInvalid);
  });
});
