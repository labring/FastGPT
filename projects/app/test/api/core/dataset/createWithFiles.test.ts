import { findDatasetRawDoc } from '@test/utils/datasetModelIssueFixture';
import { addModelTestModel, getModelTestDefaults, setModelTestSnapshot } from '@test/modelCache';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import handler from '@/pages/api/core/dataset/createWithFiles';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import {
  closeDbRuntime,
  configureDbRuntime,
  getConfiguredDbRuntime
} from '@fastgpt/dal/db/runtime';
import {
  createMockOceanBaseKysely,
  createOceanBaseTestHarness,
  type OceanBaseTestHarness
} from '@fastgpt/dal/testing';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { getCachedSystemModelHandle } from '@fastgpt/service/core/ai/model/catalog/cache';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import * as collectionController from '@fastgpt/service/core/dataset/collection/controller';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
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
import { spyOnRunInTransaction } from '@test/utils/dalTransactionSpy';
import { Call } from '@test/utils/request';

/** 授予团队成员创建知识库的团队权限。 */
const grantDatasetCreatePermission = (user: parseHeaderCertRet) =>
  insertResourcePermissionDoc({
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

/** 在调用方团队 temp/ 下写入 mock 源文件，返回 fileId、bucket 与 mock 存储。 */
const seedTeamTempFile = (teamId: string, filename: string) => {
  const fileId = `temp/${teamId}/${filename}`;
  const bucket = new S3PrivateBucket();
  const storage: unknown = Reflect.get(bucket, 'client');
  if (!isMockStorageClient(storage)) {
    throw new Error('Expected mock S3 client with __putObject');
  }
  storage.__putObject(fileId, {
    body: Buffer.from(filename),
    metadata: { originFilename: encodeURIComponent(filename) },
    contentType: 'application/pdf'
  });
  return { fileId, bucket, storage };
};

describe('create dataset with files VLM selection', () => {
  it('stores issues for the initial model even when the dataset is created with a file', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    await grantDatasetCreatePermission(owner);
    const models = getCachedSystemModelHandle()!.getAllModels();
    onTestFinished(() => setModelTestSnapshot({ models }));
    const model = {
      ...getModelTestDefaults().llm!,
      modelId: String(new Types.ObjectId()),
      model: 'create-with-files-deprecating-model',
      isUpcomingDeprecation: true
    };
    addModelTestModel(model);
    const { fileId } = seedTeamTempFile(owner.teamId, 'source.pdf');
    const result = await Call<
      CreateDatasetWithFilesBody,
      Record<string, never>,
      CreateDatasetWithFilesResponse
    >(handler, {
      auth: owner,
      body: {
        datasetParams: {
          name: 'create-with-file-issue',
          agentModelId: model.modelId,
          vlmModelId: null
        },
        files: [{ name: 'source.pdf', fileId }]
      }
    });
    expect(result.error).toBeUndefined();
    expect(result.code).toBe(200);
    expect((await findDatasetRawDoc(result.data.datasetId))?.modelIssues).toEqual([
      { modelId: model.modelId, slot: 'agent', status: 'upcoming_deprecation' }
    ]);
  });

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
        const dataset = await injectRepo(DatasetRepoToken).findById({
          id: result.data.datasetId
        });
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
    await expect(
      injectRepo(DatasetRepoToken).count({ teamId: String(owner.teamId) })
    ).resolves.toBe(0);
  });

  it('copies a temp key with temporary TTL before acquiring quota lock and preserves source file', async () => {
    const users = await getFakeUsers(1);
    const owner = users.members[0];
    await grantDatasetCreatePermission(owner);

    const { fileId, storage } = seedTeamTempFile(owner.teamId, 'allowed.pdf');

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
      const dataset = await injectRepo(DatasetRepoToken).findById({
        id: result.data.datasetId
      });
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

    const { fileId, storage } = seedTeamTempFile(owner.teamId, 'retryable.pdf');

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
      expect(await injectRepo(DatasetRepoToken).count({ teamId: String(owner.teamId) })).toBe(0);
      expect((await storage.checkObjectExists({ key: fileId })).exists).toBe(true);
    } finally {
      limitSpy.mockRestore();
    }
  });

  it('preserves temp source and target TTL on tx abort, then removes target TTL on retry commit', async () => {
    const users = await getFakeUsers(1);
    const owner = users.members[0];
    await grantDatasetCreatePermission(owner);

    const { fileId, bucket, storage } = seedTeamTempFile(owner.teamId, 'tx-retry.pdf');

    const copiedKeys: string[] = [];
    const origCopy = S3PrivateBucket.prototype.copy;
    const copySpy = vi.spyOn(S3PrivateBucket.prototype, 'copy').mockImplementation(async function (
      this: S3PrivateBucket,
      params
    ) {
      copiedKeys.push(params.to);
      return origCopy.call(this, params);
    });

    const origRunInTransaction = dalTransaction.runInTransaction;
    const txSpy = vi
      .spyOn(dalTransaction, 'runInTransaction')
      .mockImplementation((fn, options) => origRunInTransaction(fn, options));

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
      expect(await injectRepo(DatasetRepoToken).count({ teamId: String(owner.teamId) })).toBe(0);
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
      const dataset = await injectRepo(DatasetRepoToken).findById({
        id: retried.data.datasetId
      });
      expect(dataset).toBeTruthy();
      expect(copiedKeys).toHaveLength(2);
      const [collection] = await injectRepo(DatasetCollectionRepoToken).listByDataset({
        teamId: String(owner.teamId),
        datasetId: retried.data.datasetId
      });
      expect(collection?.fileId).toBe(copiedKeys[1]);
      await expect(
        injectRepo(S3TtlRepoToken).findPendingKeys({
          bucketName: bucket.bucketName,
          keys: [copiedKeys[1]]
        })
      ).resolves.toEqual([]);
    } finally {
      createCollectionSpy.mockRestore();
      txSpy.mockRestore();
      copySpy.mockRestore();
    }
  });
});

it('rejects a non-folder parent before creating a dataset with files', async () => {
  const { owner } = await getFakeUsers(1);
  const parent = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'leaf-parent',
      type: DatasetTypeEnum.dataset,
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId)
    }
  });
  const res = await Call(handler, {
    auth: owner,
    body: {
      datasetParams: { name: 'invalid', avatar: '', parentId: String(parent._id) },
      files: []
    }
  });
  expect(res.error).toBe(CommonErrEnum.invalidParams);
  expect(
    await connectionMongo.connection
      .collection('datasets')
      .countDocuments({ parentId: new Types.ObjectId(parent._id) })
  ).toBe(0);
});

const hybridOceanBaseTables = ['s3_ttls', 'users', 'teams', 'team_members'] as const;
const hybridOceanBaseDdls = coreOceanBaseDdls.filter((ddl) =>
  hybridOceanBaseTables.some((table) => ddl.includes(`\`${table}\``))
);
let sharedObHarness: OceanBaseTestHarness | undefined;
let sharedObUrl: string | undefined;

const restoreMongoRuntime = async () => {
  await closeDbRuntime();
  configureDalRuntime({ dialect: 'mongo' });
};

const createMockAuthOceanBaseExecutor = (owner: parseHeaderCertRet) =>
  createMockOceanBaseKysely((query) => {
    const lower = query.sql.toLowerCase();
    if (lower.startsWith('select') && lower.includes('from `team_members`')) {
      return {
        rows: [
          {
            _id: owner.tmbId,
            team_id: owner.teamId,
            user_id: owner.userId,
            name: 'Owner',
            is_set_member_name: 1,
            avatar: null,
            role: 'owner',
            status: 'active',
            status_is_null: 0,
            last_switch_time: null
          }
        ]
      };
    }
    if (lower.startsWith('select') && lower.includes('from `teams`')) {
      return {
        rows: [
          {
            _id: owner.teamId,
            name: 'Owner Team',
            owner_id: owner.userId,
            avatar: null,
            create_time: new Date(),
            balance: 0,
            last_export_dataset_time: null,
            last_website_sync_time: null,
            openai_account: null,
            external_workflow_variables: null,
            notification_account: null,
            notification_account_is_null: 0,
            meta: null,
            wecom_corp_id: null,
            wecom_permanent_code: null,
            wecom_license_capacity: null,
            wecom_license_pending_capacity: null,
            delete_time: null
          }
        ]
      };
    }
    if (lower.startsWith('select') && lower.includes('from `users`')) {
      return { rows: [{ _id: owner.userId, username: `owner-${owner.userId}` }] };
    }
    return { rows: [] };
  });

const withHybridOceanBaseMongoRuntime = async (
  owner: parseHeaderCertRet,
  fn: () => Promise<void>
) => {
  await closeDbRuntime();
  try {
    if (sharedObUrl) {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: sharedObUrl,
        requireLegacyMongo: true
      });
      await injectRepo(UserRepoToken).create({
        data: { _id: owner.userId, username: `owner-${owner.userId}` }
      });
      await injectRepo(TeamRepoToken).create({
        data: { _id: owner.teamId, name: 'Owner Team', ownerId: owner.userId }
      });
      await injectRepo(TeamMemberRepoToken).create({
        data: {
          _id: owner.tmbId,
          teamId: owner.teamId,
          userId: owner.userId,
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active
        }
      });
    } else {
      const mockOb = createMockAuthOceanBaseExecutor(owner);
      const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_hybrid_boundary',
        oceanBaseExecutorResolver: () => mockOb.db,
        transactionRunner: async ({ execute }) => execute({ engine: 'oceanbase-hybrid' }),
        fallbackMongo: {
          mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
          logWriteUrl: process.env.MONGODB_LOG_URI,
          mongoModelBinder: mongoDeps.mongoModelBinder,
          transactionRunner: mongoDeps.transactionRunner
        }
      });
    }
    await fn();
  } finally {
    await restoreMongoRuntime();
  }
};

describe('createWithFiles S3-TTL hybrid mode boundary', () => {
  beforeAll(async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) return;
    sharedObHarness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: [...hybridOceanBaseTables],
      ddls: hybridOceanBaseDdls
    });
    const row = await sharedObHarness.db
      .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
      .executeTakeFirstOrThrow();
    const parsedUrl = new URL(obUri);
    parsedUrl.pathname = `/${row.db}`;
    sharedObUrl = parsedUrl.toString();
    await restoreMongoRuntime();
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    if (getConfiguredDbRuntime()?.dialect !== 'mongo') {
      await restoreMongoRuntime();
    }
  });

  afterAll(async () => {
    await closeDbRuntime();
    await sharedObHarness?.close();
    sharedObHarness = undefined;
    sharedObUrl = undefined;
    configureDalRuntime({ dialect: 'mongo' });
  }, 60_000);

  it('omits S3TtlRepoToken and succeeds in hybrid mode when files is empty and avatar is static', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    await grantDatasetCreatePermission(owner);

    const { calls: txCalls } = spyOnRunInTransaction();

    await withHybridOceanBaseMongoRuntime(owner, async () => {
      const res = await Call<
        CreateDatasetWithFilesBody,
        Record<string, never>,
        CreateDatasetWithFilesResponse
      >(handler, {
        auth: owner,
        body: {
          datasetParams: { name: 'hybrid-empty-static', avatar: '/icon/logo.svg' },
          files: []
        }
      });

      expect(res.code).toBe(200);
      const createDatasetTx = txCalls.find((call) => call.repos.includes(DatasetRepoToken));
      expect(createDatasetTx).toBeDefined();
      expect(createDatasetTx!.callbackRan).toBe(true);
      expect(txCalls.every((call) => !call.repos.includes(S3TtlRepoToken))).toBe(true);
      expect(await injectRepo(DatasetRepoToken).count({ teamId: String(owner.teamId) })).toBe(1);
    });
  });

  it('fails closed before callback in hybrid mode with files or S3 avatar (zero Mongo writes), then succeeds in pure Mongo mode', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    await grantDatasetCreatePermission(owner);

    const { fileId, bucket } = seedTeamTempFile(owner.teamId, 'hybrid-fail.pdf');
    const managedAvatar = `/api/system/img/avatar/${owner.teamId}/hybrid-ds-avatar.png`;
    await injectRepo(S3TtlRepoToken).create({
      minioKey: `avatar/${owner.teamId}/hybrid-ds-avatar.png`,
      bucketName: 'fastgpt-public',
      expiredTime: new Date(Date.now() + 60_000)
    });

    const { calls: txCalls } = spyOnRunInTransaction();

    await withHybridOceanBaseMongoRuntime(owner, async () => {
      const copySpy = sharedObUrl
        ? undefined
        : vi.spyOn(S3PrivateBucket.prototype, 'copy').mockImplementation(async ({ from, to }) => ({
            bucket: 'fastgpt-private',
            sourceKey: from,
            targetKey: to
          }));

      try {
        const failed = await Call<
          CreateDatasetWithFilesBody,
          Record<string, never>,
          CreateDatasetWithFilesResponse
        >(handler, {
          auth: owner,
          body: {
            datasetParams: { name: 'hybrid-fail-with-file', avatar: managedAvatar },
            files: [{ fileId, name: 'hybrid-fail.pdf' }]
          }
        });

        expect(failed.code).toBe(500);
        const s3Tx = txCalls.find((call) => call.repos.includes(S3TtlRepoToken));
        expect(s3Tx).toBeDefined();
        expect(s3Tx!.callbackRan).toBe(false);
        expect(s3Tx!.error).toBeInstanceOf(DbConfigurationError);
        expect(await injectRepo(DatasetRepoToken).count({ teamId: String(owner.teamId) })).toBe(0);
        expect(
          await connectionMongo.connection
            .collection('dataset_collections')
            .countDocuments({ teamId: new Types.ObjectId(owner.teamId) })
        ).toBe(0);
      } finally {
        copySpy?.mockRestore();
      }
    });

    const copiedKeys: string[] = [];
    const origCopy = S3PrivateBucket.prototype.copy;
    const captureCopySpy = vi
      .spyOn(S3PrivateBucket.prototype, 'copy')
      .mockImplementation(async function (this: S3PrivateBucket, params) {
        copiedKeys.push(params.to);
        return origCopy.call(this, params);
      });

    try {
      const ok = await Call<
        CreateDatasetWithFilesBody,
        Record<string, never>,
        CreateDatasetWithFilesResponse
      >(handler, {
        auth: owner,
        body: {
          datasetParams: { name: 'mongo-retry-with-file', avatar: managedAvatar },
          files: [{ fileId, name: 'hybrid-fail.pdf' }]
        }
      });

      expect(ok.code).toBe(200);
      expect(await injectRepo(DatasetRepoToken).count({ teamId: String(owner.teamId) })).toBe(1);
      await expect(
        injectRepo(S3TtlRepoToken).findPendingKeys({
          bucketName: bucket.bucketName,
          keys: [copiedKeys[0]]
        })
      ).resolves.toEqual([]);
    } finally {
      captureCopySpy.mockRestore();
    }
  });
});
