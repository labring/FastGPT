import { readZipEntries } from '@fastgpt/service/common/file/zip';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const repoMocks = vi.hoisted(() => ({
  listToolIndexes: vi.fn()
}));

const s3Mocks = vi.hoisted(() => ({
  downloadBufferFromS3: vi.fn(),
  getPkgObjectKey: vi.fn(
    ({ pluginId, version, etag }: { pluginId: string; version: string; etag: string }) =>
      `pkgs/official/${pluginId}@${version}@${etag}.pkg`
  )
}));

vi.mock('../../../src/service/plugin/repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/service/plugin/repo')>();
  return {
    ...actual,
    pluginRepo: repoMocks
  };
});

vi.mock('../../../src/service/s3', () => s3Mocks);

describe('marketplace model preset zip service', () => {
  beforeEach(() => {
    repoMocks.listToolIndexes.mockReset();
    s3Mocks.downloadBufferFromS3.mockReset();
    s3Mocks.getPkgObjectKey.mockClear();
    Reflect.deleteProperty(globalThis, 'marketplaceModelPresetZipCache');
  });

  it('aggregates only latest version per provider into a zip and caches by aggregate etag', async () => {
    repoMocks.listToolIndexes.mockResolvedValue([
      {
        type: 'model',
        pluginId: 'model-provider-openai',
        version: '1.0.0',
        etag: 'old-etag',
        source: 'official',
        createTime: new Date('2026-01-01T00:00:00Z'),
        updateTime: new Date('2026-01-01T00:00:00Z')
      },
      {
        type: 'model',
        pluginId: 'model-provider-openai',
        version: '1.1.0',
        etag: 'new-etag',
        source: 'official',
        createTime: new Date('2026-01-02T00:00:00Z'),
        updateTime: new Date('2026-01-02T00:00:00Z')
      },
      {
        type: 'model',
        pluginId: 'model-provider-claude',
        version: '1.0.0',
        etag: 'claude-1',
        source: 'official',
        createTime: new Date('2026-01-02T00:00:00Z'),
        updateTime: new Date('2026-01-02T00:00:00Z')
      }
    ]);
    s3Mocks.downloadBufferFromS3.mockImplementation(async (key: string) =>
      Buffer.from(`content:${key}`)
    );

    const { buildOrGetAggregatedModelPresetZip, invalidateModelPresetZipCache } =
      await import('../../../src/service/modelPreset/zip');

    const first = await buildOrGetAggregatedModelPresetZip();
    expect(first).not.toBeNull();
    expect(first?.providerCount).toBe(2);
    expect(first?.pluginIds).toEqual(['model-provider-claude', 'model-provider-openai']);
    expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledTimes(2);

    const loadedEntries = await readZipEntries(first!.buffer);
    expect([...loadedEntries.keys()].sort()).toEqual([
      'model-provider-claude.pkg',
      'model-provider-openai.pkg'
    ]);
    expect(loadedEntries.get('model-provider-openai.pkg')!.toString('utf8')).toBe(
      'content:pkgs/official/model-provider-openai@1.1.0@new-etag.pkg'
    );

    // Second call with identical aggregate ETag hits in-memory cache without S3 reads
    const second = await buildOrGetAggregatedModelPresetZip();
    expect(second?.etag).toBe(first?.etag);
    expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledTimes(2);

    // Invalidating cache forces rebuild
    invalidateModelPresetZipCache();
    await buildOrGetAggregatedModelPresetZip();
    expect(s3Mocks.downloadBufferFromS3).toHaveBeenCalledTimes(4);
  });

  it('returns null when no model preset packages exist', async () => {
    repoMocks.listToolIndexes.mockResolvedValue([]);

    const { buildOrGetAggregatedModelPresetZip } =
      await import('../../../src/service/modelPreset/zip');
    await expect(buildOrGetAggregatedModelPresetZip()).resolves.toBeNull();
  });
});
