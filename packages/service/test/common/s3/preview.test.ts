import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { serviceEnv } from '@fastgpt/service/env';
import * as clientIpModule from '@fastgpt/service/common/security/clientIp';
import {
  getFilePreviewSecurityHeaders,
  isIndependentFileDomainRequest,
  resolveFilePreviewHeaders
} from '@fastgpt/service/common/s3/preview';

const originalConfig = {
  fileDomain: getTestInstanceConfig().storage.fileDomain,
  publicUrl: getTestInstanceConfig().site.publicUrl,
  customSharePageDomain: getTestInstanceConfig().site.customSharePageDomain,
  customApiDomain: getTestInstanceConfig().site.customApiDomain,
  fileDownloadPublicUrlPrefix: serviceEnv.FILE_DOWNLOAD_PUBLIC_URL_PREFIX,
  trustedProxyEnable: serviceEnv.TRUSTED_PROXY_ENABLE
};

const resetDomainEnv = () => {
  const config = getTestInstanceConfig();
  config.storage.fileDomain = originalConfig.fileDomain;
  config.site.publicUrl = originalConfig.publicUrl;
  config.site.customSharePageDomain = originalConfig.customSharePageDomain;
  config.site.customApiDomain = originalConfig.customApiDomain;
  Object.assign(serviceEnv, {
    FILE_DOWNLOAD_PUBLIC_URL_PREFIX: originalConfig.fileDownloadPublicUrlPrefix,
    TRUSTED_PROXY_ENABLE: originalConfig.trustedProxyEnable
  });
};

describe('getFilePreviewSecurityHeaders', () => {
  it.each([
    { contentType: ' Text/HTML; charset=UTF-8 ', filename: 'report.txt' },
    { contentType: 'image/svg+xml', filename: 'image.png' },
    { contentType: 'application/xhtml+xml' },
    { contentType: 'application/xml' },
    { contentType: 'text/xml' },
    { filename: 'REPORT.HTML' },
    { contentType: 'application/octet-stream', filename: 'image.svg' },
    { contentType: 'application/octet-stream', filename: 'diagram.svgz' },
    {
      contentType: 'text/plain',
      filenames: ['notes.txt', 'report.html']
    },
    {
      contentTypes: ['text/plain', 'text/html'],
      filename: 'notes.txt'
    }
  ])('isolates active content without disabling scripts or external resources: %j', (file) => {
    const headers = getFilePreviewSecurityHeaders(file);
    const csp = headers['Content-Security-Policy'];
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/allow-same-origin|allow-popups-to-escape-sandbox|connect-src/);
    expect(headers['Cross-Origin-Opener-Policy']).toBe('same-origin');
    expect(headers['Cache-Control']).toBe('private, no-store');
    expect(headers['Referrer-Policy']).toBe('no-referrer');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
  });

  it.each([
    {},
    { contentType: 'image/png', filename: 'image.png' },
    { contentType: 'application/pdf', filename: 'report.pdf' },
    { contentType: 'text/plain', filename: 'notes.txt' }
  ])('preserves ordinary file behavior: %j', (file) => {
    expect(getFilePreviewSecurityHeaders(file)).toEqual({});
  });
});

describe('isIndependentFileDomainRequest and resolveFilePreviewHeaders', () => {
  beforeEach(() => {
    resetDomainEnv();
    const config = getTestInstanceConfig();
    config.site.publicUrl = 'https://app.example.com';
    config.storage.fileDomain = '';
    config.site.customSharePageDomain = '';
    config.site.customApiDomain = '';
    Object.assign(serviceEnv, {
      FILE_DOWNLOAD_PUBLIC_URL_PREFIX: undefined,
      TRUSTED_PROXY_ENABLE: false
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDomainEnv();
  });

  it('forces attachment for active files when no independent file domain is configured', () => {
    const result = resolveFilePreviewHeaders({
      req: { headers: { host: 'app.example.com' } },
      contentType: 'text/html',
      filename: 'report.html'
    });

    expect(result.isActive).toBe(true);
    expect(result.disposition).toBe('attachment');
    expect(result.securityHeaders['Content-Security-Policy']).toContain('sandbox allow-scripts');
  });

  it('keeps non-active files inline even when same-origin', () => {
    const result = resolveFilePreviewHeaders({
      req: { headers: { host: 'app.example.com' } },
      contentType: 'image/png',
      filename: 'avatar.png'
    });

    expect(result.isActive).toBe(false);
    expect(result.disposition).toBe('inline');
    expect(result.securityHeaders).toEqual({});
  });

  it('allows inline active preview only when request hits an independent storage.fileDomain', () => {
    getTestInstanceConfig().storage.fileDomain = 'https://files.example.com/gateway';

    expect(isIndependentFileDomainRequest({ headers: { host: 'files.example.com' } })).toBe(true);
    expect(isIndependentFileDomainRequest({ headers: { host: 'files.example.com:443' } })).toBe(
      true
    );
    expect(isIndependentFileDomainRequest({ headers: { host: 'files.example.com:8443' } })).toBe(
      false
    );
    expect(isIndependentFileDomainRequest({ headers: { host: 'app.example.com' } })).toBe(false);
    expect(isIndependentFileDomainRequest({ headers: {} })).toBe(false);
    expect(isIndependentFileDomainRequest(undefined)).toBe(false);

    const allowed = resolveFilePreviewHeaders({
      req: { headers: { host: 'files.example.com', 'sec-fetch-site': 'same-site' } },
      contentType: 'image/svg+xml',
      filename: 'chart.svg'
    });
    expect(allowed.disposition).toBe('inline');
    expect(allowed.securityHeaders['Cache-Control']).toBe('private, no-store');

    const rewrittenToMain = resolveFilePreviewHeaders({
      req: {
        headers: {
          host: 'app.example.com',
          'x-forwarded-host': 'files.example.com'
        }
      },
      contentType: 'text/html',
      filename: 'report.html'
    });
    expect(rewrittenToMain.disposition).toBe('attachment');
  });

  it('rejects fileDomain sharing hostname with main site, share domain, or API domain', () => {
    const config = getTestInstanceConfig();
    config.site.customSharePageDomain = 'https://share.example.com';
    config.site.customApiDomain = 'https://api.example.com';

    for (const sameHostFileDomain of [
      'https://app.example.com',
      'https://app.example.com:8443',
      'http://app.example.com',
      'https://share.example.com',
      'https://api.example.com'
    ]) {
      config.storage.fileDomain = sameHostFileDomain;
      const reqHost = new URL(sameHostFileDomain).host;
      expect(isIndependentFileDomainRequest({ headers: { host: reqHost } })).toBe(false);
    }
  });

  it('keeps defaultDisposition for ordinary files while enforcing active policy for active files', () => {
    getTestInstanceConfig().storage.fileDomain = 'https://files.example.com';

    expect(
      resolveFilePreviewHeaders({
        req: { headers: { host: 'files.example.com' } },
        contentType: 'application/zip',
        filename: 'archive.zip',
        defaultDisposition: 'attachment'
      }).disposition
    ).toBe('attachment');

    expect(
      resolveFilePreviewHeaders({
        req: { headers: { host: 'files.example.com' } },
        contentType: 'text/html',
        filename: 'report.html',
        defaultDisposition: 'attachment'
      }).disposition
    ).toBe('inline');
  });

  it('rejects fileDomain isolation whenever site.publicUrl is unset', () => {
    const config = getTestInstanceConfig();
    config.site.publicUrl = '';
    config.storage.fileDomain = 'https://files.example.com';
    Object.assign(serviceEnv, { FILE_DOWNLOAD_PUBLIC_URL_PREFIX: 'https://files.example.com/d' });

    for (const headers of [
      { host: 'files.example.com' },
      { host: 'files.example.com', 'sec-fetch-site': 'none' },
      { host: 'files.example.com', 'sec-fetch-site': 'cross-site' },
      { host: 'files.example.com', 'sec-fetch-site': 'same-origin' }
    ]) {
      expect(isIndependentFileDomainRequest({ headers })).toBe(false);
    }

    const result = resolveFilePreviewHeaders({
      req: { headers: { host: 'files.example.com', 'sec-fetch-site': 'none' } },
      contentType: 'text/html',
      filename: 'report.html'
    });
    expect(result.disposition).toBe('attachment');
    expect(result.securityHeaders['Content-Security-Policy']).toContain('sandbox allow-scripts');
  });

  it('requires TRUSTED_PROXY_ENABLE and verified trusted proxy before trusting x-forwarded-host', () => {
    Object.assign(serviceEnv, {
      FILE_DOWNLOAD_PUBLIC_URL_PREFIX: 'https://dl.example.com/f',
      TRUSTED_PROXY_ENABLE: false
    });

    expect(
      isIndependentFileDomainRequest({
        headers: {
          host: 'internal-app:3000',
          'x-forwarded-host': 'dl.example.com'
        }
      })
    ).toBe(false);

    Object.assign(serviceEnv, { TRUSTED_PROXY_ENABLE: true });
    vi.spyOn(clientIpModule, 'isRequestFromTrustedProxy').mockReturnValue(false);
    expect(
      isIndependentFileDomainRequest({
        headers: {
          host: 'internal-app:3000',
          'x-forwarded-host': 'dl.example.com'
        }
      })
    ).toBe(false);

    vi.spyOn(clientIpModule, 'isRequestFromTrustedProxy').mockReturnValue(true);
    expect(
      isIndependentFileDomainRequest({
        headers: {
          'x-forwarded-host': 'dl.example.com'
        }
      })
    ).toBe(false);
    expect(
      isIndependentFileDomainRequest({
        headers: {
          host: 'internal-app:3000',
          'x-forwarded-host': 'dl.example.com, internal-proxy'
        }
      })
    ).toBe(true);
  });
});
