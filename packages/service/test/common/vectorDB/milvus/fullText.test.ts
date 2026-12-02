import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { FullTextSearchProps } from '@fastgpt/service/common/vectorDB/type';
import { assertFullTextCapability } from '@fastgpt/service/common/vectorDB/milvus/fullText';

const mockSearch = vi.fn();
const mockDescribeCollection = vi.fn();

// 覆盖 constants:stub MILVUS_ADDRESS,避免 getClient() 因未配置而 reject
vi.mock('@fastgpt/service/common/vectorDB/constants', async (importOriginal) => {
  const orig = await importOriginal<typeof import('@fastgpt/service/common/vectorDB/constants')>();
  return {
    ...orig,
    MILVUS_ADDRESS: 'http://localhost:19530'
  };
});

// vitest 4 中 new 箭头函数 mock 会抛 "not a constructor",用 class 提供相同桩。
vi.mock('@zilliz/milvus2-sdk-node', () => ({
  FunctionType: { BM25: 'BM25' },
  MilvusClient: class {
    connectPromise: Promise<void> = Promise.resolve();
    search = mockSearch;
    describeCollection = mockDescribeCollection;
  }
}));

vi.unmock('@fastgpt/service/common/vectorDB/milvus');
import { MilvusCtrl } from '@fastgpt/service/common/vectorDB/milvus';

const props: FullTextSearchProps = {
  teamId: 'team1',
  datasetIds: ['ds1'],
  query: '全文检索',
  limit: 10,
  forbidCollectionIdList: ['col2'],
  filterCollectionIdList: ['col1', 'col2']
};

beforeEach(() => {
  global.milvusClient = undefined;
  mockSearch.mockReset();
  mockSearch.mockResolvedValue({ results: [] });
});

describe('MilvusCtrl.fullTextRecall', () => {
  it('returns vector row ids, collectionIds and BM25 scores without touching Mongo', async () => {
    mockSearch.mockResolvedValue({
      results: [
        { score: 0.9, id: 1234567890123456, collectionId: 'col1' },
        { score: 0.8, id: '2234567890123456', collectionId: 'col1' }
      ]
    });
    const res = await new MilvusCtrl().fullTextRecall(props);
    expect(res).toEqual({
      results: [
        { id: '1234567890123456', collectionId: 'col1', score: 0.9 },
        { id: '2234567890123456', collectionId: 'col1', score: 0.8 }
      ]
    });
  });

  it('returns empty without querying when filter list collapses or scope is empty', async () => {
    const ctrl = new MilvusCtrl();
    for (const extra of [
      { forbidCollectionIdList: ['col1', 'col2'], filterCollectionIdList: ['col1'] },
      { query: '   ' },
      { limit: 0 },
      { datasetIds: [] }
    ]) {
      expect(await ctrl.fullTextRecall({ ...props, ...extra })).toEqual({ results: [] });
    }
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('truncates long ASCII and multi-byte CJK queries by UTF-8 bytes', async () => {
    const ctrl = new MilvusCtrl();
    await ctrl.fullTextRecall({ ...props, query: 'x'.repeat(5000) });
    expect(mockSearch.mock.calls[0][0].data[0].length).toBe(4000);

    await ctrl.fullTextRecall({ ...props, query: '中'.repeat(2000) });
    const cjkArg = mockSearch.mock.calls[1][0].data[0];
    expect(Buffer.byteLength(cjkArg, 'utf8')).toBeLessThanOrEqual(4000);
    expect(cjkArg).toBe('中'.repeat(1333));
  });

  it('passes sparse anns_field, BM25 params, filter expression and limit directly', async () => {
    await new MilvusCtrl().fullTextRecall(props);
    const arg = mockSearch.mock.calls[0][0];
    expect(arg.anns_field).toBe('sparse');
    expect(arg.params).toEqual({ metric_type: 'BM25' });
    expect(arg.output_fields).toEqual(['id', 'collectionId']);
    expect(arg.limit).toBe(10);
    expect(arg.filter).toBe(
      '(teamId == "team1") and (datasetId in ["ds1"]) and (collectionId in ["col1"])'
    );
  });

  it('does not retry internally inside provider recall (retries live in vectorDB/controller)', async () => {
    mockSearch.mockRejectedValueOnce(new Error('milvus rpc timeout'));
    await expect(new MilvusCtrl().fullTextRecall(props)).rejects.toThrow('milvus rpc timeout');
    expect(mockSearch).toHaveBeenCalledOnce();
  });
});

describe('assertFullTextCapability', () => {
  it('TC-6.5 throws when sparse/text missing', async () => {
    mockDescribeCollection.mockResolvedValue({ schema: { fields: [{ name: 'id' }] } });
    await expect(
      assertFullTextCapability({ describeCollection: mockDescribeCollection } as never)
    ).rejects.toThrow(/full-text unsupported/);
  });

  const validClient = () => ({
    describeCollection: vi.fn().mockResolvedValue({
      schema: {
        fields: [
          { name: 'id' },
          {
            name: 'text',
            type_params: [{ key: 'analyzer_params', value: '{"tokenizer":"standard"}' }]
          },
          { name: 'sparse' }
        ],
        functions: [
          {
            name: 'text_bm25_emb',
            type: 'BM25',
            input_field_names: ['text'],
            output_field_names: ['sparse']
          }
        ]
      }
    }),
    describeIndex: vi.fn().mockResolvedValue({
      index_descriptions: [
        { field_name: 'sparse', params: [{ key: 'metric_type', value: 'BM25' }] }
      ]
    })
  });

  it('TC-6.5e passes when function, analyzer and BM25 index present', async () => {
    const client = validClient();
    await expect(assertFullTextCapability(client as never)).resolves.toBeUndefined();
    expect(client.describeIndex).toHaveBeenCalledWith(
      expect.objectContaining({ index_name: 'sparse_BM25' })
    );
  });

  it('TC-6.5b throws when BM25 function missing', async () => {
    const client = validClient();
    client.describeCollection.mockResolvedValue({
      schema: {
        fields: [
          { name: 'id' },
          { name: 'text', type_params: [{ key: 'analyzer_params', value: '{}' }] },
          { name: 'sparse' }
        ],
        functions: []
      }
    });
    await expect(assertFullTextCapability(client as never)).rejects.toThrow(
      /full-text unsupported/
    );
    expect(client.describeIndex).not.toHaveBeenCalled();
  });

  it('TC-6.5f throws when text has no analyzer', async () => {
    const client = validClient();
    client.describeCollection.mockResolvedValue({
      schema: {
        fields: [{ name: 'id' }, { name: 'text' }, { name: 'sparse' }],
        functions: [
          {
            name: 'text_bm25_emb',
            type: 'BM25',
            input_field_names: ['text'],
            output_field_names: ['sparse']
          }
        ]
      }
    });
    await expect(assertFullTextCapability(client as never)).rejects.toThrow(
      /full-text unsupported/
    );
  });

  it('TC-6.5c throws when sparse index metric is not BM25', async () => {
    const client = validClient();
    client.describeIndex.mockResolvedValue({
      index_descriptions: [
        { field_name: 'sparse', params: [{ key: 'metric_type', value: 'IVF_FLAT' }] }
      ]
    });
    await expect(assertFullTextCapability(client as never)).rejects.toThrow(/metric is not BM25/);
  });

  it('TC-6.5d throws when sparse index missing', async () => {
    const client = validClient();
    client.describeIndex.mockResolvedValue({ index_descriptions: [] });
    await expect(assertFullTextCapability(client as never)).rejects.toThrow(
      /sparse index missing or metric is not BM25/
    );
  });
});
