vi.mock('@fastgpt/service/core/dataset/entity', () => ({
  findDatasetIndexModelReferences: vi.fn().mockResolvedValue([
    {
      _id: '68ad85a7463006c963799a07',
      vectorModelId: '68ad85a7463006c963799a09',
      vectorModel: 'embedding-model'
    }
  ])
}));

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';

const mocks = vi.hoisted(() => ({
  parseApiInput: vi.fn(),
  authDatasetCollection: vi.fn(),
  getAuthorizedModelIds: vi.fn(),
  checkDatasetIndexLimit: vi.fn(),
  getCollectionWithDataset: vi.fn(),
  getEmbeddingModelData: vi.fn(),
  hasSameValue: vi.fn(),
  createDatasetData: vi.fn(),
  runInTransaction: vi.fn(),
  pushGenerateVectorUsage: vi.fn(),
  addAuditLog: vi.fn(),
  getI18nDatasetType: vi.fn()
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

vi.mock('@fastgpt/service/core/dataset/controller', () => ({
  getCollectionWithDataset: mocks.getCollectionWithDataset
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: async () => ({ getModelData: mocks.getEmbeddingModelData }),
  getTeamModelHandle: async () => ({ getModelData: mocks.getEmbeddingModelData })
}));

vi.mock('@/service/core/dataset/data/utils', () => ({
  hasSameValue: mocks.hasSameValue
}));

vi.mock('@/service/core/dataset/data/data', () => ({
  createDatasetData: mocks.createDatasetData
}));

vi.mock('@fastgpt/dal/db/transaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/transaction')>();
  return {
    ...actual,
    runInTransaction: mocks.runInTransaction
  };
});

vi.mock('@/service/support/wallet/usage/push', () => ({
  pushGenerateVectorUsage: mocks.pushGenerateVectorUsage
}));

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: mocks.addAuditLog,
  getI18nDatasetType: mocks.getI18nDatasetType
}));

import handler from '@/pages/api/core/dataset/data/insertData';

const collectionId = '68ad85a7463006c963799a06';
const datasetId = '68ad85a7463006c963799a07';
const insertId = '68ad85a7463006c963799a08';
const embeddingModelData = {
  modelId: '68ad85a7463006c963799a09',
  model: 'embedding-model'
};

describe('POST /api/core/dataset/data/insertData', () => {
  let managedTx: ReturnType<typeof createManagedDbSession> | undefined;
  let activeTx: DbSession;

  beforeEach(() => {
    vi.clearAllMocks();
    managedTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    activeTx = managedTx.session;
    mocks.parseApiInput.mockReturnValue({
      body: {
        collectionId,
        q: ' question ',
        a: ' answer ',
        indexes: [{ type: 'custom', text: ' custom index ' }],
        metadata: { source: 'manual' }
      }
    });
    mocks.authDatasetCollection.mockResolvedValue({
      teamId: 'team-id',
      tmbId: 'tmb-id',
      isRoot: false,
      collection: {
        _id: collectionId,
        datasetId,
        type: DatasetCollectionTypeEnum.virtual,
        name: 'Collection',
        dataset: { name: 'Dataset', type: 'dataset' }
      }
    });
    mocks.getAuthorizedModelIds.mockResolvedValue(new Set([embeddingModelData.modelId]));
    mocks.getCollectionWithDataset.mockResolvedValue({
      dataset: { _id: datasetId, vectorModel: 'embedding-model' },
      indexPrefixTitle: true,
      imageIndex: true,
      indexSize: 512,
      name: 'Collection'
    });
    mocks.getEmbeddingModelData.mockReturnValue(embeddingModelData);
    mocks.runInTransaction.mockImplementation((fn: (tx: DbSession) => Promise<unknown>) =>
      fn(activeTx)
    );
    mocks.createDatasetData.mockResolvedValue({ insertId, tokens: 10 });
    mocks.getI18nDatasetType.mockReturnValue('Dataset');
  });

  afterEach(() => {
    managedTx?.dispose('aborted');
    managedTx = undefined;
  });

  const invokeHandler = async (): Promise<unknown> => Reflect.apply(handler, undefined, [{}]);

  it('creates the data in a Mongo transaction and forwards the same session', async () => {
    const result = await invokeHandler();

    expect(result).toEqual({ dataIds: [insertId] });
    expect(mocks.addAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        resources: [
          {
            type: 'collection',
            id: collectionId,
            name: 'Collection',
            datasetId,
            collectionType: DatasetCollectionTypeEnum.virtual
          }
        ]
      })
    );
    expect(mocks.runInTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.createDatasetData).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 'team-id',
        tmbId: 'tmb-id',
        datasetId,
        collectionId,
        q: 'question',
        a: 'answer',
        indexPrefix: '# Collection',
        embeddingModel: embeddingModelData,
        imageIndex: true,
        metadata: { source: 'manual' },
        tx: activeTx
      })
    );
    expect(mocks.pushGenerateVectorUsage).toHaveBeenCalledWith({
      teamId: 'team-id',
      tmbId: 'tmb-id',
      inputTokens: 10,
      model: embeddingModelData
    });
  });

  it('rejects data insertion when the actor cannot use the dataset embedding model', async () => {
    const error = new Error(ModelErrEnum.unAuthModel);
    mocks.getAuthorizedModelIds.mockResolvedValue(new Set<string>());
    mocks.getEmbeddingModelData.mockImplementation((_reference, options) => {
      if (options?.authorizedIds && !options.authorizedIds.has(embeddingModelData.modelId)) {
        throw error;
      }
      return embeddingModelData;
    });

    await expect(invokeHandler()).rejects.toBe(error);

    expect(mocks.getAuthorizedModelIds).toHaveBeenCalledWith({
      actor: { teamId: 'team-id', tmbId: 'tmb-id', isRoot: false },
      handle: expect.anything()
    });
    expect(mocks.createDatasetData).not.toHaveBeenCalled();
  });

  it('does not record usage when the transactional create fails', async () => {
    const error = new Error('create failed');
    mocks.createDatasetData.mockRejectedValue(error);

    await expect(invokeHandler()).rejects.toBe(error);

    expect(mocks.runInTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.pushGenerateVectorUsage).not.toHaveBeenCalled();
    expect(mocks.addAuditLog).not.toHaveBeenCalled();
  });
});
