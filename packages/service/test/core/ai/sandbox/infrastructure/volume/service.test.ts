import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';

const volumeConfigMock = vi.hoisted(() => ({
  readLive: false,
  config: {
    url: 'http://volume-manager.local',
    token: 'volume-token',
    volumeNamePrefix: 'fastgpt-session'
  }
}));

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/volume/config', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@fastgpt/service/core/ai/sandbox/infrastructure/volume/config')
    >();
  return {
    getVolumeManagerEnvConfig: () =>
      volumeConfigMock.readLive ? actual.getVolumeManagerEnvConfig() : volumeConfigMock.config
  };
});

import {
  buildVolumeConfig,
  checkSessionVolumeExists,
  createSessionVolumeClaimName,
  deleteSessionVolume,
  ensureSessionVolume,
  getSessionVolumeClaimName,
  getSessionVolumeConfig,
  inspectSessionVolume,
  listSessionVolumes,
  parseSandboxIdFromVolumeClaimName,
  resizeSessionVolume,
  VolumeManagerError
} from '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service';

describe('sandbox volume service', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    volumeConfigMock.config = {
      url: 'http://volume-manager.local',
      token: 'volume-token',
      volumeNamePrefix: 'fastgpt-session'
    };
  });

  it('sends live storage size and credentials to the volume-manager HTTP boundary', async () => {
    const requests: Array<{ method?: string; path?: string; token?: string; body: any }> = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      requests.push({ method: req.method, path: req.url, token: req.headers.authorization, body });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body ? { claimName: body.claimName, created: false } : {}));
    });
    const original = global.systemInstanceConfig;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('Missing volume fixture address');
      global.systemInstanceConfig = createDefaultInstanceConfig();
      volumeConfigMock.readLive = true;
      const config = getTestInstanceConfig().subservice.agentSandbox;
      config.opensandbox.volumeManagerUrl = `http://127.0.0.1:${address.port}`;
      for (const size of [2, 5]) {
        config.common.storageSizeGi = size;
        config.opensandbox.volumeManagerToken = `synthetic-${size}`;
        config.opensandbox.volumeNamePrefix = `owned-${size}`;
        const claim = createSessionVolumeClaimName({
          sandboxId: 'abc123',
          generationId: 'generation1'
        });
        expect(claim).toBe(`owned-${size}-abc123-generation1`);
        await expect(getSessionVolumeConfig(claim)).resolves.toMatchObject({
          storage: { volumes: [{ claimName: claim }] }
        });
        await deleteSessionVolume(claim);
        expect(requests.slice(-2)).toEqual([
          {
            method: 'POST',
            path: '/v1/volumes/ensure',
            token: `Bearer synthetic-${size}`,
            body: { claimName: claim, storageSize: `${size}Gi` }
          },
          {
            method: 'DELETE',
            path: `/v1/volumes/${claim}`,
            token: `Bearer synthetic-${size}`,
            body: undefined
          }
        ]);
      }
    } finally {
      volumeConfigMock.readLive = false;
      global.systemInstanceConfig = original;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  });

  it('builds provider volume config and persisted storage metadata', () => {
    expect(buildVolumeConfig('claim-1')).toEqual({
      volumes: [
        {
          name: 'workspace',
          pvc: {
            claimName: 'claim-1',
            createIfNotExists: false,
            deleteOnSandboxTermination: false
          },
          mountPath: '/home/sandbox'
        }
      ],
      storage: {
        volumes: [{ name: 'workspace', claimName: 'claim-1', mountPath: '/home/sandbox' }],
        mountPath: '/home/sandbox'
      }
    });
  });

  it('generates a claimName and reads it from storage', () => {
    const claimName = createSessionVolumeClaimName({
      sandboxId: 'ABC123',
      generationId: 'generation1'
    });

    expect(claimName).toBe('fastgpt-session-abc123-generation1');
    expect(getSessionVolumeClaimName(buildVolumeConfig(claimName).storage)).toBe(claimName);
  });

  it('generates a short prefixed claimName when no generation is provided', () => {
    const claimName = createSessionVolumeClaimName({ sandboxId: 'ABC123' });

    expect(claimName).toMatch(/^fastgpt-session-abc123-[a-f0-9]{8}$/);
  });

  it('omits auth header when volume-manager token is not configured', async () => {
    volumeConfigMock.config.token = '';
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 204,
      json: async () => ({ claimName: 'claim-1', created: true }),
      text: async () => ''
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(ensureSessionVolume('claim-1')).resolves.toBe('claim-1');
    await expect(deleteSessionVolume('fastgpt-session-claim-1')).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://volume-manager.local/v1/volumes/ensure',
      expect.objectContaining({
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ claimName: 'claim-1', storageSize: '1Gi' })
      })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://volume-manager.local/v1/volumes/fastgpt-session-claim-1',
      expect.objectContaining({
        headers: {}
      })
    );
  });

  it('unwraps JSON error envelope on ensure failure and omits raw non-JSON body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'boom' }), {
            status: 500,
            headers: { 'content-type': 'application/json' }
          })
      )
    );

    await expect(ensureSessionVolume('claim-1')).rejects.toThrow('volume-manager error: 500 boom');
  });

  it('deletes session volume and treats 404 as success', async () => {
    const fetchMock = vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(async () => ({
      ok: true,
      status: 204,
      text: async () => ''
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(deleteSessionVolume('fastgpt-session-a')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://volume-manager.local/v1/volumes/fastgpt-session-a',
      expect.objectContaining({
        method: 'DELETE',
        headers: { Authorization: 'Bearer volume-token' }
      })
    );

    const cancelBody = vi.fn(async () => undefined);
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 404,
      body: { cancel: cancelBody },
      text: async () => 'not found'
    });
    await expect(deleteSessionVolume('fastgpt-session-missing')).resolves.toBeUndefined();
    expect(cancelBody).toHaveBeenCalledTimes(1);

    volumeConfigMock.config.volumeNamePrefix = 'new-prefix';
    fetchMock.mockResolvedValueOnce({ ok: true, status: 204, text: async () => '' });
    await expect(deleteSessionVolume('legacy-prefix-a')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://volume-manager.local/v1/volumes/legacy-prefix-a',
      expect.objectContaining({
        method: 'DELETE',
        headers: { Authorization: 'Bearer volume-token' }
      })
    );
  });

  it('unwraps JSON error envelope on delete failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'unavailable' }), {
            status: 503,
            headers: { 'content-type': 'application/json' }
          })
      )
    );

    await expect(deleteSessionVolume('fastgpt-session-claim-1')).rejects.toThrow(
      'volume-manager error: 503 unavailable'
    );
  });

  it('rejects a different claimName returned by volume-manager', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ claimName: 'other-claim', created: false })
      }))
    );

    await expect(ensureSessionVolume('claim-1')).rejects.toThrow(
      'expected claim-1, received other-claim'
    );
  });

  it('parses sandboxId from both -0 and 8-hex generation claimNames', () => {
    expect(
      parseSandboxIdFromVolumeClaimName({
        claimName: 'fastgpt-session-app-abc-123-0',
        volumeNamePrefix: 'fastgpt-session'
      })
    ).toBe('app-abc-123');
    expect(
      parseSandboxIdFromVolumeClaimName({
        claimName: 'fastgpt-session-app-abc-123-deadbeef',
        volumeNamePrefix: 'fastgpt-session'
      })
    ).toBe('app-abc-123');
    expect(
      parseSandboxIdFromVolumeClaimName({
        claimName: 'fastgpt-session-0',
        volumeNamePrefix: 'fastgpt-session'
      })
    ).toBeUndefined();
    expect(
      parseSandboxIdFromVolumeClaimName({
        claimName: 'other-prefix-app-1-0',
        volumeNamePrefix: 'fastgpt-session'
      })
    ).toBeUndefined();
    expect(
      parseSandboxIdFromVolumeClaimName({
        claimName: 'fastgpt-session-legacy-no-gen',
        volumeNamePrefix: 'fastgpt-session'
      })
    ).toBeUndefined();
  });

  it('inspectSessionVolume throws on 404 or mismatched claimName', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Volume not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' }
      })
    );
    await expect(inspectSessionVolume('fastgpt-session-missing')).rejects.toThrow(
      'volume-manager inspect error: 404 Volume not found'
    );

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ claimName: 'other-claim' }),
      text: async () => ''
    });
    await expect(inspectSessionVolume('fastgpt-session-a')).rejects.toThrow(
      'expected fastgpt-session-a, received other-claim'
    );
  });

  it('inspectSessionVolume parses K8s PVC status fields and supports minimal Docker responses', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const k8sPayload = {
      claimName: 'fastgpt-session-a-0',
      capacityBytes: 1024 ** 3,
      fileSystemResizePending: true
    };
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => k8sPayload,
      text: async () => ''
    });

    await expect(
      inspectSessionVolume('fastgpt-session-a-0', { signal: controller.signal })
    ).resolves.toEqual(k8sPayload);
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://volume-manager.local/v1/volumes/fastgpt-session-a-0',
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: 'Bearer volume-token' },
        signal: expect.any(AbortSignal)
      })
    );

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ claimName: 'fastgpt-session-docker-0' }),
      text: async () => ''
    });
    await expect(inspectSessionVolume('fastgpt-session-docker-0')).resolves.toEqual({
      claimName: 'fastgpt-session-docker-0'
    });
  });

  it('strips trailing slashes from configured URL and propagates caller AbortSignal', async () => {
    volumeConfigMock.config.url = 'http://volume-manager.local///';
    const controller = new AbortController();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.signal?.aborted) {
        throw init.signal.reason ?? new Error('aborted');
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ claimName: 'claim-slash', created: false }),
        text: async () => ''
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    await ensureSessionVolume('claim-slash', { signal: controller.signal });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://volume-manager.local/v1/volumes/ensure',
      expect.objectContaining({
        signal: expect.any(AbortSignal)
      })
    );

    controller.abort(new Error('lease aborted'));
    await expect(
      deleteSessionVolume('fastgpt-session-slash', { signal: controller.signal })
    ).rejects.toThrow('lease aborted');
  });

  it('resizes PVC, unwraps JSON error envelopes, and omits raw upstream 502 bodies', async () => {
    const fetchMock = vi.fn<(...args: unknown[]) => Promise<Response>>(
      async () =>
        new Response(
          JSON.stringify({
            claimName: 'fastgpt-session-a-0',
            resized: true,
            capacityBytes: 1_073_741_824
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      resizeSessionVolume('fastgpt-session-a-0', { storageSize: '2Gi' })
    ).resolves.toEqual({
      claimName: 'fastgpt-session-a-0',
      resized: true,
      capacityBytes: 1_073_741_824
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://volume-manager.local/v1/volumes/fastgpt-session-a-0/resize',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ storageSize: '2Gi' })
      })
    );

    for (const [status, body, expected] of [
      [
        403,
        '{"error":"K8s PVC resize failed (403): allowVolumeExpansion is false"}',
        'volume-manager resize error: 403 K8s PVC resize failed (403): allowVolumeExpansion is false'
      ],
      [502, '{"requestId":"secret-req-123"}', 'volume-manager resize error: 502'],
      [502, '<html>502 Bad Gateway: internal-proxy-host</html>', 'volume-manager resize error: 502']
    ] as const) {
      fetchMock.mockResolvedValueOnce(new Response(body, { status }));
      const err = await resizeSessionVolume('fastgpt-session-a-0', { storageSize: '3Gi' }).catch(
        (e: Error) => e
      );
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(expected);
    }
  });

  it('uses 30s default timeout for exists/resize/list and 350s long timeout only for ensure/delete', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          claimName: 'fastgpt-session-t-0',
          created: false,
          resized: true,
          items: []
        }),
        text: async () => ''
      }))
    );

    try {
      await inspectSessionVolume('fastgpt-session-t-0');
      await resizeSessionVolume('fastgpt-session-t-0', { storageSize: '2Gi' });
      await listSessionVolumes();
      await ensureSessionVolume('fastgpt-session-t-0');
      await deleteSessionVolume('fastgpt-session-t-0');

      expect(timeoutSpy.mock.calls.map(([ms]) => ms)).toEqual([
        30_000, 30_000, 30_000, 350_000, 350_000
      ]);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('wraps non-2xx responses and transport errors in VolumeManagerError with statusCode and cause', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'pvc quota full' }), {
        status: 503,
        headers: { 'content-type': 'application/json' }
      })
    );
    const httpErr = await ensureSessionVolume('fastgpt-session-vm-err-0').catch((err) => err);
    expect(httpErr).toBeInstanceOf(VolumeManagerError);
    expect((httpErr as VolumeManagerError).statusCode).toBe(503);
    expect((httpErr as VolumeManagerError).message).toBe(
      'volume-manager error: 503 pvc quota full'
    );

    const rootCause = new TypeError('fetch failed');
    fetchMock.mockRejectedValueOnce(rootCause);
    const transportErr = await ensureSessionVolume('fastgpt-session-vm-err-0').catch((err) => err);
    expect(transportErr).toBeInstanceOf(VolumeManagerError);
    expect((transportErr as VolumeManagerError).statusCode).toBeUndefined();
    expect((transportErr as VolumeManagerError).cause).toBe(rootCause);
    expect((transportErr as VolumeManagerError).message).toBe('volume-manager error: fetch failed');
  });

  it('checkSessionVolumeExists accepts only JSON Volume not found 404 and fails fast on bare 404, non-404 HTTP, or transport errors', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const makeStreamResponse = (chunks: Uint8Array[], headers: Record<string, string>) => {
      let pulled = 0;
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (pulled < chunks.length) {
              controller.enqueue(chunks[pulled]);
              pulled += 1;
            } else {
              controller.close();
            }
          },
          cancel() {
            cancelled = true;
          }
        },
        { highWaterMark: 0 }
      );
      return {
        response: new Response(stream, { status: 404, headers }),
        get pulled() {
          return pulled;
        },
        get cancelled() {
          return cancelled;
        }
      };
    };

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ claimName: 'fastgpt-session-exists-0' }), {
        status: 200,
        headers: { 'content-type': 'application/json; charset=UTF-8' }
      })
    );
    await expect(checkSessionVolumeExists('fastgpt-session-exists-0')).resolves.toBe(true);

    // 仅明确返回 application/json {"error":"Volume not found"} 才确认 PVC 丢失。
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Volume not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json; charset=UTF-8' }
      })
    );
    await expect(checkSessionVolumeExists('fastgpt-session-missing-0')).resolves.toBe(false);

    // 旧版缺路由、网关 HTML、伪 JSON 参数、超限 Content-Length 直接取消流不读体；非匹配/非法 JSON 读体后抛 404。
    const encoder = new TextEncoder();
    const cancelWithoutRead404: Array<[Record<string, string>, string]> = [
      [{ 'content-type': 'text/plain; charset=UTF-8' }, '404 Not Found'],
      [{ 'content-type': 'text/plain' }, '{"error":"Volume not found"}'],
      [{ 'content-type': 'text/plain; x=application/json' }, '{"error":"Volume not found"}'],
      [{ 'content-type': 'text/html' }, '<html>404</html>'],
      [
        { 'content-type': 'application/json', 'content-length': '9000' },
        '{"error":"Volume not found"}'
      ]
    ];
    for (const [headers, body] of cancelWithoutRead404) {
      const tracked = makeStreamResponse([encoder.encode(body)], headers);
      fetchMock.mockResolvedValueOnce(tracked.response);
      await expect(checkSessionVolumeExists('fastgpt-session-bare-404-0')).rejects.toMatchObject({
        statusCode: 404,
        message: 'volume-manager inspect error: 404'
      });
      expect(tracked.cancelled).toBe(true);
      expect(tracked.pulled).toBe(0);
    }

    const readJson404: Array<[string, string]> = [
      ['{"error":" Volume not found "}', ' Volume not found'],
      ['{"error":"Route not found"}', ' Route not found'],
      ['{not-valid-json', ''],
      ['', '']
    ];
    for (const [body, suffix] of readJson404) {
      const tracked = makeStreamResponse(body ? [encoder.encode(body)] : [], {
        'content-type': 'application/json'
      });
      fetchMock.mockResolvedValueOnce(tracked.response);
      await expect(checkSessionVolumeExists('fastgpt-session-bare-404-0')).rejects.toMatchObject({
        statusCode: 404,
        message: `volume-manager inspect error: 404${suffix}`
      });
      expect(tracked.cancelled).toBe(false);
      expect(tracked.pulled).toBe(body ? 1 : 0);
    }

    // 跨 chunk 多字节 UTF-8 解码与无 Content-Length 超 8 KiB 流式取消。
    const utf8Bytes = encoder.encode(JSON.stringify({ error: '卷缺失' }));
    const splitAt = utf8Bytes.indexOf(0xe5) + 1;
    fetchMock.mockResolvedValueOnce(
      makeStreamResponse([utf8Bytes.subarray(0, splitAt), utf8Bytes.subarray(splitAt)], {
        'content-type': 'application/json; charset=UTF-8'
      }).response
    );
    await expect(checkSessionVolumeExists('fastgpt-session-utf8-404-0')).rejects.toMatchObject({
      statusCode: 404,
      message: 'volume-manager inspect error: 404 卷缺失'
    });

    const oversizedTracked = makeStreamResponse(
      [
        encoder.encode(`{"error":"Volume not found","pad":"${'a'.repeat(5 * 1024)}`),
        encoder.encode('b'.repeat(5 * 1024)),
        encoder.encode('c'.repeat(5 * 1024))
      ],
      { 'content-type': 'application/json; charset=UTF-8' }
    );
    fetchMock.mockResolvedValueOnce(oversizedTracked.response);
    await expect(checkSessionVolumeExists('fastgpt-session-oversized-404-0')).rejects.toMatchObject(
      {
        statusCode: 404,
        message: 'volume-manager inspect error: 404'
      }
    );
    expect(oversizedTracked.cancelled).toBe(true);
    expect(oversizedTracked.pulled).toBe(2);

    for (const status of [401, 403, 500, 503]) {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: `upstream-${status}` }), {
          status,
          headers: { 'content-type': 'application/json' }
        })
      );
      await expect(checkSessionVolumeExists('fastgpt-session-err-0')).rejects.toMatchObject({
        statusCode: status
      });
    }

    const networkCause = new TypeError('fetch failed');
    fetchMock.mockRejectedValueOnce(networkCause);
    await expect(checkSessionVolumeExists('fastgpt-session-net-0')).rejects.toMatchObject({
      statusCode: undefined,
      cause: networkCause
    });

    // 建连中止与读体期间中止均原样透传调用方 abort reason。
    const controller = new AbortController();
    controller.abort(new Error('lease cancelled'));
    fetchMock.mockImplementationOnce(async (_url: string, init?: RequestInit) => {
      throw init?.signal?.reason ?? new Error('aborted');
    });
    await expect(
      checkSessionVolumeExists('fastgpt-session-abort-0', { signal: controller.signal })
    ).rejects.toThrow('lease cancelled');

    const bodyAbort = new AbortController();
    fetchMock.mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            bodyAbort.abort(new Error('lease cancelled mid-body'));
            throw new Error('stream aborted');
          }
        }),
        { status: 404, headers: { 'content-type': 'application/json' } }
      )
    );
    await expect(
      checkSessionVolumeExists('fastgpt-session-body-abort-0', { signal: bodyAbort.signal })
    ).rejects.toThrow('lease cancelled mid-body');
  });
});
