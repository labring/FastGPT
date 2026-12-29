import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHybridS3TtlRuntime } from '#fastgpt/app/test/utils/hybridS3TtlRuntime';
import appCreateHandler, { onCreateApp } from '@/pages/api/core/app/create';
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
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import * as appController from '@fastgpt/service/core/app/controller';
import * as auditUtil from '@fastgpt/service/support/user/audit/util';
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
import { SubTypeEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { getS3AvatarSource, S3AvatarSource } from '@fastgpt/service/common/s3/sources/avatar';
import { findPendingS3TTLKeys, registerS3TTL } from '@fastgpt/service/common/s3/utils';
import * as resourcePerm from '@fastgpt/service/support/permission/app/resource';
import * as walletSubUtils from '@fastgpt/service/support/wallet/sub/utils';
import * as vectorController from '@fastgpt/service/common/vectorDB/controller';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import * as inlineImageEntity from '@fastgpt/service/core/dataset/data/inlineImages/entity';
import { getFakeUsers } from '@test/datas/users';
import { countAppDocs, findAppById } from '@test/utils/appFixture';
import { spyOnRunInTransaction, spyOnWithMongoCommitTimeout } from '@test/utils/dalTransactionSpy';
import { findDatasetDataDocById, insertDatasetDataDocs } from '@test/utils/datasetDataFixture';
import { seedOceanBaseTeamPermissionRow } from '#fastgpt/app/test/utils/hybridAuthOceanBaseFixture';
import { Call } from '@test/utils/request';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';

vi.mock('@fastgpt/service/common/string/tiktoken', () => ({
  countPromptTokens: vi.fn().mockResolvedValue(10)
}));

const hybridRuntime = createHybridS3TtlRuntime({
  extraTables: [
    'datasets',
    'dataset_ancestors',
    'dataset_collections',
    'dataset_collection_tag_values',
    'apps',
    'app_ancestors',
    'app_model_issues',
    'app_versions',
    'app_version_resources',
    'ai_models',
    'dataset_datas',
    'dataset_data_indexes',
    'dataset_qa_trainings',
    'vector_tasks'
  ]
});

describe('symmetric app/dataset/training S3-TTL transaction boundary', () => {
  // 共享 SeekDB 并发负载下基础表与额外表的建表 DDL 耗时可能超过 60s，放宽 beforeAll 超时。
  beforeAll(() => hybridRuntime.setup(), 120_000);

  beforeEach(() => {
    // 套餐读取与 S3-TTL 事务边界无关；隔离套餐仓储 OB 读取，避免无表/无实库时提前打断目标事务断言。
    vi.spyOn(walletSubUtils, 'getTeamStandPlan').mockResolvedValue({
      [SubTypeEnum.standard]: undefined
    });
    vi.spyOn(walletSubUtils, 'getTeamPlanStatus').mockResolvedValue({
      totalPoints: null,
      usedPoints: null,
      datasetMaxSize: null
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await hybridRuntime.resetAfterEach();
  });

  afterAll(() => hybridRuntime.teardown(), 60_000);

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
    const teamPermissionRow = await seedOceanBaseTeamPermissionRow({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      permission: TeamDatasetCreatePermissionVal,
      oceanBaseUrl: hybridRuntime.getOceanBaseUrl()
    });

    const { calls: txCalls } = spyOnRunInTransaction();

    const managedAvatarKey = `avatar/${owner.teamId}/ds-icon.png`;
    const managedAvatarUrl = `/api/system/img/${managedAvatarKey}`;

    await hybridRuntime.withHybridOceanBaseMongoRuntime(
      async () => {
        const staticFailStart = txCalls.length;
        const staticRes = await Call(datasetCreateHandler, {
          auth: owner,
          body: {
            name: 'static-dataset-hybrid',
            type: DatasetTypeEnum.dataset,
            avatar: '/icon/logo.svg',
            intro: ''
          }
        });
        const staticFailTx = txCalls
          .slice(staticFailStart)
          .find((c) => c.repos.includes(DatasetRepoToken));
        expect(staticFailTx).toBeDefined();
        expect(staticFailTx!.repos).toContain(ResourcePermissionRepoToken);
        expect(staticFailTx!.repos).not.toContain(S3TtlRepoToken);
        if (hybridRuntime.hasRealOceanBase()) {
          expect(staticRes.code).toBe(200);
          expect(staticFailTx!.callbackRan).toBe(true);
          expect(await injectRepo(DatasetRepoToken).count({ teamId: String(owner.teamId) })).toBe(
            1
          );
          expect(
            await connectionMongo.connection
              .collection('datasets')
              .countDocuments({ teamId: new Types.ObjectId(owner.teamId) })
          ).toBe(0);
        } else {
          expect(staticRes.code).toBe(500);
          expect(staticFailTx!.callbackRan).toBe(true);
          expect(staticFailTx!.error).toBeInstanceOf(Error);
          expect(
            await connectionMongo.connection
              .collection('datasets')
              .countDocuments({ teamId: new Types.ObjectId(owner.teamId) })
          ).toBe(0);
        }
      },
      {
        seededPermissionRows: [teamPermissionRow],
        owner: {
          userId: String(owner.userId),
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        },
        readOnlyQueryResponses: [
          {
            sqlIncludes: '`datasets`',
            sqlMatches: /\bcount\s*\(\s*\*\s*\)\s+as\s+[`"]?cnt[`"]?/i,
            parametersInclude: [String(owner.teamId)],
            rows: [{ cnt: '0' }]
          }
        ]
      }
    );

    const staticMongoOk = await Call(datasetCreateHandler, {
      auth: owner,
      body: {
        name: 'static-dataset',
        type: DatasetTypeEnum.dataset,
        avatar: '/icon/logo.svg',
        intro: ''
      }
    });
    expect(staticMongoOk.code).toBe(200);
    const createdDatasetId = String(staticMongoOk.data);

    const obDatasetRow = {
      _id: createdDatasetId,
      parent_id: null,
      ancestor_ids_json: JSON.stringify([]),
      user_id: null,
      team_id: String(owner.teamId),
      tmb_id: String(owner.tmbId),
      type: DatasetTypeEnum.dataset,
      avatar: '/icon/logo.svg',
      name: 'static-dataset',
      intro: '',
      create_time: new Date(),
      update_time: new Date(),
      vector_model: null,
      vector_model_id: null,
      agent_model: null,
      agent_model_id: null,
      vlm_model: null,
      vlm_model_id: null,
      model_issues_json: null,
      has_model_issues: 0,
      website_config_json: null,
      website_rebuild_pending: null,
      chunk_settings_json: null,
      sangfor_file_parse_config_json: null,
      inherit_permission: 1,
      collection_permission_enabled: 0,
      collection_permission_task_enable: null,
      collection_permission_task_run_id: null,
      collection_permission_task_step: null,
      collection_permission_task_json: null,
      collection_permission_task_updated_at: null,
      collection_permission_version: 0,
      rebuild_task_json: null,
      rebuild_task_run_id: null,
      rebuild_task_step: null,
      rebuild_task_updated_at: null,
      sync_scope_version: 0,
      vector_data_json: null,
      api_dataset_server_json: null,
      delete_time: null,
      auto_sync: null,
      next_sync_at: null,
      sync_all: 0,
      external_read_url: null,
      default_permission: null,
      api_server_json: null,
      feishu_server_json: null,
      yuque_server_json: null,
      dingtalk_server_json: null
    };

    await hybridRuntime.withHybridOceanBaseMongoRuntime(
      async () => {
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
        const s3CreateTx = txCalls
          .slice(failCallIndex)
          .find((c) => c.repos.includes(S3TtlRepoToken));
        expect(s3CreateTx).toBeDefined();
        if (hybridRuntime.hasRealOceanBase()) {
          expect(s3CreateFail.code).toBe(200);
          expect(s3CreateTx!.callbackRan).toBe(true);
        } else {
          expect(s3CreateFail.code).toBe(500);
          expect(s3CreateTx!.callbackRan).toBe(true);
          expect(s3CreateTx!.error).toBeInstanceOf(Error);
        }
        expect(
          await connectionMongo.connection
            .collection('datasets')
            .countDocuments({ teamId: new Types.ObjectId(owner.teamId) })
        ).toBe(1);

        // 在 OceanBase 侧准备同 ID 知识库种子，确保鉴权通过并真正路由到 OceanBase。
        if (hybridRuntime.hasRealOceanBase()) {
          await injectRepo(DatasetRepoToken).create({
            data: {
              _id: createdDatasetId,
              teamId: String(owner.teamId),
              tmbId: String(owner.tmbId),
              name: 'static-dataset',
              type: DatasetTypeEnum.dataset,
              avatar: '/icon/logo.svg',
              intro: ''
            }
          });
        }

        const updateFailCallIndex = txCalls.length;
        const updateFail = await Call(datasetUpdateHandler, {
          auth: owner,
          body: { id: createdDatasetId, name: 'should-write-ob-only' }
        });
        const updateTx = txCalls
          .slice(updateFailCallIndex)
          .filter((c) => c.repos.includes(S3TtlRepoToken));
        expect(updateTx).toHaveLength(1);
        expect(updateTx[0]!.repos).toEqual([
          DatasetRepoToken,
          DatasetCollectionRepoToken,
          ResourcePermissionRepoToken,
          S3TtlRepoToken
        ]);
        if (hybridRuntime.hasRealOceanBase()) {
          expect(updateFail.code).toBe(200);
          expect(updateTx[0]!.callbackRan).toBe(true);
          expect(
            (await injectRepo(DatasetRepoToken).findById({ id: createdDatasetId }))?.name
          ).toBe('should-write-ob-only');
        } else {
          expect(updateFail.code).toBe(500);
          expect(updateTx[0]!.callbackRan).toBe(true);
          expect(updateTx[0]!.error).toBeInstanceOf(Error);
        }
        expect(
          (
            await connectionMongo.connection
              .collection('datasets')
              .findOne({ _id: new Types.ObjectId(createdDatasetId) })
          )?.name
        ).toBe('static-dataset');
      },
      {
        seededPermissionRows: [teamPermissionRow],
        owner: {
          userId: String(owner.userId),
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        },
        readOnlyQueryResponses: [
          {
            sqlIncludes: '`datasets`',
            sqlMatches: /\bcount\s*\(\s*\*\s*\)\s+as\s+[`"]?cnt[`"]?/i,
            parametersInclude: [String(owner.teamId)],
            rows: [{ cnt: '0' }]
          },
          {
            sqlIncludes: '`datasets`',
            parametersInclude: [createdDatasetId],
            rows: [obDatasetRow]
          }
        ]
      }
    );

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
    const teamPermissionRow = await seedOceanBaseTeamPermissionRow({
      teamId: owner.teamId,
      tmbId: owner.tmbId,
      permission: TeamAppCreatePermissionVal,
      oceanBaseUrl: hybridRuntime.getOceanBaseUrl()
    });

    const { calls: txCalls } = spyOnRunInTransaction();
    // 阻断 fire-and-forget 的父目录刷新与审计写入，避免异步任务在混合/Mongo 运行时切换后泄漏到已关闭的 runtime。
    vi.spyOn(appController, 'updateParentFoldersUpdateTime').mockImplementation(() => undefined);
    vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);

    const managedAvatarKey = `avatar/${owner.teamId}/app-icon.png`;
    const managedAvatarUrl = `/api/system/img/${managedAvatarKey}`;

    const mongoCreateOk = await Call(appCreateHandler, {
      auth: owner,
      body: {
        name: 'hybrid-static-app',
        type: AppTypeEnum.simple,
        avatar: '/icon/logo.svg',
        nodes: []
      }
    });
    expect(mongoCreateOk.code).toBe(200);
    const createdAppId = String(mongoCreateOk.data);
    expect(txCalls.at(-1)?.repos).not.toContain(S3TtlRepoToken);

    let hybridObAppId = createEntityId();
    const now = new Date();
    const mockObAppRow = {
      _id: hybridObAppId,
      parent_id: null,
      ancestor_ids: null,
      team_id: String(owner.teamId),
      tmb_id: String(owner.tmbId),
      name: 'hybrid-ob-app',
      type: AppTypeEnum.simple,
      version: 'v2',
      avatar: '/icon/logo.svg',
      intro: '',
      intro_is_null: 0,
      template_id: null,
      update_time: now,
      update_time_is_null: 0,
      create_time: now,
      modules_json: [],
      edges_json: [],
      chat_config_json: {},
      resource_refs_json: null,
      plugin_data_json: null,
      scheduled_trigger_config_json: null,
      scheduled_trigger_next_time: null,
      published_version_id: null,
      inherit_permission: 1,
      favourite: 0,
      quick: 0,
      is_pinned: 0,
      pinned_at: null,
      default_permission: null,
      inited: 1,
      delete_time: null
    };
    const mockObAppUpdates: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const mockObAppInserts: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const mockObVersionInserts: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const mockObS3TtlQueries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
    const mockObAiModelQueries: Array<{ sql: string; parameters: readonly unknown[] }> = [];

    await hybridRuntime.withHybridOceanBaseMongoRuntime(
      async () => {
        // AppRepoToken、ResourcePermissionRepoToken 与 AppVersionRepoToken 均已支持 OceanBase，
        // 静态头像空白应用创建应在混合模式下直接走 OB 事务成功提交，不依赖 S3TtlRepoToken。
        const staticOkCallIndex = txCalls.length;
        const staticOk = await Call(appCreateHandler, {
          auth: owner,
          body: {
            name: 'hybrid-static-app-ok',
            type: AppTypeEnum.simple,
            avatar: '/icon/logo.svg',
            nodes: []
          }
        });
        expect(staticOk.code, JSON.stringify(staticOk)).toBe(200);
        const staticOkAppId = String(staticOk.data);
        const staticOkTx = txCalls
          .slice(staticOkCallIndex)
          .find((c) => c.repos.includes(AppRepoToken));
        expect(staticOkTx).toBeDefined();
        expect(staticOkTx!.callbackRan).toBe(true);
        expect(staticOkTx!.repos).toEqual([
          TeamMemberRepoToken,
          AppRepoToken,
          ResourcePermissionRepoToken,
          AppVersionRepoToken
        ]);
        expect(staticOkTx!.repos).not.toContain(S3TtlRepoToken);
        expect(await countAppDocs({ name: 'hybrid-static-app-ok' })).toBe(0);
        if (hybridRuntime.hasRealOceanBase()) {
          const createdStaticApp = await injectRepo(AppRepoToken).findById({ id: staticOkAppId });
          expect(createdStaticApp?.name).toBe('hybrid-static-app-ok');
          expect(createdStaticApp?.avatar).toBe('/icon/logo.svg');
          const createdStaticVersion = await injectRepo(AppVersionRepoToken).findLatestByAppId({
            appId: staticOkAppId
          });
          expect(createdStaticVersion?.appId).toBe(staticOkAppId);
        } else {
          expect(mockObAppInserts).toHaveLength(1);
          expect(mockObVersionInserts).toHaveLength(1);
        }

        // 受管 S3 头像空白应用创建声明 [AppRepoToken, ResourcePermissionRepoToken, AppVersionRepoToken, S3TtlRepoToken]，
        // 四个仓储均已支持 OceanBase，应在混合模式下直接走 OB 事务成功提交并带 S3TtlRepoToken 参与刷新。
        // 仅在本子用例内挂载 S3AvatarSource 原型上的真实 TTL 方法，避免全局 mock 的 no-op refreshAvatar 跳过 s3_ttls 写入。
        const baseAvatarSource = getS3AvatarSource();
        const avatarSourceMock = vi.mocked(getS3AvatarSource);
        const origAvatarSourceImpl = avatarSourceMock.getMockImplementation();
        const wrappedAvatarSource: S3AvatarSource = Object.assign(Object.create(baseAvatarSource), {
          removeAvatarTTL: S3AvatarSource.prototype.removeAvatarTTL,
          scheduleAvatarDeletion: S3AvatarSource.prototype.scheduleAvatarDeletion,
          deleteAvatar: S3AvatarSource.prototype.deleteAvatar,
          refreshAvatar: S3AvatarSource.prototype.refreshAvatar
        });
        const refreshAvatarSpy = vi.spyOn(wrappedAvatarSource, 'refreshAvatar');
        avatarSourceMock.mockImplementation(() => wrappedAvatarSource);
        try {
          if (hybridRuntime.hasRealOceanBase()) {
            await registerS3TTL({
              key: managedAvatarKey,
              bucketName: 'public',
              expiredTime: new Date(Date.now() + 60_000)
            });
            expect(
              await findPendingS3TTLKeys({ keys: [managedAvatarKey], bucketName: 'public' })
            ).toEqual([managedAvatarKey]);
          }
          const s3OkCallIndex = txCalls.length;
          const s3TtlCountBefore = mockObS3TtlQueries.length;
          const appInsertCountBefore = mockObAppInserts.length;
          const versionInsertCountBefore = mockObVersionInserts.length;
          const s3CreateOk = await Call(appCreateHandler, {
            auth: owner,
            body: {
              name: 'hybrid-s3-app',
              type: AppTypeEnum.simple,
              avatar: managedAvatarUrl,
              nodes: []
            }
          });
          expect(s3CreateOk.code, JSON.stringify(s3CreateOk)).toBe(200);
          const s3CreateAppId = String(s3CreateOk.data);
          const s3CreateTx = txCalls
            .slice(s3OkCallIndex)
            .find((c) => c.repos.includes(S3TtlRepoToken));
          expect(s3CreateTx).toBeDefined();
          expect(s3CreateTx!.callbackRan).toBe(true);
          expect(s3CreateTx!.repos).toEqual([
            TeamMemberRepoToken,
            AppRepoToken,
            ResourcePermissionRepoToken,
            AppVersionRepoToken,
            S3TtlRepoToken
          ]);
          expect(refreshAvatarSpy).toHaveBeenCalledWith(
            managedAvatarUrl,
            undefined,
            expect.anything()
          );
          expect(await countAppDocs({ name: 'hybrid-s3-app' })).toBe(0);
          if (hybridRuntime.hasRealOceanBase()) {
            const createdS3App = await injectRepo(AppRepoToken).findById({ id: s3CreateAppId });
            expect(createdS3App?.name).toBe('hybrid-s3-app');
            expect(createdS3App?.avatar).toBe(managedAvatarUrl);
            const createdS3Version = await injectRepo(AppVersionRepoToken).findLatestByAppId({
              appId: s3CreateAppId
            });
            expect(createdS3Version?.appId).toBe(s3CreateAppId);
            expect(
              await findPendingS3TTLKeys({ keys: [managedAvatarKey], bucketName: 'public' })
            ).toEqual([]);
          } else {
            expect(mockObAppInserts).toHaveLength(appInsertCountBefore + 1);
            expect(mockObVersionInserts).toHaveLength(versionInsertCountBefore + 1);
            const s3TtlQueriesForCreate = mockObS3TtlQueries.slice(s3TtlCountBefore);
            expect(s3TtlQueriesForCreate.length).toBeGreaterThan(0);
            expect(
              s3TtlQueriesForCreate.some((q) =>
                q.sql.trim().toLowerCase().startsWith('delete from `s3_ttls`')
              )
            ).toBe(true);
          }
        } finally {
          refreshAvatarSpy.mockRestore();
          if (origAvatarSourceImpl) {
            avatarSourceMock.mockImplementation(origAvatarSourceImpl);
          }
        }

        // 未命中目录的模型引用需声明 AIModelRepoToken；五领域均支持 OceanBase 后，混合模式应随主事务路由至 OceanBase 完成已删模型点查并提交。
        const missingModelId = createEntityId();
        const filterResourcesSpy = vi
          .spyOn(resourcePerm, 'filterAuthorizedAppResources')
          .mockResolvedValueOnce([{ type: 'model', id: missingModelId }]);
        const missingModelCallIndex = txCalls.length;
        const appInsertCountBeforeMissing = mockObAppInserts.length;
        const aiModelQueryCountBefore = mockObAiModelQueries.length;
        try {
          const missingModelAppId = await onCreateApp({
            teamId: owner.teamId,
            tmbId: owner.tmbId,
            name: 'hybrid-missing-model-ok',
            type: AppTypeEnum.simple,
            avatar: managedAvatarUrl,
            copyAvatar: true,
            nodes: []
          });
          expect(typeof missingModelAppId).toBe('string');
          const missingModelTx = txCalls
            .slice(missingModelCallIndex)
            .find((c) => c.repos.includes(AIModelRepoToken));
          expect(missingModelTx).toBeDefined();
          expect(missingModelTx!.callbackRan).toBe(true);
          expect(missingModelTx!.repos).toEqual([
            TeamMemberRepoToken,
            AppRepoToken,
            ResourcePermissionRepoToken,
            AppVersionRepoToken,
            AIModelRepoToken,
            S3TtlRepoToken
          ]);
          expect(await countAppDocs({ name: 'hybrid-missing-model-ok' })).toBe(0);
          if (hybridRuntime.hasRealOceanBase()) {
            expect(
              (await injectRepo(AppRepoToken).findById({ id: String(missingModelAppId) }))?.name
            ).toBe('hybrid-missing-model-ok');
          } else {
            expect(mockObAppInserts).toHaveLength(appInsertCountBeforeMissing + 1);
            expect(mockObAiModelQueries.length).toBeGreaterThan(aiModelQueryCountBefore);
          }
        } finally {
          filterResourcesSpy.mockRestore();
        }

        if (hybridRuntime.hasRealOceanBase()) {
          const obApp = await injectRepo(AppRepoToken).create({
            data: {
              teamId: String(owner.teamId),
              tmbId: String(owner.tmbId),
              name: 'hybrid-ob-app',
              type: AppTypeEnum.simple,
              avatar: '/icon/logo.svg',
              version: 'v2',
              inheritPermission: true
            }
          });
          hybridObAppId = String(obApp._id);
          mockObAppRow._id = hybridObAppId;
        }

        // app/update 仅声明 [AppRepoToken, S3TtlRepoToken]，两者均已支持 OceanBase，应在混合模式下直接走 OB 事务成功提交。
        const updateCallIndex = txCalls.length;
        const updateOk = await Call(appUpdateHandler, {
          auth: owner,
          query: { appId: hybridObAppId },
          body: { name: 'hybrid-ob-updated', avatar: '' }
        });
        expect(updateOk.code).toBe(200);
        const updateTx = txCalls.slice(updateCallIndex);
        expect(updateTx).toHaveLength(1);
        expect(updateTx[0]?.repos).toEqual([AppRepoToken, S3TtlRepoToken]);
        expect(updateTx[0]?.callbackRan).toBe(true);
        if (hybridRuntime.hasRealOceanBase()) {
          expect((await injectRepo(AppRepoToken).findById({ id: hybridObAppId }))?.name).toBe(
            'hybrid-ob-updated'
          );
        } else {
          expect(mockObAppUpdates).toHaveLength(1);
          expect(mockObAppUpdates[0]?.parameters).toContainEqual(
            Buffer.from('hybrid-ob-updated', 'utf8')
          );
          expect(mockObAppUpdates[0]?.parameters).toContain(hybridObAppId);
        }
        expect((await findAppById(createdAppId))?.name).toBe('hybrid-static-app');

        // app/create 文件夹分支（无旧头像复制）仅依赖 [AppRepoToken, ResourcePermissionRepoToken]，移除 timeoutScope: 'commit' 后必须在 OB 事务中成功提交。
        const folderCallIndex = txCalls.length;
        const folderCreateOk = await Call(appCreateHandler, {
          auth: owner,
          body: {
            name: 'hybrid-ob-folder',
            type: AppTypeEnum.folder,
            nodes: []
          }
        });
        expect(folderCreateOk.code).toBe(200);
        const folderTx = txCalls.slice(folderCallIndex);
        expect(folderTx).toHaveLength(1);
        expect(folderTx[0]?.repos).toEqual([
          TeamMemberRepoToken,
          AppRepoToken,
          ResourcePermissionRepoToken
        ]);
        expect(folderTx[0]?.callbackRan).toBe(true);
        if (hybridRuntime.hasRealOceanBase()) {
          const createdFolder = await injectRepo(AppRepoToken).findById({
            id: String(folderCreateOk.data)
          });
          expect(createdFolder?.name).toBe('hybrid-ob-folder');
        }
      },
      {
        seededPermissionRows: [teamPermissionRow],
        owner: {
          userId: String(owner.userId),
          teamId: String(owner.teamId),
          tmbId: String(owner.tmbId)
        },
        mockObHandler: (query) => {
          const lowerSql = query.sql.trim().toLowerCase();
          if (lowerSql.startsWith('select')) {
            if (lowerSql.includes('`ai_models`')) {
              mockObAiModelQueries.push({ sql: query.sql, parameters: query.parameters });
              return { rows: [] };
            }
            if (lowerSql.includes('count(*)')) {
              return { rows: [{ total: '0' }] };
            }
            const whereClause = lowerSql.split(' where ')[1] ?? '';
            if (whereClause.includes('`_id`') && query.parameters.includes(hybridObAppId)) {
              return { rows: [mockObAppRow] };
            }
            return { rows: [] };
          }
          if (lowerSql.startsWith('insert into `apps`')) {
            mockObAppInserts.push({ sql: query.sql, parameters: query.parameters });
          } else if (lowerSql.startsWith('insert into `app_versions`')) {
            mockObVersionInserts.push({ sql: query.sql, parameters: query.parameters });
          } else if (lowerSql.includes('`s3_ttls`')) {
            mockObS3TtlQueries.push({ sql: query.sql, parameters: query.parameters });
          } else if (lowerSql.startsWith('update `apps`')) {
            mockObAppUpdates.push({ sql: query.sql, parameters: query.parameters });
          }
          return { rows: [], numAffectedRows: BigInt(1) };
        }
      }
    );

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

  it('retryDocumentTrainingWork and cancelDocumentTrainingTask statically declare S3TtlRepoToken and route through OceanBase in hybrid mode', async () => {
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

    await hybridRuntime.withHybridOceanBaseMongoRuntime(
      async () => {
        // OB-19/OB-20 后 retryDocumentTrainingWork 与 cancelDocumentTrainingTask 涉及的全部仓储均已支持 OceanBase；
        // 混合模式直接路由 OceanBase 事务（静态声明 S3TtlRepoToken），数据集未在 OB 种子时抛 409 且零 Mongo 写入。
        const { calls: resolveCalls } = spyOnWithMongoCommitTimeout();
        const retryResolveStart = resolveCalls.length;
        const retryStart = txCalls.length;
        await expect(
          retryDocumentTrainingWork({
            scope: { teamId, datasetId, collectionId: colIdNoRaw },
            taskId,
            edit: { q: 'updated plain text' }
          })
        ).rejects.toMatchObject({ name: ApiHttpError.name, statusCode: 409 });
        const retryResolve = resolveCalls
          .slice(retryResolveStart)
          .find((call) => call.repos.includes(S3TtlRepoToken));
        expect(retryResolve).toBeDefined();
        expect(retryResolve?.error).toBeUndefined();
        expect(txCalls.slice(retryStart)).toHaveLength(1);
        expect(txCalls.at(-1)?.callbackRan).toBe(true);
        expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);
        expect((await findDatasetDataDocById(taskId))?.q).toBe('failed text');

        const cancelNoRawStart = txCalls.length;
        await expect(
          cancelDocumentTrainingTask({
            scope: { teamId, datasetId, collectionId: colIdNoRaw },
            taskId: colIdNoRaw
          })
        ).rejects.toMatchObject({ name: ApiHttpError.name, statusCode: 409 });
        expect(txCalls.slice(cancelNoRawStart)).toHaveLength(1);
        expect(txCalls.at(-1)?.callbackRan).toBe(true);
        expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);

        const cancelWithRawStart = txCalls.length;
        await expect(
          cancelDocumentTrainingTask({
            scope: { teamId, datasetId, collectionId: colIdWithRaw },
            taskId: colIdWithRaw
          })
        ).rejects.toMatchObject({ name: ApiHttpError.name, statusCode: 409 });
        expect(txCalls.slice(cancelWithRawStart)).toHaveLength(1);
        expect(txCalls.at(-1)?.callbackRan).toBe(true);
        expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);
      },
      {
        mockObHandler: (query) =>
          query.sql.trimStart().toLowerCase().startsWith('select')
            ? { rows: [] }
            : { rows: [], numAffectedRows: BigInt(0) }
      }
    );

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

    const mockDatasetDataChildRow = {
      dataset_data_id: dataId,
      seq: 0,
      team_id: teamId,
      dataset_id: datasetId,
      collection_id: collectionId,
      index_type: DatasetDataIndexTypeEnum.default,
      vector_id: 'sys-vec-1',
      index_text: 'plain initial q'
    };
    const mockDatasetDataJoinedRow = {
      _id: dataId,
      team_id: teamId,
      tmb_id: tmbId,
      dataset_id: datasetId,
      collection_id: collectionId,
      q: 'plain initial q',
      a: '',
      image_id: null,
      image_desc_map: null,
      metadata: null,
      history: null,
      oldest_history_time: null,
      draft_indexes: null,
      create_time: chunkDoc.updateTime,
      update_time: chunkDoc.updateTime,
      chunk_index: 0,
      index_status: null,
      index_error: null,
      index_error_msg: null,
      training_index_size: null,
      synonym_version: null,
      synonym_rebuilding_version: null,
      dataset_data_id: mockDatasetDataChildRow.dataset_data_id,
      seq: mockDatasetDataChildRow.seq,
      index_type: mockDatasetDataChildRow.index_type,
      vector_id: mockDatasetDataChildRow.vector_id,
      index_text: mockDatasetDataChildRow.index_text
    };

    await hybridRuntime.withHybridOceanBaseMongoRuntime(
      async () => {
        // OB-19/OB-20 后 DatasetRepoToken / DatasetCollectionRepoToken / DatasetDataRepoToken / VectorTaskRepoToken / S3TtlRepoToken 均已支持 OceanBase；
        // 混合模式下在真实 OB 中写入数据集/集合/分块并校验 S3TtlRepoToken 条件声明及并发图片保护。
        if (hybridRuntime.hasRealOceanBase()) {
          await injectRepo(DatasetRepoToken).create({
            data: { _id: datasetId, teamId, tmbId, name: 'data-index-boundary-ob' }
          });
          await injectRepo(DatasetCollectionRepoToken).createMany({
            items: [
              {
                _id: collectionId,
                teamId,
                tmbId,
                datasetId,
                name: 'data-index-collection-ob',
                nameSortKey: buildDatasetCollectionNameSortKey('data-index-collection-ob'),
                type: DatasetCollectionTypeEnum.virtual,
                chunkImagePrefixId
              }
            ]
          });
          await injectRepo(DatasetDataRepoToken).createMany({
            items: [
              {
                _id: dataId,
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
                updateTime: chunkDoc.updateTime
              }
            ]
          });
        }

        const resolveCalls = spyOnWithMongoCommitTimeout();
        try {
          // 1. 纯文本自定义索引省略 S3TtlRepoToken 并直接路由 OceanBase 事务。
          const plainResolveStart = resolveCalls.calls.length;
          const plainTxStart = txCalls.length;
          const plainIndexRes = await createDatasetDataIndex({
            data: baseDataItem,
            type: DatasetDataIndexTypeEnum.custom,
            text: 'plain custom index',
            model: embeddingModel
          });
          expect(plainIndexRes.index.text).toBe('plain custom index');
          const plainResolve = resolveCalls.calls
            .slice(plainResolveStart)
            .find((call) => call.repos.includes(DatasetCollectionRepoToken));
          expect(plainResolve?.error).toBeUndefined();
          expect(plainResolve?.repos).not.toContain(S3TtlRepoToken);
          expect(txCalls.slice(plainTxStart)).toHaveLength(1);
          expect(txCalls.at(-1)?.callbackRan).toBe(true);
          expect(txCalls.at(-1)?.repos).toContain(DatasetDataRepoToken);
          expect(txCalls.at(-1)?.repos).not.toContain(S3TtlRepoToken);

          // 2. 含 chunk image 的自定义索引声明 S3TtlRepoToken 并路由 OceanBase 事务。
          const customImgResolveStart = resolveCalls.calls.length;
          const customImgStart = txCalls.length;
          const latestObDoc = hybridRuntime.hasRealOceanBase()
            ? await injectRepo(DatasetDataRepoToken).findById({ id: dataId })
            : null;
          const customImgRes = await createDatasetDataIndex({
            data: {
              ...baseDataItem,
              updateTime: latestObDoc?.updateTime ?? baseDataItem.updateTime,
              indexes: latestObDoc?.indexes ?? baseDataItem.indexes
            },
            type: DatasetDataIndexTypeEnum.custom,
            text: `custom img ![img](${chunkImageKey})`,
            model: embeddingModel
          });
          expect(customImgRes.index.text).toBe(`custom img ![img](${chunkImageKey})`);
          const customImgResolve = resolveCalls.calls
            .slice(customImgResolveStart)
            .find((call) => call.repos.includes(S3TtlRepoToken));
          expect(customImgResolve?.error).toBeUndefined();
          expect(txCalls.slice(customImgStart)).toHaveLength(1);
          expect(txCalls.at(-1)?.callbackRan).toBe(true);
          expect(txCalls.at(-1)?.repos).toContain(S3TtlRepoToken);
        } finally {
          resolveCalls.restore();
        }
      },
      {
        mockObHandler: (query) => {
          const sqlLower = query.sql.trimStart().toLowerCase();
          if (sqlLower.startsWith('select') && sqlLower.includes('utc_timestamp(3)')) {
            return { rows: [{ now_utc: new Date() }] };
          }
          if (sqlLower.startsWith('select')) {
            if (query.sql.includes('from `datasets`')) {
              return {
                rows: [
                  {
                    _id: datasetId,
                    team_id: teamId,
                    vector_model: embeddingModel.modelId,
                    vector_model_id: embeddingModel.modelId,
                    delete_time: null,
                    rebuild_task_run_id: null
                  }
                ]
              };
            }
            if (query.sql.includes('from `dataset_collections`')) {
              return {
                rows: [
                  {
                    _id: collectionId,
                    team_id: teamId,
                    dataset_id: datasetId,
                    delete_time: null,
                    training_parse_status: null,
                    chunk_image_prefix_id: chunkImagePrefixId
                  }
                ]
              };
            }
            if (query.sql.includes('from `dataset_datas`')) {
              return { rows: [mockDatasetDataJoinedRow] };
            }
            if (query.sql.includes('from `dataset_data_indexes`')) {
              return { rows: [mockDatasetDataChildRow] };
            }
            return { rows: [] };
          }
          return { rows: [], numAffectedRows: BigInt(1) };
        }
      }
    );

    // 3. 纯 Mongo 模式下：纯文本自定义索引成功写入、并发图片索引变更抛出可重试冲突、含 chunk image 自定义索引正常写入。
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

    const origInjectRepoMongo = dalContainer.injectRepo;
    const persistSpyMongo = vi.spyOn(inlineImageEntity, 'persistChunkImageReferences');
    const updateSysSpyMongo = vi.fn();
    let injectedConcurrentAdditionMongo = false;
    const injectDataRepoSpyMongo = vi.spyOn(dalContainer, 'injectRepo').mockImplementation(((
      token: typeof DatasetDataRepoToken
    ) => {
      const repo = origInjectRepoMongo(token);
      if (token !== DatasetDataRepoToken) return repo;
      return new Proxy(repo, {
        get(target, prop, receiver) {
          if (prop === 'updateSystemIndexesAndContent') {
            return (...args: Parameters<typeof target.updateSystemIndexesAndContent>) => {
              updateSysSpyMongo(...args);
              return target.updateSystemIndexesAndContent(...args);
            };
          }
          if (prop === 'findEditSnapshotById') {
            return async (args: Parameters<typeof target.findEditSnapshotById>[0]) => {
              const snapshot = await target.findEditSnapshotById(args);
              if (!args.tx && !injectedConcurrentAdditionMongo) {
                injectedConcurrentAdditionMongo = true;
                await target.prependCustomIndex({
                  id: dataId,
                  newIndex: {
                    type: DatasetDataIndexTypeEnum.custom,
                    dataId: 'concurrent-chunk-img-vec-mongo',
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
    expect(updateSysSpyMongo).not.toHaveBeenCalled();
    expect(persistSpyMongo).not.toHaveBeenCalled();
    expect((await findDatasetDataDocById(dataId))?.q).toBe('plain initial q');
    persistSpyMongo.mockRestore();
    injectDataRepoSpyMongo.mockRestore();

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
