import {
  getTestInstanceConfig,
  createDefaultInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(global as any).systemInstanceConfig = createDefaultInstanceConfig();

import { serviceEnv } from '@fastgpt/service/env';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { datasetSynonymService } from '@fastgpt/service/core/dataset/synonym/service';

const mockQueryExtension = vi.hoisted(() => vi.fn());
const mockGetImageBase64 = vi.hoisted(() => vi.fn());
const mockGetDatasetBase64Image = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/core/ai/functions/queryExtension', () => ({
  queryExtension: mockQueryExtension
}));

const mockReadSelfAliasObjectBuffer = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/common/file/image/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/file/image/utils')>();
  return {
    ...actual,
    getImageBase64: mockGetImageBase64
  };
});

vi.mock('@fastgpt/service/common/s3/accessLink/downloadAlias/selfRead', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@fastgpt/service/common/s3/accessLink/downloadAlias/selfRead')
    >();
  return {
    ...actual,
    readSelfAliasObjectBuffer: mockReadSelfAliasObjectBuffer
  };
});

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    getDatasetBase64Image: mockGetDatasetBase64Image
  })
}));

import {
  computeFilterIntersection,
  datasetSearchQueryExtension,
  isValidImageEmbeddingSource,
  mergeDatasetSynonymQueryMatches,
  normalizeImageToBase64,
  normalizeDatasetIndexImageToModelInput,
  standardizeDatasetSearchQueries
} from '../../../../core/dataset/search/utils';
import { SelfAliasInlineBudgetExceededError } from '@fastgpt/service/common/s3/accessLink/downloadAlias/selfRead';

const originalMultipleDataToBase64 = getTestInstanceConfig().feature.multipleDataToBase64;
const originalSitePublicUrl = getTestInstanceConfig().site.publicUrl;
const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;

beforeEach(() => {
  serviceEnv.DATASET_SYNONYM_ENABLED = true;
});

afterEach(() => {
  serviceEnv.DATASET_SYNONYM_ENABLED = originalDatasetSynonymEnabled;
  getTestInstanceConfig().feature.multipleDataToBase64 = originalMultipleDataToBase64;
  getTestInstanceConfig().site.publicUrl = originalSitePublicUrl;
});

describe('mergeDatasetSynonymQueryMatches', () => {
  const baseMatch = {
    mappingId: '68ee0bd23d17260b7829b137',
    datasetId: '68ee0bd23d17260b7829b138',
    fileVersion: 1,
    matchedTerm: '苹果手机',
    standardizedTerm: 'iPhone',
    preserveOriginal: false,
    order: 0
  };

  it('replaces a unique standard term directly', () => {
    expect(
      mergeDatasetSynonymQueryMatches({
        query: '苹果手机怎么退款',
        matches: [baseMatch]
      })
    ).toBe('iPhone怎么退款');
  });

  it('preserves the source term and appends all cross-dataset standards', () => {
    expect(
      mergeDatasetSynonymQueryMatches({
        query: '苹果手机怎么退款',
        matches: [
          { ...baseMatch, standardizedTerm: 'Apple Phone', order: 1 },
          { ...baseMatch, standardizedTerm: 'iPhone', order: 0 }
        ]
      })
    ).toBe('苹果手机 iPhone Apple Phone怎么退款');
  });

  it('preserves the source term when a match requests expansion', () => {
    expect(
      mergeDatasetSynonymQueryMatches({
        query: 'Use AI',
        matches: [
          {
            ...baseMatch,
            matchedTerm: 'AI',
            standardizedTerm: 'Artificial Intelligence',
            preserveOriginal: true
          }
        ]
      })
    ).toBe('Use AI Artificial Intelligence');
  });
});

describe('standardizeDatasetSearchQueries', () => {
  it('returns original queries without reading synonym configs when disabled', async () => {
    serviceEnv.DATASET_SYNONYM_ENABLED = false;
    const findConfig = vi.spyOn(datasetSynonymService, 'getConfig');

    await expect(
      standardizeDatasetSearchQueries({
        teamId: 'team-id',
        datasetIds: ['dataset-id'],
        queries: ['original query']
      })
    ).resolves.toEqual(['original query']);
    expect(findConfig).not.toHaveBeenCalled();
  });

  it('always preserves the original query for eventual-consistency rebuilds', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const synonym = await datasetSynonymService.createConfig({
      data: {
        teamId,
        datasetId,
        version: 1,
        enabled: true
      }
    });
    await datasetSynonymService.createMappings({
      items: [
        {
          teamId,
          datasetId,
          synonymFileId: synonym._id,
          fileVersion: 1,
          standardizedTerm: '退款',
          normalizedStandardizedTerm: '退款',
          synonymTerms: ['退钱'],
          normalizedSynonymTerms: ['退钱'],
          allTerms: '退款 退钱',
          fingerprint: 'refund'
        }
      ]
    });

    await expect(
      standardizeDatasetSearchQueries({
        teamId,
        datasetIds: [datasetId],
        queries: ['怎么退钱']
      })
    ).resolves.toEqual(['怎么退钱 退款']);
  });
});

describe('normalizeImageToBase64', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should keep image url unchanged when base64 conversion is disabled', async () => {
    getTestInstanceConfig().feature.multipleDataToBase64 = false;

    const result = await normalizeImageToBase64('https://example.com/image.png');

    expect(result).toBe('https://example.com/image.png');
    expect(mockGetImageBase64).not.toHaveBeenCalled();
  });

  it('should keep internal object keys unchanged when base64 conversion is disabled', async () => {
    getTestInstanceConfig().feature.multipleDataToBase64 = false;

    const keys = ['dataset/team/file.png', 'temp/team/file.png', 'chat/app/user/chat/file.png'];

    await expect(Promise.all(keys.map((key) => normalizeImageToBase64(key)))).resolves.toEqual([
      'dataset/team/file.png',
      'temp/team/file.png',
      'chat/app/user/chat/file.png'
    ]);
    expect(mockGetImageBase64).not.toHaveBeenCalled();
  });

  it('should convert image url to base64 when base64 conversion is enabled', async () => {
    getTestInstanceConfig().feature.multipleDataToBase64 = true;
    mockGetImageBase64.mockResolvedValue({
      completeBase64: 'data:image/png;base64,converted'
    });

    const result = await normalizeImageToBase64('https://example.com/image.png');

    expect(result).toBe('data:image/png;base64,converted');
    expect(mockGetImageBase64).toHaveBeenCalledWith('https://example.com/image.png');
  });

  it('should treat internal object keys as plain inputs when base64 conversion is enabled', async () => {
    getTestInstanceConfig().feature.multipleDataToBase64 = true;
    mockGetImageBase64.mockResolvedValue({
      completeBase64: 'data:image/png;base64,converted'
    });

    const result = await normalizeImageToBase64('dataset/team/file.png');

    expect(result).toBe('data:image/png;base64,converted');
    expect(mockGetImageBase64).toHaveBeenCalledWith('dataset/team/file.png');
  });

  it('should keep data image unchanged regardless of base64 conversion flag', async () => {
    getTestInstanceConfig().feature.multipleDataToBase64 = false;

    const result = await normalizeImageToBase64('data:image/png;base64,input');

    expect(result).toBe('data:image/png;base64,input');
    expect(mockGetImageBase64).not.toHaveBeenCalled();
  });

  it('should inline relative self-issued image urls via direct storage read without public endpoint config', async () => {
    getTestInstanceConfig().feature.multipleDataToBase64 = false;
    getTestInstanceConfig().site.publicUrl = '';
    const relativeImageUrl = '/api/system/file/d/q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
    mockReadSelfAliasObjectBuffer.mockResolvedValue({
      buffer: Buffer.from('converted'),
      contentType: 'image/png'
    });

    const result = await normalizeImageToBase64(relativeImageUrl);

    expect(result).toBe(`data:image/png;base64,${Buffer.from('converted').toString('base64')}`);
    expect(mockReadSelfAliasObjectBuffer).toHaveBeenCalledWith({
      url: relativeImageUrl,
      maxBytes: expect.any(Number)
    });
    expect(mockGetImageBase64).not.toHaveBeenCalled();
  });

  it('should fall back to passthrough when an absolute alias exceeds the inline budget and the switch is off', async () => {
    getTestInstanceConfig().feature.multipleDataToBase64 = false;
    getTestInstanceConfig().site.publicUrl = 'https://testdev.fastgpt.cn';
    const internalImageUrl =
      'https://testdev.fastgpt.cn/api/system/file/d/q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
    mockReadSelfAliasObjectBuffer.mockRejectedValue(
      new SelfAliasInlineBudgetExceededError(26 * 1024 * 1024, 10 * 1024 * 1024)
    );

    const result = await normalizeImageToBase64(internalImageUrl);

    expect(result).toBe(internalImageUrl);
  });

  it('should reject when a relative alias exceeds the inline budget and cannot be passed through', async () => {
    getTestInstanceConfig().feature.multipleDataToBase64 = false;
    getTestInstanceConfig().site.publicUrl = '';
    const relativeImageUrl = '/api/system/file/d/q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
    mockReadSelfAliasObjectBuffer.mockRejectedValue(
      new SelfAliasInlineBudgetExceededError(26 * 1024 * 1024, 10 * 1024 * 1024)
    );

    await expect(normalizeImageToBase64(relativeImageUrl)).rejects.toBeInstanceOf(
      SelfAliasInlineBudgetExceededError
    );
  });
});

describe('normalizeDatasetIndexImageToModelInput', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetDatasetBase64Image.mockResolvedValue('data:image/png;base64,dataset_img');
  });

  it('should read S3 base64 image when datasetId matches key and MULTIPLE_DATA_TO_BASE64 is true', async () => {
    getTestInstanceConfig().feature.multipleDataToBase64 = true;
    const key = 'dataset/507f1f77bcf86cd799439011/image.png';
    const result = await normalizeDatasetIndexImageToModelInput({
      imageUrl: key,
      datasetId: '507f1f77bcf86cd799439011'
    });

    expect(result).toBe('data:image/png;base64,dataset_img');
    expect(mockGetDatasetBase64Image).toHaveBeenCalledWith(key);
  });

  it('should create signed S3 download URL when datasetId matches key and MULTIPLE_DATA_TO_BASE64 is false', async () => {
    getTestInstanceConfig().feature.multipleDataToBase64 = false;
    const key = 'dataset/507f1f77bcf86cd799439011/image.png';
    const result = await normalizeDatasetIndexImageToModelInput({
      imageUrl: key,
      datasetId: '507f1f77bcf86cd799439011'
    });

    expect(result).toMatch(/\/api\/system\/file\/d\//);
    expect(mockGetDatasetBase64Image).not.toHaveBeenCalled();
  });

  it('should throw error when datasetId does not match key', async () => {
    const key = 'dataset/507f1f77bcf86cd799439099/foreign.png';
    await expect(
      normalizeDatasetIndexImageToModelInput({
        imageUrl: key,
        datasetId: '507f1f77bcf86cd799439011'
      })
    ).rejects.toThrow('Invalid dataset file key');
    expect(mockGetDatasetBase64Image).not.toHaveBeenCalled();
  });

  it('should reject dataset S3 image when datasetId is omitted', async () => {
    const key = 'dataset/507f1f77bcf86cd799439011/image.png';

    await expect(normalizeDatasetIndexImageToModelInput({ imageUrl: key })).rejects.toThrow(
      'Invalid dataset file key'
    );
    expect(mockGetDatasetBase64Image).not.toHaveBeenCalled();
  });

  it.each(['temp/team/file.png', 'chat/app/user/chat/file.png'])(
    'should reject %s without reading private S3 data',
    async (key) => {
      await expect(
        normalizeDatasetIndexImageToModelInput({
          imageUrl: key,
          datasetId: '507f1f77bcf86cd799439011'
        })
      ).rejects.toThrow('Invalid dataset file key');
      expect(mockGetDatasetBase64Image).not.toHaveBeenCalled();
    }
  );

  it('should accept data URL and external http image sources', async () => {
    const dataUrl = 'data:image/png;base64,inline';
    await expect(
      normalizeDatasetIndexImageToModelInput({
        imageUrl: dataUrl,
        datasetId: '507f1f77bcf86cd799439011'
      })
    ).resolves.toBe(dataUrl);

    getTestInstanceConfig().feature.multipleDataToBase64 = false;
    const httpUrl = 'https://example.com/pic.png';
    await expect(
      normalizeDatasetIndexImageToModelInput({
        imageUrl: httpUrl,
        datasetId: '507f1f77bcf86cd799439011'
      })
    ).resolves.toBe(httpUrl);
  });

  it('should reject local or arbitrary non-url image paths', async () => {
    await expect(
      normalizeDatasetIndexImageToModelInput({
        imageUrl: '/local/file.png',
        datasetId: '507f1f77bcf86cd799439011'
      })
    ).rejects.toThrow('Invalid dataset file key');
  });

  it('honors explicit toBase64 pass-through on the http branch (batch entry snapshot)', async () => {
    // 批量入口一次求值下传：显式 toBase64=true 时 HTTP 分支也必须转 base64，
    // 不得回读实时配置（防止同批 S3 与外部 URL 混合形态）
    getTestInstanceConfig().feature.multipleDataToBase64 = false;
    mockGetImageBase64.mockResolvedValue({ completeBase64: 'data:image/png;base64,x' });

    const httpUrl = 'https://example.com/pic.png';
    const result = await normalizeDatasetIndexImageToModelInput({
      imageUrl: httpUrl,
      datasetId: '507f1f77bcf86cd799439011',
      toBase64: true
    });

    expect(result).toBe('data:image/png;base64,x');
    expect(mockGetImageBase64).toHaveBeenCalledWith(httpUrl);
  });
});

describe('isValidImageEmbeddingSource', () => {
  it('should accept model-readable image sources', () => {
    expect(isValidImageEmbeddingSource('data:image/png;base64,input')).toBe(true);
    expect(isValidImageEmbeddingSource('dataset/team/file.png')).toBe(true);
    expect(isValidImageEmbeddingSource('https://example.com/file.png')).toBe(true);
  });

  it('should reject non-dataset internal keys and non-url image sources', () => {
    expect(isValidImageEmbeddingSource('temp/team/file.png')).toBe(false);
    expect(isValidImageEmbeddingSource('chat/app/user/file.png')).toBe(false);
    expect(isValidImageEmbeddingSource('')).toBe(false);
    expect(isValidImageEmbeddingSource('/local/file.png')).toBe(false);
  });
});

describe('computeFilterIntersection', () => {
  it('should return undefined when every filter is absent', () => {
    expect(computeFilterIntersection([])).toBeUndefined();
    expect(computeFilterIntersection([undefined, undefined])).toBeUndefined();
  });

  it('should compute intersection while ignoring absent filters', () => {
    expect(
      computeFilterIntersection([['tag_1', 'tag_2', 'tag_3'], undefined, ['tag_2', 'tag_3']])
    ).toEqual(['tag_2', 'tag_3']);
  });

  it('should return empty array when active filters have no overlap', () => {
    expect(computeFilterIntersection([['tag_1', 'tag_2'], ['tag_3'], ['tag_4']])).toEqual([]);
  });
});

describe('datasetSearchQueryExtension', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should treat combined text queries as one plain query string', async () => {
    mockQueryExtension.mockResolvedValue({
      rawQuery: 'first\nsecond',
      extensionQueries: ['first extension', 'second extension'],
      llmModel: 'mock-llm',
      embeddingModel: 'mock-embedding',
      requestId: 'req-1',
      seconds: 1,
      inputTokens: 10,
      outputTokens: 5,
      usedUserOpenAIKey: false,
      embeddingTokens: 6
    });

    const result = await datasetSearchQueryExtension({
      query: 'first\nsecond',
      llmModel: 'mock-llm',
      embeddingModel: 'mock-embedding',
      histories: []
    });

    expect(mockQueryExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'first\nsecond'
      })
    );
    expect(result.searchQueries).toEqual(['first\nsecond', 'first extension', 'second extension']);
    expect(result.reRankQuery).toBe('first\nsecond\nfirst extension\nsecond extension');
  });

  it('should not parse json-like query strings as pre-expanded query arrays', async () => {
    mockQueryExtension.mockResolvedValue({
      rawQuery: '["first","second"]',
      extensionQueries: ['first extension'],
      llmModel: 'mock-llm',
      embeddingModel: 'mock-embedding',
      requestId: 'req-1',
      seconds: 1,
      inputTokens: 10,
      outputTokens: 5,
      usedUserOpenAIKey: false,
      embeddingTokens: 6
    });

    const result = await datasetSearchQueryExtension({
      query: '["first","second"]',
      llmModel: 'mock-llm',
      embeddingModel: 'mock-embedding',
      histories: []
    });

    expect(mockQueryExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        query: '["first","second"]'
      })
    );
    expect(result.searchQueries).toEqual(['["first","second"]', 'first extension']);
  });

  it('should ignore blank extension queries before recall', async () => {
    mockQueryExtension.mockResolvedValue({
      rawQuery: 'first',
      extensionQueries: ['  ', 'first extension', '\n'],
      llmModel: 'mock-llm',
      embeddingModel: 'mock-embedding',
      requestId: 'req-1',
      seconds: 1,
      inputTokens: 10,
      outputTokens: 5,
      usedUserOpenAIKey: false,
      embeddingTokens: 6
    });

    const result = await datasetSearchQueryExtension({
      query: 'first',
      llmModel: 'mock-llm',
      embeddingModel: 'mock-embedding',
      histories: []
    });

    expect(result.searchQueries).toEqual(['first', 'first extension']);
    expect(result.reRankQuery).toBe('first\nfirst extension');
  });

  it('should apply synonyms to recall queries without changing the rerank query', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const synonym = await datasetSynonymService.createConfig({
      data: {
        teamId,
        datasetId,
        version: 1,
        enabled: true
      }
    });
    await datasetSynonymService.createMappings({
      items: [
        {
          teamId,
          datasetId,
          synonymFileId: synonym._id,
          fileVersion: 1,
          standardizedTerm: '退款',
          normalizedStandardizedTerm: '退款',
          synonymTerms: ['退钱'],
          normalizedSynonymTerms: ['退钱'],
          allTerms: '退款 退钱',
          fingerprint: 'refund'
        }
      ]
    });

    const result = await datasetSearchQueryExtension({
      query: '怎么退钱',
      teamId,
      datasetIds: [datasetId]
    });

    expect(result.searchQueries).toEqual(['怎么退钱 退款']);
    expect(result.reRankQuery).toBe('怎么退钱');
  });

  it.each([new UserConfigError('Invalid OpenAI key'), new Error('unexpected failure')])(
    'falls back to the original query and delegates error classification to the logger: %s',
    async (error) => {
      const logger = getLogger(LogCategories.MODULE.DATASET.DATA);
      const errorLog = vi.spyOn(logger, 'error').mockImplementation(() => {});
      mockQueryExtension.mockRejectedValue(error);

      const result = await datasetSearchQueryExtension({
        query: 'original query',
        llmModel: 'mock-llm',
        embeddingModel: 'mock-embedding',
        userKey: { key: 'invalid-key' },
        teamId: 'team-id'
      });

      expect(result.searchQueries).toEqual(['original query']);
      expect(result.reRankQuery).toBe('original query');
      expect(errorLog).toHaveBeenCalledExactlyOnceWith('Failed to generate extension queries', {
        error
      });
      errorLog.mockRestore();
    }
  );
});
