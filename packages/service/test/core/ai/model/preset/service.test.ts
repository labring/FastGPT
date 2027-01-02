import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { serviceEnv } from '@fastgpt/service/env';

const mocks = vi.hoisted(() => ({
  getPluginModelPresetMeta: vi.fn(),
  installPluginModelPresets: vi.fn(),
  refreshModelProvidersClusterCache: vi.fn(),
  preloadModelProviders: vi.fn(),
  writeSystemModelAudit: vi.fn(),
  refreshModelCatalogVersion: vi.fn(),
  redisMarkers: new Map<string, string>(),
  redisVersions: new Map<string, string>()
}));

vi.mock('@fastgpt/dal/redis/caches', () => ({
  successMarkerCache: {
    has: vi.fn(async (params: { scope: string; segments: readonly (string | number)[] }) => {
      const key = `${params.scope}:${params.segments.join(':')}`;
      return mocks.redisMarkers.get(key) === '1';
    }),
    mark: vi.fn(
      async ({ params }: { params: { scope: string; segments: readonly (string | number)[] } }) => {
        const key = `${params.scope}:${params.segments.join(':')}`;
        mocks.redisMarkers.set(key, '1');
      }
    ),
    clear: vi.fn(async (params: { scope: string; segments: readonly (string | number)[] }) => {
      const key = `${params.scope}:${params.segments.join(':')}`;
      return mocks.redisMarkers.delete(key);
    })
  },
  systemVersionCache: {
    getOrInitialize: vi.fn(async ({ key }: { key: string }) => {
      if (!mocks.redisVersions.has(key)) {
        mocks.redisVersions.set(key, 'v-init');
      }
      return mocks.redisVersions.get(key)!;
    }),
    refresh: vi.fn(async ({ key }: { key: string }) => {
      const next = `v-${mocks.redisVersions.size + Math.random()}`;
      mocks.redisVersions.set(key, next);
    })
  }
}));

vi.mock('@fastgpt/service/core/ai/model/preset/pluginClient', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/ai/model/preset/pluginClient')>();
  return {
    ...actual,
    getPluginModelPresetMeta: mocks.getPluginModelPresetMeta,
    installPluginModelPresets: mocks.installPluginModelPresets
  };
});

vi.mock('@fastgpt/service/core/ai/model/provider/controller', () => ({
  preloadModelProviders: mocks.preloadModelProviders
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/version', () => ({
  refreshModelCatalogVersion: mocks.refreshModelCatalogVersion
}));

vi.mock('@fastgpt/service/core/ai/model/audit', () => ({
  writeSystemModelAudit: mocks.writeSystemModelAudit
}));

import {
  getModelPresetStatus,
  MAX_MODEL_PRESET_UPLOAD_BYTES,
  resetModelPresetRuntimeStateForTest,
  syncModelPresetsFromMarketplace,
  uploadModelPresetPackages
} from '@fastgpt/service/core/ai/model/preset/service';
import { PluginModelPresetError } from '@fastgpt/service/core/ai/model/preset/pluginClient';
import {
  ensureFreshModelProviders,
  refreshModelProvidersClusterCache,
  resetModelProviderVersionStateForTest
} from '@fastgpt/service/core/ai/model/provider/version';

const previousMarketplaceUrl = serviceEnv.MARKETPLACE_URL;

const buildJsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });

describe('model preset sync & upload service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redisMarkers.clear();
    mocks.redisVersions.clear();
    resetModelPresetRuntimeStateForTest();
    resetModelProviderVersionStateForTest();
    global.ModelProviderRawCache = [];
    Object.assign(serviceEnv, { MARKETPLACE_URL: 'https://marketplace.test' });
    mocks.preloadModelProviders.mockResolvedValue(undefined);
    mocks.refreshModelCatalogVersion.mockResolvedValue(undefined);
  });

  afterEach(() => {
    Object.assign(serviceEnv, { MARKETPLACE_URL: previousMarketplaceUrl });
  });

  it('E3: returns not_modified with zero package downloads when all provider ETags match', async () => {
    mocks.getPluginModelPresetMeta.mockResolvedValue({
      updatedAt: '2026-12-29T01:00:00.000Z',
      modelCount: 120,
      providerCount: 2,
      providers: [
        {
          pluginId: 'model-provider-openai',
          provider: 'OpenAI',
          version: '1.0.0',
          etag: 'etag-openai-1',
          source: 'marketplace',
          modelCount: 80,
          updatedAt: '2026-12-29T01:00:00.000Z'
        },
        {
          pluginId: 'model-provider-deepseek',
          provider: 'DeepSeek',
          version: '1.0.0',
          etag: 'etag-ds-1',
          source: 'marketplace',
          modelCount: 40,
          updatedAt: '2026-12-29T01:00:00.000Z'
        }
      ]
    });

    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url === 'https://marketplace.test/api/tool/versions?type=model') {
        return buildJsonResponse({
          code: 200,
          data: [
            {
              type: 'model',
              toolId: 'model-provider-openai',
              version: '1.0.0',
              etag: 'etag-openai-1',
              downloadUrl: 'https://cdn.test/openai.pkg'
            },
            {
              type: 'model',
              toolId: 'model-provider-deepseek',
              version: '1.0.0',
              etag: 'etag-ds-1',
              downloadUrl: 'https://cdn.test/deepseek.pkg'
            }
          ]
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const res = await syncModelPresetsFromMarketplace({
      trigger: 'manual',
      marketplaceEnabled: true,
      fetchImpl
    });

    expect(res).toEqual({
      status: 'not_modified',
      updatedProviders: [],
      modelCount: 120,
      providerCount: 2,
      updatedAt: '2026-12-29T01:00:00.000Z'
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(mocks.installPluginModelPresets).not.toHaveBeenCalled();
    expect(mocks.writeSystemModelAudit).not.toHaveBeenCalled();

    const status = await getModelPresetStatus({ marketplaceEnabled: true });
    expect(status.marketplaceReachable).toBe(true);
  });

  it('E2: downloads ONLY changed provider .pkg files, refreshes cluster cache, and records audit on manual sync', async () => {
    mocks.getPluginModelPresetMeta.mockResolvedValue({
      updatedAt: '2026-12-29T01:00:00.000Z',
      modelCount: 120,
      providerCount: 2,
      providers: [
        {
          pluginId: 'model-provider-openai',
          provider: 'OpenAI',
          version: '1.0.0',
          etag: 'etag-openai-1',
          source: 'marketplace',
          modelCount: 80,
          updatedAt: '2026-12-29T01:00:00.000Z'
        },
        {
          pluginId: 'model-provider-deepseek',
          provider: 'DeepSeek',
          version: '1.0.0',
          etag: 'etag-ds-1',
          source: 'marketplace',
          modelCount: 40,
          updatedAt: '2026-12-29T01:00:00.000Z'
        }
      ]
    });
    mocks.installPluginModelPresets.mockResolvedValue({
      updatedProviders: ['DeepSeek'],
      meta: {
        updatedAt: '2026-12-29T03:15:00.000Z',
        modelCount: 125,
        providerCount: 2,
        providers: []
      }
    });

    const requestedUrls: string[] = [];
    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === 'https://marketplace.test/api/tool/versions?type=model') {
        return buildJsonResponse({
          code: 200,
          data: [
            {
              type: 'model',
              toolId: 'model-provider-openai',
              version: '1.0.0',
              etag: 'etag-openai-1',
              downloadUrl: 'https://cdn.test/openai.pkg'
            },
            {
              type: 'model',
              toolId: 'model-provider-deepseek',
              version: '1.0.1',
              etag: 'etag-ds-2',
              downloadUrl: 'https://cdn.test/deepseek-v2.pkg'
            }
          ]
        });
      }
      if (url === 'https://cdn.test/deepseek-v2.pkg') {
        return new Response(Buffer.from('fake-deepseek-pkg'), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const audit = { userId: 'u1', teamId: 't1', tmbId: 'm1' };
    const res = await syncModelPresetsFromMarketplace({
      trigger: 'manual',
      marketplaceEnabled: true,
      audit,
      fetchImpl
    });

    expect(res).toEqual({
      status: 'updated',
      updatedProviders: ['DeepSeek'],
      modelCount: 125,
      providerCount: 2,
      updatedAt: '2026-12-29T03:15:00.000Z'
    });
    expect(requestedUrls).toEqual([
      'https://marketplace.test/api/tool/versions?type=model',
      'https://cdn.test/deepseek-v2.pkg'
    ]);
    expect(mocks.installPluginModelPresets).toHaveBeenCalledWith({
      files: [
        {
          filename: 'model-provider-deepseek.pkg',
          buffer: Buffer.from('fake-deepseek-pkg'),
          mimetype: 'application/octet-stream'
        }
      ],
      source: 'marketplace',
      fetchImpl
    });
    expect(mocks.preloadModelProviders).toHaveBeenCalledTimes(1);
    expect(mocks.refreshModelCatalogVersion).toHaveBeenCalledTimes(1);
    expect(mocks.writeSystemModelAudit).toHaveBeenCalledWith({
      audit,
      event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_PRESETS,
      params: {
        source: 'marketplace',
        updatedProviders: ['DeepSeek'],
        modelCount: 125,
        providerCount: 2
      }
    });
  });

  it('E1: degrades silently in cron mode and marks marketplaceReachable=false on network error', async () => {
    mocks.getPluginModelPresetMeta.mockResolvedValue({
      modelCount: 400,
      providerCount: 38,
      providers: []
    });

    const fetchImpl = vi.fn<typeof globalThis.fetch>(async () => {
      throw new Error('connect ETIMEDOUT');
    });

    const cronRes = await syncModelPresetsFromMarketplace({
      trigger: 'cron',
      marketplaceEnabled: true,
      fetchImpl
    });

    expect(cronRes).toEqual({ status: 'failed', updatedProviders: [] });
    expect(mocks.installPluginModelPresets).not.toHaveBeenCalled();

    const status = await getModelPresetStatus({ marketplaceEnabled: true });
    expect(status).toEqual({
      modelCount: 400,
      providerCount: 38,
      marketplaceEnabled: true,
      marketplaceReachable: false
    });

    await expect(
      syncModelPresetsFromMarketplace({
        trigger: 'manual',
        marketplaceEnabled: true,
        fetchImpl
      })
    ).rejects.toMatchObject({ statusCode: 502 });
  });

  it('handles disabled marketplace cleanly for cron, manual sync, and status', async () => {
    mocks.getPluginModelPresetMeta.mockResolvedValue({
      modelCount: 400,
      providerCount: 38,
      providers: []
    });

    const cronRes = await syncModelPresetsFromMarketplace({
      trigger: 'cron',
      marketplaceEnabled: false
    });
    expect(cronRes).toEqual({ status: 'skipped', updatedProviders: [] });

    await expect(
      syncModelPresetsFromMarketplace({
        trigger: 'manual',
        marketplaceEnabled: false
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    const status = await getModelPresetStatus({ marketplaceEnabled: false });
    expect(status.marketplaceEnabled).toBe(false);
    expect(status.marketplaceReachable).toBeNull();
  });

  it('validates offline upload packages, maps plugin 400 errors (E4), and audits valid uploads', async () => {
    await expect(uploadModelPresetPackages({ files: [] })).rejects.toMatchObject({
      statusCode: 400
    });

    await expect(
      uploadModelPresetPackages({
        files: [{ filename: 'bad.txt', buffer: Buffer.from('nope') }]
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      uploadModelPresetPackages({
        files: [
          {
            filename: 'huge.zip',
            buffer: Buffer.alloc(MAX_MODEL_PRESET_UPLOAD_BYTES + 1)
          }
        ]
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    mocks.installPluginModelPresets.mockRejectedValueOnce(
      new PluginModelPresetError({
        statusCode: 400,
        message: 'Corrupted zip archive'
      })
    );
    await expect(
      uploadModelPresetPackages({
        files: [{ filename: 'corrupt.zip', buffer: Buffer.from('not-a-zip') }]
      })
    ).rejects.toEqual(new ApiHttpError(400, 'Corrupted zip archive'));

    mocks.installPluginModelPresets.mockResolvedValueOnce({
      updatedProviders: ['OpenAI', 'Claude'],
      meta: {
        updatedAt: '2026-12-29T04:00:00.000Z',
        modelCount: 410,
        providerCount: 39,
        providers: []
      }
    });

    const audit = { userId: 'u-root', teamId: 't-root', tmbId: 'm-root' };
    const res = await uploadModelPresetPackages({
      files: [{ filename: 'fastgpt-model-presets.zip', buffer: Buffer.from('zip-bytes') }],
      audit
    });

    expect(res).toEqual({
      updatedProviders: ['OpenAI', 'Claude'],
      modelCount: 410,
      providerCount: 39,
      updatedAt: '2026-12-29T04:00:00.000Z'
    });
    expect(mocks.preloadModelProviders).toHaveBeenCalledTimes(1);
    expect(mocks.writeSystemModelAudit).toHaveBeenCalledWith({
      audit,
      event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_PRESETS,
      params: {
        source: 'upload',
        updatedProviders: ['OpenAI', 'Claude'],
        modelCount: 410,
        providerCount: 39
      }
    });
  });

  it('E6: triggers provider cache reload on another replica when Redis version advances', async () => {
    // Replica starts and aligns with initial Redis version
    await ensureFreshModelProviders();
    expect(mocks.preloadModelProviders).toHaveBeenCalledTimes(1);

    // Subsequent read with unchanged version hits local cache
    await ensureFreshModelProviders();
    expect(mocks.preloadModelProviders).toHaveBeenCalledTimes(1);

    // Simulate another replica bumping Redis version
    mocks.redisVersions.set('aiModelProviders', 'v-replica-2-update');
    await ensureFreshModelProviders();
    expect(mocks.preloadModelProviders).toHaveBeenCalledTimes(2);

    // Explicit cluster refresh reloads and bumps Redis version
    await refreshModelProvidersClusterCache();
    expect(mocks.preloadModelProviders).toHaveBeenCalledTimes(3);
  });

  it('ignores non-model items returned by legacy marketplaces that do not filter ?type=model', async () => {
    mocks.getPluginModelPresetMeta.mockResolvedValue({
      updatedAt: '2026-12-29T01:00:00.000Z',
      modelCount: 120,
      providerCount: 2,
      providers: []
    });

    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url === 'https://marketplace.test/api/tool/versions?type=model') {
        return buildJsonResponse({
          code: 200,
          data: [
            {
              type: 'tool',
              toolId: 'weather-search',
              version: '1.0.0',
              etag: 'etag-tool-1',
              downloadUrl: 'https://cdn.test/weather.pkg'
            },
            {
              toolId: 'legacy-tool-without-type',
              version: '1.0.0',
              etag: 'etag-tool-2'
            }
          ]
        });
      }
      throw new Error(`Unexpected download for non-model item: ${url}`);
    });

    const res = await syncModelPresetsFromMarketplace({
      trigger: 'manual',
      marketplaceEnabled: true,
      fetchImpl
    });

    expect(res).toEqual({
      status: 'not_modified',
      updatedProviders: [],
      modelCount: 120,
      providerCount: 2,
      updatedAt: '2026-12-29T01:00:00.000Z'
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(mocks.installPluginModelPresets).not.toHaveBeenCalled();
  });

  it('maps upstream 4xx plugin install errors to 502 during marketplace sync', async () => {
    mocks.getPluginModelPresetMeta.mockResolvedValue({
      modelCount: 0,
      providerCount: 0,
      providers: []
    });
    mocks.installPluginModelPresets.mockRejectedValueOnce(
      new PluginModelPresetError({
        statusCode: 400,
        message: 'Corrupted upstream pkg'
      })
    );

    const fetchImpl = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input);
      if (url === 'https://marketplace.test/api/tool/versions?type=model') {
        return buildJsonResponse({
          code: 200,
          data: [
            {
              type: 'model',
              toolId: 'model-provider-openai',
              version: '1.0.0',
              etag: 'etag-broken',
              downloadUrl: 'https://cdn.test/broken.pkg'
            }
          ]
        });
      }
      return new Response(Buffer.from('broken-pkg'), { status: 200 });
    });

    await expect(
      syncModelPresetsFromMarketplace({
        trigger: 'manual',
        marketplaceEnabled: true,
        fetchImpl
      })
    ).rejects.toEqual(new ApiHttpError(502, 'Corrupted upstream pkg'));
  });

  it('does not fail committed upload or skip audit if local provider preload fails transiently', async () => {
    mocks.installPluginModelPresets.mockResolvedValueOnce({
      updatedProviders: ['OpenAI'],
      meta: {
        updatedAt: '2026-12-29T05:00:00.000Z',
        modelCount: 405,
        providerCount: 38,
        providers: []
      }
    });
    mocks.preloadModelProviders.mockRejectedValueOnce(new Error('transient plugin hiccup'));

    const audit = { userId: 'u-root', teamId: 't-root', tmbId: 'm-root' };
    const res = await uploadModelPresetPackages({
      files: [{ filename: 'model-provider-openai.pkg', buffer: Buffer.from('valid-pkg') }],
      audit
    });

    expect(res).toEqual({
      updatedProviders: ['OpenAI'],
      modelCount: 405,
      providerCount: 38,
      updatedAt: '2026-12-29T05:00:00.000Z'
    });
    expect(mocks.refreshModelCatalogVersion).toHaveBeenCalledTimes(1);
    expect(mocks.writeSystemModelAudit).toHaveBeenCalledTimes(1);

    // Subsequent read barrier retries reload because loadedProviderVersion was cleared on failure
    mocks.preloadModelProviders.mockResolvedValueOnce(undefined);
    await ensureFreshModelProviders();
    expect(mocks.preloadModelProviders).toHaveBeenCalledTimes(2);
  });

  it('serializes write-after-preset-update reload behind in-flight read so stale snapshot cannot overwrite newer providers', async () => {
    const events: string[] = [];
    let resolveFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => {
      resolveFirstRead = resolve;
    });

    mocks.preloadModelProviders
      .mockImplementationOnce(async () => {
        events.push('read-start');
        await firstReadGate;
        events.push('read-end');
      })
      .mockImplementationOnce(async () => {
        events.push('write-start');
        events.push('write-end');
      });

    const readPromise = ensureFreshModelProviders();
    const writePromise = refreshModelProvidersClusterCache();

    // Yield microtasks so writePromise has entered refreshModelProvidersClusterCache
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(['read-start']);

    resolveFirstRead();
    await Promise.all([readPromise, writePromise]);

    expect(events).toEqual(['read-start', 'read-end', 'write-start', 'write-end']);
  });
});
