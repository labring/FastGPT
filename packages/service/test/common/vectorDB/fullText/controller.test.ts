import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getFullTextAdapter } from '@fastgpt/service/common/vectorDB/fullText/controller';

const mocks = vi.hoisted(() => ({
  prepare: vi.fn(),
  metadata: { targetId: 'target', analyzerVersion: 'test' },
  oceanbaseAdapters: new Map<string, { provider: string; prepare: ReturnType<typeof vi.fn> }>()
}));
vi.mock('@fastgpt/service/common/vectorDB/constants', () => ({ getVectorType: () => 'pg' }));
vi.mock('@fastgpt/service/common/vectorDB/pg/fullText', () => ({
  preparePgFullText: mocks.prepare,
  assertPgFullTextCapability: vi.fn(),
  getPgFullTextMetadata: vi.fn(),
  fillPgFullText: vi.fn(),
  findMissingPgVectorIds: vi.fn(),
  searchPgFullText: vi.fn()
}));
vi.mock('@fastgpt/service/common/vectorDB/opengauss/fullText', () => ({
  prepareOpenGaussFullText: mocks.prepare,
  assertOpenGaussFullTextCapability: vi.fn(),
  getOpenGaussFullTextMetadata: vi.fn(),
  fillOpenGaussFullText: vi.fn(),
  findMissingOpenGaussVectorIds: vi.fn(),
  searchOpenGaussFullText: vi.fn()
}));
vi.mock('@fastgpt/service/common/vectorDB/oceanbase/fullText', () => ({
  getOceanBaseFullTextAdapter: (provider: string) => {
    let adapter = mocks.oceanbaseAdapters.get(provider);
    if (!adapter) {
      adapter = { provider, prepare: mocks.prepare };
      mocks.oceanbaseAdapters.set(provider, adapter);
    }
    return adapter;
  }
}));
vi.mock('@fastgpt/service/common/vectorDB/mongo/fullText', () => ({
  mongoFullTextAdapter: {
    provider: 'mongo',
    prepare: mocks.prepare,
    assertCapability: vi.fn(),
    getMetadata: vi.fn(),
    fill: vi.fn(),
    findMissingVectorIds: vi.fn(),
    search: vi.fn()
  }
}));

beforeEach(() => {
  mocks.prepare.mockReset().mockResolvedValue(mocks.metadata);
});

describe('getFullTextAdapter', () => {
  it.each(['pg', 'opengauss', 'oceanbase', 'seekdb', 'mongo'] as const)(
    'caches a singleton adapter for %s and forwards prepare options',
    async (provider) => {
      const adapter = getFullTextAdapter(provider);
      expect(adapter.provider).toBe(provider);
      expect(getFullTextAdapter(provider)).toBe(adapter);
      const options = { signal: new AbortController().signal };
      await expect(adapter.prepare(options)).resolves.toEqual(mocks.metadata);
      expect(mocks.prepare).toHaveBeenCalledExactlyOnceWith(options);
    }
  );

  it('uses the configured provider by default and rejects Milvus', () => {
    expect(getFullTextAdapter()).toBe(getFullTextAdapter('pg'));
    expect(() => getFullTextAdapter('milvus')).toThrow('own native');
  });
});
