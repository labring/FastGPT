import { getModelTestDefaults, setModelTestSnapshot } from '@test/modelCache';
import { describe, expect, it, vi } from 'vitest';
import handler from '@/pages/api/core/dataset/createWithFiles';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { LeaseCache, RedisLeaseLostError } from '@fastgpt/dal/redis/caches';
import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import * as trainingRuntime from '@fastgpt/service/core/dataset/training/runtime';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import type {
  CreateDatasetWithFilesBody,
  CreateDatasetWithFilesResponse
} from '@fastgpt/global/openapi/core/dataset/api';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { S3PrivateBucket } from '@fastgpt/service/common/s3/buckets/private';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { getFakeUsers, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';

/** 授予团队成员创建知识库的团队权限。 */
const grantDatasetCreatePermission = (user: parseHeaderCertRet) =>
  MongoResourcePermission.create({
    resourceType: 'team',
    teamId: user.teamId,
    resourceId: null,
    tmbId: user.tmbId,
    permission: TeamDatasetCreatePermissionVal
  });

/** mock 存储对象的直接写入方法（绕过 uploadObject）。 */
type PutMockObject = (key: string, obj: { body: Buffer } & Record<string, unknown>) => void;

const isMockStorageClient = (value: unknown): value is { __putObject: PutMockObject } =>
  typeof value === 'object' &&
  value !== null &&
  '__putObject' in value &&
  typeof Reflect.get(value, '__putObject') === 'function';

describe('create dataset with files VLM selection', () => {
  it.each([undefined, null, ''])(
    'preserves explicit opt-out instead of restoring the default (%s)',
    async (vlmModelId) => {
      const users = await getFakeUsers(1);
      const owner = users.members[0];
      await grantDatasetCreatePermission(owner);
      const previous = getModelTestDefaults();
      setModelTestSnapshot({
        defaultModels: {
          ...previous,
          datasetImageLLM: { ...previous.llm!, config: { ...previous.llm!.config, vision: true } }
        }
      });
      try {
        const result = await Call<
          CreateDatasetWithFilesBody,
          Record<string, never>,
          CreateDatasetWithFilesResponse
        >(handler, {
          auth: owner,
          body: { datasetParams: { name: 'create-files', avatar: '', vlmModelId }, files: [] }
        });
        expect(result.code).toBe(200);
        const dataset = await MongoDataset.findById(result.data.datasetId).lean();
        expect(dataset?.vlmModelId).toBe(
          vlmModelId === undefined ? previous.llm!.modelId : undefined
        );
      } finally {
        setModelTestSnapshot({ defaultModels: previous });
      }
    }
  );
});

describe('create dataset with files temp key ownership', () => {
  // 漏洞回归：temp key 由客户端传入，团队隔离不能只靠 temp/ 前缀。
  it.each([
    ['a foreign team temp key', 'temp/team-foreign/secret.pdf'],
    ['a dataset key', 'dataset/507f1f77bcf86cd799439011/secret.pdf'],
    ['a chat key', 'chat/app-1/user-1/chat-1/secret.pdf'],
    ['a bare temp prefix', 'temp/'],
    ['a team id that only shares a prefix with the caller team', 'temp/team-a-extra/secret.pdf']
  ])('rejects %s before creating the dataset', async (_, fileId) => {
    const users = await getFakeUsers(1);
    const owner = users.members[0];
    await grantDatasetCreatePermission(owner);

    const result = await Call<
      CreateDatasetWithFilesBody,
      Record<string, never>,
      CreateDatasetWithFilesResponse
    >(handler, {
      auth: owner,
      body: {
        datasetParams: { name: 'reject-foreign-temp', avatar: '' },
        files: [{ fileId, name: 'secret.pdf' }]
      }
    });

    expect(result.code).toBe(500);
    expect(result.error).toBe(CommonErrEnum.unAuthFileKey);
    await expect(MongoDataset.countDocuments({ teamId: owner.teamId })).resolves.toBe(0);
  });

  it('moves a temp key owned by the caller team into the new dataset', async () => {
    const users = await getFakeUsers(1);
    const owner = users.members[0];
    await grantDatasetCreatePermission(owner);

    const fileId = `temp/${owner.teamId}/allowed.pdf`;
    const storage: unknown = Reflect.get(new S3PrivateBucket(), 'client');
    if (!isMockStorageClient(storage)) {
      throw new Error('Expected mock S3 client with __putObject');
    }
    storage.__putObject(fileId, {
      body: Buffer.from('hello'),
      metadata: { originFilename: encodeURIComponent('allowed.pdf') },
      contentType: 'application/pdf'
    });

    const result = await Call<
      CreateDatasetWithFilesBody,
      Record<string, never>,
      CreateDatasetWithFilesResponse
    >(handler, {
      auth: owner,
      body: {
        datasetParams: { name: 'accept-own-temp', avatar: '' },
        files: [{ fileId, name: 'allowed.pdf' }]
      }
    });

    expect(result.code).toBe(200);
    const dataset = await MongoDataset.findById(result.data.datasetId).lean();
    expect(dataset).toBeTruthy();
  });
});

it('rejects a non-folder parent before creating a dataset with files', async () => {
  const { owner } = await getFakeUsers(1);
  const parent = await MongoDataset.create({
    name: 'leaf-parent',
    type: DatasetTypeEnum.dataset,
    teamId: owner.teamId,
    tmbId: owner.tmbId
  });
  const res = await Call(handler, {
    auth: owner,
    body: {
      datasetParams: { name: 'invalid', avatar: '', parentId: String(parent._id) },
      files: []
    }
  });
  expect(res.error).toBe(CommonErrEnum.invalidParams);
  expect(await MongoDataset.countDocuments({ parentId: parent._id })).toBe(0);
});

describe('create dataset with files rollback and post-commit lease loss', () => {
  it('copies temporary targets outside quota lock, keeps source temp file readable on rollback, and deletes source only after commit', async () => {
    const owner = await getUser('create-with-files-rollback');
    const defaultSessionRun = vi.mocked(mongoSessionRun).getMockImplementation();
    const { mongoSessionRun: actualMongoSessionRun } = await vi.importActual<
      typeof import('@fastgpt/service/common/mongo/sessionRun')
    >('@fastgpt/service/common/mongo/sessionRun');
    vi.mocked(mongoSessionRun).mockImplementation(actualMongoSessionRun);

    const sourceKey = `temp/${owner.teamId}/retryable-doc.txt`;
    const bucket = new S3PrivateBucket();
    const storage: unknown = Reflect.get(bucket, 'client');
    if (!isMockStorageClient(storage)) {
      throw new Error('Expected mock S3 client with __putObject');
    }
    storage.__putObject(sourceKey, {
      body: Buffer.from('hello-content'),
      metadata: { originFilename: encodeURIComponent('retryable-doc.txt') },
      contentType: 'text/plain'
    });

    const callOrder: string[] = [];
    const deletedBatches: string[][] = [];
    const originalCopy = S3PrivateBucket.prototype.copy;
    const copySpy = vi.spyOn(S3PrivateBucket.prototype, 'copy').mockImplementation(function (
      this: S3PrivateBucket,
      params
    ) {
      callOrder.push(`s3:copy:${params.options?.temporary ? 'temp' : 'perm'}`);
      return originalCopy.call(this, params);
    });
    const moveSpy = vi.spyOn(S3PrivateBucket.prototype, 'move');
    const deleteJobSpy = vi
      .spyOn(S3PrivateBucket.prototype, 'addDeleteJob')
      .mockImplementation(async (params) => {
        const keys = params.keys ?? (params.key ? [params.key] : []);
        deletedBatches.push(keys);
      });

    const originalWithConcurrency = LeaseCache.prototype.withConcurrency;
    const leaseSpy = vi
      .spyOn(LeaseCache.prototype, 'withConcurrency')
      .mockImplementationOnce(async ({ fn, key, label }) => {
        callOrder.push('lock:acquire');
        let assertCount = 0;
        return await fn({
          signal: new AbortController().signal,
          assertValid: () => {
            assertCount += 1;
            // 第三次断言位于 mongoSessionRun 提交前，模拟事务内失租触发回滚
            if (assertCount >= 3) {
              throw new RedisLeaseLostError({ key, label });
            }
          }
        });
      })
      .mockImplementation(function (this: LeaseCache, options) {
        callOrder.push('lock:acquire');
        return originalWithConcurrency.call(this, options);
      });

    try {
      const firstAttempt = await Call<
        CreateDatasetWithFilesBody,
        Record<string, never>,
        CreateDatasetWithFilesResponse
      >(handler, {
        auth: owner,
        body: {
          datasetParams: { name: 'rollback-dataset', avatar: '' },
          files: [{ fileId: sourceKey, name: 'retryable-doc.txt' }]
        }
      });

      expect(firstAttempt.code).not.toBe(200);
      expect(await MongoDataset.countDocuments({ teamId: owner.teamId })).toBe(0);
      expect(await MongoDatasetCollection.countDocuments({ teamId: owner.teamId })).toBe(0);
      expect(moveSpy).not.toHaveBeenCalled();
      expect(callOrder).toEqual(['s3:copy:temp', 'lock:acquire']);
      // 回滚后源临时文件仍可读；目标副本依赖 temporary:true 的 TTL 回收，不在异常分支主动按 key 删除
      expect(await bucket.client.checkObjectExists({ key: sourceKey })).toMatchObject({
        exists: true
      });
      expect(deletedBatches).toHaveLength(0);

      // 使用原 fileId 重试必须成功，且确认提交后再安排清理源临时文件
      const retryAttempt = await Call<
        CreateDatasetWithFilesBody,
        Record<string, never>,
        CreateDatasetWithFilesResponse
      >(handler, {
        auth: owner,
        body: {
          datasetParams: { name: 'rollback-dataset', avatar: '' },
          files: [{ fileId: sourceKey, name: 'retryable-doc.txt' }]
        }
      });

      expect(retryAttempt.code).toBe(200);
      expect(await MongoDataset.countDocuments({ teamId: owner.teamId })).toBe(1);
      expect(await MongoDatasetCollection.countDocuments({ teamId: owner.teamId })).toBe(1);
      expect(deletedBatches).toHaveLength(1);
      expect(deletedBatches[0]).toEqual([sourceKey]);
    } finally {
      if (defaultSessionRun) {
        vi.mocked(mongoSessionRun).mockImplementation(defaultSessionRun);
      }
      copySpy.mockRestore();
      moveSpy.mockRestore();
      deleteJobSpy.mockRestore();
      leaseSpy.mockRestore();
    }
  });

  it('does not enqueue target or source S3 deletion when transaction commit outcome is unknown', async () => {
    const owner = await getUser('create-with-files-unknown-outcome');
    const sourceKey = `temp/${owner.teamId}/unknown-outcome.txt`;
    const bucket = new S3PrivateBucket();
    const storage: unknown = Reflect.get(bucket, 'client');
    if (!isMockStorageClient(storage)) {
      throw new Error('Expected mock S3 client with __putObject');
    }
    storage.__putObject(sourceKey, {
      body: Buffer.from('unknown-outcome-content'),
      metadata: { originFilename: encodeURIComponent('unknown-outcome.txt') },
      contentType: 'text/plain'
    });

    const defaultSessionRun = vi.mocked(mongoSessionRun).getMockImplementation();
    const deleteJobSpy = vi
      .spyOn(S3PrivateBucket.prototype, 'addDeleteJob')
      .mockResolvedValue(undefined);
    const unknownOutcomeSpy = vi.fn(async () => {
      throw new DbTransactionOutcomeUnknownError(new Error('network error during commit'));
    });
    vi.mocked(mongoSessionRun).mockImplementationOnce(unknownOutcomeSpy);

    try {
      const res = await Call<
        CreateDatasetWithFilesBody,
        Record<string, never>,
        CreateDatasetWithFilesResponse
      >(handler, {
        auth: owner,
        body: {
          datasetParams: { name: 'unknown-outcome-ds', avatar: '' },
          files: [{ fileId: sourceKey, name: 'unknown-outcome.txt' }]
        }
      });

      expect(res.code).not.toBe(200);
      expect(unknownOutcomeSpy).toHaveBeenCalledTimes(1);
      expect(deleteJobSpy).not.toHaveBeenCalled();
      expect(await bucket.client.checkObjectExists({ key: sourceKey })).toMatchObject({
        exists: true
      });
    } finally {
      if (defaultSessionRun) {
        vi.mocked(mongoSessionRun).mockImplementation(defaultSessionRun);
      }
      deleteJobSpy.mockRestore();
    }
  });

  it('preserves committed createWithFiles result and enqueues training when lease is lost after commit', async () => {
    const owner = await getUser('create-with-files-post-commit');

    const sourceKey = `temp/${owner.teamId}/post-commit.txt`;
    const storage: unknown = Reflect.get(new S3PrivateBucket(), 'client');
    if (!isMockStorageClient(storage)) {
      throw new Error('Expected mock S3 client with __putObject');
    }
    storage.__putObject(sourceKey, {
      body: Buffer.from('post-commit-content'),
      metadata: { originFilename: encodeURIComponent('post-commit.txt') },
      contentType: 'text/plain'
    });

    const deleteJobSpy = vi
      .spyOn(S3PrivateBucket.prototype, 'addDeleteJob')
      .mockResolvedValue(undefined);
    const enqueueSpy = vi
      .spyOn(trainingRuntime, 'enqueueDatasetTrainingBatch')
      .mockResolvedValue(undefined as any);
    const leaseSpy = vi
      .spyOn(LeaseCache.prototype, 'withConcurrency')
      .mockImplementationOnce(async ({ fn, key, label }) => {
        await fn({
          signal: new AbortController().signal,
          assertValid: () => {}
        });
        // 模拟 Mongo 已确认提交后，LeaseCache.runWithLease 返回前的末次断言抛失租错误
        throw new RedisLeaseLostError({ key, label });
      });

    try {
      const res = await Call<
        CreateDatasetWithFilesBody,
        Record<string, never>,
        CreateDatasetWithFilesResponse
      >(handler, {
        auth: owner,
        body: {
          datasetParams: { name: 'post-commit-ds', avatar: '' },
          files: [{ fileId: sourceKey, name: 'post-commit.txt' }]
        }
      });

      expect(res.code).toBe(200);
      expect(res.data?.datasetId).toBeTruthy();
      expect(await MongoDataset.findById(res.data?.datasetId).lean()).toBeTruthy();
      const collections = await MongoDatasetCollection.find({
        datasetId: res.data?.datasetId
      }).lean();
      expect(collections).toHaveLength(1);
      expect(deleteJobSpy).toHaveBeenCalledWith({ keys: [sourceKey] });
      expect(enqueueSpy).toHaveBeenCalledWith({
        teamId: owner.teamId,
        collectionIds: [String(collections[0]._id)]
      });
    } finally {
      deleteJobSpy.mockRestore();
      enqueueSpy.mockRestore();
      leaseSpy.mockRestore();
    }
  });
});
