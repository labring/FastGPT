import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import appCreateHandler from '@/pages/api/core/app/create';
import appUpdateHandler from '@/pages/api/core/app/update';
import datasetCreateHandler from '@/pages/api/core/dataset/create';
import datasetUpdateHandler from '@/pages/api/core/dataset/update';
import { updateDatasetDataSystemIndexes } from '@/service/core/dataset/data/data';
import { createDatasetDataIndex } from '@/service/core/dataset/data/dataIndex';
import {
  cancelDocumentTrainingTask,
  retryDocumentTrainingWork
} from '@/service/core/dataset/training/documentActions';
import * as dalContainer from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { connectionMongo } from '@fastgpt/service/common/mongo';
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
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { EmbeddingModelDataSchema } from '@fastgpt/global/core/ai/model/schema';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  DatasetDataIndexStageEnum,
  DatasetDataIndexTypeEnum
} from '@fastgpt/global/core/dataset/data/constants';
import {
  TeamAppCreatePermissionVal,
  TeamDatasetCreatePermissionVal
} from '@fastgpt/global/support/permission/user/constant';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { getS3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import * as vectorController from '@fastgpt/service/common/vectorDB/controller';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import * as inlineImageEntity from '@fastgpt/service/core/dataset/data/inlineImages/entity';
import { getFakeUsers } from '@test/datas/users';
import { countAppDocs, findAppById } from '@test/utils/appFixture';
import { spyOnRunInTransaction } from '@test/utils/dalTransactionSpy';
import { findDatasetDataDocById, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';
import { Call } from '@test/utils/request';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';

vi.mock('@fastgpt/service/common/string/tiktoken', () => ({
  countPromptTokens: vi.fn().mockResolvedValue(10)
}));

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

const createMockAuthOceanBaseExecutor = (owner: {
  userId: string;
  teamId: string;
  tmbId: string;
}) =>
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
  fn: () => Promise<void>,
  owner?: { userId: string; teamId: string; tmbId: string }
) => {
  await closeDbRuntime();
  try {
    if (sharedObUrl) {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: sharedObUrl,
        requireLegacyMongo: true
      });
      if (owner) {
        const userRepo = injectRepo(UserRepoToken);
        if (!(await userRepo.findUsernameById({ id: owner.userId }))) {
          await userRepo.create({
            data: { _id: owner.userId, username: `owner-${owner.userId}` }
          });
        }
        const teamRepo = injectRepo(TeamRepoToken);
        if (!(await teamRepo.findById({ id: owner.teamId }))) {
          await teamRepo.create({
            data: { _id: owner.teamId, name: 'Owner Team', ownerId: owner.userId }
          });
        }
        const teamMemberRepo = injectRepo(TeamMemberRepoToken);
        if (!(await teamMemberRepo.findByTeamAndId({ teamId: owner.teamId, id: owner.tmbId }))) {
          await teamMemberRepo.create({
            data: {
              _id: owner.tmbId,
              teamId: owner.teamId,
              userId: owner.userId,
              role: TeamMemberRoleEnum.owner,
              status: TeamMemberStatusEnum.active
            }
          });
        }
      }
    } else if (owner) {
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
    } else {
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_hybrid_boundary',
        requireLegacyMongo: true,
        transactionRunner: async ({ execute }) => execute({ engine: 'oceanbase-hybrid' })
      });
    }
    await fn();
  } finally {
    await restoreMongoRuntime();
  }
};

describe('symmetric app/dataset/training S3-TTL transaction boundary', () => {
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

  it('dataset/create omits S3TtlRepoToken on non-S3 avatars and dataset/update statically declares Dataset/Collection/Permission/S3Ttl repos', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: owner.teamId,
      resourceId: null,
      tmbId: owner.tmbId,
      permission: TeamDatasetCreatePermissionVal
    });

    const { calls: txCalls } = spyOnRunInTransaction();

    const managedAvatarKey = `avatar/${owner.teamId}/ds-icon.png`;
    const managedAvatarUrl = `/api/system/img/${managedAvatarKey}`;

    let createdDatasetId = '';
    await withHybridOceanBaseMongoRuntime(async () => {
      const staticOk = await Call(datasetCreateHandler, {
        auth: owner,
        body: {
          name: 'static-dataset',
          type: DatasetTypeEnum.dataset,
          avatar: '/icon/logo.svg',
          intro: ''
        }
      });
      expect(staticOk.code).toBe(200);
      createdDatasetId = String(staticOk.data);
      expect(txCalls.at(-1)?.repos).not.toContain(S3TtlRepoToken);

      const failCallIndex = txCalls.length;
      const s3CreateFail = await Call(datasetCreateHandler, {
        auth: owner,
        body: {
          name: 's3-avatar-dataset',
          type: DatasetTypeEnum.dataset,
          avatar: managedAvatarUrl,
          intro: ''
        }
      });
      expect(s3CreateFail.code).toBe(500);
      const s3CreateTx = txCalls.slice(failCallIndex).find((c) => c.repos.includes(S3TtlRepoToken));
      expect(s3CreateTx).toBeDefined();
      expect(s3CreateTx!.callbackRan).toBe(false);
      expect(await injectRepo(DatasetRepoToken).count({ teamId: String(owner.teamId) })).toBe(1);

      const updateFailCallIndex = txCalls.length;
      const updateFail = await Call(datasetUpdateHandler, {
        auth: owner,
        body: { id: createdDatasetId, name: 'should-not-write' }
      });
      expect(updateFail.code).toBe(500);
      const updateTx = txCalls.slice(updateFailCallIndex);
      expect(updateTx).toHaveLength(1);
      expect(updateTx[0]?.repos).toEqual([
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        ResourcePermissionRepoToken,
        S3TtlRepoToken
      ]);
      expect(updateTx[0]?.callbackRan).toBe(false);
      expect((await injectRepo(DatasetRepoToken).findById({ id: createdDatasetId }))?.name).toBe(
        'static-dataset'
      );
    }, owner);

    const baseAvatarSource = getS3AvatarSource();
    const avatarSourceMock = vi.mocked(getS3AvatarSource);
    const origAvatarSourceImpl = avatarSourceMock.getMockImplementation();
    const refreshAvatarSpy = vi
      .spyOn(baseAvatarSource, 'refreshAvatar')
      .mockResolvedValue(undefined);
    avatarSourceMock.mockImplementation(() => baseAvatarSource);
    try {
      const mongoUpdateOk = await Call(datasetUpdateHandler, {
        auth: owner,
        body: { id: createdDatasetId, avatar: managedAvatarUrl }
      });
      expect(mongoUpdateOk.code).toBe(200);
      expect((await injectRepo(DatasetRepoToken).findById({ id: createdDatasetId }))?.avatar).toBe(
        managedAvatarUrl
      );
      expect(refreshAvatarSpy).toHaveBeenCalledWith(
        managedAvatarUrl,
        '/icon/logo.svg',
        expect.anything()
      );
    } finally {
      refreshAvatarSpy.mockRestore();
      if (origAvatarSourceImpl) {
        avatarSourceMock.mockImplementation(origAvatarSourceImpl);
      }
    }
  });

  it('app/create separates static/S3 avatars and app/update statically declares AppRepoToken and S3TtlRepoToken', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: owner.teamId,
      resourceId: null,
      tmbId: owner.tmbId,
      permission: TeamAppCreatePermissionVal
    });

    const { calls: txCalls } = spyOnRunInTransaction();

    const managedAvatarKey = `avatar/${owner.teamId}/app-icon.png`;
    const managedAvatarUrl = `/api/system/img/${managedAvatarKey}`;
    let createdAppId = '';

    await withHybridOceanBaseMongoRuntime(async () => {
      const staticOk = await Call(appCreateHandler, {
        auth: owner,
        body: {
          name: 'hybrid-static-app',
          type: AppTypeEnum.simple,
          avatar: '/icon/logo.svg',
          nodes: []
        }
      });
      expect(staticOk.code).toBe(200);
      createdAppId = String(staticOk.data);
      expect(txCalls.at(-1)?.repos).not.toContain(S3TtlRepoToken);

      const failCallIndex = txCalls.length;
      const s3CreateFail = await Call(appCreateHandler, {
        auth: owner,
        body: {
          name: 'hybrid-s3-app',
          type: AppTypeEnum.simple,
          avatar: managedAvatarUrl,
          nodes: []
        }
      });
      expect(s3CreateFail.code).toBe(500);
      const s3CreateTx = txCalls.slice(failCallIndex).find((c) => c.repos.includes(S3TtlRepoToken));
      expect(s3CreateTx).toBeDefined();
      expect(s3CreateTx!.callbackRan).toBe(false);
      expect(await countAppDocs({ name: 'hybrid-s3-app' })).toBe(0);

      const updateFailCallIndex = txCalls.length;
      const updateFail = await Call(appUpdateHandler, {
        auth: owner,
        query: { appId: createdAppId },
        body: { name: 'should-not-write', avatar: '' }
      });
      expect(updateFail.code).toBe(500);
      const updateTx = txCalls.slice(updateFailCallIndex);
      expect(updateTx).toHaveLength(1);
      expect(updateTx[0]?.repos).toEqual([AppRepoToken, S3TtlRepoToken]);
      expect(updateTx[0]?.callbackRan).toBe(false);
      expect((await findAppById(createdAppId))?.name).toBe('hybrid-static-app');
    }, owner);

    const baseAvatarSource = getS3AvatarSource();
    const avatarSourceMock = vi.mocked(getS3AvatarSource);
    const origAvatarSourceImpl = avatarSourceMock.getMockImplementation();
    const refreshAvatarSpy = vi
      .spyOn(baseAvatarSource, 'refreshAvatar')
      .mockResolvedValue(undefined);
    avatarSourceMock.mockImplementation(() => baseAvatarSource);
    try {
      const mongoOk = await Call(appUpdateHandler, {
        auth: owner,
        query: { appId: createdAppId },
        body: { avatar: managedAvatarUrl }
      });
      expect(mongoOk.code).toBe(200);
      expect((await findAppById(createdAppId))?.avatar).toBe(managedAvatarUrl);
      expect(refreshAvatarSpy).toHaveBeenCalledWith(
        managedAvatarUrl,
        '/icon/logo.svg',
        expect.anything()
      );
    } finally {
      refreshAvatarSpy.mockRestore();
      if (origAvatarSourceImpl) {
        avatarSourceMock.mockImplementation(origAvatarSourceImpl);
      }
    }
  });

  it('retryDocumentTrainingWork and cancelDocumentTrainingTask statically declare S3TtlRepoToken and fail closed in hybrid mode', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: { teamId, tmbId, name: 'doc-actions-boundary' }
    });
    const datasetId = String(dataset._id);
    const chunkImagePrefixId = createEntityId();
    const rawTextS3Key = `dataset/${datasetId}/parse-raw.txt`;

    const [collectionNoRaw, collectionWithRaw] = await injectRepo(
      DatasetCollectionRepoToken
    ).createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'retry-and-cancel-no-raw',
          nameSortKey: buildDatasetCollectionNameSortKey('retry-and-cancel-no-raw'),
          type: DatasetCollectionTypeEnum.file,
          chunkImagePrefixId,
          training: {
            status: 'active',
            usageId: createEntityId(),
            revision: 1,
            parse: { status: 'active' }
          }
        },
        {
          teamId,
          tmbId,
          datasetId,
          name: 'cancel-with-raw',
          nameSortKey: buildDatasetCollectionNameSortKey('cancel-with-raw'),
          type: DatasetCollectionTypeEnum.link,
          training: {
            status: 'active',
            usageId: createEntityId(),
            revision: 1,
            parse: { status: 'active', rawTextS3Key }
          }
        }
      ]
    });

    const colIdNoRaw = String(collectionNoRaw._id);
    const colIdWithRaw = String(collectionWithRaw._id);
    const [failedData] = await insertDatasetDataDocs([
      {
        teamId,
        tmbId,
        datasetId,
        collectionId: colIdNoRaw,
        q: 'failed text',
        chunkIndex: 0,
        indexes: [],
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'boom'
      }
    ]);
    const taskId = String(failedData._id);

    const { calls: txCalls } = spyOnRunInTransaction();

    await withHybridOceanBaseMongoRuntime(async () => {
      const retryStart = txCalls.length;
      await expect(
        retryDocumentTrainingWork({
          scope: { teamId, datasetId, collectionId: colIdNoRaw },
          taskId,
          edit: { q: 'updated plain text' }
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(txCalls.slice(retryStart)).toHaveLength(1);
      expect(txCalls.at(-1)?.callbackRan).toBe(false);
      expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);
      expect((await findDatasetDataDocById(taskId))?.q).toBe('failed text');

      const cancelNoRawStart = txCalls.length;
      await expect(
        cancelDocumentTrainingTask({
          scope: { teamId, datasetId, collectionId: colIdNoRaw },
          taskId: colIdNoRaw
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(txCalls.slice(cancelNoRawStart)).toHaveLength(1);
      expect(txCalls.at(-1)?.callbackRan).toBe(false);
      expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);

      const cancelWithRawStart = txCalls.length;
      await expect(
        cancelDocumentTrainingTask({
          scope: { teamId, datasetId, collectionId: colIdWithRaw },
          taskId: colIdWithRaw
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(txCalls.slice(cancelWithRawStart)).toHaveLength(1);
      expect(txCalls.at(-1)?.callbackRan).toBe(false);
      expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);
    });

    const mongoCancelled = await cancelDocumentTrainingTask({
      scope: { teamId, datasetId, collectionId: colIdWithRaw },
      taskId: colIdWithRaw
    });
    expect(mongoCancelled).toBe(true);
    expect(
      await injectRepo(DatasetCollectionRepoToken).findTrainingAdmissionById({
        id: colIdWithRaw,
        teamId,
        datasetId
      })
    ).toBeTruthy();
  });

  it('writeDatasetDataIndex and updateDatasetDataSystemIndexes enforce conditional S3TtlRepoToken and concurrent image guard', async () => {
    const {
      members: [owner]
    } = await getFakeUsers(1);
    const teamId = String(owner.teamId);
    const tmbId = String(owner.tmbId);
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: { teamId, tmbId, name: 'data-index-boundary' }
    });
    const datasetId = String(dataset._id);
    const chunkImagePrefixId = createEntityId();
    const chunkImageKey = `dataset/${datasetId}/chunk-images/${chunkImagePrefixId}/file/${'c'.repeat(32)}.png`;

    const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          name: 'data-index-collection',
          nameSortKey: buildDatasetCollectionNameSortKey('data-index-collection'),
          type: DatasetCollectionTypeEnum.virtual,
          chunkImagePrefixId
        }
      ]
    });
    const collectionId = String(collection._id);

    const [chunkDoc] = await insertDatasetDataDocs([
      {
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q: 'plain initial q',
        a: '',
        chunkIndex: 0,
        indexes: [
          {
            type: DatasetDataIndexTypeEnum.default,
            dataId: 'sys-vec-1',
            text: 'plain initial q'
          }
        ],
        updateTime: new Date('2026-01-01T00:00:00.000Z')
      }
    ]);
    const dataId = String(chunkDoc._id);

    const embeddingModel = EmbeddingModelDataSchema.parse({
      modelId: '68ad85a7463006c963799a05',
      type: ModelTypeEnum.embedding,
      provider: 'openai',
      model: 'text-embedding-3-small',
      name: 'text-embedding-3-small',
      isActive: true,
      config: { defaultToken: 512, maxToken: 512, weight: 100 }
    });

    vi.spyOn(vectorController, 'insertDatasetDataVector').mockImplementation(
      async ({ beforeInsert, inputs }) => {
        await beforeInsert?.();
        return {
          tokens: 10,
          insertIds: inputs.map((_, i) => `mock-vec-${createEntityId()}-${i}`)
        };
      }
    );

    const { calls: txCalls } = spyOnRunInTransaction();

    const baseDataItem = {
      id: dataId,
      teamId,
      tmbId,
      datasetId,
      collectionId,
      sourceName: 'data-index-collection',
      isOwner: true,
      q: 'plain initial q',
      a: '',
      chunkIndex: 0,
      updateTime: chunkDoc.updateTime,
      indexes: [
        {
          type: DatasetDataIndexTypeEnum.default,
          dataId: 'sys-vec-1',
          text: 'plain initial q'
        }
      ],
      rebuilding: false
    };

    await withHybridOceanBaseMongoRuntime(async () => {
      // 1. 纯文本自定义索引必须省略 S3TtlRepoToken 并在混合模式下成功写入。
      const plainIndexRes = await createDatasetDataIndex({
        data: baseDataItem,
        type: DatasetDataIndexTypeEnum.custom,
        text: 'plain custom index',
        model: embeddingModel
      });
      expect(plainIndexRes.index.text).toBe('plain custom index');
      expect(txCalls.at(-1)?.repos).not.toContain(S3TtlRepoToken);
      const afterPlainDoc = await findDatasetDataDocById(dataId);
      expect(afterPlainDoc?.indexes.some((item) => item.text === 'plain custom index')).toBe(true);

      // 2. 含 chunk image 的自定义索引必须声明 S3TtlRepoToken 并在混合模式回调前 fail-closed 拒绝。
      const customImgStart = txCalls.length;
      await expect(
        createDatasetDataIndex({
          data: {
            ...baseDataItem,
            updateTime: afterPlainDoc?.updateTime ?? baseDataItem.updateTime,
            indexes: afterPlainDoc?.indexes ?? baseDataItem.indexes
          },
          type: DatasetDataIndexTypeEnum.custom,
          text: `custom img ![img](${chunkImageKey})`,
          model: embeddingModel
        })
      ).rejects.toThrow(DbConfigurationError);
      expect(txCalls.slice(customImgStart)).toHaveLength(1);
      expect(txCalls.at(-1)?.callbackRan).toBe(false);
      expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);

      // 3. updateSystemIndexes 合并窗口内并发前插了含 chunk image 的自定义索引时，必须在落库前抛出可重试冲突而非回调内 S3Ttl 失配。
      const origInjectRepo = dalContainer.injectRepo;
      const persistSpy = vi.spyOn(inlineImageEntity, 'persistChunkImageReferences');
      const updateSysSpy = vi.fn();
      let injectedConcurrentAddition = false;
      const injectDataRepoSpy = vi.spyOn(dalContainer, 'injectRepo').mockImplementation(((
        token: typeof DatasetDataRepoToken
      ) => {
        const repo = origInjectRepo(token);
        if (token !== DatasetDataRepoToken) return repo;
        return new Proxy(repo, {
          get(target, prop, receiver) {
            if (prop === 'updateSystemIndexesAndContent') {
              return (...args: Parameters<typeof target.updateSystemIndexesAndContent>) => {
                updateSysSpy(...args);
                return target.updateSystemIndexesAndContent(...args);
              };
            }
            if (prop === 'findEditSnapshotById') {
              return async (args: Parameters<typeof target.findEditSnapshotById>[0]) => {
                const snapshot = await target.findEditSnapshotById(args);
                // 在事务外预读快照后、开启事务快照前并发前插自定义图片索引，命中事务内 canMerge 分支。
                if (!args.tx && !injectedConcurrentAddition) {
                  injectedConcurrentAddition = true;
                  await target.prependCustomIndex({
                    id: dataId,
                    newIndex: {
                      type: DatasetDataIndexTypeEnum.custom,
                      dataId: 'concurrent-chunk-img-vec',
                      text: `concurrent ![img](${chunkImageKey})`
                    },
                    expectedUpdateTime: snapshot?.updateTime ?? null,
                    updateTime: new Date('2026-01-01T00:01:00.000Z')
                  });
                }
                return snapshot;
              };
            }
            return Reflect.get(target, prop, receiver);
          }
        });
      }) as typeof dalContainer.injectRepo);

      await expect(
        updateDatasetDataSystemIndexes({
          dataId,
          q: 'updated plain q',
          a: '',
          model: embeddingModel
        })
      ).rejects.toThrow('数据已变化，请重试索引更新');
      expect(txCalls.at(-1)?.repos).not.toContain(S3TtlRepoToken);
      expect(updateSysSpy).not.toHaveBeenCalled();
      expect(persistSpy).not.toHaveBeenCalled();
      expect((await findDatasetDataDocById(dataId))?.q).toBe('plain initial q');

      persistSpy.mockRestore();
      injectDataRepoSpy.mockRestore();
    });

    // 4. 纯 Mongo 模式下，含 chunk image 的自定义索引可正常写入（ensure registerVectorWrite covered cleanly）。
    const latestDoc = await findDatasetDataDocById(dataId);
    const mongoIndexRes = await createDatasetDataIndex({
      data: {
        ...baseDataItem,
        updateTime: latestDoc?.updateTime ?? baseDataItem.updateTime,
        indexes: latestDoc?.indexes ?? baseDataItem.indexes
      },
      type: DatasetDataIndexTypeEnum.custom,
      text: `custom img ![img](${chunkImageKey})`,
      model: embeddingModel
    });
    expect(mongoIndexRes.index.text).toBe(`custom img ![img](${chunkImageKey})`);
    expect(
      (await findDatasetDataDocById(dataId))?.indexes.some((item) =>
        item.text.includes(chunkImageKey)
      )
    ).toBe(true);
  });
});
