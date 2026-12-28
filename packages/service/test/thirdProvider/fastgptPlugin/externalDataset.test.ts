import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listPlugins: vi.fn(),
  listRetainedPlugins: vi.fn(),
  getExternalDataset: vi.fn(),
  getExternalDatasetChunk: vi.fn(),
  downloadExternalDatasetDocument: vi.fn()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/index', () => ({
  pluginClient: {
    listPlugins: mocks.listPlugins,
    getExternalDataset: mocks.getExternalDataset,
    getExternalDatasetChunk: mocks.getExternalDatasetChunk,
    downloadExternalDatasetDocument: mocks.downloadExternalDatasetDocument
  },
  withPluginClientLocale: async (_lang: unknown, fn: () => unknown) => fn()
}));

vi.mock('@fastgpt/service/thirdProvider/fastgptPlugin/lifecycle', () => ({
  listRetainedPlugins: mocks.listRetainedPlugins
}));

import {
  downloadExternalDatasetDocument,
  getExternalDatasetChunk,
  listExternalDatasetPlugins
} from '@fastgpt/service/thirdProvider/fastgptPlugin/externalDataset';

describe('fastgptPlugin externalDataset isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requests only externalDataset plugins and filters out tool/moderation entries', async () => {
    mocks.listPlugins.mockResolvedValue([
      { pluginId: 'dify', type: 'externalDataset', version: '1.0.0' },
      { pluginId: 'google', type: 'tool', version: '1.0.0' },
      { pluginId: 'guard', type: 'moderation', version: '1.0.0' }
    ]);

    const res = await listExternalDatasetPlugins();
    expect(mocks.listPlugins).toHaveBeenCalledWith({ types: ['externalDataset'] });
    expect(res.map((p) => p.pluginId)).toEqual(['dify']);
  });

  it('filters retained plugins to externalDataset when includeDisabled is true', async () => {
    mocks.listRetainedPlugins.mockResolvedValue([
      { pluginId: 'dify', type: 'externalDataset', status: 'disabled' },
      { pluginId: 'tool-a', type: 'tool', status: 'disabled' }
    ]);

    const res = await listExternalDatasetPlugins({ includeDisabled: true });
    expect(mocks.listRetainedPlugins).toHaveBeenCalledTimes(1);
    expect(res.map((p) => p.pluginId)).toEqual(['dify']);
  });

  it('forwards getExternalDatasetChunk and downloadExternalDatasetDocument with abort signal', async () => {
    const controller = new AbortController();
    mocks.getExternalDatasetChunk.mockResolvedValue({
      chunkId: 'c1',
      documentId: 'd1',
      content: 'hello'
    });
    mocks.downloadExternalDatasetDocument.mockResolvedValue({
      documentId: 'd1',
      filename: 'a.pdf',
      mimeType: 'application/pdf',
      contentBase64: 'JVBERg=='
    });

    const chunk = await getExternalDatasetChunk(
      {
        pluginId: 'dify',
        input: { chunkId: 'c1', documentId: 'd1' },
        systemVar: {
          app: { id: 't1', name: 'n' },
          chat: { chatId: 'c', uid: 'u' },
          invokeToken: '',
          time: ''
        }
      },
      { signal: controller.signal }
    );
    expect(chunk.content).toBe('hello');
    expect(mocks.getExternalDatasetChunk).toHaveBeenCalledWith(expect.any(Object), {
      signal: controller.signal
    });

    const doc = await downloadExternalDatasetDocument(
      {
        pluginId: 'dify',
        input: { documentId: 'd1' },
        systemVar: {
          app: { id: 't1', name: 'n' },
          chat: { chatId: 'c', uid: 'u' },
          invokeToken: '',
          time: ''
        }
      },
      { signal: controller.signal }
    );
    expect(doc.filename).toBe('a.pdf');
    expect(mocks.downloadExternalDatasetDocument).toHaveBeenCalledWith(expect.any(Object), {
      signal: controller.signal
    });
  });
});
