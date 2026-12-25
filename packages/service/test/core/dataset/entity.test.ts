import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { DatasetModelIssue } from '@fastgpt/global/core/ai/model/issue';
import { Types } from '@fastgpt/service/common/mongo';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const { datasetRepoOverrides } = vi.hoisted(
  (): {
    datasetRepoOverrides: Partial<Pick<DatasetRepository, 'updateLanguageModelReferences'>>;
  } => ({ datasetRepoOverrides: {} })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetRepository',
    overrides: datasetRepoOverrides
  });
});

import {
  getDatasetReferenceId,
  getDatasetStoredModelId,
  updateDatasetLanguageModelReferences,
  type DatasetModelReferenceRow
} from '@fastgpt/service/core/dataset/entity';

const hexId = '68ee0bd23d17260b7829b137';
const upperHexId = hexId.toUpperCase();

const createObjectIdLikeWithoutToString = (id: string) => {
  const value = { toHexString: () => id };
  Object.defineProperty(value, 'toString', { value: null });
  return value;
};

describe('dataset/entity model ID helpers', () => {
  it('reads string, BSON ObjectId, and minimal ObjectId-like inputs via toHexString consistently', () => {
    const bsonId = new Types.ObjectId(hexId);
    const plainObjectIdLike = { toHexString: () => hexId };
    const noToStringObjectIdLike = createObjectIdLikeWithoutToString(hexId);
    const uppercaseObjectIdLike = createObjectIdLikeWithoutToString(upperHexId);

    expect(getDatasetStoredModelId(hexId)).toBe(hexId);
    expect(getDatasetStoredModelId('')).toBe('');
    expect(getDatasetStoredModelId(null)).toBeUndefined();
    expect(getDatasetStoredModelId(undefined)).toBeUndefined();
    expect(getDatasetStoredModelId(bsonId)).toBe(hexId);
    expect(getDatasetStoredModelId(plainObjectIdLike)).toBe(hexId);
    expect(getDatasetStoredModelId(noToStringObjectIdLike)).toBe(hexId);
    expect(Reflect.apply(getDatasetStoredModelId, undefined, [{}])).toBeUndefined();

    expect(getDatasetReferenceId(bsonId)).toBe(hexId);
    expect(getDatasetReferenceId(plainObjectIdLike)).toBe(hexId);
    expect(getDatasetReferenceId(noToStringObjectIdLike)).toBe(hexId);
    expect(getDatasetReferenceId(uppercaseObjectIdLike)).toBe(hexId);
    expect(getDatasetReferenceId(null)).toBeUndefined();
    expect(getDatasetReferenceId(undefined)).toBeUndefined();
  });
});

describe('updateDatasetLanguageModelReferences', () => {
  const updateMock = vi.fn<DatasetRepository['updateLanguageModelReferences']>();

  beforeEach(() => {
    vi.clearAllMocks();
    updateMock.mockResolvedValue(true);
    datasetRepoOverrides.updateLanguageModelReferences = updateMock;
  });

  afterEach(() => {
    resetDalRepoOverrides(datasetRepoOverrides);
  });

  it('prefers explicit CAS states and writes issues computed from the next model slots', async () => {
    const managedTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    const row: DatasetModelReferenceRow = {
      _id: hexId,
      agentModelId: 'stale-agent',
      vlmModelId: 'stale-vlm',
      vectorModelId: hexId,
      audioModelId: hexId,
      vectorModelIdCas: { kind: 'entityId', value: hexId },
      agentModelIdCas: { kind: 'entityId', value: hexId },
      vlmModelIdCas: { kind: 'null' },
      audioModelIdCas: { kind: 'entityId', value: hexId },
      videoModelIdCas: { kind: 'missing' }
    };
    const issues: DatasetModelIssue[] = [{ modelId: hexId, slot: 'embedding', status: 'disabled' }];
    const computeModelIssues = vi.fn(() => issues);

    try {
      await expect(
        updateDatasetLanguageModelReferences({
          teamId: 'team-1',
          expected: row,
          next: { agentModelId: 'next-agent', vlmModelId: 'next-vlm' },
          computeModelIssues,
          tx: managedTx.session
        })
      ).resolves.toBe(true);

      expect(computeModelIssues).toHaveBeenCalledExactlyOnceWith({
        agentModelId: 'next-agent',
        vlmModelId: 'next-vlm',
        audioModelId: hexId,
        videoModelId: undefined,
        vectorModelId: hexId
      });
      expect(updateMock).toHaveBeenCalledExactlyOnceWith({
        teamId: 'team-1',
        datasetId: hexId,
        expected: {
          agentModelId: { kind: 'entityId', value: hexId },
          vlmModelId: { kind: 'null' },
          audioModelId: { kind: 'entityId', value: hexId },
          videoModelId: { kind: 'missing' },
          vectorModelId: { kind: 'entityId', value: hexId }
        },
        next: { agentModelId: 'next-agent', vlmModelId: 'next-vlm' },
        modelIssues: issues,
        tx: managedTx.session
      });
    } finally {
      managedTx.dispose('committed');
    }
  });

  it('derives CAS states identically via toHexString for ObjectId-like fallbacks when CAS fields are absent', async () => {
    const noToStringObjectIdLike = createObjectIdLikeWithoutToString(hexId);
    const bsonId = new Types.ObjectId('68ee0bd23d17260b7829b138');
    const computeModelIssues = () => [];

    await Reflect.apply(updateDatasetLanguageModelReferences, undefined, [
      {
        teamId: 'team-1',
        expected: {
          _id: hexId,
          agentModelId: noToStringObjectIdLike,
          vlmModelId: null
        },
        next: { agentModelId: 'next-agent' },
        computeModelIssues
      }
    ]);
    await Reflect.apply(updateDatasetLanguageModelReferences, undefined, [
      {
        teamId: 'team-1',
        expected: {
          _id: hexId,
          agentModelId: 'legacy-string-id',
          vlmModelId: bsonId,
          audioModelId: 'legacy-audio-id',
          videoModelId: bsonId
        },
        next: { vlmModelId: 'next-vlm' },
        computeModelIssues
      }
    ]);
    await Reflect.apply(updateDatasetLanguageModelReferences, undefined, [
      {
        teamId: 'team-1',
        expected: {
          _id: hexId
        },
        next: {},
        computeModelIssues
      }
    ]);

    expect(updateMock).toHaveBeenCalledTimes(3);
    expect(updateMock.mock.calls[0]?.[0].expected).toEqual({
      agentModelId: { kind: 'entityId', value: getDatasetStoredModelId(noToStringObjectIdLike) },
      vlmModelId: { kind: 'null' },
      audioModelId: { kind: 'missing' },
      videoModelId: { kind: 'missing' },
      vectorModelId: { kind: 'missing' }
    });
    expect(updateMock.mock.calls[1]?.[0].expected).toEqual({
      agentModelId: { kind: 'string', value: 'legacy-string-id' },
      vlmModelId: { kind: 'entityId', value: getDatasetStoredModelId(bsonId) },
      audioModelId: { kind: 'string', value: 'legacy-audio-id' },
      videoModelId: { kind: 'entityId', value: getDatasetStoredModelId(bsonId) },
      vectorModelId: { kind: 'missing' }
    });
    expect(updateMock.mock.calls[2]?.[0].expected).toEqual({
      agentModelId: { kind: 'missing' },
      vlmModelId: { kind: 'missing' },
      audioModelId: { kind: 'missing' },
      videoModelId: { kind: 'missing' },
      vectorModelId: { kind: 'missing' }
    });
  });
});
