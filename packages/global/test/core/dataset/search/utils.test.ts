import { describe, it, expect } from 'vitest';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import {
  assertSearchEmbeddingModelLimit,
  createMultiEmbeddingRerankError,
  datasetSearchResultConcat,
  hasMultipleDatasetEmbeddingModels,
  isSingleExternalDatasetOnly,
  MAX_SEARCH_EMBEDDING_MODEL_GROUPS,
  normalizeRerankCandidateNum,
  rerankCandidateNumRange
} from '@fastgpt/global/core/dataset/search/utils';
import { SearchScoreTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';

describe('datasetSearchResultConcat', () => {
  // Helper function to create test data
  const createSearchItem = (
    id: string,
    q: string,
    scores: SearchDataResponseItemType['score'] = []
  ): SearchDataResponseItemType => ({
    id,
    datasetId: 'dataset1',
    collectionId: 'collection1',
    sourceName: 'source1',
    sourceId: 'source1',
    q,
    a: `Answer for ${q}`,
    chunkIndex: 0,
    updateTime: new Date(),
    score: scores
  });

  describe('Edge cases', () => {
    it('should handle empty array', () => {
      const result = datasetSearchResultConcat([]);
      expect(result).toEqual([]);
    });

    it('should handle all empty lists', () => {
      const input = [
        { weight: 1.0, list: [] },
        { weight: 0.5, list: [] }
      ];
      const result = datasetSearchResultConcat(input);
      expect(result).toEqual([]);
    });

    it('should handle only one non-empty list', () => {
      const items = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ]),
        createSearchItem('2', 'Question 2', [
          { type: SearchScoreTypeEnum.embedding, value: 0.8, index: 1 }
        ])
      ];

      const input = [
        { weight: 1.0, list: items },
        { weight: 0.5, list: [] }
      ];

      const result = datasetSearchResultConcat(input);
      expect(result).toEqual(items);
    });
  });

  describe('Input immutability', () => {
    it('should not change the score objects of the lists it merges', () => {
      // 召回链路先融合一次、取快照（retrievalResults），再和重排结果、图片结果各融合一次。
      // 若融合改写了传入项的 score，快照里的 rrf 分数和名次会变成最后一次融合的值。
      const recall = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 },
          { type: SearchScoreTypeEnum.rrf, value: 0.02, index: 0 }
        ]),
        createSearchItem('2', 'Question 2', [
          { type: SearchScoreTypeEnum.rrf, value: 0.01, index: 1 }
        ])
      ];
      const rerank = [
        createSearchItem('2', 'Question 2', [
          { type: SearchScoreTypeEnum.reRank, value: 0.95, index: 0 }
        ]),
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.reRank, value: 0.4, index: 1 },
          { type: SearchScoreTypeEnum.rrf, value: 0.5, index: 0 }
        ])
      ];
      const recallBefore = structuredClone(recall);
      const rerankBefore = structuredClone(rerank);

      const first = datasetSearchResultConcat([
        { weight: 0.5, list: recall },
        { weight: 0.5, list: rerank }
      ]);
      expect(recall).toEqual(recallBefore);
      expect(rerank).toEqual(rerankBefore);

      // 同样的输入再融合一次，结果不变
      const second = datasetSearchResultConcat([
        { weight: 0.5, list: recall },
        { weight: 0.5, list: rerank }
      ]);
      expect(second).toEqual(first);
    });
  });

  describe('RRF algorithm tests', () => {
    it('should calculate RRF scores correctly', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ]),
        createSearchItem('2', 'Question 2', [
          { type: SearchScoreTypeEnum.embedding, value: 0.8, index: 1 }
        ])
      ];

      const items2 = [
        createSearchItem('2', 'Question 2', [
          { type: SearchScoreTypeEnum.fullText, value: 0.7, index: 0 }
        ]),
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.fullText, value: 0.6, index: 1 }
        ])
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      // Verify RRF score calculation
      // item1: 1.0 * (1/(60+1)) + 1.0 * (1/(60+2)) = 1/61 + 1/62 ≈ 0.0163934 + 0.0161290 ≈ 0.0325224
      // item2: 1.0 * (1/(60+2)) + 1.0 * (1/(60+1)) = 1/62 + 1/61 ≈ 0.0161290 + 0.0163934 ≈ 0.0325224

      expect(result).toHaveLength(2);

      // Verify RRF scores are added
      result.forEach((item) => {
        const rrfScore = item.score.find((s) => s.type === SearchScoreTypeEnum.rrf);
        expect(rrfScore).toBeDefined();
        expect(rrfScore!.value).toBeCloseTo(0.0325224, 6);
      });
    });

    it('should weight RRF scores correctly', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ])
      ];

      const items2 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.fullText, value: 0.7, index: 0 }
        ])
      ];

      const input = [
        { weight: 2.0, list: items1 }, // Higher weight
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);

      const rrfScore = result[0].score.find((s) => s.type === SearchScoreTypeEnum.rrf);
      expect(rrfScore).toBeDefined();

      // Should be: 2.0 * (1/61) + 1.0 * (1/61) = 3.0 * (1/61) ≈ 0.0491803
      expect(rrfScore!.value).toBeCloseTo(3.0 / 61, 6);
    });
  });

  describe('Score merging tests', () => {
    it('should merge different score types correctly', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 },
          { type: SearchScoreTypeEnum.reRank, value: 0.8, index: 0 }
        ])
      ];

      const items2 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.fullText, value: 0.7, index: 0 }
        ])
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);
      expect(result[0].score).toHaveLength(4); // embedding, reRank, fullText, rrf

      // Verify all score types exist
      const scoreTypes = result[0].score.map((s) => s.type);
      expect(scoreTypes).toContain(SearchScoreTypeEnum.embedding);
      expect(scoreTypes).toContain(SearchScoreTypeEnum.fullText);
      expect(scoreTypes).toContain(SearchScoreTypeEnum.reRank);
      expect(scoreTypes).toContain(SearchScoreTypeEnum.rrf);
    });

    it('should take max value for same score types', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ])
      ];

      const items2 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.7, index: 0 } // Lower score
        ])
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);

      const embeddingScore = result[0].score.find((s) => s.type === SearchScoreTypeEnum.embedding);
      expect(embeddingScore).toBeDefined();
      expect(embeddingScore!.value).toBe(0.9); // Should take higher value
    });
  });

  describe('Sorting tests', () => {
    it('should sort by RRF score descending', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ]),
        createSearchItem('2', 'Question 2', [
          { type: SearchScoreTypeEnum.embedding, value: 0.8, index: 1 }
        ]),
        createSearchItem('3', 'Question 3', [
          { type: SearchScoreTypeEnum.embedding, value: 0.7, index: 2 }
        ])
      ];

      const items2 = [
        createSearchItem('3', 'Question 3', [
          { type: SearchScoreTypeEnum.fullText, value: 0.9, index: 0 }
        ]), // First position, higher RRF
        createSearchItem('2', 'Question 2', [
          { type: SearchScoreTypeEnum.fullText, value: 0.8, index: 1 }
        ]),
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.fullText, value: 0.7, index: 2 }
        ]) // Third position, lower RRF
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(3);

      // Verify descending RRF score order
      for (let i = 0; i < result.length - 1; i++) {
        const currentRrf = result[i].score.find((s) => s.type === SearchScoreTypeEnum.rrf)!.value;
        const nextRrf = result[i + 1].score.find((s) => s.type === SearchScoreTypeEnum.rrf)!.value;
        expect(currentRrf).toBeGreaterThanOrEqual(nextRrf);
      }

      // item1 and item3 have same RRF score, but item1 should be first due to stable sort order
      expect(['1', '3']).toContain(result[0].id);
    });
  });

  describe('RRF score update tests', () => {
    it('should update existing RRF scores when multiple lists', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 },
          { type: SearchScoreTypeEnum.rrf, value: 0.5, index: 0 } // Existing RRF score
        ])
      ];

      const items2 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.fullText, value: 0.7, index: 0 }
        ])
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);

      const rrfScores = result[0].score.filter((s) => s.type === SearchScoreTypeEnum.rrf);
      expect(rrfScores).toHaveLength(1); // Should only have one RRF score

      // RRF score should be updated to calculated value, not the original 0.5
      expect(rrfScores[0].value).not.toBe(0.5);
      expect(rrfScores[0].value).toBeCloseTo(1.0 / 61 + 1.0 / 61, 6);
      expect(rrfScores[0].index).toBe(0); // Index after sorting
    });

    it('should add RRF score for items without one when multiple lists', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
          // No RRF score
        ])
      ];

      const items2 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.fullText, value: 0.7, index: 0 }
        ])
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);

      const rrfScore = result[0].score.find((s) => s.type === SearchScoreTypeEnum.rrf);
      expect(rrfScore).toBeDefined();
      expect(rrfScore!.value).toBeCloseTo(1.0 / 61 + 1.0 / 61, 6);
      expect(rrfScore!.index).toBe(0);
    });

    it('should not modify single list (direct return)', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ])
      ];

      const input = [{ weight: 1.0, list: items1 }];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);
      expect(result).toEqual(items1); // Should be exactly the same as input

      // Should not have RRF score because single list is returned directly
      const rrfScore = result[0].score.find((s) => s.type === SearchScoreTypeEnum.rrf);
      expect(rrfScore).toBeUndefined();
    });
  });

  describe('Complex scenario tests', () => {
    it('should handle complex multi-source merging', () => {
      const embeddingResults = [
        createSearchItem('doc1', 'AI Introduction', [
          { type: SearchScoreTypeEnum.embedding, value: 0.95, index: 0 }
        ]),
        createSearchItem('doc2', 'Machine Learning Basics', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 1 }
        ]),
        createSearchItem('doc3', 'Deep Learning Principles', [
          { type: SearchScoreTypeEnum.embedding, value: 0.85, index: 2 }
        ])
      ];

      const fullTextResults = [
        createSearchItem('doc2', 'Machine Learning Basics', [
          { type: SearchScoreTypeEnum.fullText, value: 0.88, index: 0 }
        ]),
        createSearchItem('doc4', 'Neural Network Applications', [
          { type: SearchScoreTypeEnum.fullText, value: 0.82, index: 1 }
        ]),
        createSearchItem('doc1', 'AI Introduction', [
          { type: SearchScoreTypeEnum.fullText, value: 0.78, index: 2 }
        ])
      ];

      const reRankResults = [
        createSearchItem('doc3', 'Deep Learning Principles', [
          { type: SearchScoreTypeEnum.reRank, value: 0.92, index: 0 }
        ]),
        createSearchItem('doc1', 'AI Introduction', [
          { type: SearchScoreTypeEnum.reRank, value: 0.89, index: 1 }
        ])
      ];

      const input = [
        { weight: 1.0, list: embeddingResults },
        { weight: 0.8, list: fullTextResults },
        { weight: 1.2, list: reRankResults }
      ];

      const result = datasetSearchResultConcat(input);

      // Should have 4 unique documents
      expect(result).toHaveLength(4);

      // Verify all documents have RRF scores
      result.forEach((item) => {
        const rrfScore = item.score.find((s) => s.type === SearchScoreTypeEnum.rrf);
        expect(rrfScore).toBeDefined();
        expect(rrfScore!.value).toBeGreaterThan(0);
      });

      // Verify merged scores
      const doc1 = result.find((item) => item.id === 'doc1')!;
      const doc1ScoreTypes = doc1.score.map((s) => s.type);
      expect(doc1ScoreTypes).toContain(SearchScoreTypeEnum.embedding);
      expect(doc1ScoreTypes).toContain(SearchScoreTypeEnum.fullText);
      expect(doc1ScoreTypes).toContain(SearchScoreTypeEnum.reRank);
      expect(doc1ScoreTypes).toContain(SearchScoreTypeEnum.rrf);

      // Verify sorting by RRF score descending
      for (let i = 0; i < result.length - 1; i++) {
        const currentRrf = result[i].score.find((s) => s.type === SearchScoreTypeEnum.rrf)!.value;
        const nextRrf = result[i + 1].score.find((s) => s.type === SearchScoreTypeEnum.rrf)!.value;
        expect(currentRrf).toBeGreaterThanOrEqual(nextRrf);
      }
    });
  });

  describe('Score value comparison tests', () => {
    it('should take max value when second list has higher score', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.5, index: 0 } // Lower score
        ])
      ];

      const items2 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 } // Higher score
        ])
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);

      const embeddingScore = result[0].score.find((s) => s.type === SearchScoreTypeEnum.embedding);
      expect(embeddingScore).toBeDefined();
      expect(embeddingScore!.value).toBe(0.9); // Should take higher value from second list
    });

    it('should handle items with empty score arrays', () => {
      const items1 = [createSearchItem('1', 'Question 1', [])]; // Empty score array

      const items2 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ])
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);
      expect(result[0].score).toHaveLength(2); // embedding + rrf

      const embeddingScore = result[0].score.find((s) => s.type === SearchScoreTypeEnum.embedding);
      expect(embeddingScore).toBeDefined();
      expect(embeddingScore!.value).toBe(0.9);
    });

    it('should handle both items with empty score arrays', () => {
      const items1 = [createSearchItem('1', 'Question 1', [])];
      const items2 = [createSearchItem('1', 'Question 1', [])];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);
      expect(result[0].score).toHaveLength(1); // Only rrf

      const rrfScore = result[0].score.find((s) => s.type === SearchScoreTypeEnum.rrf);
      expect(rrfScore).toBeDefined();
    });
  });

  describe('RRF index tests', () => {
    it('should set correct index for multiple items after sorting', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ]),
        createSearchItem('2', 'Question 2', [
          { type: SearchScoreTypeEnum.embedding, value: 0.8, index: 1 }
        ])
      ];

      const items2 = [
        createSearchItem('2', 'Question 2', [
          { type: SearchScoreTypeEnum.fullText, value: 0.95, index: 0 }
        ]) // This will give item2 higher RRF score
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 2.0, list: items2 } // Higher weight for fullText
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(2);

      // Verify each item has correct index
      result.forEach((item, expectedIndex) => {
        const rrfScore = item.score.find((s) => s.type === SearchScoreTypeEnum.rrf);
        expect(rrfScore).toBeDefined();
        expect(rrfScore!.index).toBe(expectedIndex);
      });
    });
  });

  describe('Additional edge cases', () => {
    it('should handle single item in each list with different ids', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ])
      ];

      const items2 = [
        createSearchItem('2', 'Question 2', [
          { type: SearchScoreTypeEnum.fullText, value: 0.8, index: 0 }
        ])
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(2);

      // Both items should have RRF scores
      const item1 = result.find((item) => item.id === '1')!;
      const item2 = result.find((item) => item.id === '2')!;

      expect(item1.score.find((s) => s.type === SearchScoreTypeEnum.rrf)).toBeDefined();
      expect(item2.score.find((s) => s.type === SearchScoreTypeEnum.rrf)).toBeDefined();
    });

    it('should handle multiple items at same rank position', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ])
      ];

      const items2 = [
        createSearchItem('2', 'Question 2', [
          { type: SearchScoreTypeEnum.fullText, value: 0.8, index: 0 }
        ])
      ];

      const items3 = [
        createSearchItem('3', 'Question 3', [
          { type: SearchScoreTypeEnum.reRank, value: 0.7, index: 0 }
        ])
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 },
        { weight: 1.0, list: items3 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(3);

      // All items should have same RRF score (1/61)
      result.forEach((item) => {
        const rrfScore = item.score.find((s) => s.type === SearchScoreTypeEnum.rrf);
        expect(rrfScore).toBeDefined();
        expect(rrfScore!.value).toBeCloseTo(1 / 61, 6);
      });
    });

    it('should preserve other properties when merging', () => {
      const items1 = [
        {
          id: '1',
          datasetId: 'dataset1',
          collectionId: 'collection1',
          sourceName: 'source1',
          sourceId: 'sourceId1',
          q: 'Question 1',
          a: 'Answer 1',
          chunkIndex: 5,
          updateTime: new Date('2024-01-01'),
          score: [{ type: SearchScoreTypeEnum.embedding as const, value: 0.9, index: 0 }]
        }
      ];

      const items2 = [
        {
          id: '1',
          datasetId: 'dataset2', // Different dataset
          collectionId: 'collection2',
          sourceName: 'source2',
          sourceId: 'sourceId2',
          q: 'Question 1 modified',
          a: 'Answer 1 modified',
          chunkIndex: 10,
          updateTime: new Date('2024-02-01'),
          score: [{ type: SearchScoreTypeEnum.fullText as const, value: 0.8, index: 0 }]
        }
      ];

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);

      // Should preserve properties from first occurrence
      expect(result[0].datasetId).toBe('dataset1');
      expect(result[0].collectionId).toBe('collection1');
      expect(result[0].sourceName).toBe('source1');
      expect(result[0].q).toBe('Question 1');
      expect(result[0].a).toBe('Answer 1');
      expect(result[0].chunkIndex).toBe(5);
    });

    it('should handle large number of items', () => {
      const items1 = Array.from({ length: 100 }, (_, i) =>
        createSearchItem(`item-${i}`, `Question ${i}`, [
          { type: SearchScoreTypeEnum.embedding, value: 1 - i * 0.01, index: i }
        ])
      );

      const items2 = Array.from({ length: 100 }, (_, i) =>
        createSearchItem(`item-${99 - i}`, `Question ${99 - i}`, [
          { type: SearchScoreTypeEnum.fullText, value: 1 - i * 0.01, index: i }
        ])
      );

      const input = [
        { weight: 1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(100);

      // Verify all items have RRF scores
      result.forEach((item) => {
        const rrfScore = item.score.find((s) => s.type === SearchScoreTypeEnum.rrf);
        expect(rrfScore).toBeDefined();
        expect(rrfScore!.value).toBeGreaterThan(0);
      });

      // Verify sorting
      for (let i = 0; i < result.length - 1; i++) {
        const currentRrf = result[i].score.find((s) => s.type === SearchScoreTypeEnum.rrf)!.value;
        const nextRrf = result[i + 1].score.find((s) => s.type === SearchScoreTypeEnum.rrf)!.value;
        expect(currentRrf).toBeGreaterThanOrEqual(nextRrf);
      }
    });
  });

  describe('Edge weight tests', () => {
    it('should handle zero weight', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ])
      ];

      const items2 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.fullText, value: 0.7, index: 0 }
        ])
      ];

      const input = [
        { weight: 0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);

      const rrfScore = result[0].score.find((s) => s.type === SearchScoreTypeEnum.rrf);
      expect(rrfScore).toBeDefined();
      expect(rrfScore!.value).toBeCloseTo(1.0 / 61, 6); // Only from second list
    });

    it('should handle negative weight', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ])
      ];

      const items2 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.fullText, value: 0.7, index: 0 }
        ])
      ];

      const input = [
        { weight: -1.0, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);

      const rrfScore = result[0].score.find((s) => s.type === SearchScoreTypeEnum.rrf);
      expect(rrfScore).toBeDefined();
      // Should be: -1.0 * (1/61) + 1.0 * (1/61) = 0
      expect(rrfScore!.value).toBeCloseTo(0, 6);
    });

    it('should handle very small weight', () => {
      const items1 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.embedding, value: 0.9, index: 0 }
        ])
      ];

      const items2 = [
        createSearchItem('1', 'Question 1', [
          { type: SearchScoreTypeEnum.fullText, value: 0.7, index: 0 }
        ])
      ];

      const input = [
        { weight: 0.001, list: items1 },
        { weight: 1.0, list: items2 }
      ];

      const result = datasetSearchResultConcat(input);

      expect(result).toHaveLength(1);

      const rrfScore = result[0].score.find((s) => s.type === SearchScoreTypeEnum.rrf);
      expect(rrfScore).toBeDefined();
      expect(rrfScore!.value).toBeCloseTo(0.001 / 61 + 1.0 / 61, 6);
    });
  });
});

describe('normalizeRerankCandidateNum', () => {
  it.each([undefined, null, Number.NaN, Infinity, -Infinity, -1, 0, 9, 101, 55.7])(
    'falls back to the default for invalid value %s',
    (value) => {
      expect(normalizeRerankCandidateNum(value)).toBe(rerankCandidateNumRange.default);
    }
  );

  it.each([10, 11, 55, 100])('preserves a valid integer %s', (value) => {
    expect(normalizeRerankCandidateNum(value)).toBe(value);
  });
});

describe('hasMultipleDatasetEmbeddingModels', () => {
  it('returns false for empty, single, same-model, or error-only extra datasets', () => {
    expect(hasMultipleDatasetEmbeddingModels(undefined)).toBe(false);
    expect(hasMultipleDatasetEmbeddingModels([])).toBe(false);
    expect(hasMultipleDatasetEmbeddingModels([{ vectorModel: { modelId: 'm1' } }])).toBe(false);
    expect(
      hasMultipleDatasetEmbeddingModels([
        { vectorModel: { modelId: 'm1' } },
        { vectorModel: { modelId: 'm1' } }
      ])
    ).toBe(false);
    expect(
      hasMultipleDatasetEmbeddingModels([
        { vectorModel: { modelId: 'm1' } },
        { error: 'deleted', vectorModel: { modelId: 'm2' } }
      ])
    ).toBe(false);
  });

  it('returns true when at least two valid datasets use distinct embedding models (including model name fallback)', () => {
    expect(
      hasMultipleDatasetEmbeddingModels([
        { vectorModel: { modelId: 'm1' } },
        { vectorModel: { modelId: 'm2' } }
      ])
    ).toBe(true);
    expect(
      hasMultipleDatasetEmbeddingModels([
        { vectorModel: { model: 'bge-m3' } },
        { vectorModel: { model: 'text-embedding-3-small' } }
      ])
    ).toBe(true);
    expect(
      hasMultipleDatasetEmbeddingModels([
        { vectorModel: { model: 'bge-m3' } },
        { vectorModel: { model: 'bge-m3' } }
      ])
    ).toBe(false);
  });

  it('treats each external dataset as an independent recall source', () => {
    expect(
      hasMultipleDatasetEmbeddingModels([{ datasetId: 'ext-1', type: 'externalDataset' }])
    ).toBe(false);
    expect(
      hasMultipleDatasetEmbeddingModels([
        { datasetId: 'ext-1', type: 'externalDataset' },
        { datasetId: 'ext-2', type: 'externalDataset' }
      ])
    ).toBe(true);
    expect(
      hasMultipleDatasetEmbeddingModels([
        { datasetId: 'native-1', type: 'dataset', vectorModel: { modelId: 'm1' } },
        { datasetId: 'ext-1', type: 'externalDataset' }
      ])
    ).toBe(true);
  });
});

describe('assertSearchEmbeddingModelLimit', () => {
  it('allows up to MAX_SEARCH_EMBEDDING_MODEL_GROUPS and throws UserConfigError when exceeded', () => {
    expect(MAX_SEARCH_EMBEDDING_MODEL_GROUPS).toBe(10);
    expect(() => assertSearchEmbeddingModelLimit(10)).not.toThrow();
    expect(() => assertSearchEmbeddingModelLimit(11)).toThrowError(
      expect.objectContaining({
        name: 'UserConfigError',
        displayMessage: 'dataset:search_embedding_models_exceed_limit'
      })
    );
  });
});

describe('createMultiEmbeddingRerankError', () => {
  it('constructs distinct configuration and authorization errors for multi-embedding rerank failures', () => {
    expect(createMultiEmbeddingRerankError('unconfigured')).toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_default_rerank_not_configured'
    });
    expect(createMultiEmbeddingRerankError('unauthorized')).toMatchObject({
      name: 'UserError',
      message: ModelErrEnum.unAuthModel,
      displayMessage: 'dataset:search_default_rerank_unauthorized'
    });
    expect(createMultiEmbeddingRerankError('disabled')).toMatchObject({
      name: 'UserConfigError',
      displayMessage: 'dataset:search_multi_embedding_rerank_required'
    });
  });
});

describe('isSingleExternalDatasetOnly', () => {
  it('returns true only when exactly one external dataset is selected', () => {
    expect(isSingleExternalDatasetOnly([])).toBe(false);
    expect(isSingleExternalDatasetOnly(undefined)).toBe(false);
    expect(isSingleExternalDatasetOnly([{ type: 'dataset' }])).toBe(false);
    expect(isSingleExternalDatasetOnly([{ type: 'externalDataset' }])).toBe(true);
    expect(isSingleExternalDatasetOnly([{ type: 'dataset' }, { type: 'externalDataset' }])).toBe(
      false
    );
    expect(
      isSingleExternalDatasetOnly([{ type: 'externalDataset' }, { type: 'externalDataset' }])
    ).toBe(false);
  });
});
