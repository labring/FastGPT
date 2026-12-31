import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig
} from 'axios';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type {
  RerankModelConfigType,
  RerankModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ModelRequestError } from '@fastgpt/service/core/ai/error';

// hoisted：让 mock 实例可在 beforeEach 中重设
const { mockCountPromptTokens, mockCountPromptTokensBatch, mockAxiosPost, mockLogger } = vi.hoisted(
  () => ({
    mockCountPromptTokens: vi.fn(),
    mockCountPromptTokensBatch: vi.fn<(texts: string[]) => Promise<number[]>>(),
    // mockAxiosPost 接收原始 payload(即 axios response 的 .data),包装成 { data }
    mockAxiosPost: vi.fn(),
    mockLogger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    }
  })
);

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => mockLogger
  };
});

vi.mock('@fastgpt/service/common/string/tiktoken', () => ({
  countPromptTokens: mockCountPromptTokens,
  countPromptTokensBatch: mockCountPromptTokensBatch
}));

// 自定义端点与 AI Proxy 的客户端选择由 config.test 覆盖；这里直接固定返回 mock 客户端。
vi.mock('@fastgpt/service/core/ai/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/config')>()),
  getModelRequestClient: () => ({
    post: (...args: any[]) => Promise.resolve(mockAxiosPost(...args)).then((data) => ({ data }))
  })
}));

vi.mock('@fastgpt/service/common/api/axios', () => {
  const createClient = () => ({
    post: (...args: any[]) => Promise.resolve(mockAxiosPost(...args)).then((data) => ({ data }))
  });
  return { axios: createClient(), axiosWithoutSSRF: createClient() };
});

// Mock text2Chunks：按 chunkSize 字符切分，保证测试确定性
vi.mock('@fastgpt/service/worker/function', () => ({
  text2Chunks: vi.fn(async ({ text, chunkSize }: { text: string; chunkSize: number }) => {
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += chunkSize) {
      chunks.push(text.slice(i, i + chunkSize));
    }
    return { chunks };
  })
}));

// import 放在 mock 之后
const { reRankRecall } = await import('@fastgpt/service/core/ai/rerank/index');

const buildModel = (
  overrides: Partial<RerankModelConfigType> & Partial<Omit<RerankModelDataType, 'config'>> = {}
): RerankModelDataType => {
  const { maxToken, batchSize, maxBatchToken, defaultConfig, ...commonOverrides } = overrides;

  return {
    modelId: '507f1f77bcf86cd799439012',
    provider: 'test',
    model: 'rerank-test',
    name: 'Test Rerank',
    type: ModelTypeEnum.rerank,
    scope: ModelScopeEnum.system,
    isActive: true,
    ...commonOverrides,
    config: { maxToken, batchSize, maxBatchToken, defaultConfig }
  };
};

const mockModel = buildModel({ maxToken: 8000 });

describe('reRankRecall', () => {
  beforeEach(() => {
    mockAxiosPost.mockReset();
    mockCountPromptTokens.mockReset();
    mockLogger.debug.mockReset();
    mockLogger.info.mockReset();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockCountPromptTokensBatch
      .mockReset()
      .mockImplementation(async (texts) => texts.map((s) => s.length));
    mockCountPromptTokens.mockImplementation(async (text: string) => text.length);
  });

  it('按 64 条分批，跨批恢复原文 ID、全局排序并累计用量，只有条数限制时跳过预计算', async () => {
    const documents = Array.from({ length: 65 }, (_, i) => ({ id: String(i), text: String(i) }));
    mockAxiosPost.mockImplementation((_url, body: { documents: string[] }) => {
      if (body.documents.length > 64) throw new Error('max number of documents is 64');
      return {
        results: body.documents.map((text, index) => ({
          index,
          relevance_score: Number(text) / 100
        })),
        meta: { tokens: { input_tokens: body.documents.length + 1 } }
      };
    });
    const onPartialUsage = vi.fn();
    const result = await reRankRecall({
      onPartialUsage,
      model: buildModel({ batchSize: 64 }),
      query: 'q',
      documents
    });
    expect(mockAxiosPost.mock.calls.map(([, body]) => body.documents.length)).toEqual([64, 1]);
    expect(result.results.map(({ id }) => id)).toEqual(documents.map(({ id }) => id).reverse());
    expect(result.inputTokens).toBe(67);
    expect(onPartialUsage).not.toHaveBeenCalled();
    expect(mockCountPromptTokens).not.toHaveBeenCalled();
    expect(mockCountPromptTokensBatch).not.toHaveBeenCalled();
  });

  it('同时限制条数与总量，每批扣一次 query，恰好装满时不提前换批', async () => {
    mockAxiosPost.mockImplementation((_url, body: { documents: string[] }) => ({
      results: body.documents.map((_, index) => ({ index, relevance_score: 0.5 })),
      meta: { tokens: { input_tokens: 7 } }
    }));
    const documents = ['a', 'b', 'ccc', 'ddd', 'ee'].map((text) => ({ id: text, text }));
    await reRankRecall({
      model: buildModel({ maxToken: 8192, batchSize: 2, maxBatchToken: 7 }),
      query: 'qq',
      documents
    });
    expect(mockAxiosPost.mock.calls.map(([, body]) => body.documents)).toEqual([
      ['a', 'b'],
      ['ccc'],
      ['ddd', 'ee']
    ]);
  });

  it('只设批量 Tokens 时也会拆分超长文档，跨批取同一原文最高分', async () => {
    mockAxiosPost.mockImplementation((_url, body: { documents: string[] }) => ({
      results: body.documents.map((text, index) => ({
        index,
        relevance_score: text.includes('z') ? 0.9 : 0.1
      })),
      meta: { tokens: { input_tokens: 5 } }
    }));
    const result = await reRankRecall({
      model: buildModel({ maxBatchToken: 7 }),
      query: 'qq',
      documents: [
        { id: 'a', text: 'abcdefghz' },
        { id: 'b', text: 'b' }
      ]
    });
    const batches: string[][] = mockAxiosPost.mock.calls.map(([, body]) => body.documents);
    expect(batches.flat().join('')).toBe('abcdefghzb');
    expect(batches.every((batch) => batch.join('').length <= 5)).toBe(true);
    expect(result.results).toEqual([
      { id: 'a', score: 0.9 },
      { id: 'b', score: 0.1 }
    ]);
  });

  it('真实分词和切分后逐批校验两个上限，跨批去重后再取 Top N', async () => {
    const { countPromptTokensInWorker: count } =
      await import('@fastgpt/service/worker/countGptMessagesTokens/count');
    const { splitText2Chunks } = await import('@fastgpt/service/common/string/textSplitter');
    const { text2Chunks } = await import('@fastgpt/service/worker/function');
    vi.mocked(text2Chunks).mockImplementationOnce(async (props) => splitText2Chunks(props));
    mockCountPromptTokens.mockImplementation(async (text: string) => count(text));
    mockCountPromptTokensBatch.mockImplementation(async (texts) =>
      texts.map((text) => count(text))
    );
    const query = '如何调整重排？';
    const maxBatchToken = 80;
    const defaultConfig = { top_n: 1 };
    mockAxiosPost.mockImplementation((_url, body: { documents: string[]; top_n: number }) => {
      expect(body.top_n).toBe(body.documents.length);
      expect(body.documents.length).toBeLessThanOrEqual(2);
      expect(
        body.documents.reduce((sum, text) => sum + count(text), count(query))
      ).toBeLessThanOrEqual(maxBatchToken);
      return {
        results: body.documents.map((text, index) => ({
          index,
          relevance_score: text === '最终答案' ? 1 : 0.5
        })),
        meta: { tokens: { input_tokens: 5 } }
      };
    });
    const result = await reRankRecall({
      model: buildModel({ maxBatchToken, batchSize: 2, defaultConfig }),
      query,
      documents: [
        { id: 'long', text: '这是一段较长的中文段落。'.repeat(35) },
        { id: 'best', text: '最终答案' }
      ]
    });
    expect(mockAxiosPost.mock.calls.length).toBeGreaterThan(1);
    expect(result.results).toEqual([{ id: 'best', score: 1 }]);
    expect(defaultConfig.top_n).toBe(1);
  });

  it.each([[], [0], [0, 0], [0, 2], [0, 0.5], [0, '1']].map((indices) => ({ indices })))(
    '多批响应索引 $indices 不完整或无效时拒绝部分排名，保留已返回用量',
    async ({ indices }) => {
      const onPartialUsage = vi.fn();
      mockAxiosPost
        .mockResolvedValueOnce({
          results: [1, 0].map((index) => ({ index, relevance_score: 1 })),
          meta: { tokens: { input_tokens: 17 } }
        })
        .mockResolvedValueOnce({
          results: indices.map((index) => ({ index, relevance_score: 0.5 })),
          meta: { tokens: { input_tokens: 12 } }
        });
      await expect(
        reRankRecall({
          model: buildModel({ batchSize: 2, defaultConfig: { top_n: 1 } }),
          query: 'q',
          documents: ['a', 'b', 'c', 'd'].map((text) => ({ id: text, text })),
          onPartialUsage
        })
      ).rejects.toThrow('Invalid rerank result');
      expect(onPartialUsage).toHaveBeenCalledExactlyOnceWith(29);
    }
  );

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])('用量 %s 无效时按本批文本估算', async (usage) => {
    mockAxiosPost.mockResolvedValueOnce({
      results: [{ index: 0, relevance_score: 1 }],
      meta: { tokens: { input_tokens: usage } }
    });
    const result = await reRankRecall({
      model: mockModel,
      query: 'q',
      documents: [{ id: 'a', text: 'doc' }]
    });
    expect(result.inputTokens).toBe(4);
  });

  it('后续批失败时停止请求，保留成功批用量，不返回部分排名', async () => {
    const onPartialUsage = vi.fn();
    mockAxiosPost
      .mockResolvedValueOnce({
        results: [{ index: 0, relevance_score: 1 }],
        meta: { tokens: { input_tokens: 9 } }
      })
      .mockResolvedValueOnce({
        results: [{ index: 0, relevance_score: 0.5 }],
        meta: { tokens: { input_tokens: 8 } }
      })
      .mockRejectedValueOnce(new Error('upstream error'));
    await expect(
      reRankRecall({
        model: buildModel({ batchSize: 1 }),
        query: 'q',
        onPartialUsage,
        documents: ['a', 'b', 'c', 'd'].map((text) => ({ id: text, text }))
      })
    ).rejects.toThrow('upstream error');
    expect(mockAxiosPost).toHaveBeenCalledTimes(3);
    expect(onPartialUsage).toHaveBeenCalledExactlyOnceWith(17);
  });

  // ── 基础场景 ──────────────────────────────────────────────────────────────

  it('正常场景：多文档返回正确 id 和 score', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      results: [
        { index: 1, relevance_score: 0.9 },
        { index: 0, relevance_score: 0.5 }
      ],
      meta: { tokens: { input_tokens: 20, output_tokens: 0 } }
    });

    const result = await reRankRecall({
      model: mockModel,
      query: 'query',
      documents: [
        { id: 'doc1', text: 'hello' },
        { id: 'doc2', text: 'world' }
      ]
    });

    expect(result.inputTokens).toBe(20);
    expect(mockCountPromptTokens).toHaveBeenCalledExactlyOnceWith('query', {
      source: 'rerank_query'
    });
    expect(mockCountPromptTokensBatch).not.toHaveBeenCalled();
    expect(result.results).toHaveLength(2);
    expect(result.results.find((r) => r.id === 'doc2')?.score).toBe(0.9);
    expect(result.results.find((r) => r.id === 'doc1')?.score).toBe(0.5);
  });

  it('单文档正常召回', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      results: [{ index: 0, relevance_score: 0.75 }],
      meta: { tokens: { input_tokens: 10, output_tokens: 0 } }
    });

    const result = await reRankRecall({
      model: mockModel,
      query: 'q',
      documents: [{ id: 'doc1', text: 'hello' }]
    });

    expect(result.results).toEqual([{ id: 'doc1', score: 0.75 }]);
    expect(result.inputTokens).toBe(10);
  });

  // ── 边界值 ────────────────────────────────────────────────────────────────

  it('documents 为空时直接返回空，不发请求', async () => {
    const result = await reRankRecall({
      model: mockModel,
      query: 'q',
      documents: []
    });

    expect(result).toEqual({ results: [], inputTokens: 0 });
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  it('所有文档 text 为空或空白时，返回空结果，不发请求', async () => {
    const result = await reRankRecall({
      model: mockModel,
      query: 'q',
      documents: [
        { id: 'doc1', text: '' },
        { id: 'doc2', text: '   ' }
      ]
    });

    expect(result).toEqual({ results: [], inputTokens: 0 });
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  it('UTF-8 字节上界等于预算时跳过，超出时精算，混合空文档与分块仍按原下标映射', async () => {
    const fits = '中'.repeat(200);
    const needsCount = fits + '好';
    const long = 'x'.repeat(1100);
    mockAxiosPost.mockResolvedValueOnce({
      results: [
        { index: 3, relevance_score: 0.9 },
        { index: 5, relevance_score: 0.7 },
        { index: 1, relevance_score: 0.6 }
      ],
      meta: { tokens: { input_tokens: 123 } }
    });
    const result = await reRankRecall({
      model: buildModel({ maxToken: 601 }),
      query: 'q',
      documents: [fits, '   ', needsCount, long, ' end '].map((text, i) => ({
        text,
        id: String(i)
      }))
    });

    expect(mockCountPromptTokensBatch).toHaveBeenCalledExactlyOnceWith(
      [needsCount, long],
      'rerank_document'
    );
    expect(mockAxiosPost.mock.calls[0][1].documents).toEqual([
      fits,
      needsCount,
      long.slice(0, 540),
      long.slice(540, 1080),
      long.slice(1080),
      'end'
    ]);
    expect(result.results.map(({ id }) => id)).toEqual(['3', '4', '2']);
    expect(result.inputTokens).toBe(123);
  });

  it('按篇数和字节数限流，取消后不再派发后续批次或请求模型', async () => {
    const abort = new AbortController();
    const texts = [...Array<string>(11).fill('a'.repeat(601)), 'b'.repeat(65536), 'c'.repeat(601)];
    mockCountPromptTokensBatch.mockImplementationOnce(async (batch) => {
      await Promise.resolve();
      abort.abort(new Error('cancel rerank'));
      return batch.map(() => 30);
    });
    await expect(
      reRankRecall({
        model: buildModel({ maxToken: 601 }),
        query: 'q',
        documents: texts.map((text, i) => ({ text, id: String(i) })),
        signal: abort.signal
      })
    ).rejects.toThrow('cancel rerank');
    expect(mockCountPromptTokensBatch.mock.calls.map(([batch]) => batch.length)).toEqual([10, 1]);
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  it('单篇超过批次上限时独立精算，计数失败不再派发后续批次或请求模型', async () => {
    const large = '大'.repeat(22000);
    const normal = '文'.repeat(201);
    mockCountPromptTokensBatch.mockRejectedValueOnce(new Error('worker unavailable'));
    const onRequestStart = vi.fn();
    await expect(
      reRankRecall({
        model: buildModel({ maxToken: 601 }),
        query: 'q',
        documents: [large, normal, large].map((text, i) => ({ id: String(i), text })),
        onRequestStart
      })
    ).rejects.toThrow('worker unavailable');
    expect(mockCountPromptTokensBatch.mock.calls.map(([batch]) => batch)).toEqual([
      [large],
      [normal]
    ]);
    expect(onRequestStart).not.toHaveBeenCalled();
    expect(mockAxiosPost).not.toHaveBeenCalled();
  });

  // ── 复杂场景：文档切分 ────────────────────────────────────────────────────

  it('文档超过 token 预算时切分 chunks，取最高分聚合并返回原始 doc id', async () => {
    // maxToken=600, query='q'(length=1), docBudget=599
    // longText length=1100 > 599 → 被切分
    // chunkSize = floor((1100/1100)*599*0.9) = 539 → 3 chunks (indices 0,1,2)
    // doc2 'short' length=5 <= 599 → 不切分 (index 3)
    const longText = 'a'.repeat(1100);

    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      // API 按 score 降序返回
      results: [
        { index: 0, relevance_score: 0.8 }, // doc1__chunk_0 → doc1
        { index: 3, relevance_score: 0.6 }, // doc2
        { index: 1, relevance_score: 0.3 }, // doc1__chunk_1 → doc1（已存在，跳过）
        { index: 2, relevance_score: 0.1 } // doc1__chunk_2 → doc1（已存在，跳过）
      ],
      meta: { tokens: { input_tokens: 30, output_tokens: 0 } }
    });

    const result = await reRankRecall({
      model: buildModel({ maxToken: 600 }),
      query: 'q',
      documents: [
        { id: 'doc1', text: longText },
        { id: 'doc2', text: 'short' }
      ]
    });

    // 返回的 id 应为原始 doc id，不含 __chunk_ 后缀
    expect(result.results.every((r) => !r.id.includes('__chunk_'))).toBe(true);
    expect(result.results).toHaveLength(2);
    expect(result.results.find((r) => r.id === 'doc1')?.score).toBe(0.8);
    expect(result.results.find((r) => r.id === 'doc2')?.score).toBe(0.6);
  });

  it('同一文档多个 chunk，非最高分 chunk 排在前面时，仍取第一个（最高分）', async () => {
    // doc1 3个 chunks (indices 0,1,2)；API 返回 chunk_1 分最高
    // maxToken=600, query='q'(1), docBudget=599, chunkSize=539
    const longText = 'b'.repeat(1100);

    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      results: [
        { index: 1, relevance_score: 0.95 }, // chunk_1 最高
        { index: 0, relevance_score: 0.4 }, // chunk_0 跳过
        { index: 2, relevance_score: 0.2 } // chunk_2 跳过
      ],
      meta: { tokens: { input_tokens: 20, output_tokens: 0 } }
    });

    const result = await reRankRecall({
      model: buildModel({ maxToken: 600 }),
      query: 'q',
      documents: [{ id: 'doc1', text: longText }]
    });

    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toEqual({ id: 'doc1', score: 0.95 });
  });

  // ── inputTokens 计算 ──────────────────────────────────────────────────────

  it('API 未返回 meta tokens 时，通过 countPromptTokens 估算', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      results: [{ index: 0, relevance_score: 0.5 }]
      // 无 meta
    });

    const result = await reRankRecall({
      model: mockModel,
      query: 'test', // length=4
      documents: [{ id: 'doc1', text: 'hello' }] // text length=5
    });

    // documentsTextArray.join('\n') = 'hello'（单元素无分隔符）+ 'test' = 'hellotest'(9)
    expect(result.inputTokens).toBe(9);
    expect(mockCountPromptTokens).toHaveBeenLastCalledWith('hellotest', {
      source: 'rerank_usage_fallback'
    });
  });

  it('API 返回 meta tokens 时直接使用', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      results: [{ index: 0, relevance_score: 0.5 }],
      meta: { tokens: { input_tokens: 42, output_tokens: 0 } }
    });

    const result = await reRankRecall({
      model: mockModel,
      query: 'q',
      documents: [{ id: 'doc1', text: 'hello' }]
    });

    expect(result.inputTokens).toBe(42);
  });

  // ── requestUrl / requestAuth ──────────────────────────────────────────────

  it('有 requestUrl 和 requestAuth 时，使用自定义地址和认证头', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      results: [{ index: 0, relevance_score: 0.5 }],
      meta: { tokens: { input_tokens: 5, output_tokens: 0 } }
    });

    await reRankRecall({
      model: {
        ...mockModel,
        requestUrl: 'https://custom.rerank.io/rerank',
        requestAuth: 'secret-key'
      },
      query: 'q',
      documents: [{ id: 'doc1', text: 'hello' }]
    });

    expect(mockAxiosPost).toHaveBeenCalledWith(
      'https://custom.rerank.io/rerank',
      expect.any(Object),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer secret-key'
        })
      })
    );
  });

  it('未设置 requestUrl 时，使用 baseUrl/rerank', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      results: [{ index: 0, relevance_score: 0.5 }],
      meta: { tokens: { input_tokens: 5, output_tokens: 0 } }
    });

    await reRankRecall({
      model: mockModel,
      query: 'q',
      documents: [{ id: 'doc1', text: 'hello' }]
    });

    const url: string = mockAxiosPost.mock.calls[0][0];
    expect(url.endsWith('/rerank')).toBe(true);
  });

  it('合并 defaultConfig 到请求体，透传 top_k 参数', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      results: [{ index: 0, relevance_score: 0.8 }],
      meta: { tokens: { input_tokens: 5, output_tokens: 0 } }
    });

    const result = await reRankRecall({
      model: buildModel({
        defaultConfig: {
          top_k: 1
        }
      }),
      query: 'q',
      documents: [
        { id: 'doc1', text: 'hello' },
        { id: 'doc2', text: 'world' }
      ]
    });

    expect(mockAxiosPost).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        model: mockModel.model,
        query: 'q',
        documents: ['hello', 'world'],
        top_k: 1
      }),
      expect.any(Object)
    );
    expect(result.results).toEqual([{ id: 'doc1', score: 0.8 }]);
  });

  it('透传 topn，不在本地做截断', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      results: [
        { index: 2, relevance_score: 0.9 },
        { index: 1, relevance_score: 0.8 },
        { index: 0, relevance_score: 0.7 }
      ],
      meta: { tokens: { input_tokens: 5, output_tokens: 0 } }
    });

    const result = await reRankRecall({
      model: buildModel({
        defaultConfig: {
          topn: 1
        }
      }),
      query: 'q',
      documents: [
        { id: 'doc1', text: 'hello' },
        { id: 'doc2', text: 'world' },
        { id: 'doc3', text: 'fastgpt' }
      ]
    });

    expect(mockAxiosPost).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        model: mockModel.model,
        query: 'q',
        documents: ['hello', 'world', 'fastgpt'],
        topn: 1
      }),
      expect.any(Object)
    );
    expect(result.results).toEqual([
      { id: 'doc3', score: 0.9 },
      { id: 'doc2', score: 0.8 },
      { id: 'doc1', score: 0.7 }
    ]);
  });

  // ── 异常场景 ──────────────────────────────────────────────────────────────

  it('model 为 undefined 时 reject', async () => {
    await expect(
      reRankRecall({
        model: undefined,
        query: 'q',
        documents: [{ id: 'doc1', text: 'hello' }]
      })
    ).rejects.toThrow(ModelErrEnum.unConfigured);
  });

  it('query 超过 maxToken 时 reject', async () => {
    // maxToken=5, query length=26 → docBudget = 5-26 = -21 ≤ 500 → reject
    await expect(
      reRankRecall({
        model: buildModel({ maxToken: 5 }),
        query: 'this query is way too long',
        documents: [{ id: 'doc1', text: 'hello' }]
      })
    ).rejects.toThrow('Rerank query too long');
  });

  it('docBudget === 500 时 reject（边界值）', async () => {
    // mockCountPromptTokens 按 text.length 计算
    // maxToken=501, query='q'(length=1) → docBudget = 501-1 = 500 ≤ 500 → reject
    await expect(
      reRankRecall({
        model: buildModel({ maxToken: 501 }),
        query: 'q',
        documents: [{ id: 'doc1', text: 'hello' }]
      })
    ).rejects.toThrow('Rerank query too long');
  });

  it('docBudget === 501 时不因 query 过长 reject', async () => {
    // maxToken=502, query='q'(length=1) → docBudget = 502-1 = 501 > 500 → 正常发请求
    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      results: [{ index: 0, relevance_score: 0.5 }],
      meta: { tokens: { input_tokens: 5, output_tokens: 0 } }
    });

    const result = await reRankRecall({
      model: buildModel({ maxToken: 502 }),
      query: 'q',
      documents: [{ id: 'doc1', text: 'hello' }]
    });

    expect(result.results).toHaveLength(1);
    expect(mockAxiosPost).toHaveBeenCalledOnce();
  });

  it('API 请求失败时，reject 并传递原始错误', async () => {
    mockAxiosPost.mockRejectedValueOnce(new Error('Network error'));

    await expect(
      reRankRecall({
        model: mockModel,
        query: 'q',
        documents: [{ id: 'doc1', text: 'hello' }]
      })
    ).rejects.toThrow('Network error');
  });

  it('API 返回空 results 时，返回空 results', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      id: 'r1',
      results: []
    });

    const result = await reRankRecall({
      model: mockModel,
      query: 'q',
      documents: [{ id: 'doc1', text: 'hello' }]
    });

    expect(result.results).toHaveLength(0);
    expect(mockAxiosPost).toHaveBeenCalledOnce();
    // 空 results 时提前返回，inputTokens 固定为 0
    expect(result.inputTokens).toBe(0);
  });

  it('上游返回 HTTP 400 AxiosError 时归一化为 ModelRequestError，记录脱敏 warn 且保留已完成批次用量', async () => {
    const config: InternalAxiosRequestConfig = {
      headers: new AxiosHeaders({ Authorization: 'Bearer sk-rerank-secret' })
    };
    const response: AxiosResponse = {
      status: 400,
      statusText: 'Bad Request',
      headers: {},
      config,
      data: { code: 'InvalidParameter', message: 'invalid top_n' }
    };
    const axiosError = new AxiosError(
      'Request failed with status code 400',
      AxiosError.ERR_BAD_REQUEST,
      config,
      undefined,
      response
    );
    const onPartialUsage = vi.fn();
    mockAxiosPost
      .mockResolvedValueOnce({
        results: [{ index: 0, relevance_score: 0.9 }],
        meta: { tokens: { input_tokens: 11 } }
      })
      .mockRejectedValueOnce(axiosError);

    let caught: unknown;
    try {
      await reRankRecall({
        model: buildModel({ batchSize: 1 }),
        query: 'q',
        documents: [
          { id: 'doc1', text: 'first' },
          { id: 'doc2', text: 'second' }
        ],
        onPartialUsage
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ModelRequestError);
    expect(caught).toMatchObject({
      message: ModelErrEnum.invalidRequest,
      errorCode: ModelErrEnum.invalidRequest,
      category: 'invalidRequest',
      upstreamStatus: 400,
      upstreamCode: 'InvalidParameter',
      cause: axiosError
    });
    expect(onPartialUsage).toHaveBeenCalledExactlyOnceWith(11);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Rerank request failed',
      expect.objectContaining({
        model: 'rerank-test',
        errorCategory: 'invalidRequest',
        errorCode: ModelErrEnum.invalidRequest,
        upstreamStatus: 400,
        upstreamCode: 'InvalidParameter'
      })
    );
    expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('sk-rerank-secret');
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('请求阶段被 signal 取消时记录 warn 而非 error，并原样透传取消异常', async () => {
    const controller = new AbortController();
    const cancelError = new AxiosError('canceled', AxiosError.ERR_CANCELED);
    mockAxiosPost.mockImplementationOnce(async () => {
      controller.abort();
      throw cancelError;
    });

    await expect(
      reRankRecall({
        model: mockModel,
        query: 'q',
        documents: [{ id: 'doc1', text: 'hello' }],
        signal: controller.signal
      })
    ).rejects.toBe(cancelError);

    expect(mockLogger.warn).toHaveBeenCalledWith('Rerank request aborted', {
      model: 'rerank-test'
    });
    expect(mockLogger.error).not.toHaveBeenCalled();
  });
});
