import { describe, expect, it, vi } from 'vitest';
import { FASTGPT_WEB_REQUEST_HEADER } from '@fastgpt/global/common/system/constants';
import { getScalarOpenApiReferenceConfig } from '@fastgpt/global/openapi/reference';
import { isValidWebRequest, shouldValidateWebRequest, checkCsrf } from '@fastgpt/next/middle/csrf';

const request = (headers: Record<string, string>) => ({
  headers
});

const accessCookie = 'fastgpt_access_token=at.session-1';

describe('web request CSRF guard', () => {
  it('requires the Web header for GET login Cookie requests', () => {
    const req = request({ cookie: accessCookie });

    expect(shouldValidateWebRequest(req)).toBe(true);
    expect(isValidWebRequest(req)).toBe(false);
    expect(
      isValidWebRequest(
        request({
          cookie: accessCookie,
          [FASTGPT_WEB_REQUEST_HEADER]: '1'
        })
      )
    ).toBe(true);
  });

  it('does not require the Web header for requests without a valid session Cookie', () => {
    expect(isValidWebRequest({ headers: { authorization: 'Bearer api-key' } })).toBe(true);
    expect(isValidWebRequest({ headers: { rootkey: 'root-key' } })).toBe(true);
    expect(isValidWebRequest(request({}))).toBe(true);
    expect(isValidWebRequest(request({ cookie: 'NEXT_LOCALE=en' }))).toBe(true);
    expect(shouldValidateWebRequest(request({ cookie: 'fastgpt_token=legacy-session' }))).toBe(
      false
    );
  });

  it.each(['fastgpt_access_token', 'fastgpt_refresh_token'])(
    'requires the Web marker for %s Cookie',
    (cookieName) => {
      const cookie = `${cookieName}=credential`;
      expect(shouldValidateWebRequest(request({ cookie }))).toBe(true);
      expect(isValidWebRequest(request({ cookie }))).toBe(false);
      expect(isValidWebRequest(request({ cookie, [FASTGPT_WEB_REQUEST_HEADER]: '1' }))).toBe(true);
    }
  );

  it('rejects a GET Cookie request before the handler when the Web header is missing', async () => {
    const json = vi.fn();
    const res = {
      writableEnded: false,
      writableFinished: false,
      status: vi.fn(() => ({ json }))
    };

    await checkCsrf({
      req: {
        method: 'GET',
        url: '/api/core/app/update',
        headers: {
          cookie: accessCookie,
          host: 'fastgpt.example.com'
        }
      } as any,
      res: res as any
    });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusText: 'csrf_invalid', code: 403 })
    );
  });

  it('only applies to GET browser requests and skips service authentication', async () => {
    const createResponse = () => ({
      writableEnded: false,
      writableFinished: false,
      status: vi.fn(() => ({ json: vi.fn() }))
    });

    for (const req of [
      {
        method: 'POST',
        headers: { cookie: accessCookie }
      },
      {
        method: 'GET',
        headers: { cookie: accessCookie, authorization: 'Bearer api-key' }
      },
      {
        method: 'GET',
        headers: { cookie: accessCookie, rootkey: 'root-key' }
      }
    ]) {
      const res = createResponse();
      await checkCsrf({ req: req as any, res: res as any });
      expect(res.status).not.toHaveBeenCalled();
    }
  });

  it('supports standard Headers and rejects an empty Web header', () => {
    const headers = new Headers({
      cookie: accessCookie,
      [FASTGPT_WEB_REQUEST_HEADER]: '  '
    });

    expect(isValidWebRequest({ headers })).toBe(false);

    headers.set(FASTGPT_WEB_REQUEST_HEADER, '1');
    expect(isValidWebRequest({ headers })).toBe(true);
  });

  it('allows same-origin Scalar test requests with a login Cookie', async () => {
    vi.stubGlobal('window', { location: { origin: 'https://fastgpt.example.com' } });

    try {
      const request = new Request(
        'https://fastgpt.example.com/api/support/user/account/session/preLogin?username=root',
        { headers: { cookie: accessCookie } }
      );
      const { onRequestBuilt } = getScalarOpenApiReferenceConfig('/api/apidoc/devapi.json');
      await onRequestBuilt({ request });

      const res = {
        writableEnded: false,
        writableFinished: false,
        status: vi.fn(() => ({ json: vi.fn() }))
      };
      await checkCsrf({
        req: { method: 'GET', headers: Object.fromEntries(request.headers) } as any,
        res: res as any
      });

      expect(request.headers.get(FASTGPT_WEB_REQUEST_HEADER)).toBe('1');
      expect(res.status).not.toHaveBeenCalled();

      const externalRequest = new Request('https://other.example.com/api/test');
      await onRequestBuilt({ request: externalRequest });
      expect(externalRequest.headers.has(FASTGPT_WEB_REQUEST_HEADER)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
