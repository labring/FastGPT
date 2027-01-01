import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { DatasetSourceReadTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getLogger } from '@fastgpt/service/common/logger';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handler: undefined as ((req: ApiRequestProps) => Promise<unknown>) | undefined,
  authDatasetFileKey: vi.fn(),
  authDataset: vi.fn(),
  readDatasetSourceRawText: vi.fn(),
  rawText2Chunks: vi.fn(),
  replaceS3KeysToPreviewUrls: vi.fn(
    ({ documentQuoteTexts }: { documentQuoteTexts: string[] }) => documentQuoteTexts
  )
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: (req: ApiRequestProps) => Promise<unknown>) => {
    mocks.handler = handler;
    return handler;
  }
}));

vi.mock('@fastgpt/service/support/permission/auth/file', () => ({
  authDatasetFileKey: mocks.authDatasetFileKey
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDataset: mocks.authDataset
}));

vi.mock('@fastgpt/service/core/dataset/read', () => ({
  readDatasetSourceRawText: mocks.readDatasetSourceRawText,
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

import '@/pages/api/core/dataset/file/getPreviewChunks';

const datasetId = '507f1f77bcf86cd799439011';

const callHandler = (body: Record<string, unknown>) => {
  if (!mocks.handler) throw new Error('API handler not registered');
  return mocks.handler({
    body
  } as ApiRequestProps);
};

describe('getPreviewChunks', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mocks.authDatasetFileKey.mockResolvedValue({
      tmbId: 'tmb-a',
      isRoot: false
    });
    mocks.authDataset.mockResolvedValue({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      dataset: {
        agentModel: 'gpt',
        vectorModel: 'embedding'
      }
    });
    mocks.readDatasetSourceRawText.mockResolvedValue({
      rawText: 'hello'
    });
    mocks.rawText2Chunks.mockResolvedValue([
      {
        q: 'hello',
        a: ''
      }
    ]);
  });

  it('rejects a local file key that is not under the target dataset before auth or read', async () => {
    await expect(
      callHandler({
        type: DatasetSourceReadTypeEnum.fileLocal,
        datasetId,
        overlapRatio: 0.2,
        sourceId: 'dataset/507f1f77bcf86cd799439099/secret.pdf'
      })
    ).rejects.toBe(CommonErrEnum.unAuthFile);

    expect(mocks.authDatasetFileKey).not.toHaveBeenCalled();
    expect(mocks.authDataset).not.toHaveBeenCalled();
    expect(mocks.readDatasetSourceRawText).not.toHaveBeenCalled();
  });

  it('previews a local file key under the target dataset', async () => {
    await expect(
      callHandler({
        type: DatasetSourceReadTypeEnum.fileLocal,
        datasetId,
        overlapRatio: 0.2,
        sourceId: `dataset/${datasetId}/demo.pdf`
      })
    ).resolves.toMatchObject({
      total: 1
    });

    expect(mocks.authDatasetFileKey).toHaveBeenCalledWith(
      expect.objectContaining({
        fileId: `dataset/${datasetId}/demo.pdf`
      })
    );
    expect(mocks.readDatasetSourceRawText).toHaveBeenCalledWith(
      expect.objectContaining({
        datasetId,
        sourceId: `dataset/${datasetId}/demo.pdf`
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
      type: DatasetSourceReadTypeEnum.fileLocal,
      datasetId,
      overlapRatio: 0.2,
      sourceId: `dataset/${datasetId}/demo.pdf`
    });

    expect(mocks.rawText2Chunks).toHaveBeenCalledWith(
      expect.objectContaining({
        chunkSettingMode: 'intelligent',
        trainingType: 'chunk'
      })
    );
  });

  it('propagates UserConfigError on link fetch failure so jsonRes responds with HTTP 400 without error logs', async () => {
    const linkError = new UserConfigError('Can not fetch content from link');
    mocks.readDatasetSourceRawText.mockRejectedValueOnce(linkError);

    const rejected = await callHandler({
      type: DatasetSourceReadTypeEnum.link,
      datasetId,
      overlapRatio: 0.2,
      sourceId: 'https://example.com/empty'
    }).catch((err: unknown) => err);

    expect(rejected).toBe(linkError);

    const errorLogSpy = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
    try {
      const { jsonRes } = await vi.importActual<typeof import('@fastgpt/service/common/response')>(
        '@fastgpt/service/common/response'
      );
      const { res } = createNextHttpContext();
      jsonRes(res, {
        code: 500,
        error: rejected,
        url: '/api/core/dataset/file/getPreviewChunks'
      });
      expect(res.statusCode).toBe(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 400,
          message: 'Can not fetch content from link',
          errorType: 'UserError'
        })
      );
      expect(errorLogSpy).not.toHaveBeenCalled();
    } finally {
      errorLogSpy.mockRestore();
    }
  });
});
