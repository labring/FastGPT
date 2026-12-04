import type { ApiRequestProps } from '@fastgpt/next/type';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handler: undefined as ((req: ApiRequestProps) => Promise<unknown>) | undefined,
  authDataset: vi.fn(),
  rawText2Chunks: vi.fn(),
  replaceS3KeysToPreviewUrls: vi.fn(
    async ({ documentQuoteTexts }: { documentQuoteTexts: string[] }) => documentQuoteTexts
  )
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: (req: ApiRequestProps) => Promise<unknown>) => {
    mocks.handler = handler;
    return handler;
  }
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDataset: mocks.authDataset
}));

vi.mock('@fastgpt/service/core/dataset/read', () => ({
  rawText2Chunks: mocks.rawText2Chunks
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: async () => ({
    getModelData: vi.fn((_ref: unknown, options?: { type?: string }) => ({
      modelId: options?.type === 'embedding' ? 'embedding-id' : 'llm-id',
      config: {}
    }))
  }),
  getTeamModelHandle: async () => ({
    getModelData: vi.fn((_ref: unknown, options?: { type?: string }) => ({
      modelId: options?.type === 'embedding' ? 'embedding-id' : 'llm-id',
      config: {}
    }))
  })
}));

vi.mock('@fastgpt/global/core/dataset/training/utils', () => ({
  computedCollectionChunkSettings: vi.fn(() => ({
    chunkTriggerType: 'minSize',
    chunkTriggerMinSize: 100,
    chunkSize: 500,
    paragraphChunkDeep: 1,
    paragraphChunkMinSize: 100,
    chunkSplitter: '',
    chunkSettingMode: 'intelligent',
    trainingType: 'chunk'
  })),
  getLLMMaxChunkSize: vi.fn(() => 1000),
  minChunkSize: 64,
  maxPreviewChunkCount: 50_000
}));

vi.mock('@fastgpt/service/common/s3/utils/preview', () => ({
  replaceS3KeysToPreviewUrls: mocks.replaceS3KeysToPreviewUrls
}));

import '@/pages/api/core/dataset/file/getRawTextPreviewChunks';

const datasetId = '507f1f77bcf86cd799439011';

const callHandler = (body: Record<string, unknown>) => {
  if (!mocks.handler) throw new Error('API handler not registered');
  return mocks.handler({
    body
  } as ApiRequestProps);
};

describe('getRawTextPreviewChunks', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mocks.authDataset.mockResolvedValue({
      dataset: {
        agentModel: 'gpt',
        vectorModel: 'embedding'
      }
    });
    mocks.rawText2Chunks.mockResolvedValue([
      {
        q: 'hello',
        a: ''
      }
    ]);
  });

  it('previews frontend raw text through backend chunking', async () => {
    await expect(
      callHandler({
        datasetId,
        rawText: 'hello world',
        overlapRatio: 0.2,
        chunkSize: 500,
        chunkSplitter: ''
      })
    ).resolves.toEqual({
      chunks: [
        {
          q: 'hello',
          a: ''
        }
      ],
      total: 1
    });

    expect(mocks.authDataset).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetId
      })
    );
    expect(mocks.rawText2Chunks).toHaveBeenCalledWith(
      expect.objectContaining({
        rawText: 'hello world',
        chunkSize: 500,
        overlapRatio: 0.2,
        maxChunks: 50_000
      })
    );
    expect(mocks.replaceS3KeysToPreviewUrls).toHaveBeenCalledWith({
      documentQuoteTexts: ['hello', ''],
      expiry: { ttlMs: 24 * 60 * 60 * 1000 },
      options: expect.objectContaining({ filter: expect.any(Function) })
    });
  });

  // 预览必须和导入走同一条分块路径，否则智能分块的预览结果与实际入库结果不一致。
  it('forwards chunkSettingMode and trainingType to chunk splitting', async () => {
    await callHandler({
      datasetId,
      rawText: 'hello world',
      overlapRatio: 0.2,
      chunkSize: 500
    });

    expect(mocks.rawText2Chunks).toHaveBeenCalledWith(
      expect.objectContaining({
        chunkSettingMode: 'intelligent',
        trainingType: 'chunk'
      })
    );
  });

  it('stops before chunking when dataset write permission is denied', async () => {
    mocks.authDataset.mockRejectedValueOnce(new Error('forbidden'));

    await expect(
      callHandler({
        datasetId,
        rawText: 'hello world',
        overlapRatio: 0.2,
        chunkSize: 500
      })
    ).rejects.toThrow('forbidden');

    expect(mocks.rawText2Chunks).not.toHaveBeenCalled();
  });

  it.each(['|', 'prefix|', '|suffix', 'prefix||suffix'])(
    'rejects empty custom chunk separators: %s',
    async (chunkSplitter) => {
      await expect(
        callHandler({
          datasetId,
          rawText: 'hello world',
          overlapRatio: 0.2,
          chunkSize: 500,
          chunkSplitter
        })
      ).rejects.toBeDefined();

      expect(mocks.authDataset).not.toHaveBeenCalled();
      expect(mocks.rawText2Chunks).not.toHaveBeenCalled();
    }
  );

  it.each([
    { overlapRatio: -0.1, chunkSize: 500 },
    { overlapRatio: 0.41, chunkSize: 500 },
    { overlapRatio: 1, chunkSize: 500 },
    { overlapRatio: 0.2, chunkSize: 63 },
    { overlapRatio: 0.2, chunkSize: 64.5 }
  ])('rejects unsafe numeric chunk settings: %o', async (settings) => {
    await expect(
      callHandler({
        datasetId,
        rawText: 'hello world',
        ...settings
      })
    ).rejects.toBeDefined();

    expect(mocks.authDataset).not.toHaveBeenCalled();
    expect(mocks.rawText2Chunks).not.toHaveBeenCalled();
  });
});
