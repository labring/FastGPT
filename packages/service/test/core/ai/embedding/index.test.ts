import { decodeEmbedding, formatVectors } from '@fastgpt/service/core/ai/embedding/index';
import { EmbeddingRequestError } from '@fastgpt/service/core/ai/embedding/error';
import OpenAI from '@fastgpt/global/core/ai';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import type {
  EmbeddingModelConfigType,
  EmbeddingModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import { EmbeddingTypeEnm, ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { withPerfContext } from '@fastgpt/service/common/opsPerf/context';
import {
  getOpsPerfBufferSnapshotForTest,
  resetOpsPerfBufferForTest
} from '@fastgpt/service/common/opsPerf/collector';
import * as systemConstants from '@fastgpt/service/common/system/constants';

// Mock the AI API client factory so tests don't hit the real network.
// We control the embeddings.create implementation per-test via `mockCreate`.
const mockCreate = vi.fn();
const mockCountPromptTokens = vi.hoisted(() => vi.fn(async (text: string) => text.length));
const mockCountPromptTokensBatch = vi.hoisted(() =>
  vi.fn(async (texts: string[]) => texts.map((text) => text.length))
);

// getVectors 在缺少 usage 时会回退本地 token 计数；测试里只验证回退路径生效，
// 不启动真实 worker，避免 service 包单测依赖 app/pro 的 worker 构建目录。
vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countPromptTokens: mockCountPromptTokens,
  countPromptTokensBatch: mockCountPromptTokensBatch
}));

vi.mock('@fastgpt/service/core/ai/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/core/ai/config')>();
  return {
    ...actual,
    getAiproxyScopeHeaders: () => ({}),
    getAIApi: () => ({
      ai: {
        embeddings: {
          create: mockCreate
        }
      },
      requestMeta: {
        usedUserOpenAIKey: false
      }
    })
  };
});

// 保留 getVectors 的重试逻辑，只跳过退避等待。
vi.mock('@fastgpt/global/common/system/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/global/common/system/utils')>();
  return {
    ...actual,
    delay: vi.fn().mockResolvedValue(undefined)
  };
});

describe('decodeEmbedding function test', () => {
  // Helper: encode a number[] as a base64-encoded little-endian Float32 buffer.
  // This matches the server-side encoding that OpenAI-compatible embedding APIs
  // produce when `encoding_format: 'base64'` is used.
  const encodeFloat32Base64 = (values: number[]): string => {
    const floats = new Float32Array(values);
    const buf = Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
    return buf.toString('base64');
  };

  describe('number[] input (already decoded)', () => {
    it('should return the same array when input is a populated number[]', () => {
      const input = [0.1, -0.2, 0.3, 0.4, -0.5];
      const result = decodeEmbedding(input);

      expect(result).toBe(input); // same reference, no copy
      expect(result).toEqual(input);
    });

    it('should return an empty array when input is an empty number[]', () => {
      const input: number[] = [];
      const result = decodeEmbedding(input);

      expect(result).toBe(input);
      expect(result).toEqual([]);
    });

    it('should preserve special numeric values (0, negatives, large values)', () => {
      const input = [0, -0, 1e-10, -1e10, 3.14159];
      const result = decodeEmbedding(input);

      expect(result).toEqual(input);
    });
  });

  describe('base64 string input', () => {
    it('should decode a base64-encoded Float32 array back to numbers', () => {
      const original = [0.25, 0.5, -0.75, 1.0];
      const encoded = encodeFloat32Base64(original);

      const result = decodeEmbedding(encoded);

      expect(result).toHaveLength(original.length);
      // Float32 representation is exact for these power-of-two fractions
      expect(result).toEqual(original);
    });

    it('should decode a 1536-dim embedding with acceptable Float32 precision loss', () => {
      const original = Array.from({ length: 1536 }, (_, i) => (i - 768) / 1000);
      const encoded = encodeFloat32Base64(original);

      const result = decodeEmbedding(encoded);

      expect(result).toHaveLength(1536);
      result.forEach((val, i) => {
        // Float32 has ~7 decimal digits of precision
        expect(val).toBeCloseTo(original[i], 5);
      });
    });

    it('should decode an empty string to an empty array', () => {
      const result = decodeEmbedding('');

      expect(result).toEqual([]);
    });

    it('should preserve negative zero, positive/negative numbers, and small values', () => {
      const original = [-0, 0, -3.5, 3.5, 1e-20, -1e20];
      const encoded = encodeFloat32Base64(original);

      const result = decodeEmbedding(encoded);

      expect(result).toHaveLength(original.length);
      expect(Object.is(result[0], -0)).toBe(true); // Float32 preserves -0
      expect(Object.is(result[1], 0)).toBe(true);
      expect(result[2]).toBeCloseTo(-3.5, 5);
      expect(result[3]).toBeCloseTo(3.5, 5);
      // 1e-20 underflows in float32 (flushes to 0) so just check finite non-NaN
      expect(Number.isFinite(result[4])).toBe(true);
      expect(result[5]).toBeCloseTo(-1e20, -15); // large magnitude, coarse tolerance
    });

    it('should decode little-endian Float32 bytes correctly', () => {
      // 1.0 in IEEE 754 little-endian float32 is 00 00 80 3F
      const bytes = Buffer.from([0x00, 0x00, 0x80, 0x3f]);
      const encoded = bytes.toString('base64');

      const result = decodeEmbedding(encoded);

      expect(result).toEqual([1.0]);
    });

    it('should decode multiple little-endian Float32 values in sequence', () => {
      // 1.0, 2.0 in IEEE 754 little-endian float32
      const bytes = Buffer.from([0x00, 0x00, 0x80, 0x3f, 0x00, 0x00, 0x00, 0x40]);
      const encoded = bytes.toString('base64');

      const result = decodeEmbedding(encoded);

      expect(result).toEqual([1.0, 2.0]);
    });
  });

  describe('integration with formatVectors', () => {
    it('should produce a valid vector when piped through formatVectors', () => {
      const original = Array.from({ length: 1536 }, (_, i) => (i + 1) / 1536);
      const encoded = encodeFloat32Base64(original);

      const decoded = decodeEmbedding(encoded);
      const formatted = formatVectors(decoded, false);

      expect(formatted).toHaveLength(1536);
      formatted.forEach((val, i) => {
        expect(val).toBeCloseTo(original[i], 5);
      });
    });
  });
});

describe('formatVectors function test', () => {
  // Helper function to create a normalized vector (L2 norm = 1)
  const createNormalizedVector = (length: number): number[] => {
    const vector = Array.from({ length }, (_, i) => (i + 1) / length);
    const norm = Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0));
    return vector.map((val) => val / norm);
  };

  // Helper function to create an unnormalized vector
  const createUnnormalizedVector = (length: number): number[] => {
    return Array.from({ length }, (_, i) => (i + 1) * 10);
  };

  // Helper function to calculate L2 norm
  const calculateNorm = (vector: number[]): number => {
    return Math.sqrt(vector.reduce((sum, val) => sum + val * val, 0));
  };

  // Helper function to check if vector is normalized (L2 norm H 1)
  const isNormalized = (vector: number[]): boolean => {
    const norm = calculateNorm(vector);
    return Math.abs(norm - 1) < 1e-10;
  };

  describe('1536 dimension vectors', () => {
    it('should handle normalized 1536-dim vector with normalization=true', () => {
      const inputVector = createNormalizedVector(1536);
      const result = formatVectors(inputVector, true);

      expect(result).toHaveLength(1536);
      expect(isNormalized(result)).toBe(true);
      // Since input is already normalized, result should be very similar
      expect(result).toEqual(
        expect.arrayContaining(inputVector.map((val) => expect.closeTo(val, 10)))
      );
    });

    it('should handle normalized 1536-dim vector with normalization=false', () => {
      const inputVector = createNormalizedVector(1536);
      const result = formatVectors(inputVector, false);

      expect(result).toHaveLength(1536);
      expect(result).toEqual(inputVector);
      expect(isNormalized(result)).toBe(true);
    });

    it('should handle unnormalized 1536-dim vector with normalization=true', () => {
      const inputVector = createUnnormalizedVector(1536);
      const result = formatVectors(inputVector, true);

      expect(result).toHaveLength(1536);
      expect(isNormalized(result)).toBe(true);
      // Result should be different from input (normalized)
      expect(result).not.toEqual(inputVector);
    });

    it('should handle unnormalized 1536-dim vector with normalization=false', () => {
      const inputVector = createUnnormalizedVector(1536);
      const result = formatVectors(inputVector, false);

      expect(result).toHaveLength(1536);
      expect(result).toEqual(inputVector);
      expect(isNormalized(result)).toBe(false);
    });
  });

  describe('Greater than 1536 dimension vectors', () => {
    it('should handle normalized >1536-dim vector with normalization=true', () => {
      const inputVector = createNormalizedVector(2048);
      const result = formatVectors(inputVector, true);

      expect(result).toHaveLength(1536);
      expect(isNormalized(result)).toBe(true);
      // Should be truncated to first 1536 elements and then normalized
      expect(result).toEqual(
        expect.arrayContaining(inputVector.slice(0, 1536).map(() => expect.any(Number)))
      );
    });

    it('should handle normalized >1536-dim vector with normalization=false', () => {
      const inputVector = createNormalizedVector(2048);
      const result = formatVectors(inputVector, true); // Always normalized for >1536 dims

      expect(result).toHaveLength(1536);
      expect(isNormalized(result)).toBe(true);
      // Should be truncated and normalized regardless of normalization flag
    });

    it('should handle unnormalized >1536-dim vector with normalization=true', () => {
      const inputVector = createUnnormalizedVector(2048);
      const result = formatVectors(inputVector, true);

      expect(result).toHaveLength(1536);
      expect(isNormalized(result)).toBe(true);
      // Should be truncated to first 1536 elements and then normalized
    });

    it('should handle unnormalized >1536-dim vector with normalization=false', () => {
      const inputVector = createUnnormalizedVector(2048);
      const result = formatVectors(inputVector, false); // Always normalized for >1536 dims

      expect(result).toHaveLength(1536);
      expect(isNormalized(result)).toBe(true);
      // Should be truncated and normalized regardless of normalization flag
    });
  });

  describe('Less than 1536 dimension vectors', () => {
    it('should handle normalized <1536-dim vector with normalization=true', () => {
      const inputVector = createNormalizedVector(512);
      const result = formatVectors(inputVector, true);

      expect(result).toHaveLength(1536);
      expect(isNormalized(result)).toBe(true);
      // First 512 elements should match input, rest should be 0
      expect(result.slice(0, 512)).toEqual(
        expect.arrayContaining(inputVector.map(() => expect.any(Number)))
      );
      expect(result.slice(512)).toEqual(new Array(1024).fill(0));
    });

    it('should handle normalized <1536-dim vector with normalization=false', () => {
      const inputVector = createNormalizedVector(512);
      const result = formatVectors(inputVector, false);

      expect(result).toHaveLength(1536);
      // First 512 elements should match input exactly, rest should be 0
      expect(result.slice(0, 512)).toEqual(inputVector);
      expect(result.slice(512)).toEqual(new Array(1024).fill(0));
      // The result remains normalized because adding zeros doesn't change the L2 norm
      expect(isNormalized(result)).toBe(true);
    });

    it('should handle unnormalized <1536-dim vector with normalization=true', () => {
      const inputVector = createUnnormalizedVector(512);
      const result = formatVectors(inputVector, true);

      expect(result).toHaveLength(1536);
      expect(isNormalized(result)).toBe(true);
      // Should be padded with zeros and then normalized
      expect(result.slice(512)).toEqual(new Array(1024).fill(0));
    });

    it('should handle unnormalized <1536-dim vector with normalization=false', () => {
      const inputVector = createUnnormalizedVector(512);
      const result = formatVectors(inputVector, false);

      expect(result).toHaveLength(1536);
      // First 512 elements should match input exactly, rest should be 0
      expect(result.slice(0, 512)).toEqual(inputVector);
      expect(result.slice(512)).toEqual(new Array(1024).fill(0));
      expect(isNormalized(result)).toBe(false);
    });

    it('should demonstrate that padding preserves normalization status', () => {
      // Create a vector that becomes unnormalized after some scaling
      const baseVector = [3, 4]; // norm = 5, not normalized
      const result = formatVectors(baseVector, false);

      expect(result).toHaveLength(1536);
      expect(result[0]).toBe(3);
      expect(result[1]).toBe(4);
      expect(result.slice(2)).toEqual(new Array(1534).fill(0));
      expect(isNormalized(result)).toBe(false);
      expect(calculateNorm(result)).toBeCloseTo(5, 10);
    });
  });

  describe('Edge cases', () => {
    it('should handle zero vector', () => {
      const inputVector = new Array(1536).fill(0);
      const result = formatVectors(inputVector, true);

      expect(result).toHaveLength(1536);
      expect(result).toEqual(inputVector); // Zero vector remains zero after normalization
    });

    it('should handle single element vector', () => {
      const inputVector = [5.0];
      const result = formatVectors(inputVector, true);

      expect(result).toHaveLength(1536);
      expect(result[0]).toBeCloseTo(1.0, 10); // Normalized single element should be 1
      expect(result.slice(1)).toEqual(new Array(1535).fill(0));
    });

    it('should handle exactly 1536 dimension vector', () => {
      const inputVector = createNormalizedVector(1536);
      const result = formatVectors(inputVector, true);

      expect(result).toHaveLength(1536);
      expect(isNormalized(result)).toBe(true);
    });

    it('should handle vector with negative values', () => {
      const inputVector = [-1, -2, -3];
      const result = formatVectors(inputVector, true);

      expect(result).toHaveLength(1536);
      expect(isNormalized(result)).toBe(true);
      expect(result[0]).toBeLessThan(0); // Should preserve negative values
      expect(result[1]).toBeLessThan(0);
      expect(result[2]).toBeLessThan(0);
    });
  });
});

describe('getVectors function test', () => {
  // The global mock in test/mocks/core/ai/embedding.ts replaces getVectors.
  // Bypass it by importing the actual module implementation.
  let getVectors: (typeof import('@fastgpt/service/core/ai/embedding/index'))['getVectors'];

  beforeAll(async () => {
    const actual = await vi.importActual<typeof import('@fastgpt/service/core/ai/embedding/index')>(
      '@fastgpt/service/core/ai/embedding/index'
    );
    getVectors = actual.getVectors;
  });

  beforeEach(() => {
    mockCreate.mockReset();
    mockCountPromptTokens.mockClear();
    mockCountPromptTokensBatch.mockClear();
    mockCountPromptTokens.mockImplementation(async (text: string) => text.length);
    mockCountPromptTokensBatch.mockImplementation(async (texts: string[]) =>
      texts.map((text) => text.length)
    );
  });

  const buildModel = (
    overrides: Partial<EmbeddingModelConfigType> &
      Partial<Omit<EmbeddingModelDataType, 'config'>> = {}
  ): EmbeddingModelDataType => {
    const {
      defaultToken = 512,
      maxToken = 8192,
      weight = 0,
      hidden,
      vision,
      normalization = false,
      batchSize = 10,
      defaultConfig,
      dbConfig,
      queryConfig,
      ...commonOverrides
    } = overrides;

    return {
      modelId: '507f1f77bcf86cd799439011',
      provider: 'openai',
      model: 'text-embedding-3-small',
      name: 'text-embedding-3-small',
      type: ModelTypeEnum.embedding,
      scope: ModelScopeEnum.system,
      isActive: true,
      ...commonOverrides,
      config: {
        defaultToken,
        maxToken,
        weight,
        hidden,
        vision,
        normalization,
        batchSize,
        defaultConfig,
        dbConfig,
        queryConfig
      }
    };
  };

  // A minimally valid OpenAI-style embedding response. Vector is 4 floats so we can verify
  // padding to 1536 happens via formatVectors, without pretending to cover the whole surface.
  const makeResponse = (
    embeddings: Array<number[] | string>,
    opts: { usage?: { total_tokens: number } } = {}
  ) => ({
    data: embeddings.map((embedding) => ({ embedding })),
    usage: opts.usage
  });
  const textInput = (input: string) => ({ type: 'text' as const, input });
  const imageInput = (input: string) => ({ type: 'image' as const, input });

  describe('input validation', () => {
    it('should reject with non-retryable emptyInput error when input is an empty string', async () => {
      const err = await getVectors({ model: buildModel(), inputs: [textInput('')] }).catch(
        (e) => e
      );
      expect(err).toBeInstanceOf(EmbeddingRequestError);
      expect(err).toMatchObject({
        category: 'emptyInput',
        retryable: false,
        message: ModelErrEnum.embeddingEmptyInput
      });
      expect(getErrText(err)).toBe('common:code_error.model_error.embedding_empty_input');
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('should reject with non-retryable emptyInput error when inputs is empty', async () => {
      const err = await getVectors({ model: buildModel(), inputs: [] }).catch((e) => e);
      expect(err).toBeInstanceOf(EmbeddingRequestError);
      expect(err).toMatchObject({
        category: 'emptyInput',
        retryable: false,
        message: ModelErrEnum.embeddingEmptyInput
      });
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('should embed image inputs normally', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
      );

      const result = await getVectors({
        model: buildModel({ maxToken: 1 }),
        inputs: [imageInput('data:image/png;base64,aaa')]
      });

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(result.vectors).toHaveLength(1);
    });

    it('should truncate text inputs by model maxToken before requesting embeddings', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
      );

      await getVectors({
        model: buildModel({ maxToken: 12 }),
        inputs: [textInput('abcdefghijklmnopqrstuvwxy')]
      });

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockCreate.mock.calls[0][0].input).toEqual(['abcdefghijkl']);
    });

    it('should keep astral Unicode characters well formed when truncating', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
      );
      mockCountPromptTokens.mockImplementation(async (text: string) => text.length);
      mockCountPromptTokensBatch.mockResolvedValueOnce([3]);

      await getVectors({
        model: buildModel({ maxToken: 2 }),
        inputs: [textInput('a𠮷')]
      });

      const providerInput = mockCreate.mock.calls[0][0].input[0] as string;
      expect(providerInput).toBe('a');
      expect(providerInput).not.toMatch(/[\uD800-\uDFFF]/u);
    });
  });

  describe('basic embedding calls', () => {
    it('should embed a single string input and return tokens + vectors', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 7 } })
      );

      const result = await getVectors({ model: buildModel(), inputs: [textInput('hello')] });

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'text-embedding-3-small',
          input: ['hello'],
          encoding_format: 'float'
        }),
        expect.objectContaining({ headers: undefined })
      );
      expect(result.tokens).toBe(7);
      expect(result.vectors).toHaveLength(1);
      expect(result.vectors[0]).toHaveLength(1536); // formatVectors pads to 1536
      expect(result.vectors[0].slice(0, 4)).toEqual([0.1, 0.2, 0.3, 0.4]);
    });

    it('should accept array input and call the API once per batch (batchSize)', async () => {
      // batchSize=2, 5 inputs → chunks of [2, 2, 1]
      mockCreate
        .mockResolvedValueOnce(
          makeResponse(
            [
              [0.1, 0.2, 0.3, 0.4],
              [0.5, 0.6, 0.7, 0.8]
            ],
            { usage: { total_tokens: 3 } }
          )
        )
        .mockResolvedValueOnce(
          makeResponse(
            [
              [1.1, 1.2, 1.3, 1.4],
              [1.5, 1.6, 1.7, 1.8]
            ],
            { usage: { total_tokens: 4 } }
          )
        )
        .mockResolvedValueOnce(
          makeResponse([[2.1, 2.2, 2.3, 2.4]], { usage: { total_tokens: 2 } })
        );

      const result = await getVectors({
        model: buildModel({ batchSize: 2 }),
        inputs: ['a', 'b', 'c', 'd', 'e'].map(textInput)
      });

      expect(mockCreate).toHaveBeenCalledTimes(3);
      expect(mockCreate.mock.calls[0][0].input).toEqual(['a', 'b']);
      expect(mockCreate.mock.calls[1][0].input).toEqual(['c', 'd']);
      expect(mockCreate.mock.calls[2][0].input).toEqual(['e']);
      expect(result.tokens).toBe(9); // 3 + 4 + 2
      expect(result.vectors).toHaveLength(5);
    });

    it('should default batchSize to 1 when model.batchSize is missing / NaN', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
      );
      const model = buildModel();
      model.config.batchSize = undefined;

      const result = await getVectors({
        model,
        inputs: ['x', 'y'].map(textInput)
      });

      expect(mockCreate).toHaveBeenCalledTimes(2);
      expect(result.vectors).toHaveLength(2);
    });

    it('should decode base64-encoded embeddings returned by the API', async () => {
      const raw = [0.125, 0.25, -0.5, 0.75];
      const floats = new Float32Array(raw);
      const base64 = Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength).toString(
        'base64'
      );
      mockCreate.mockResolvedValue(makeResponse([base64], { usage: { total_tokens: 2 } }));

      const result = await getVectors({ model: buildModel(), inputs: [textInput('hi')] });

      expect(result.vectors[0].slice(0, 4)).toEqual(raw);
    });

    it('should build image_url input parts for image embeddings', async () => {
      mockCreate.mockResolvedValue(
        makeResponse(
          [
            [0.1, 0.2, 0.3, 0.4],
            [0.5, 0.6, 0.7, 0.8]
          ],
          { usage: { total_tokens: 6 } }
        )
      );

      const result = await getVectors({
        model: buildModel(),
        inputs: [imageInput('data:image/png;base64,aaa'), imageInput('data:image/png;base64,bbb')]
      });

      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(mockCreate.mock.calls[0][0].input).toEqual([
        {
          type: 'image_url',
          image_url: {
            url: 'data:image/png;base64,aaa'
          }
        },
        {
          type: 'image_url',
          image_url: {
            url: 'data:image/png;base64,bbb'
          }
        }
      ]);
      expect(result.tokens).toBe(6);
      expect(result.vectors).toHaveLength(2);
      expect(mockCountPromptTokensBatch).not.toHaveBeenCalled();
    });

    it('should build mixed text and image input parts in order', async () => {
      mockCreate.mockResolvedValue(
        makeResponse(
          [
            [0.1, 0.2, 0.3, 0.4],
            [0.5, 0.6, 0.7, 0.8]
          ],
          { usage: { total_tokens: 8 } }
        )
      );

      const result = await getVectors({
        model: buildModel(),
        inputs: [textInput('hello'), imageInput('data:image/png;base64,aaa')]
      });

      expect(mockCreate.mock.calls[0][0].input).toEqual([
        'hello',
        {
          type: 'image_url',
          image_url: {
            url: 'data:image/png;base64,aaa'
          }
        }
      ]);
      expect(result.tokens).toBe(8);
      expect(result.vectors).toHaveLength(2);
    });
  });

  describe('token counting fallback', () => {
    it('should fall back to countPromptTokens when API response lacks usage', async () => {
      // No usage → the function computes tokens from chunk strings.
      mockCreate.mockResolvedValue(makeResponse([[0.1, 0.2, 0.3, 0.4]]));

      const result = await getVectors({
        model: buildModel(),
        inputs: [textInput('hello world')]
      });

      expect(result.vectors).toHaveLength(1);
      // countPromptTokens should produce a non-negative integer for a real string
      expect(typeof result.tokens).toBe('number');
      expect(result.tokens).toBeGreaterThanOrEqual(0);
    });

    it('should fall back to image count when image embedding response lacks usage', async () => {
      mockCreate.mockResolvedValue(makeResponse([[0.1, 0.2, 0.3, 0.4]]));

      const result = await getVectors({
        model: buildModel(),
        inputs: [imageInput('data:image/png;base64,aaa')]
      });

      expect(result.tokens).toBe(1);
      expect(result.vectors).toHaveLength(1);
    });
  });

  describe('type / config selection', () => {
    it('should merge defaultConfig into the request payload', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
      );
      const model = buildModel({ defaultConfig: { dimensions: 512 } as any });

      await getVectors({ model, inputs: [textInput('x')] });

      expect(mockCreate.mock.calls[0][0]).toMatchObject({ dimensions: 512 });
    });

    it('should apply dbConfig when type = db', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
      );
      const model = buildModel({ dbConfig: { input_type: 'passage' } as any });

      await getVectors({ model, inputs: [textInput('x')], type: EmbeddingTypeEnm.db });

      expect(mockCreate.mock.calls[0][0]).toMatchObject({ input_type: 'passage' });
    });

    it('should apply queryConfig when type = query', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
      );
      const model = buildModel({ queryConfig: { input_type: 'query' } as any });

      await getVectors({ model, inputs: [textInput('x')], type: EmbeddingTypeEnm.query });

      expect(mockCreate.mock.calls[0][0]).toMatchObject({ input_type: 'query' });
    });

    it('should apply neither dbConfig nor queryConfig when type is omitted', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
      );
      const model = buildModel({
        dbConfig: { input_type: 'passage' } as any,
        queryConfig: { input_type: 'query' } as any
      });

      await getVectors({ model, inputs: [textInput('x')] });

      expect(mockCreate.mock.calls[0][0]).not.toHaveProperty('input_type');
    });
  });

  describe('custom request URL and auth', () => {
    it('should pass path, Authorization header and extra headers when requestUrl+requestAuth set', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
      );
      const model = buildModel({
        requestUrl: 'https://custom.example/v1/embeddings',
        requestAuth: 'secret-token'
      });

      await getVectors({
        model,
        inputs: [textInput('x')],
        headers: { 'X-Custom': 'yes' }
      });

      expect(mockCreate.mock.calls[0][1]).toEqual({
        path: 'https://custom.example/v1/embeddings',
        headers: {
          Authorization: 'Bearer secret-token',
          'X-Custom': 'yes'
        },
        maxRetries: 0
      });
    });

    it('should explicitly clear Authorization when requestUrl is set but requestAuth is empty', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
      );
      const model = buildModel({ requestUrl: 'https://custom.example/v1/embeddings' });

      await getVectors({ model, inputs: [textInput('x')] });

      // null 是 OpenAI SDK 的"删除默认请求头"语义：必须显式清除，
      // 否则客户端会用 AIPROXY_API_TOKEN 补一个 Authorization 发给自定义地址。
      expect(mockCreate.mock.calls[0][1]).toEqual({
        path: 'https://custom.example/v1/embeddings',
        headers: { Authorization: null },
        maxRetries: 0
      });
    });

    it('should preserve the default path and forward headers when requestUrl is not set', async () => {
      mockCreate.mockResolvedValue(
        makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
      );

      await getVectors({
        model: buildModel(),
        inputs: [textInput('x')],
        headers: { 'X-Trace': 't1' }
      });

      expect(mockCreate.mock.calls[0][1]).toEqual({
        headers: { 'X-Trace': 't1' },
        maxRetries: 0
      });
    });
  });

  describe('normalization', () => {
    it('should normalize vectors when model.normalization is true', async () => {
      mockCreate.mockResolvedValue(makeResponse([[3, 4, 0, 0]], { usage: { total_tokens: 1 } }));
      const model = buildModel({ normalization: true });

      const result = await getVectors({ model, inputs: [textInput('x')] });

      const norm = Math.sqrt(result.vectors[0].reduce((sum, v) => sum + v * v, 0));
      expect(norm).toBeCloseTo(1, 10);
    });
  });

  describe('error paths', () => {
    it('should retry and reject with invalidResponse error when API response has no data', async () => {
      mockCreate.mockResolvedValue({ data: null });

      const err = await getVectors({ model: buildModel(), inputs: [textInput('x')] }).catch(
        (e) => e
      );
      expect(mockCreate).toHaveBeenCalledTimes(3);
      expect(err).toBeInstanceOf(EmbeddingRequestError);
      expect(err).toMatchObject({
        category: 'invalidResponse',
        retryable: true,
        message: ModelErrEnum.invalidResponse
      });
    });

    it('should retry and reject with invalidResponse error when API response has no embedding', async () => {
      mockCreate.mockResolvedValue({ data: [{}] });

      const err = await getVectors({ model: buildModel(), inputs: [textInput('x')] }).catch(
        (e) => e
      );
      expect(mockCreate).toHaveBeenCalledTimes(3);
      expect(err).toBeInstanceOf(EmbeddingRequestError);
      expect(err).toMatchObject({
        category: 'invalidResponse',
        retryable: true,
        message: ModelErrEnum.invalidResponse
      });
    });

    it('should preserve upstream serviceUnavailable and Retry-After on real OpenAI SDK 2xx payload with ENOSPC while keeping local EMFILE unclassified', async () => {
      const fetch2xxError = vi.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify({ error: 'Service unavailable', code: 'ENOSPC' }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'retry-after': '30'
            }
          })
      );
      const sdk2xx = new OpenAI({
        apiKey: 'test-key',
        baseURL: 'https://provider.example/v1',
        fetch: fetch2xxError,
        maxRetries: 0
      });
      mockCreate.mockImplementation((body, options) => sdk2xx.embeddings.create(body, options));

      const err2xx = await getVectors({ model: buildModel(), inputs: [textInput('x')] }).catch(
        (e) => e
      );
      expect(fetch2xxError).toHaveBeenCalledTimes(1);
      expect(err2xx).toBeInstanceOf(EmbeddingRequestError);
      expect(err2xx).toMatchObject({
        category: 'upstreamUnavailable',
        retryable: true,
        message: ModelErrEnum.serviceUnavailable,
        errorCode: ModelErrEnum.serviceUnavailable,
        retryAfterMs: 30_000
      });

      const localEmfileCause = Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('Too many open files'), { code: 'EMFILE' })
      });
      const fetchLocalEmfile = vi.fn<typeof fetch>(async () => {
        throw localEmfileCause;
      });
      const sdkLocalEmfile = new OpenAI({
        apiKey: 'test-key',
        baseURL: 'https://provider.example/v1',
        fetch: fetchLocalEmfile,
        maxRetries: 0
      });
      mockCreate.mockImplementation((body, options) =>
        sdkLocalEmfile.embeddings.create(body, options)
      );

      const errLocal = await getVectors({ model: buildModel(), inputs: [textInput('x')] }).catch(
        (e) => e
      );
      expect(fetchLocalEmfile).toHaveBeenCalledTimes(1);
      expect(errLocal).toBeInstanceOf(OpenAI.APIConnectionError);
      expect(errLocal).not.toBeInstanceOf(EmbeddingRequestError);
      expect((errLocal as Error).cause).toBe(localEmfileCause);
    });

    it('should stop immediately when an HTTP 200 payload carries a deterministic structured error', async () => {
      mockCreate.mockResolvedValue({
        error: {
          code: 'insufficient_quota',
          message: 'You exceeded your current quota'
        }
      });

      const err = await getVectors({ model: buildModel(), inputs: [textInput('x')] }).catch(
        (e) => e
      );
      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(err).toBeInstanceOf(EmbeddingRequestError);
      expect(err).toMatchObject({
        category: 'quotaExceeded',
        retryable: false,
        message: ModelErrEnum.upstreamQuotaExceeded
      });
    });

    it('should stop immediately without inner retries for non-retryable upstream 4xx errors', async () => {
      const rawErr = Object.assign(new Error('401 Incorrect API key provided'), {
        status: 401,
        code: 'invalid_api_key'
      });
      mockCreate.mockRejectedValue(rawErr);

      const err = await getVectors({ model: buildModel(), inputs: [textInput('x')] }).catch(
        (e) => e
      );
      expect(mockCreate).toHaveBeenCalledTimes(1);
      expect(err).toBeInstanceOf(EmbeddingRequestError);
      expect(err).toMatchObject({
        category: 'authFailed',
        retryable: false,
        message: ModelErrEnum.authFailed,
        cause: rawErr
      });
      expect(getErrText(err)).toBe('common:code_error.model_error.auth_failed');
    });

    it('should retry bounded attempts on 500 upstream errors while marking error retryable for outer queues', async () => {
      const rawErr = Object.assign(
        new Error('500 failed to get group: failed to connect to postgres 10.96.188.19:5432'),
        {
          status: 500,
          type: 'aiproxy_error'
        }
      );
      mockCreate.mockRejectedValue(rawErr);

      const err = await getVectors({ model: buildModel(), inputs: [textInput('x')] }).catch(
        (e) => e
      );
      expect(mockCreate).toHaveBeenCalledTimes(3);
      expect(err).toBeInstanceOf(EmbeddingRequestError);
      expect(err).toMatchObject({
        category: 'upstreamUnavailable',
        retryable: true,
        message: ModelErrEnum.serviceUnavailable,
        cause: rawErr
      });
      expect(getErrText(err)).toBe('common:code_error.model_error.service_unavailable');
    });

    it('should retry transient 400 image download failures and recover when subsequent attempt succeeds', async () => {
      const transientDownloadErr = Object.assign(
        new Error("400 Failed to download images: 500, message='Internal Server Error'"),
        {
          status: 400,
          code: 'BadRequest',
          type: 'upstream_error'
        }
      );
      mockCreate
        .mockRejectedValueOnce(transientDownloadErr)
        .mockResolvedValueOnce(
          makeResponse([[0.1, 0.2, 0.3, 0.4]], { usage: { total_tokens: 1 } })
        );

      const result = await getVectors({
        model: buildModel(),
        inputs: [imageInput('https://example.com/a.png')]
      });

      expect(mockCreate).toHaveBeenCalledTimes(2);
      expect(result.vectors).toHaveLength(1);
    });

    it('should not retry aborted requests and should preserve the original abort error', async () => {
      const abortErr = new Error('Request was aborted.');
      mockCreate.mockRejectedValue(abortErr);

      await expect(getVectors({ model: buildModel(), inputs: [textInput('x')] })).rejects.toBe(
        abortErr
      );
      expect(mockCreate).toHaveBeenCalledTimes(1);
    });

    it('should fall back to underlying error when embeddings.create throws an unclassified error', async () => {
      const apiErr = new Error('unexpected runtime failure');
      mockCreate.mockRejectedValue(apiErr);

      await expect(getVectors({ model: buildModel(), inputs: [textInput('x')] })).rejects.toBe(
        apiErr
      );
      expect(mockCreate).toHaveBeenCalledTimes(3);
    });

    it('should record dataset.embedding perf metrics only inside an active dataset.search context', async () => {
      const proSpy = vi.spyOn(systemConstants, 'isProVersion').mockReturnValue(true);
      resetOpsPerfBufferForTest();

      try {
        mockCreate.mockImplementation(async ({ input }: { input: unknown[] }) =>
          makeResponse(
            input.map(() => [0.1, 0.2, 0.3, 0.4]),
            { usage: { total_tokens: 15 } }
          )
        );

        // 非搜索链路调用不记录 dataset.embedding
        await getVectors({ model: buildModel(), inputs: [textInput('ingest')] });
        expect(getOpsPerfBufferSnapshotForTest().buckets).toHaveLength(0);

        // 活跃 dataset.search 上下文内记录成功与失败
        await withPerfContext(
          {
            domain: 'dataset.search',
            teamId: '507f1f77bcf86cd799439011',
            dims: {
              searchMode: 'embedding',
              indexScale: 's_10k',
              usingReRank: false,
              usingExtension: true,
              searchEngine: 'pg'
            },
            recordEvent: false
          },
          async () => {
            await getVectors({ model: buildModel(), inputs: [textInput('q1'), textInput('q2')] });

            const failErr = Object.assign(new Error('upstream rejected'), {
              headers: { 'x-should-retry': 'false' }
            });
            mockCreate.mockRejectedValueOnce(failErr);
            await expect(
              getVectors({ model: buildModel(), inputs: [textInput('q3')] })
            ).rejects.toBe(failErr);
          }
        );

        const bucket = getOpsPerfBufferSnapshotForTest().buckets.find(
          (b) => b.domain === 'dataset.embedding'
        );
        expect(bucket).toBeDefined();
        expect(bucket?.dims).toEqual({ model: 'text-embedding-3-small' });
        expect(bucket?.total.count).toBe(2);
        expect(bucket?.total.errorCount).toBe(1);
        expect(bucket?.metrics).toMatchObject({ totalInputs: 3 });
      } finally {
        proSpy.mockRestore();
        resetOpsPerfBufferForTest();
      }
    });

    it('should log warn instead of error for fixed upstream image/content errors', async () => {
      const logger = getLogger(LogCategories.MODULE.AI.EMBEDDING);
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      const rawErr = Object.assign(new Error('400 get feature error: Failed to process image'), {
        status: 400,
        code: 'BadRequest',
        type: 'upstream_error'
      });
      mockCreate.mockRejectedValue(rawErr);

      const err = await getVectors({
        model: buildModel(),
        inputs: [imageInput('https://example.com/bad.png')]
      }).catch((e) => e);

      expect(err).toBeInstanceOf(EmbeddingRequestError);
      expect(err).toMatchObject({
        category: 'invalidImage',
        message: ModelErrEnum.invalidImage,
        retryable: false
      });
      expect(warnSpy).toHaveBeenCalledWith(
        'Embedding request failed',
        expect.objectContaining({ errorCode: ModelErrEnum.invalidImage })
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('get feature error');
      expect(errorSpy).not.toHaveBeenCalled();

      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it('should still log error when retryable 500 image download fails after retries are exhausted', async () => {
      const logger = getLogger(LogCategories.MODULE.AI.EMBEDDING);
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      const transientErr = Object.assign(
        new Error("400 Failed to download images: 500, message='Internal Server Error'"),
        {
          status: 400,
          code: 'BadRequest',
          type: 'upstream_error'
        }
      );
      mockCreate.mockRejectedValue(transientErr);

      const err = await getVectors({
        model: buildModel(),
        inputs: [imageInput('https://example.com/transient.png')]
      }).catch((e) => e);

      expect(err).toBeInstanceOf(EmbeddingRequestError);
      expect(err).toMatchObject({
        category: 'imageDownloadFailed',
        message: ModelErrEnum.imageDownloadFailed,
        retryable: true
      });
      expect(errorSpy).toHaveBeenCalledWith(
        'Embedding request failed',
        expect.objectContaining({ errorCode: ModelErrEnum.imageDownloadFailed, retryable: true })
      );
      expect(warnSpy).not.toHaveBeenCalled();

      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it('should still log error for invalid_argument / invalidRequest instead of downgrading to warn', async () => {
      const logger = getLogger(LogCategories.MODULE.AI.EMBEDDING);
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      const invalidArgErr = Object.assign(new Error('400 inner error'), {
        status: 400,
        code: 'invalid_argument',
        type: 'invalid_request_error'
      });
      mockCreate.mockRejectedValue(invalidArgErr);

      const err = await getVectors({
        model: buildModel(),
        inputs: [imageInput('https://example.com/bad-arg.png')]
      }).catch((e) => e);

      expect(err).toBeInstanceOf(EmbeddingRequestError);
      expect(err).toMatchObject({
        category: 'invalidRequest',
        message: ModelErrEnum.invalidRequest,
        retryable: false
      });
      expect(errorSpy).toHaveBeenCalledWith(
        'Embedding request failed',
        expect.objectContaining({ errorCode: ModelErrEnum.invalidRequest, retryable: false })
      );
      expect(warnSpy).not.toHaveBeenCalled();

      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it('should reject invalid embedding input modality before requesting upstream', async () => {
      const err = await getVectors({
        model: buildModel(),
        inputs: [{ type: 'audio' as any, input: 'https://example.com/a.mp3' }]
      }).catch((e) => e);

      expect(err).toBeInstanceOf(ZodError);
      expect((err as ZodError).issues[0]).toMatchObject({
        path: [0, 'type'],
        code: 'invalid_value'
      });
      expect(mockCreate).not.toHaveBeenCalled();
    });
  });
});
