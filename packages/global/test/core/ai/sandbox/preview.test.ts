import { describe, expect, it } from 'vitest';
import {
  extractRequestOrigins,
  hostMatchesHttpUrlEndpoint,
  parseHostHeaderToken,
  parseHttpUrlEndpoint
} from '@fastgpt/global/common/string/url';
import {
  isValidWsServiceBaseUrl,
  isVerifiedCrossOriginPreviewHost,
  normalizeSandboxPreviewBaseUrl,
  resolveConfiguredSandboxSiteOrigins,
  resolveSandboxPreviewMode
} from '@fastgpt/global/core/ai/sandbox/preview';

describe('sandbox preview URL & isolation helpers', () => {
  it('validates WS URLs, normalizes HTTP preview URLs, and shares host/endpoint parsing', () => {
    expect(isValidWsServiceBaseUrl('wss://app.example.com/sandbox')).toBe(true);
    expect(isValidWsServiceBaseUrl('  WS://127.0.0.1:3007/sandbox-ws/  ')).toBe(true);
    for (const bad of [
      '',
      'https://app.example.com/sandbox',
      'wss://u:p@app.example.com/sandbox',
      'wss://app.example.com/sandbox?x=1',
      'wss://app.example.com/sandbox#h'
    ]) {
      expect(isValidWsServiceBaseUrl(bad), bad).toBe(false);
    }

    expect(normalizeSandboxPreviewBaseUrl('  https://preview.example.com/sandbox///  ')).toBe(
      'https://preview.example.com/sandbox'
    );
    expect(normalizeSandboxPreviewBaseUrl('https://preview.example.com/base?a=1#b')).toBe(
      'https://preview.example.com/base'
    );
    for (const bad of ['https://u:p@preview.example.com', 'wss://preview.example.com', '']) {
      expect(normalizeSandboxPreviewBaseUrl(bad), bad).toBeUndefined();
    }

    const ep = parseHttpUrlEndpoint('https://PREVIEW.EXAMPLE.COM./sub')!;
    expect(ep).toEqual({
      protocol: 'https:',
      hostname: 'preview.example.com',
      port: '',
      origin: 'https://preview.example.com.'
    });
    expect(parseHostHeaderToken('a.example.com, b.example.com')).toBeUndefined();
    expect(parseHostHeaderToken('[::1]:080')).toEqual({ hostname: '::1', port: '80' });
    expect(hostMatchesHttpUrlEndpoint(parseHostHeaderToken('preview.example.com:443')!, ep)).toBe(
      true
    );
    expect(hostMatchesHttpUrlEndpoint(parseHostHeaderToken('preview.example.com:080')!, ep)).toBe(
      false
    );
  });

  it('extracts Origin, first Host, and first + tail 15 X-Forwarded-Host hops', () => {
    const hops = Array.from({ length: 20 }, (_, i) => `hop${i}.example.com`).join(', ');
    const origins = extractRequestOrigins({
      origin: 'https://app.example.com/ignored',
      host: 'internal.local:3000',
      'x-forwarded-host': hops
    });
    expect(origins).toEqual(
      expect.arrayContaining([
        'https://app.example.com',
        'http://internal.local:3000',
        'http://hop0.example.com',
        'http://hop19.example.com'
      ])
    );
    expect(origins).not.toContain('http://hop2.example.com');
  });

  it('resolves disabled, download (same-host / empty-sites fail-closed), and preview modes', () => {
    const app = 'https://app.example.com';
    const api = 'https://api.example.com';
    expect(resolveConfiguredSandboxSiteOrigins({ publicUrl: '', customApiDomain: api })).toEqual(
      []
    );
    expect(
      resolveConfiguredSandboxSiteOrigins({ publicUrl: 'not-a-url', customApiDomain: api })
    ).toEqual([]);
    expect(
      resolveConfiguredSandboxSiteOrigins({
        publicUrl: app,
        customApiDomain: api,
        customSharePageDomain: ''
      })
    ).toEqual([app, api]);

    const cases: Array<[string, string[], string, string[]?]> = [
      ['', [app], 'disabled'],
      [
        'https://app.example.com/sandbox',
        resolveConfiguredSandboxSiteOrigins({ publicUrl: '', customApiDomain: api }),
        'download'
      ],
      ['https://preview.example.com', [], 'download', [app]],
      ['https://sandbox.example.com/sub', [app], 'download', ['https://sandbox.example.com']],
      ['https://app.example.com/sandbox', [app], 'download'],
      ['http://app.example.com:3007/sandbox', ['https://APP.EXAMPLE.COM.'], 'download'],
      ['http://[::1]:3007/sandbox', ['http://[::1]:3000'], 'download'],
      ['https://sandbox.example.com/sub', [app], 'preview']
    ];
    for (const [previewUrl, siteOrigins, expected, requestOrigins] of cases) {
      expect(resolveSandboxPreviewMode({ previewUrl, siteOrigins, requestOrigins })).toBe(expected);
    }
  });

  it('verifies inbound proxy host fail-closed against main-site hops and port mismatch', () => {
    const siteOrigins = ['https://app.example.com'];
    const base = { previewUrl: 'https://preview.example.com:8443/sandbox', siteOrigins };
    for (const [previewUrl, inboundHost, expected] of [
      ['https://preview.example.com:8443/sandbox', 'preview.example.com:8443', true],
      ['https://preview.example.com/sandbox', 'preview.example.com', true],
      ['http://preview.example.com/sandbox', 'preview.example.com:080', true],
      ['https://preview.example.com/sandbox', 'preview.example.com:080', false]
    ] as const) {
      expect(isVerifiedCrossOriginPreviewHost({ previewUrl, siteOrigins, inboundHost })).toBe(
        expected
      );
    }
    for (const badHost of [
      undefined,
      '',
      'preview.example.com',
      'preview.example.com:443',
      'preview.example.com:080',
      'alt.example.com, preview.example.com:8443, alt.example.com',
      'app.example.com, preview.example.com:8443',
      ', preview.example.com:8443',
      'other.example.com:8443'
    ]) {
      expect(
        isVerifiedCrossOriginPreviewHost({ ...base, inboundHost: badHost }),
        String(badHost)
      ).toBe(false);
    }
  });
});
