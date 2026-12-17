vi.mock('@fastgpt/service/core/dataset/entity', () => ({
  findDatasetIndexModelReferences: vi.fn().mockResolvedValue([
    {
      _id: '507f1f77bcf86cd799439011',
      vectorModelId: 'vec-model',
      vectorModel: 'vec-model'
    }
  ])
}));

import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  parseApiInput: vi.fn(),
  authDatasetCollection: vi.fn(),
  getAuthorizedModelIds: vi.fn(),
  checkDatasetIndexLimit: vi.fn(),
  getSystemModelHandle: vi.fn(),
  getTeamModelHandle: vi.fn(),
  getTrainingModeByCollection: vi.fn(),
  getDatasetImageIndexCapability: vi.fn(),
  appendDatasetIndexTraining: vi.fn(),
  appendDatasetQaTraining: vi.fn(),
  enqueueDatasetTrainingBatch: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  createTrainingUsage: vi.fn(),
  mongoSessionRun: vi.fn((fn: any) => fn({}))
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/common/zod/requestParseError', () => ({
  parseApiInput: mocks.parseApiInput
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetCollection: mocks.authDatasetCollection
}));

vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  getAuthorizedModelIds: mocks.getAuthorizedModelIds
}));

vi.mock('@fastgpt/service/support/permission/teamLimit', () => ({
  checkDatasetIndexLimit: mocks.checkDatasetIndexLimit
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: mocks.getSystemModelHandle,
  getTeamModelHandle: mocks.getSystemModelHandle
}));

vi.mock('@fastgpt/service/core/dataset/collection/utils', () => ({
  getTrainingModeByCollection: mocks.getTrainingModeByCollection
}));

vi.mock('@fastgpt/service/core/dataset/utils', () => ({
  getDatasetImageIndexCapability: mocks.getDatasetImageIndexCapability,
  predictDataLimitLength: () => 1
}));

vi.mock('@fastgpt/service/core/dataset/training/orchestration', () => ({
  appendDatasetIndexTraining: mocks.appendDatasetIndexTraining,
  appendDatasetQaTraining: mocks.appendDatasetQaTraining,
  assertDatasetCollectionWritableDuringSync: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('@fastgpt/service/core/dataset/training/runtime', () => ({
  enqueueDatasetTrainingBatch: mocks.enqueueDatasetTrainingBatch
}));

vi.mock('@fastgpt/service/support/wallet/usage/controller', () => ({
  createTrainingUsage: mocks.createTrainingUsage
}));

vi.mock('@fastgpt/service/common/mongo/sessionRun', () => ({
  mongoSessionRun: mocks.mongoSessionRun
}));

import handler from '@/pages/api/core/dataset/data/pushData';

describe('pushData imageId authorization', () => {
  const datasetId = '507f1f77bcf86cd799439011';
  const collectionId = '507f1f77bcf86cd799439012';

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuthorizedModelIds.mockResolvedValue(new Set<string>());
    mocks.authDatasetCollection.mockResolvedValue({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      isRoot: false,
      collection: {
        _id: collectionId,
        datasetId,
        name: 'test-coll',
        dataset: { _id: datasetId }
      }
    });
    mocks.getSystemModelHandle.mockResolvedValue({
      getModelData: vi.fn(
        (_ref: unknown, options?: { type?: string; vision?: boolean; optional?: boolean }) => {
          if (options?.vision) return undefined;
          if (options?.type === 'embedding') return { modelId: 'vec-model' };
          return { modelId: 'agent-model' };
        }
      )
    });
    mocks.getDatasetImageIndexCapability.mockReturnValue({
      supportImageIndex: false
    });
    mocks.getTrainingModeByCollection.mockReturnValue('index');
    mocks.createTrainingUsage.mockResolvedValue({ usageId: 'usage-1' });
    mocks.appendDatasetQaTraining.mockResolvedValue({ insertLen: 1, dataIds: [] });
    mocks.appendDatasetIndexTraining.mockResolvedValue({
      insertLen: 1,
      dataIds: ['507f1f77bcf86cd799439031']
    });
  });

  it('accepts data with valid imageId belonging to collection dataset', async () => {
    mocks.parseApiInput.mockReturnValue({
      body: {
        collectionId,
        data: [{ q: 'q', a: 'a', imageId: `dataset/${datasetId}/valid.png` }]
      }
    });

    const res = await (handler as any)({} as any);
    expect(res).toEqual({ insertLen: 1, dataIds: ['507f1f77bcf86cd799439031'] });
    expect(mocks.appendDatasetIndexTraining).toHaveBeenCalled();
    expect(mocks.enqueueDatasetTrainingBatch).toHaveBeenCalledWith({
      collectionIds: [collectionId],
      teamId: 'team-a'
    });
  });

  it('accepts data without imageId', async () => {
    mocks.parseApiInput.mockReturnValue({
      body: {
        collectionId,
        data: [{ q: 'q', a: 'a' }]
      }
    });

    const res = await (handler as any)({} as any);
    expect(res).toEqual({ insertLen: 1, dataIds: ['507f1f77bcf86cd799439031'] });
    expect(mocks.appendDatasetIndexTraining).toHaveBeenCalled();
  });

  it('rejects data with imageId belonging to another dataset', async () => {
    mocks.parseApiInput.mockReturnValue({
      body: {
        collectionId,
        data: [{ q: 'q', a: 'a', imageId: 'dataset/507f1f77bcf86cd799439099/foreign.png' }]
      }
    });

    await expect((handler as any)({} as any)).rejects.toBe(CommonErrEnum.unAuthFileKey);
    expect(mocks.appendDatasetQaTraining).not.toHaveBeenCalled();
    expect(mocks.appendDatasetIndexTraining).not.toHaveBeenCalled();
    expect(mocks.enqueueDatasetTrainingBatch).not.toHaveBeenCalled();
  });

  it.each([
    ['temp key', 'temp/team-a/file.png'],
    ['chat key', 'chat/team-a/chat-a/file.png'],
    ['external URL', 'https://example.com/file.png'],
    ['empty key', '']
  ])('rejects data with %s as imageId', async (_label, imageId) => {
    mocks.parseApiInput.mockReturnValue({
      body: {
        collectionId,
        data: [{ q: 'q', a: 'a', imageId }]
      }
    });

    await expect((handler as any)({} as any)).rejects.toBe(CommonErrEnum.unAuthFileKey);
    expect(mocks.appendDatasetQaTraining).not.toHaveBeenCalled();
    expect(mocks.appendDatasetIndexTraining).not.toHaveBeenCalled();
    expect(mocks.enqueueDatasetTrainingBatch).not.toHaveBeenCalled();
  });

  it('appends QA work and enqueues the document when collection mode is qa', async () => {
    mocks.getTrainingModeByCollection.mockReturnValue('qa');
    mocks.parseApiInput.mockReturnValue({
      body: {
        collectionId,
        data: [{ q: 'q', a: 'a' }]
      }
    });

    const res = await (handler as any)({} as any);
    expect(res).toEqual({ insertLen: 1, dataIds: [] });
    expect(mocks.appendDatasetQaTraining).toHaveBeenCalled();
    expect(mocks.appendDatasetIndexTraining).not.toHaveBeenCalled();
    expect(mocks.enqueueDatasetTrainingBatch).toHaveBeenCalledWith({
      collectionIds: [collectionId],
      teamId: 'team-a'
    });
  });
});
