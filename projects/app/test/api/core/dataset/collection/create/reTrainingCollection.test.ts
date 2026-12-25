import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { createNextHttpContext } from '@test/utils/httpFixture';

const {
  mockAuthDatasetCollection,
  mockFormat,
  mockEnsure,
  mockEnqueue,
  mockRunInTransaction,
  mockAddAuditLog,
  mockGetDatasetModelAuthContext,
  modelAuthContext
} = vi.hoisted(() => ({
  mockAuthDatasetCollection: vi.fn(),
  mockFormat: vi.fn(),
  mockEnsure: vi.fn(),
  mockEnqueue: vi.fn(),
  mockRunInTransaction: vi.fn(),
  mockAddAuditLog: vi.fn(),
  mockGetDatasetModelAuthContext: vi.fn(),
  modelAuthContext: { modelHandle: {}, authorizedIds: new Set<string>() }
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetCollection: mockAuthDatasetCollection
}));

vi.mock('@fastgpt/service/core/dataset/model', () => ({
  getDatasetModelAuthContext: mockGetDatasetModelAuthContext
}));

vi.mock('@fastgpt/service/core/dataset/collection/controller', () => ({
  formatCollectionParamsByDataset: mockFormat
}));
vi.mock('@fastgpt/service/core/dataset/training/orchestration', () => ({
  assertDatasetNotRebuilding: vi.fn(),
  ensureDatasetCollectionTraining: mockEnsure
}));
vi.mock('@fastgpt/service/core/dataset/training/runtime', () => ({
  enqueueDatasetTrainingBatch: mockEnqueue
}));

vi.mock('@fastgpt/dal/db/transaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/transaction')>();
  return {
    ...actual,
    runInTransaction: mockRunInTransaction
  };
});

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: mockAddAuditLog,
  getI18nDatasetType: vi.fn((type: string) => type)
}));

import handler from '@/pages/api/core/dataset/collection/create/reTrainingCollection';

const sourceDatasetId = '507f1f77bcf86cd799439011';
const sourceCollectionId = '507f1f77bcf86cd799439012';
const foreignDatasetId = '507f1f77bcf86cd799439014';

const sourceCollection = {
  _id: sourceCollectionId,
  teamId: 'team-b',
  tmbId: 'tmb-b',
  datasetId: sourceDatasetId,
  parentId: null,
  name: 'source collection',
  type: DatasetCollectionTypeEnum.file,
  chunkImagePrefixId: sourceCollectionId,
  tags: ['tag-id'],
  dataset: {
    _id: sourceDatasetId,
    teamId: 'team-b',
    name: 'source dataset',
    type: 'dataset',
    vectorModel: 'text-embedding-3-small',
    agentModel: 'gpt-4o-mini'
  }
};

describe('reTrainingCollection', () => {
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
    mockRunInTransaction.mockImplementation(async (fn: (tx: DbSession) => Promise<unknown>) =>
      fn(activeTx)
    );
    mockAddAuditLog.mockResolvedValue(undefined);
    mockFormat.mockImplementation(({ createCollectionParams }) => ({
      formatCreateCollectionParams: createCollectionParams,
      trainingType: 'chunk',
      agentModelData: { modelId: 'agent' },
      embeddingModelData: { modelId: 'vector' }
    }));
    mockGetDatasetModelAuthContext.mockResolvedValue(modelAuthContext);
    mockAuthDatasetCollection.mockResolvedValue({
      collection: sourceCollection,
      teamId: 'team-b',
      tmbId: 'tmb-b',
      isRoot: false
    });
  });

  afterEach(() => {
    managedTx?.dispose('aborted');
    managedTx = undefined;
  });

  it('uses the original scope and only stages training settings', async () => {
    const { req, res } = createNextHttpContext({
      body: {
        collectionId: sourceCollectionId,
        datasetId: foreignDatasetId,
        teamId: 'other',
        tmbId: 'other',
        chunkImagePrefixId: 'other',
        chunkSize: 800,
        customPdfParse: false
      }
    });
    await expect(handler(req, res)).resolves.toEqual({ collectionId: sourceCollectionId });
    expect(mockFormat).toHaveBeenCalledWith(expect.objectContaining({ modelAuthContext }));
    expect(mockRunInTransaction).toHaveBeenCalledWith(expect.any(Function), {
      repos: expect.arrayContaining([
        DatasetCollectionRepoToken,
        UsageRepoToken,
        UsageItemRepoToken,
        S3TtlRepoToken
      ]),
      timeoutScope: 'commit'
    });
    expect(mockEnsure).toHaveBeenCalledWith(
      expect.objectContaining({
        teamId: 'team-b',
        tmbId: 'tmb-b',
        datasetId: sourceDatasetId,
        collectionId: sourceCollectionId,
        parse: true,
        parsePayload: {
          clearBeforePromote: true,
          retrainSettings: { trainingType: 'chunk', chunkSize: 800, customPdfParse: false }
        }
      }),
      activeTx
    );
    expect(mockEnqueue).toHaveBeenCalledWith({
      teamId: 'team-b',
      collectionIds: [sourceCollectionId]
    });
  });

  it.each([
    DatasetCollectionTypeEnum.folder,
    DatasetCollectionTypeEnum.virtual,
    DatasetCollectionTypeEnum.images,
    DatasetCollectionTypeEnum.audio,
    DatasetCollectionTypeEnum.video
  ])('does not queue a document parse for %s', async (type) => {
    mockAuthDatasetCollection.mockResolvedValueOnce({
      collection: { ...sourceCollection, type },
      teamId: sourceCollection.teamId,
      tmbId: sourceCollection.tmbId
    });
    const { req, res } = createNextHttpContext({ body: { collectionId: sourceCollectionId } });
    await expect(handler(req, res)).rejects.toMatchObject({ statusCode: 400 });
    expect(mockEnsure).not.toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('denies unauthorized embedding before opening the retrain transaction', async () => {
    const error = new Error('embedding model is not authorized');
    mockGetDatasetModelAuthContext.mockRejectedValueOnce(error);
    const { req, res } = createNextHttpContext({
      body: { collectionId: sourceCollectionId }
    });

    await expect(handler(req, res)).rejects.toBe(error);

    expect(mockRunInTransaction).not.toHaveBeenCalled();
    expect(mockEnsure).not.toHaveBeenCalled();
  });

  it('writes RETRAIN_COLLECTION audit log only after transaction commits and skips audit on rollback', async () => {
    let auditCalledInsideOrBeforeCommit = false;
    mockRunInTransaction.mockImplementationOnce(async (fn: (tx: DbSession) => Promise<unknown>) => {
      const txResult = await fn(activeTx);
      // 检查整个事务回调执行完毕时，审计日志仍未被写入
      auditCalledInsideOrBeforeCommit = mockAddAuditLog.mock.calls.length > 0;
      return txResult;
    });

    const successCtx = createNextHttpContext({
      body: { collectionId: sourceCollectionId }
    });
    const successRes = await handler(successCtx.req, successCtx.res);

    expect(successRes).toEqual({ collectionId: sourceCollectionId });
    expect(auditCalledInsideOrBeforeCommit).toBe(false);
    expect(mockAddAuditLog).toHaveBeenCalledTimes(1);
    expect(mockAddAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        resources: [
          expect.objectContaining({
            id: sourceCollectionId
          })
        ]
      })
    );

    mockAddAuditLog.mockClear();
    mockEnqueue.mockClear();
    const rollbackErr = new Error('retrain transaction rolled back during commit');
    let auditCalledBeforeCommitFailure = false;
    mockRunInTransaction.mockImplementationOnce(async (fn: (tx: DbSession) => Promise<unknown>) => {
      await fn(activeTx);
      auditCalledBeforeCommitFailure = mockAddAuditLog.mock.calls.length > 0;
      throw rollbackErr;
    });

    const failCtx = createNextHttpContext({
      body: { collectionId: sourceCollectionId }
    });
    await expect(handler(failCtx.req, failCtx.res)).rejects.toBe(rollbackErr);

    expect(mockEnqueue).not.toHaveBeenCalled();
    expect(auditCalledBeforeCommitFailure).toBe(false);
    expect(mockAddAuditLog).not.toHaveBeenCalled();

    // 异步审计失败仅记日志降级，不得影响重训成功响应
    mockAddAuditLog.mockClear();
    mockAddAuditLog.mockRejectedValueOnce(new Error('audit write failed'));
    const auditFailCtx = createNextHttpContext({
      body: { collectionId: sourceCollectionId }
    });
    await expect(handler(auditFailCtx.req, auditFailCtx.res)).resolves.toEqual({
      collectionId: sourceCollectionId
    });
  });
});
