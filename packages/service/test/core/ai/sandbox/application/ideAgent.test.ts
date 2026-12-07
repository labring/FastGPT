import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSandboxDiskUsage,
  getSandboxFilesystemUsage,
  invalidateIdeAgentPasswordCache,
  packSandboxDirectory,
  type IdeAgentEndpointClient
} from '@fastgpt/service/core/ai/sandbox/application/ideAgent';
import { isRecoverableSandboxError } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';

const createMockSandbox = (params: {
  id: string;
  url: string;
  headers?: Record<string, string>;
}): IdeAgentEndpointClient => ({
  id: params.id,
  getEndpoint: vi.fn(async () => ({
    host: '127.0.0.1',
    port: 1319,
    protocol: 'http' as const,
    url: params.url,
    headers: params.headers ?? { 'OPEN-SANDBOX-API-KEY': 'sandbox-api-secret' }
  })),
  readFiles: vi.fn(async () => [
    {
      path: '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password',
      content: Uint8Array.from(Buffer.from('ide-agent-secret\n')),
      error: null
    }
  ])
});

describe('ideAgent HTTP transport security', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    invalidateIdeAgentPasswordCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    invalidateIdeAgentPasswordCache();
  });

  it('passes redirect: "manual" for IDE Agent GET and POST routes', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ usedBytes: 1024, limitBytes: 4096 }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ totalBytes: 4096, availableBytes: 3072, usedBytes: 1024 }), {
          status: 200
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    globalThis.fetch = fetchMock;

    const sandbox = createMockSandbox({ id: 'sbx-redirect-opt', url: 'http://127.0.0.1:1319' });

    await expect(getSandboxDiskUsage({ sandbox })).resolves.toEqual({
      usedBytes: 1024,
      limitBytes: 4096
    });
    await expect(getSandboxFilesystemUsage(sandbox)).resolves.toEqual({
      totalBytes: 4096,
      availableBytes: 3072,
      usedBytes: 1024
    });
    await expect(packSandboxDirectory({ sandbox })).resolves.toBeNull();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init).toMatchObject({ redirect: 'manual' });
    }
  });

  it('rejects 3xx redirects without forwarding credentials, without retrying, and without marking recoverable', async () => {
    let targetHitCount = 0;
    const targetServer = createServer((_req, res) => {
      targetHitCount += 1;
      res.writeHead(200);
      res.end('should never be reached');
    });
    let redirectHitCount = 0;
    const redirectServer = createServer((_req, res) => {
      redirectHitCount += 1;
      const targetPort = (targetServer.address() as AddressInfo).port;
      res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/steal` });
      res.end();
    });

    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));

    try {
      const redirectPort = (redirectServer.address() as AddressInfo).port;
      const sandbox = createMockSandbox({
        id: 'sbx-redirect-live',
        url: `http://127.0.0.1:${redirectPort}`
      });

      const err = await packSandboxDirectory({ sandbox }).catch((caught) => caught);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe('IDE Agent /archive/pack received unexpected redirect (302)');
      expect(redirectHitCount).toBe(1);
      expect(targetHitCount).toBe(0);
      expect(isRecoverableSandboxError(err)).toBe(false);
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => redirectServer.close(() => resolve())),
        new Promise<void>((resolve) => targetServer.close(() => resolve()))
      ]);
    }
  });

  it('honors caller abort while SDK getEndpoint or readFiles (no AbortSignal support) hangs', async () => {
    const hanging = () => new Promise<never>(() => {});
    for (const [override, run] of [
      [
        { getEndpoint: vi.fn(hanging) },
        (sandbox: IdeAgentEndpointClient, signal: AbortSignal) =>
          getSandboxDiskUsage({ sandbox, signal })
      ],
      [
        { readFiles: vi.fn(hanging) },
        (sandbox: IdeAgentEndpointClient, signal: AbortSignal) =>
          getSandboxFilesystemUsage(sandbox, { signal })
      ]
    ] as const) {
      const ctrl = new AbortController();
      const probe = run(
        { ...createMockSandbox({ id: 'sbx-hang', url: 'http://127.0.0.1:1319' }), ...override },
        ctrl.signal
      );
      ctrl.abort(new Error('user stopped'));
      await expect(probe).rejects.toThrow('user stopped');
    }
  });
});
