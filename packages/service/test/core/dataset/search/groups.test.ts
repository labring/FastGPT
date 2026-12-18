import { describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { EmbeddingModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  aggregateEmbeddingUsages,
  buildNativeRecallGroupSpecs,
  runRecallGroups,
  type RecallGroup
} from '../../../../core/dataset/search/defaultRecall/groups';

const createEmbeddingModel = (id: string, name: string): EmbeddingModelDataType => ({
  modelId: id,
  provider: 'openai',
  model: name,
  name,
  type: ModelTypeEnum.embedding,
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {
    defaultToken: 512,
    maxToken: 8192,
    weight: 0
  }
});

const modelA = createEmbeddingModel('model-a', 'bge-m3');
const modelB = createEmbeddingModel('model-b', 'text-embedding-3');

describe('dataset search recall groups', () => {
  it('groups datasets by embedding modelId while preserving order and deduplicating datasetIds', () => {
    const specs = buildNativeRecallGroupSpecs({
      searchMode: DatasetSearchModeEnum.mixedRecall,
      datasetIds: ['ds-1', 'ds-2', 'ds-3', 'ds-1'],
      model: modelA,
      datasetModels: [
        { datasetId: 'ds-1', model: modelA },
        { datasetId: 'ds-2', model: modelB },
        { datasetId: 'ds-3', model: modelA }
      ]
    });

    expect(specs).toEqual([
      { id: 'native:model-a', model: modelA, datasetIds: ['ds-1', 'ds-3'] },
      { id: 'native:model-b', model: modelB, datasetIds: ['ds-2'] }
    ]);
  });

  it('collapses heterogeneous embedding datasets into one group in fullTextRecall mode', () => {
    const specs = buildNativeRecallGroupSpecs({
      searchMode: DatasetSearchModeEnum.fullTextRecall,
      datasetIds: ['ds-1', 'ds-2'],
      model: modelA,
      datasetModels: [
        { datasetId: 'ds-1', model: modelA },
        { datasetId: 'ds-2', model: modelB }
      ]
    });

    expect(specs).toEqual([{ id: 'native:fullText', model: modelA, datasetIds: ['ds-1', 'ds-2'] }]);
  });

  it('enforces bounded concurrency across recall groups', async () => {
    let active = 0;
    let maxActive = 0;

    const groups: RecallGroup[] = Array.from({ length: 6 }, (_, index) => ({
      id: `g-${index}`,
      isNative: true,
      datasetIds: [`ds-${index}`],
      execute: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return {
          textResults: [],
          imageCaptionResults: [],
          imageVectorResults: [],
          embeddingUsage: { model: modelA, inputTokens: index + 1 }
        };
      }
    }));

    const outputs = await runRecallGroups({ groups, concurrency: 2 });

    expect(maxActive).toBeLessThanOrEqual(2);
    expect(outputs).toHaveLength(6);
    expect(aggregateEmbeddingUsages(outputs)).toEqual({
      embeddingUsages: [{ model: modelA, inputTokens: 21 }],
      embeddingTokens: 21
    });
  });

  it('fails fast and aborts sibling groups when any group throws', async () => {
    const siblingAborted = vi.fn();
    let releaseSibling!: () => void;

    const groups: RecallGroup[] = [
      {
        id: 'slow-sibling',
        isNative: true,
        datasetIds: ['ds-1'],
        execute: ({ stopSignal }) =>
          new Promise((resolve) => {
            stopSignal?.addEventListener('abort', () => {
              siblingAborted();
              resolve({
                textResults: [],
                imageCaptionResults: [],
                imageVectorResults: []
              });
            });
            releaseSibling = () =>
              resolve({
                textResults: [],
                imageCaptionResults: [],
                imageVectorResults: []
              });
          })
      },
      {
        id: 'failing-group',
        isNative: true,
        datasetIds: ['ds-2'],
        execute: async () => {
          throw new Error('embedding provider down');
        }
      }
    ];

    await expect(runRecallGroups({ groups })).rejects.toThrow('embedding provider down');
    expect(siblingAborted).toHaveBeenCalledTimes(1);
    releaseSibling?.();
  });

  it('cancels in-flight groups on external stopSignal and preserves completed group usages', async () => {
    const controller = new AbortController();
    const groups: RecallGroup[] = [
      {
        id: 'fast-group',
        isNative: true,
        datasetIds: ['ds-1'],
        execute: async () => ({
          textResults: [],
          imageCaptionResults: [],
          imageVectorResults: [],
          embeddingUsage: { model: modelA, inputTokens: 12 }
        })
      },
      {
        id: 'aborted-group',
        isNative: true,
        datasetIds: ['ds-2'],
        execute: ({ stopSignal }) =>
          new Promise((resolve) => {
            controller.abort('user cancelled');
            if (stopSignal?.aborted) {
              resolve({
                textResults: [],
                imageCaptionResults: [],
                imageVectorResults: []
              });
              return;
            }
            stopSignal?.addEventListener('abort', () =>
              resolve({
                textResults: [],
                imageCaptionResults: [],
                imageVectorResults: []
              })
            );
          })
      }
    ];

    const outputs = await runRecallGroups({ groups, stopSignal: controller.signal });
    expect(aggregateEmbeddingUsages(outputs)).toEqual({
      embeddingUsages: [{ model: modelA, inputTokens: 12 }],
      embeddingTokens: 12
    });
  });

  it('normalizes uppercase hex datasetIds when matching datasetModels and deduplicating', () => {
    const upperA = '507F1F77BCF86CD799439011';
    const lowerA = '507f1f77bcf86cd799439011';
    const upperB = '507F1F77BCF86CD799439012';
    const lowerB = '507f1f77bcf86cd799439012';

    const specs = buildNativeRecallGroupSpecs({
      searchMode: DatasetSearchModeEnum.embedding,
      datasetIds: [upperA, lowerA, upperB],
      model: modelA,
      datasetModels: [
        { datasetId: lowerA, model: modelA },
        { datasetId: lowerB, model: modelB }
      ]
    });

    expect(specs).toEqual([
      { id: 'native:model-a', model: modelA, datasetIds: [lowerA] },
      { id: 'native:model-b', model: modelB, datasetIds: [lowerB] }
    ]);
  });

  it('enforces the 10-model limit for vector modes while allowing fullTextRecall to collapse', () => {
    const models = Array.from({ length: 11 }, (_, idx) =>
      createEmbeddingModel(`model-${idx}`, `embed-${idx}`)
    );
    const datasetIds = models.map((_, idx) => `ds-${idx}`);
    const datasetModels = models.map((model, idx) => ({ datasetId: `ds-${idx}`, model }));

    expect(
      buildNativeRecallGroupSpecs({
        searchMode: DatasetSearchModeEnum.embedding,
        datasetIds: datasetIds.slice(0, 10),
        model: models[0],
        datasetModels: datasetModels.slice(0, 10)
      })
    ).toHaveLength(10);

    expect(() =>
      buildNativeRecallGroupSpecs({
        searchMode: DatasetSearchModeEnum.embedding,
        datasetIds,
        model: models[0],
        datasetModels
      })
    ).toThrowError(
      expect.objectContaining({
        name: 'UserConfigError',
        displayMessage: 'dataset:search_embedding_models_exceed_limit'
      })
    );

    expect(
      buildNativeRecallGroupSpecs({
        searchMode: DatasetSearchModeEnum.fullTextRecall,
        datasetIds,
        model: models[0],
        datasetModels
      })
    ).toHaveLength(1);
  });

  it('respects stopSignal.aborted on single-group fast path consistently with multi-group execution', async () => {
    const preAborted = new AbortController();
    preAborted.abort('already aborted');
    const skippedExecute = vi.fn();
    expect(
      await runRecallGroups({
        groups: [{ id: 'g1', isNative: true, datasetIds: ['ds-1'], execute: skippedExecute }],
        stopSignal: preAborted.signal
      })
    ).toEqual([]);
    expect(skippedExecute).not.toHaveBeenCalled();

    const midAbort = new AbortController();
    const throwingAfterAbort = vi.fn(async () => {
      midAbort.abort('cancelled');
      throw new Error('aborted request');
    });
    expect(
      await runRecallGroups({
        groups: [{ id: 'g1', isNative: true, datasetIds: ['ds-1'], execute: throwingAfterAbort }],
        stopSignal: midAbort.signal
      })
    ).toEqual([]);

    const realError = new Error('upstream failure');
    await expect(
      runRecallGroups({
        groups: [
          {
            id: 'g1',
            isNative: true,
            datasetIds: ['ds-1'],
            execute: async () => {
              throw realError;
            }
          }
        ]
      })
    ).rejects.toBe(realError);
  });

  it('aborts shared abortController and invokes onError immediately before hanging sibling settles', async () => {
    const sharedController = new AbortController();
    const onError = vi.fn();
    const firstError = new Error('first group error');
    let releaseSibling!: () => void;

    const runPromise = runRecallGroups({
      abortController: sharedController,
      onError,
      groups: [
        {
          id: 'failing',
          isNative: true,
          datasetIds: ['ds-1'],
          execute: async () => {
            throw firstError;
          }
        },
        {
          id: 'hanging',
          isNative: true,
          datasetIds: ['ds-2'],
          execute: () =>
            new Promise((resolve) => {
              releaseSibling = () =>
                resolve({
                  textResults: [],
                  imageCaptionResults: [],
                  imageVectorResults: []
                });
            })
        }
      ]
    });

    await vi.waitFor(() => {
      expect(sharedController.signal.aborted).toBe(true);
      expect(onError).toHaveBeenCalledExactlyOnceWith(firstError);
    });

    releaseSibling();
    await expect(runPromise).rejects.toBe(firstError);
  });
});
