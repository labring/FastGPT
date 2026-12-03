import { getModelTestDefaults, setModelTestSnapshot } from '@test/modelCache';
import { describe, expect, it, vi } from 'vitest';
import handler from '@/pages/api/core/dataset/createWithFiles';
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import * as sessionRunModule from '@fastgpt/service/common/mongo/sessionRun';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import * as collectionController from '@fastgpt/service/core/dataset/collection/controller';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import type {
  CreateDatasetWithFilesBody,
  CreateDatasetWithFilesResponse
} from '@fastgpt/global/openapi/core/dataset/api';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { S3PrivateBucket } from '@fastgpt/service/common/s3/buckets/private';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { getFakeUsers } from '@test/datas/users';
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

/** mock 存储对象的直接写入与存在性检查方法。 */
type MockStorageClient = {
  __putObject: (key: string, obj: { body: Buffer } & Record<string, unknown>) => void;
  checkObjectExists: (params: { key: string }) => Promise<{ exists: boolean }>;
};

const isMockStorageClient = (value: unknown): value is MockStorageClient =>
  typeof value === 'object' &&
  value !== null &&
  '__putObject' in value &&
  typeof Reflect.get(value, '__putObject') === 'function' &&
  'checkObjectExists' in value &&
  typeof Reflect.get(value, 'checkObjectExists') === 'function';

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

  it('copies a temp key with temporary TTL before acquiring quota lock and preserves source file', async () => {
    const users = await getFakeUsers(1);
    const owner = users.members[0];
    await grantDatasetCreatePermission(owner);

    const fileId = `temp/${owner.teamId}/allowed.pdf`;
    const bucket = new S3PrivateBucket();
    const storage: unknown = Reflect.get(bucket, 'client');
    if (!isMockStorageClient(storage)) {
      throw new Error('Expected mock S3 client with __putObject');
    }
    storage.__putObject(fileId, {
      body: Buffer.from('hello'),
      metadata: { originFilename: encodeURIComponent('allowed.pdf') },
      contentType: 'application/pdf'
    });

    const events: string[] = [];
    const originalCopy = S3PrivateBucket.prototype.copy;
    const copySpy = vi.spyOn(S3PrivateBucket.prototype, 'copy').mockImplementation(async function (
      this: S3PrivateBucket,
      params
    ) {
      events.push(`copy:${String(params.options?.temporary)}`);
      return await originalCopy.call(this, params);
    });
    const lockSpy = vi
      .spyOn(teamLimit, 'withTeamResourceQuotaLock')
      .mockImplementation(async (_params, fn) => {
        events.push('lock');
        return fn({ signal: new AbortController().signal, assertValid: () => undefined });
      });

    try {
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
      expect(events).toEqual(['copy:true', 'lock']);
      expect((await storage.checkObjectExists({ key: fileId })).exists).toBe(true);
      const dataset = await MongoDataset.findById(result.data.datasetId).lean();
      expect(dataset).toBeTruthy();
    } finally {
      copySpy.mockRestore();
      lockSpy.mockRestore();
    }
  });

  it('keeps the source temp file intact when quota check fails inside the lock', async () => {
    const users = await getFakeUsers(1);
    const owner = users.members[0];
    await grantDatasetCreatePermission(owner);

    const fileId = `temp/${owner.teamId}/retryable.pdf`;
    const storage: unknown = Reflect.get(new S3PrivateBucket(), 'client');
    if (!isMockStorageClient(storage)) {
      throw new Error('Expected mock S3 client with __putObject');
    }
    storage.__putObject(fileId, {
      body: Buffer.from('retry'),
      metadata: { originFilename: encodeURIComponent('retryable.pdf') },
      contentType: 'application/pdf'
    });

    const limitSpy = vi
      .spyOn(teamLimit, 'checkTeamDatasetLimit')
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(TeamErrEnum.datasetAmountNotEnough);

    try {
      const result = await Call<
        CreateDatasetWithFilesBody,
        Record<string, never>,
        CreateDatasetWithFilesResponse
      >(handler, {
        auth: owner,
        body: {
          datasetParams: { name: 'quota-exceeded', avatar: '' },
          files: [{ fileId, name: 'retryable.pdf' }]
        }
      });

      expect(result.code).toBe(500);
      expect(result.error).toBe(TeamErrEnum.datasetAmountNotEnough);
      expect(await MongoDataset.countDocuments({ teamId: owner.teamId })).toBe(0);
      expect((await storage.checkObjectExists({ key: fileId })).exists).toBe(true);
    } finally {
      limitSpy.mockRestore();
    }
  });

  it('preserves temp source and target TTL on tx abort, then removes target TTL on retry commit', async () => {
    const users = await getFakeUsers(1);
    const owner = users.members[0];
    await grantDatasetCreatePermission(owner);

    const fileId = `temp/${owner.teamId}/tx-retry.pdf`;
    const bucket = new S3PrivateBucket();
    const storage: unknown = Reflect.get(bucket, 'client');
    if (!isMockStorageClient(storage)) {
      throw new Error('Expected mock S3 client with __putObject');
    }
    storage.__putObject(fileId, {
      body: Buffer.from('hello'),
      metadata: { originFilename: encodeURIComponent('tx-retry.pdf') },
      contentType: 'application/pdf'
    });

    const copiedKeys: string[] = [];
    const origCopy = S3PrivateBucket.prototype.copy;
    const copySpy = vi.spyOn(S3PrivateBucket.prototype, 'copy').mockImplementation(async function (
      this: S3PrivateBucket,
      params
    ) {
      copiedKeys.push(params.to);
      return origCopy.call(this, params);
    });

    const actualSessionRun = await vi.importActual<typeof sessionRunModule>(
      '@fastgpt/service/common/mongo/sessionRun'
    );
    const sessionRunSpy = vi
      .spyOn(sessionRunModule, 'mongoSessionRun')
      .mockImplementation((fn, options) => actualSessionRun.mongoSessionRun(fn, options));

    // 1. 首次提交在事务内创建集合失败并回滚：源临时文件保留可重试，目标副本保留待清理 TTL。
    const createCollectionSpy = vi
      .spyOn(collectionController, 'createCollectionAndInsertData')
      .mockRejectedValueOnce(new Error('tx-abort-after-copy'));

    try {
      const failed = await Call<
        CreateDatasetWithFilesBody,
        Record<string, never>,
        CreateDatasetWithFilesResponse
      >(handler, {
        auth: owner,
        body: {
          datasetParams: { name: 'accept-own-temp', avatar: '' },
          files: [{ fileId, name: 'tx-retry.pdf' }]
        }
      });

      expect(failed.code).toBe(500);
      expect(await MongoDataset.countDocuments({ teamId: owner.teamId })).toBe(0);
      expect(copiedKeys).toHaveLength(1);
      expect((await storage.checkObjectExists({ key: fileId })).exists).toBe(true);
      await expect(
        injectRepo(S3TtlRepoToken).findPendingKeys({
          bucketName: bucket.bucketName,
          keys: [copiedKeys[0]]
        })
      ).resolves.toEqual([copiedKeys[0]]);

      // 2. 使用同一临时文件重试成功：知识库与集合落库，且新目标副本的 TTL 被原子移除。
      const retried = await Call<
        CreateDatasetWithFilesBody,
        Record<string, never>,
        CreateDatasetWithFilesResponse
      >(handler, {
        auth: owner,
        body: {
          datasetParams: { name: 'accept-own-temp', avatar: '' },
          files: [{ fileId, name: 'tx-retry.pdf' }]
        }
      });

      expect(retried.code).toBe(200);
      const dataset = await MongoDataset.findById(retried.data.datasetId).lean();
      expect(dataset).toBeTruthy();
      expect(copiedKeys).toHaveLength(2);
      const collection = await MongoDatasetCollection.findOne({
        datasetId: retried.data.datasetId
      }).lean();
      expect(collection?.fileId).toBe(copiedKeys[1]);
      await expect(
        injectRepo(S3TtlRepoToken).findPendingKeys({
          bucketName: bucket.bucketName,
          keys: [copiedKeys[1]]
        })
      ).resolves.toEqual([]);
    } finally {
      createCollectionSpy.mockRestore();
      sessionRunSpy.mockRestore();
      copySpy.mockRestore();
    }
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
