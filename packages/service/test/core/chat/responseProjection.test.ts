import { describe, expect, it } from 'vitest';
import { SANDBOX_SHELL_TOOL_NAME } from '@fastgpt/global/core/ai/sandbox/tools';
import type {
  ChatHistoryItemResType,
  AIChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  filterNodeResponseTreeData,
  filterPublicNodeResponseData
} from '@fastgpt/service/core/chat/responseProjection';
import type { InternalSearchDataResponseItemType } from '@fastgpt/service/common/response/externalQuote';

describe('filterPublicNodeResponseData', () => {
  it('should filter to only public node types', () => {
    const nodeResponses: ChatHistoryItemResType[] = [
      {
        id: '1',
        nodeId: 'node1',
        moduleName: 'Chat',
        moduleType: FlowNodeTypeEnum.chatNode,
        runningTime: 1
      },
      {
        id: '2',
        nodeId: 'node2',
        moduleName: 'Dataset Search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        runningTime: 0.5
      }
    ];

    const result = filterPublicNodeResponseData({ nodeRespones: nodeResponses });

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      runningTime: 0.5
    });
  });

  it('should return empty array for undefined input', () => {
    const result = filterPublicNodeResponseData({});

    expect(result).toHaveLength(0);
  });

  it('should include quoteList when responseDetail is true', () => {
    const nodeResponses: ChatHistoryItemResType[] = [
      {
        id: '1',
        nodeId: 'node1',
        moduleName: 'Dataset Search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        runningTime: 0.5,
        quoteList: [
          {
            id: 'q1',
            q: 'test',
            a: 'answer',
            datasetId: 'ds1',
            collectionId: 'col1',
            sourceName: 'source1',
            chunkIndex: 0,
            score: []
          }
        ]
      }
    ];

    const result = filterPublicNodeResponseData({
      nodeRespones: nodeResponses,
      responseDetail: true
    });

    expect(result[0].quoteList).toBeDefined();
  });

  it('should keep tool node type and toolId without exposing tool details', () => {
    const nodeResponses: ChatHistoryItemResType[] = [
      {
        id: '1',
        nodeId: 'node1',
        moduleName: 'Sandbox',
        moduleType: FlowNodeTypeEnum.tool,
        runningTime: 0.8,
        toolId: SANDBOX_SHELL_TOOL_NAME,
        toolInput: {
          command: 'ls'
        },
        toolRes: 'file.txt'
      }
    ];

    const result = filterPublicNodeResponseData({ nodeRespones: nodeResponses });

    expect(result).toEqual([
      {
        moduleType: FlowNodeTypeEnum.tool,
        runningTime: 0.8,
        toolId: SANDBOX_SHELL_TOOL_NAME
      }
    ]);
  });

  it('should recursively filter childrenResponses', () => {
    const nodeResponses: ChatHistoryItemResType[] = [
      {
        id: 'agent',
        nodeId: 'agent-node',
        moduleName: 'Agent',
        moduleType: FlowNodeTypeEnum.agent,
        childResponseCount: 1,
        childrenResponses: [
          {
            id: 'dataset',
            parentId: 'agent',
            nodeId: 'dataset-node',
            moduleName: 'Dataset Search',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            quoteList: [
              {
                id: 'quote-1',
                q: 'private question',
                a: 'private answer',
                datasetId: 'dataset-1',
                collectionId: 'collection-1',
                sourceName: 'source',
                chunkIndex: 0,
                score: []
              }
            ]
          },
          {
            id: 'hidden',
            nodeId: 'hidden-node',
            moduleName: 'Hidden',
            moduleType: FlowNodeTypeEnum.chatNode,
            textOutput: 'hidden'
          }
        ]
      }
    ];

    const result = filterPublicNodeResponseData({
      nodeRespones: nodeResponses,
      responseDetail: true
    });

    expect(result).toHaveLength(1);
    expect(result[0].childrenResponses).toEqual([
      {
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [
          {
            id: 'quote-1',
            q: 'private question',
            a: 'private answer',
            datasetId: 'dataset-1',
            collectionId: 'collection-1',
            sourceName: 'source',
            chunkIndex: 0,
            score: []
          }
        ]
      }
    ]);
    expect(result[0]).toEqual({
      moduleType: FlowNodeTypeEnum.agent,
      childrenResponses: result[0].childrenResponses
    });
  });

  it('prunes uncited quotes, retrievalResults, arbitrary metadata and full-text fields when showFullText is false', () => {
    const citedExtId = 'ext-chunk-cited';
    const uncitedExtId = 'ext-chunk-uncited';
    const citedNativeId = '507f1f77bcf86cd799439011';
    const citedExtQuote: InternalSearchDataResponseItemType = {
      id: citedExtId,
      datasetId: 'ds-ext',
      collectionId: 'external:ds-ext:doc-1',
      sourceName: 'Remote Spec.md',
      q: 'Cited external snippet',
      a: '',
      chunkIndex: 1,
      score: [],
      updateTime: new Date(0),
      externalTargetFingerprint: 'v1:deadbeef',
      retrievalRank: 1,
      metadata: { internalSecret: 'should-be-stripped' },
      externalSource: {
        pluginName: 'Dify',
        sourceUrl: 'https://internal.example.com/secret-doc',
        documentId: 'remote-doc-1',
        chunkId: 'rc-1',
        capabilities: { getDocument: true, getChunks: true }
      }
    };
    const nodeResponses: ChatHistoryItemResType[] = [
      {
        id: 'search-1',
        nodeId: 'search-node',
        moduleName: 'Dataset Search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        runningTime: 0.4,
        quoteList: [
          citedExtQuote,
          {
            id: uncitedExtId,
            datasetId: 'ds-ext',
            collectionId: 'external:ds-ext:doc-2',
            sourceName: 'Uncited Secret.md',
            q: 'Uncited secret body',
            a: '',
            chunkIndex: 0,
            score: [],
            metadata: { internalSecret: 'leak' },
            externalSource: { sourceUrl: 'https://internal.example.com/uncited' }
          },
          {
            id: citedNativeId,
            datasetId: 'ds-native',
            collectionId: 'col-native',
            sourceName: 'Native Doc.md',
            q: 'Native full text should be hidden',
            a: 'Native answer should be hidden',
            chunkIndex: 2,
            score: []
          }
        ],
        retrievalResults: [
          {
            id: 'candidate-only',
            datasetId: 'ds-ext',
            collectionId: 'external:ds-ext:doc-3',
            sourceName: 'Candidate.md',
            q: 'Rerank candidate body should never leak',
            a: '',
            chunkIndex: 0,
            score: [],
            externalSource: {}
          }
        ]
      }
    ];

    const aiResponseValue: AIChatItemValueItemType[] = [
      {
        text: {
          content: `Answered from [${citedExtId}](CITE) and [${citedNativeId}](QUOTE).`
        }
      }
    ];

    // showCite=false: 不返回任何 quoteList 或 retrievalResults
    const hiddenRes = filterPublicNodeResponseData({
      nodeRespones: nodeResponses,
      responseDetail: false,
      showFullText: false,
      aiResponseValue
    });
    expect(hiddenRes[0].quoteList).toBeUndefined();
    expect(hiddenRes[0].retrievalResults).toBeUndefined();

    // showCite=true & showFullText=false: 仅保留 AI 正文实际引用的项，且按预览白名单裁剪
    const restrictedRes = filterPublicNodeResponseData({
      nodeRespones: nodeResponses,
      responseDetail: true,
      showFullText: false,
      aiResponseValue
    });
    expect(restrictedRes[0].retrievalResults).toBeUndefined();
    expect(restrictedRes[0].quoteList).toEqual([
      {
        id: citedExtId,
        datasetId: 'ds-ext',
        collectionId: 'external:ds-ext:doc-1',
        sourceName: 'Remote Spec.md',
        chunkIndex: 1,
        score: [],
        externalSource: { pluginName: 'Dify', capabilities: { getChunks: true } }
      },
      {
        id: citedNativeId,
        datasetId: 'ds-native',
        collectionId: 'col-native',
        sourceName: 'Native Doc.md',
        chunkIndex: 2,
        score: []
      }
    ]);

    // showCite=true & showFullText=false 但缺少 AI 正文时 fail-closed 返回空引用列表
    const failClosedRes = filterPublicNodeResponseData({
      nodeRespones: nodeResponses,
      responseDetail: true,
      showFullText: false
    });
    expect(failClosedRes[0].quoteList).toEqual([]);
    expect(failClosedRes[0].retrievalResults).toBeUndefined();

    // showCite=true & showFullText=true: 仍必须剥离 internal target fingerprint、外部 q/a 与任意外部 metadata
    const fullTextRes = filterPublicNodeResponseData({
      nodeRespones: nodeResponses,
      responseDetail: true,
      showFullText: true,
      aiResponseValue
    });
    expect(fullTextRes[0].quoteList?.[0]).not.toHaveProperty('externalTargetFingerprint');
    expect(fullTextRes[0].quoteList?.[0]).not.toHaveProperty('q');
    expect(fullTextRes[0].quoteList?.[0]).not.toHaveProperty('a');
    expect(fullTextRes[0].quoteList?.[0]?.externalSource?.chunkId).toBe('rc-1');
    expect(fullTextRes[0].quoteList?.[0]?.metadata).toBeUndefined();
    expect(fullTextRes[0].quoteList?.[0]?.externalSource?.sourceUrl).toBeUndefined();
    const allowed = filterPublicNodeResponseData({
      nodeRespones: nodeResponses,
      responseDetail: true,
      showFullText: true,
      canDownloadSource: true,
      aiResponseValue
    });
    expect(allowed[0].quoteList?.[0]?.externalSource?.sourceUrl).toBe(
      'https://internal.example.com/secret-doc'
    );
  });
});

describe('filterNodeResponseTreeData', () => {
  it('keeps tree identity fields needed by SSE responseData merge', () => {
    const nodeResponses: ChatHistoryItemResType[] = [
      {
        id: 'agent',
        nodeId: 'agent-node',
        moduleName: 'Agent',
        moduleType: FlowNodeTypeEnum.agent,
        totalPoints: 2,
        childResponseCount: 1,
        childrenResponses: [
          {
            id: 'dataset',
            parentId: 'agent',
            nodeId: 'dataset-node',
            moduleName: 'Dataset Search',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            quoteList: [
              {
                id: 'quote-1',
                q: 'private question',
                a: 'private answer',
                datasetId: 'dataset-1',
                collectionId: 'collection-1',
                sourceName: 'source',
                chunkIndex: 0,
                score: []
              }
            ]
          }
        ]
      }
    ];

    const result = filterNodeResponseTreeData({
      nodeResponses,
      responseDetail: true
    });

    expect(result).toEqual([
      {
        id: 'agent',
        nodeId: 'agent-node',
        moduleName: 'Agent',
        moduleType: FlowNodeTypeEnum.agent,
        totalPoints: 2,
        childResponseCount: 1,
        childrenResponses: [
          {
            id: 'dataset',
            parentId: 'agent',
            nodeId: 'dataset-node',
            moduleName: 'Dataset Search',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            quoteList: [
              {
                id: 'quote-1',
                q: 'private question',
                a: 'private answer',
                datasetId: 'dataset-1',
                collectionId: 'collection-1',
                sourceName: 'source',
                chunkIndex: 0,
                score: []
              }
            ]
          }
        ]
      }
    ]);
  });

  it('keeps retrievalResults in step with quoteList under responseDetail', () => {
    const nodeResponses: ChatHistoryItemResType[] = [
      {
        id: 'dataset',
        nodeId: 'dataset-node',
        moduleName: 'Dataset Search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [
          {
            id: 'quote-1',
            q: 'reranked question',
            chunkIndex: 0,
            score: [],
            datasetId: 'dataset-1',
            collectionId: 'collection-1',
            sourceName: 'source'
          }
        ],
        retrievalResults: [
          {
            id: 'recall-1',
            q: 'recalled question',
            chunkIndex: 1,
            score: [],
            datasetId: 'dataset-1',
            collectionId: 'collection-1',
            sourceName: 'source'
          }
        ]
      }
    ];

    // detail 打开时两者都保留，保持与 quoteList 一致
    const withDetail = filterNodeResponseTreeData({ nodeResponses, responseDetail: true });
    expect(withDetail[0].quoteList?.[0].id).toBe('quote-1');
    expect(withDetail[0].retrievalResults?.[0].id).toBe('recall-1');

    // detail 关闭时两者都剥掉，避免默认渠道多泄露候选集
    const withoutDetail = filterNodeResponseTreeData({ nodeResponses, responseDetail: false });
    expect(withoutDetail[0]).not.toHaveProperty('quoteList');
    expect(withoutDetail[0]).not.toHaveProperty('retrievalResults');
  });
});
