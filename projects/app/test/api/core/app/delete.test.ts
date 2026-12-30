import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { describe, expect, it, beforeEach, vi, afterEach } from 'vitest';
import type { ApiRequestProps } from '@fastgpt/next/type';
import type { Job, Queue, QueueOptions } from '@fastgpt/dal/redis/bullmq/types';
import type { AppDeleteJobData } from '@fastgpt/service/core/app/delete';
import { addAppDeleteJob } from '@fastgpt/service/core/app/delete';
import { appDeleteProcessor } from '@fastgpt/service/core/app/delete/processor';
import { deleteApp } from '@/service/core/app/delete';
import handler from '@/pages/api/core/app/del';
import { createNextHttpContext } from '@test/utils/httpFixture';
import {
  APP_COLLECTION_NAME,
  countAppDocs,
  deleteAppDocs,
  deleteOneAppDoc,
  findOneAppDoc,
  getAppCollection,
  insertAppDoc,
  updateManyAppDocs,
  updateOneAppDoc
} from '@test/utils/appFixture';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';
import { getRootUser, getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppLogKeysRepoToken } from '@fastgpt/dal/db/repos/appLogKeys/repo';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { ScheduledTaskRepoToken } from '@fastgpt/dal/db/repos/scheduledTask/repo';
import { AppLogKeysEnum } from '@fastgpt/global/core/app/logs/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import updateLogKeys from '@/pages/api/core/app/logs/updateLogKeys';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { clearChatCollection, countChatDocs, insertChatDoc } from '@test/utils/chatFixture';
import {
  clearChatItemCollection,
  countChatItemDocs,
  insertChatItemDoc
} from '@test/utils/chatItemFixture';
import {
  clearChatItemResponseCollection,
  countChatItemResponseDocs,
  insertChatItemResponseDocs
} from '@test/utils/chatItemResponseFixture';
import {
  countAppVersionDocs,
  createAppVersionDoc,
  deleteAppVersionDocs
} from '@test/utils/appVersionFixture';
import { countOpenApiDocs } from '@test/utils/openApiFixture';
import { countOutLinksByAppId } from '@test/utils/outLinkFixture';
import { chatInputGuideService } from '@fastgpt/service/core/chat/inputGuide/service';
import { ChatFavouriteAppRepoToken } from '@fastgpt/dal/db/repos/chatFavouriteApp/repo';
import { ChatSettingRepoToken } from '@fastgpt/dal/db/repos/chatSetting/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  countResourcePermissionDocs,
  deleteResourcePermissionDocs,
  insertResourcePermissionDoc
} from '@test/utils/resourcePermissionFixture';
import { OwnerRoleVal, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { appLogKeysService } from '@fastgpt/service/core/app/logs/logKeysService';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { appRecordService } from '@fastgpt/service/core/app/record/service';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { processError } from '@fastgpt/service/common/response';
import {
  MAX_SYNC_DELETE_AFFECTED_ROWS,
  SyncDeleteLimitExceededError
} from '@fastgpt/service/core/app/syncDeleteLimit';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import * as dbTransaction from '@fastgpt/dal/db/transaction';
import type { createMockOceanBaseKysely } from '@fastgpt/dal/db/testing';
import {
  restoreMongoRuntime,
  withHybridOceanBaseMongoRuntime,
  type SeededPermissionRow
} from '#fastgpt/app/test/utils/hybridAuthOceanBaseFixture';

type AppDeleteQueueAdd = (
  name: Parameters<Queue<AppDeleteJobData>['add']>[0],
  data: Parameters<Queue<AppDeleteJobData>['add']>[1],
  opts?: Parameters<Queue<AppDeleteJobData>['add']>[2]
) => Promise<Pick<Job<AppDeleteJobData>, 'id'>>;

type AppDeleteQueueStub = {
  add: AppDeleteQueueAdd;
};

const queueMocks = vi.hoisted(() => ({
  getQueue:
    vi.fn<(name: QueueNames, opts?: Omit<QueueOptions, 'connection'>) => AppDeleteQueueStub>(),
  getWorker: vi.fn()
}));

const createMockAppDeleteQueue = (jobId: string): AppDeleteQueueStub => {
  const queue: AppDeleteQueueStub = {
    add: vi.fn<AppDeleteQueueAdd>().mockResolvedValue({ id: jobId })
  };
  queueMocks.getQueue.mockReturnValue(queue);
  return queue;
};

// Mock dependencies for queue functionality
vi.mock('@fastgpt/dal/redis/bullmq', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/redis/bullmq')>();
  const bullMQ = {
    getQueue: queueMocks.getQueue,
    getWorker: queueMocks.getWorker
  };

  return {
    ...actual,
    bullMQ,
    appDeleteMQService: {
      addJob: (data: AppDeleteJobData) =>
        bullMQ
          .getQueue(actual.QueueNames.appDelete, {
            defaultJobOptions: {
              attempts: 10,
              backoff: {
                type: 'exponential',
                delay: 5000
              },
              removeOnComplete: true,
              removeOnFail: { count: 10000 }
            }
          })
          .add('delete_app', data, {
            jobId: `${data.teamId}-${data.appId}`,
            delay: 1000
          })
    },
    QueueNames: actual.QueueNames
  };
});

// Mock S3 and image removal functions
vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  getS3ChatSource: () => ({
    scheduleChatFilesDeletionByPrefix: vi.fn().mockResolvedValue([])
  })
}));

vi.mock('@fastgpt/service/common/file/image/controller', () => ({
  removeImageByPath: vi.fn().mockResolvedValue(undefined)
}));

// Import mocked modules for type access
import { QueueNames } from '@fastgpt/dal/redis/bullmq';

const mockGetQueue = queueMocks.getQueue;

describe('App Delete Queue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('addAppDeleteJob', () => {
    it('should add job to queue with correct parameters', async () => {
      const mockQueue = createMockAppDeleteQueue('job-123');

      const jobData: AppDeleteJobData = {
        teamId: 'team-123',
        appId: 'app-123'
      };

      const result = await addAppDeleteJob(jobData);

      expect(mockGetQueue).toHaveBeenCalledWith(QueueNames.appDelete, {
        defaultJobOptions: {
          attempts: 10,
          backoff: {
            type: 'exponential',
            delay: 5000
          },
          removeOnComplete: true,
          removeOnFail: { count: 10000 }
        }
      });

      expect(mockQueue.add).toHaveBeenCalledWith('delete_app', jobData, {
        jobId: 'team-123-app-123',
        delay: 1000
      });

      expect(result).toEqual({ id: 'job-123' });
    });

    it('should use correct jobId format for preventing duplicates', async () => {
      const mockQueue = createMockAppDeleteQueue('job-456');

      const jobData: AppDeleteJobData = {
        teamId: 'team-xyz',
        appId: 'app-abc'
      };

      await addAppDeleteJob(jobData);

      expect(mockQueue.add).toHaveBeenCalledWith(
        'delete_app',
        jobData,
        expect.objectContaining({
          jobId: 'team-xyz-app-abc'
        })
      );
    });
  });
});

describe('App Delete API Integration', () => {
  let rootUser: Awaited<ReturnType<typeof getRootUser>>;

  beforeEach(async () => {
    // Get root user for testing
    rootUser = await getRootUser();
  });

  afterEach(async () => {
    await restoreMongoRuntime();
  });

  it('should successfully delete an app and mark it for deletion', async () => {
    // Create a test app first
    const testApp = await insertAppDoc({
      name: 'Test App for Deletion',
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      type: AppTypeEnum.simple
    });

    // Create a share link for this app
    await injectRepo(OutLinkRepoToken).create({
      data: {
        appId: String(testApp._id),
        teamId: String(rootUser.teamId),
        tmbId: String(rootUser.tmbId),
        name: 'Test Share Link',
        shareId: `test_share_${Date.now()}`,
        type: PublishChannelEnum.share,
        allowAnonymous: true
      }
    });
    expect(await countOutLinksByAppId(testApp._id)).toBe(1);

    // Create favourite app
    const chatFavouriteAppRepo = injectRepo(ChatFavouriteAppRepoToken);
    const chatSettingRepo = injectRepo(ChatSettingRepoToken);
    await chatFavouriteAppRepo.upsertManyByTeamAndApp({
      teamId: String(rootUser.teamId),
      items: [{ appId: String(testApp._id), order: 0 }]
    });
    expect(
      await chatFavouriteAppRepo.listAppIdsByTeam({ teamId: String(rootUser.teamId) })
    ).toContain(String(testApp._id));

    // Add to quick apps
    await chatSettingRepo.deleteByTeam({ teamId: String(rootUser.teamId) });
    await chatSettingRepo.create({
      data: {
        teamId: String(rootUser.teamId),
        appId: createEntityId(),
        quickAppIds: [String(testApp._id)]
      }
    });
    const settingBefore = await chatSettingRepo.findByTeam({ teamId: String(rootUser.teamId) });
    expect(settingBefore?.quickAppIds).toContain(String(testApp._id));

    // Add to MCP key apps
    const mcpKeyRepo = injectRepo(McpKeyRepoToken);
    const mcpKey = await mcpKeyRepo.create({
      data: {
        name: 'Test MCP Key',
        teamId: rootUser.teamId,
        tmbId: rootUser.tmbId,
        apps: [
          {
            appId: String(testApp._id),
            appName: 'Test App',
            toolName: 'testTool',
            description: 'Test Tool'
          }
        ]
      }
    });
    expect((await mcpKeyRepo.findById({ id: mcpKey._id }))?.apps.map((a) => a.appId)).toContain(
      String(testApp._id)
    );

    // Record app usage so delete API verifies app_records cleanup end-to-end
    await appRecordService.recordUsage({
      appId: String(testApp._id),
      tmbId: rootUser.tmbId,
      teamId: rootUser.teamId
    });
    expect(
      (await appRecordService.findRecentByMember({ tmbId: rootUser.tmbId })).map((r) => r.appId)
    ).toContain(String(testApp._id));

    // Mock the queue to avoid actual background deletion
    const mockQueue = createMockAppDeleteQueue('job-123');

    // Call the delete API
    const result = await Call(handler, {
      auth: rootUser,
      query: { appId: String(testApp._id) }
    });

    expect(result.code).toBe(200);
    expect(Array.isArray(result.data)).toBe(true);

    // Verify the app is marked for deletion
    const deletedApp = await findOneAppDoc({ _id: testApp._id });
    expect(deletedApp?.deleteTime).not.toBeNull();

    // Verify external/quick refs and app_records are removed immediately without waiting for queue processing
    expect(
      (await appRecordService.findRecentByMember({ tmbId: rootUser.tmbId })).map((r) => r.appId)
    ).not.toContain(String(testApp._id));
    expect(await countOutLinksByAppId(testApp._id)).toBe(0);
    expect(
      await chatFavouriteAppRepo.listAppIdsByTeam({ teamId: String(rootUser.teamId) })
    ).not.toContain(String(testApp._id));
    const settingAfter = await chatSettingRepo.findByTeam({ teamId: String(rootUser.teamId) });
    expect(settingAfter?.quickAppIds).not.toContain(String(testApp._id));
    expect((await mcpKeyRepo.findById({ id: mcpKey._id }))?.apps.map((a) => a.appId)).not.toContain(
      String(testApp._id)
    );

    // Verify queue job was added
    expect(mockQueue.add).toHaveBeenCalledWith(
      'delete_app',
      {
        teamId: rootUser.teamId,
        appId: String(testApp._id)
      },
      {
        jobId: `${rootUser.teamId}-${testApp._id}`,
        delay: 1000
      }
    );

    // Cleanup
    await deleteOneAppDoc({ _id: testApp._id });
    await mcpKeyRepo.deleteById({ id: mcpKey._id });
  });

  it('soft-deletes and hard-deletes a folder subtree containing legacy unknown-type or nameless children', async () => {
    const folder = await insertAppDoc({
      name: 'Legacy Subtree Folder',
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      type: AppTypeEnum.folder
    });
    const legacyChildId = new Types.ObjectId();
    await connectionMongo.connection.db!.collection(APP_COLLECTION_NAME).insertOne({
      _id: legacyChildId,
      parentId: folder._id,
      teamId: new Types.ObjectId(rootUser.teamId),
      type: 'legacy_custom_app',
      deleteTime: null
    });

    createMockAppDeleteQueue('job-legacy-subtree');

    const delRes = await Call(handler, {
      auth: rootUser,
      query: { appId: String(folder._id) }
    });
    expect(delRes.code).toBe(200);
    expect(delRes.data).toEqual([String(legacyChildId)]);

    await appDeleteProcessor({
      data: { teamId: rootUser.teamId, appId: String(folder._id) }
    });

    expect(await findOneAppDoc({ _id: folder._id })).toBeNull();
    expect(await findOneAppDoc({ _id: legacyChildId })).toBeNull();
  });

  it('should handle folder deletion correctly', async () => {
    // Create a folder
    const testFolder = await insertAppDoc({
      name: 'Test Folder',
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      type: AppTypeEnum.folder,
      parentId: null
    });

    // Create a child app in the folder
    const childApp = await insertAppDoc({
      name: 'Child App',
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      type: AppTypeEnum.simple,
      parentId: testFolder._id
    });

    // Mock the queue
    createMockAppDeleteQueue('job-folder');

    // Call the delete API
    const result = await Call(handler, {
      auth: rootUser,
      query: { appId: String(testFolder._id) }
    });

    expect(result.code).toBe(200);
    expect(Array.isArray(result.data)).toBe(true);

    // Folders should not be included in the response
    const deletedAppIds = result.data as string[];
    expect(deletedAppIds).not.toContain(String(testFolder._id));
    expect(deletedAppIds).toContain(String(childApp._id));

    // Cleanup
    await mongoSessionRun(async (session) => {
      await getAppCollection().deleteOne({ _id: testFolder._id }, { session });
      await getAppCollection().deleteOne({ _id: childApp._id }, { session });
    });
  });

  it('should immediately remove system tool association when deleting a workflow tool app', async () => {
    const workflowToolApp = await insertAppDoc({
      name: 'Workflow Tool App for API Delete',
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      type: AppTypeEnum.workflowTool
    });
    const pluginId = `commercial-api-delete-test-${Date.now()}`;

    const systemPluginToolRepo = injectRepo(SystemPluginToolRepoToken);
    await systemPluginToolRepo.create({
      data: {
        pluginId,
        customConfig: {
          name: 'API Delete System Workflow Tool',
          version: 'test-version',
          associatedPluginId: String(workflowToolApp._id)
        }
      }
    });

    createMockAppDeleteQueue('job-workflow-tool');

    const result = await Call(handler, {
      auth: rootUser,
      query: { appId: String(workflowToolApp._id) }
    });

    expect(result.code).toBe(200);

    const systemTool = await systemPluginToolRepo.findByPluginId({ pluginId });
    expect(systemTool).not.toBeNull();
    expect(systemTool?.customConfig?.associatedPluginId).toBeUndefined();

    await connectionMongo.connection.db?.collection('system_plugin_tools').deleteOne({ pluginId });
    await deleteOneAppDoc({ _id: workflowToolApp._id });
  });

  it('rejects over-limit deleteApp before marking deleted or enqueueing cleanup', async () => {
    const testApp = await insertAppDoc({
      name: 'Over-Limit Delete API App',
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      type: AppTypeEnum.simple
    });
    const appId = String(testApp._id);
    const mcpKeyRepo = injectRepo(McpKeyRepoToken);
    const appRefCount = MAX_SYNC_DELETE_AFFECTED_ROWS - 1;
    const mcpKey = await mcpKeyRepo.create({
      data: {
        name: 'Over-Limit Delete API MCP',
        teamId: rootUser.teamId,
        tmbId: rootUser.tmbId,
        apps: Array.from({ length: appRefCount }, (_, index) => ({
          appId,
          toolName: `tool-${index}`,
          description: `desc-${index}`
        }))
      }
    });
    const mockQueue = createMockAppDeleteQueue('job-over-limit');

    const result = await Call(handler, {
      auth: rootUser,
      query: { appId }
    });

    expect(result.code).toBe(500);
    expect(result.error).toBeInstanceOf(SyncDeleteLimitExceededError);
    const error = result.error as SyncDeleteLimitExceededError;
    expect(error.displayMessage).toBe(i18nT('common:api_error.sync_delete_limit_exceeded'));
    expect(processError({ error })).toMatchObject({
      code: 400,
      httpStatus: 400,
      message: i18nT('common:api_error.sync_delete_limit_exceeded')
    });
    expect((await findOneAppDoc({ _id: testApp._id }))?.deleteTime).toBeNull();
    expect((await mcpKeyRepo.findById({ id: mcpKey._id }))?.apps).toHaveLength(appRefCount);
    expect(mockQueue.add).not.toHaveBeenCalled();

    await deleteOneAppDoc({ _id: testApp._id });
    await mcpKeyRepo.deleteById({ id: mcpKey._id });
  });

  it('should handle non-existent app gracefully', async () => {
    const nonExistentId = '507f1f77bcf86cd799439011';

    const result = await Call(handler, {
      auth: rootUser,
      query: { appId: nonExistentId }
    });

    expect(result.code).toBe(500);
    expect(result.error).toBe('appUnExist');
  });

  it('executes deleteApp inside OceanBase transaction in OceanBase+fallbackMongo hybrid mode without touching Mongo, and completes normally after restoring Mongo mode', async () => {
    const teamId = String(rootUser.teamId);
    const tmbId = String(rootUser.tmbId);
    const testApp = await insertAppDoc({
      name: 'Hybrid Mode Protected App',
      teamId,
      tmbId,
      type: AppTypeEnum.simple
    });
    const appId = String(testApp._id);

    const outLinkRepo = injectRepo(OutLinkRepoToken);
    const openApiRepo = injectRepo(OpenApiRepoToken);
    const chatFavouriteAppRepo = injectRepo(ChatFavouriteAppRepoToken);
    const chatSettingRepo = injectRepo(ChatSettingRepoToken);
    const memberGroupRepo = injectRepo(MemberGroupRepoToken);
    const mcpKeyRepo = injectRepo(McpKeyRepoToken);
    const defaultGroup = await memberGroupRepo.ensureDefaultGroup({ teamId });

    await outLinkRepo.create({
      data: {
        appId,
        teamId,
        tmbId,
        name: 'Hybrid Share Link',
        shareId: `hybrid_share_${Date.now()}`,
        type: PublishChannelEnum.share,
        allowAnonymous: true
      }
    });
    await openApiRepo.create({
      data: {
        type: ApiKeyTypeEnum.app,
        appId,
        teamId,
        tmbId,
        apiKey: `hybrid_api_${Date.now()}`
      }
    });
    await chatFavouriteAppRepo.upsertManyByTeamAndApp({
      teamId,
      items: [{ appId, order: 0 }]
    });
    await chatSettingRepo.deleteByTeam({ teamId });
    await chatSettingRepo.create({
      data: {
        teamId,
        appId: createEntityId(),
        quickAppIds: [appId]
      }
    });
    const mcpKey = await mcpKeyRepo.create({
      data: {
        name: 'Hybrid MCP Key',
        teamId,
        tmbId,
        apps: [
          {
            appId,
            appName: 'Hybrid App',
            toolName: 'hybridTool',
            description: 'Hybrid Tool'
          }
        ]
      }
    });
    await appRecordService.recordUsage({ appId, tmbId, teamId });

    const mockQueue = createMockAppDeleteQueue('job-hybrid-reject');

    const { req: baseReq } = createNextHttpContext();
    const req: ApiRequestProps = Object.assign(baseReq, {
      auth: rootUser
    });

    const appPermissionRow: SeededPermissionRow = {
      _id: createEntityId(),
      team_id: teamId,
      resource_type: PerResourceTypeEnum.app,
      resource_id: appId,
      resource_name: '',
      collaborator_type: 'tmb',
      collaborator_id: tmbId,
      permission: OwnerRoleVal
    };
    const mockAppRow = {
      _id: appId,
      parent_id: null,
      ancestor_ids: null,
      team_id: teamId,
      tmb_id: tmbId,
      name: testApp.name,
      type: testApp.type,
      version: 'v2',
      avatar: testApp.avatar,
      intro: null,
      template_id: null,
      update_time: testApp.updateTime ?? null,
      create_time: testApp.createTime ?? new Date(),
      modules_json: [],
      edges_json: [],
      chat_config_json: {},
      resource_refs_json: null,
      plugin_data_json: null,
      scheduled_trigger_config_json: null,
      scheduled_trigger_next_time: null,
      published_version_id: null,
      model_issues_json: null,
      inherit_permission: 1,
      favourite: 0,
      quick: 0,
      is_pinned: 0,
      pinned_at: null,
      default_permission: null,
      inited: 1,
      delete_time: null
    };
    // 复用共享混库夹具处理 5 张鉴权表；DELETE_APP_TX_REPOS 全部仓储已迁入 OceanBase，验证完整删除事务走 OceanBase 且不触碰 Mongo。
    const obQueries: string[] = [];
    const mockObHandler: Parameters<typeof createMockOceanBaseKysely>[0] = (query) => {
      obQueries.push(query.sql);
      const lowerSql = query.sql.trim().toLowerCase();
      if (lowerSql.startsWith('select')) {
        if (lowerSql.includes('count(')) {
          return {
            rows: [
              {
                cnt: '0',
                count: '0',
                total: '0',
                app_key_count: '0',
                app_key_tag_count: '0',
                favourite_count: '0',
                favourite_tag_count: '0',
                setting_count: '0',
                quick_app_count: '0',
                key_count: '0',
                app_ref_count: '0'
              }
            ]
          };
        }
        if (lowerSql.includes('from `apps`')) {
          const whereClause = lowerSql.split(' where ')[1] ?? '';
          if (whereClause.includes('`parent_id`') || whereClause.includes('`type`')) {
            return { rows: [] };
          }
          if (whereClause.includes('`_id`')) {
            return { rows: [mockAppRow] };
          }
        }
        return { rows: [] };
      }
      return {
        rows: [],
        numAffectedRows: 1n,
        numUpdatedRows: 1n,
        numChangedRows: 1n,
        numDeletedRows: 1n
      };
    };
    const txSpy = vi.spyOn(dbTransaction, 'runInTransaction');
    const mongoStartSessionSpy = vi.spyOn(connectionMongo, 'startSession');

    try {
      await withHybridOceanBaseMongoRuntime(
        async () => {
          expect(getDbRuntime().dialect).toBe('oceanbase');
          expect(getDbRuntime('mongo').dialect).toBe('mongo');

          const obDeletedIds = await deleteApp({ req, appId });
          expect(obDeletedIds).toEqual([appId]);

          expect(txSpy).toHaveBeenCalledTimes(1);
          expect(txSpy.mock.calls[0]?.[1]?.timeoutScope).not.toBe('commit');
          expect(mongoStartSessionSpy).not.toHaveBeenCalled();
          expect(
            obQueries.some((sqlText) => /update\s+`apps`\s+set\s+`delete_time`/i.test(sqlText))
          ).toBe(true);
          expect(obQueries.some((sqlText) => /delete\s+from\s+`outlinks`/i.test(sqlText))).toBe(
            true
          );
          expect(mockQueue.add).toHaveBeenCalledTimes(1);
          expect(mockQueue.add).toHaveBeenCalledWith(
            'delete_app',
            { teamId, appId },
            { jobId: `${teamId}-${appId}`, delay: 1000 }
          );

          // 混合模式下删除事务全程运行在 OceanBase 侧，Mongo 侧测试文档零修改。
          expect((await findOneAppDoc({ _id: testApp._id }))?.deleteTime).toBeNull();
          expect(await countOutLinksByAppId(testApp._id)).toBe(1);
          expect(await countOpenApiDocs({ appId })).toBe(1);
        },
        {
          defaultGroup,
          seededPermissionRows: [appPermissionRow],
          owner: { userId: rootUser.userId, teamId, tmbId },
          ownerOptions: { memberName: 'Root', teamName: 'Root Team', username: 'root' },
          mockObHandler
        }
      );

      vi.mocked(mockQueue.add).mockClear();

      // 切回 Mongo 模式后，先核实双引擎仓储中原本的 Mongo 测试数据同样未被修改，再验证完整删除流程正常通过。
      expect(await chatFavouriteAppRepo.listAppIdsByTeam({ teamId })).toContain(appId);
      expect((await chatSettingRepo.findByTeam({ teamId }))?.quickAppIds).toContain(appId);
      expect((await mcpKeyRepo.findById({ id: mcpKey._id }))?.apps.map((a) => a.appId)).toContain(
        appId
      );
      expect((await appRecordService.findRecentByMember({ tmbId })).map((r) => r.appId)).toContain(
        appId
      );

      const deletedIds = await deleteApp({ req, appId });
      expect(deletedIds).toEqual([appId]);
      expect((await findOneAppDoc({ _id: testApp._id }))?.deleteTime).not.toBeNull();
      expect(await countOutLinksByAppId(testApp._id)).toBe(0);
      expect(await countOpenApiDocs({ appId })).toBe(0);
      expect(await chatFavouriteAppRepo.listAppIdsByTeam({ teamId })).not.toContain(appId);
      expect((await chatSettingRepo.findByTeam({ teamId }))?.quickAppIds).not.toContain(appId);
      expect(
        (await mcpKeyRepo.findById({ id: mcpKey._id }))?.apps.map((a) => a.appId)
      ).not.toContain(appId);
      expect(
        (await appRecordService.findRecentByMember({ tmbId })).map((r) => r.appId)
      ).not.toContain(appId);
      expect(mockQueue.add).toHaveBeenCalledTimes(1);
      expect(mockQueue.add).toHaveBeenCalledWith(
        'delete_app',
        { teamId, appId },
        { jobId: `${teamId}-${appId}`, delay: 1000 }
      );
    } finally {
      txSpy.mockRestore();
      mongoStartSessionSpy.mockRestore();
      await deleteOneAppDoc({ _id: testApp._id });
      await outLinkRepo.deleteByTeamAndApps({ teamId, appIds: [appId] });
      await openApiRepo.deleteAppKeysByApps({ teamId, appIds: [appId] });
      await chatFavouriteAppRepo.deleteByTeamAndApps({ teamId, appIds: [appId] });
      await chatSettingRepo.deleteByTeam({ teamId });
      await mcpKeyRepo.deleteById({ id: mcpKey._id });
      await appRecordService.deleteByTeamAndAppIds({ teamId, appIds: [appId] });
    }
  });
});

describe('App Delete Data Cleanup Verification', () => {
  let rootUser: Awaited<ReturnType<typeof getRootUser>>;
  let testApp: Awaited<ReturnType<typeof insertAppDoc>>;
  let teamId: string;
  let appId: string;

  beforeEach(async () => {
    rootUser = await getRootUser();
    teamId = rootUser.teamId;

    // 创建测试应用
    testApp = await insertAppDoc({
      name: 'Test App for Full Deletion',
      teamId: teamId,
      tmbId: rootUser.tmbId,
      type: AppTypeEnum.simple,
      avatar: '/test/app-avatar.png'
    });
    appId = String(testApp._id);

    // 创建相关测试数据
    await createAllRelatedTestData(appId, teamId);
  });

  afterEach(async () => {
    // 清理测试数据，确保测试环境干净
    await cleanupTestData(appId, teamId);
  });

  describe('Complete Data Deletion Verification', () => {
    it('should delete ALL related data when app deletion queue job is processed', async () => {
      // 1. 验证测试数据创建成功
      await verifyTestDataExists(appId, teamId);

      // 2. 标记应用为删除状态（模拟 API 调用后的状态）
      await updateOneAppDoc({ filter: { _id: appId }, update: { deleteTime: new Date() } });

      // 3. 执行删除处理器（模拟队列任务执行）
      await appDeleteProcessor({
        data: { teamId, appId }
      });

      // 4. 验证所有相关数据都被删除
      await verifyAllDataDeleted(appId, teamId);

      // 5. 验证应用本身被删除
      const deletedApp = await findOneAppDoc({ _id: appId });
      expect(deletedApp).toBeNull();
    });

    it('removes the scheduled task rows when the app is permanently deleted', async () => {
      const version = await createAppVersionDoc({
        appId,
        tmbId: rootUser.tmbId,
        isPublish: true,
        versionName: 'scheduled-task-delete'
      });
      await injectRepo(ScheduledTaskRepoToken).replaceByVersion({
        appId,
        teamId,
        versionId: String(version._id),
        tasks: [
          {
            id: 'delete-cascade-task',
            name: '每日巡检',
            enabled: true,
            rule: { type: 'daily', timezone: 'UTC', time: '08:00' },
            globalVariables: [],
            presetText: '',
            files: []
          }
        ]
      });
      expect(await injectRepo(ScheduledTaskRepoToken).countByAppId({ appId })).toBe(1);

      await updateOneAppDoc({ filter: { _id: appId }, update: { deleteTime: new Date() } });
      await appDeleteProcessor({ data: { teamId, appId } });

      expect(await injectRepo(ScheduledTaskRepoToken).countByAppId({ appId })).toBe(0);
    });

    it('should handle deletion of nested apps and their data', async () => {
      // 创建父子应用结构
      const parentApp = await insertAppDoc({
        name: 'Parent App',
        teamId: teamId,
        tmbId: rootUser.tmbId,
        type: AppTypeEnum.simple
      });

      const childApp = await insertAppDoc({
        name: 'Child App',
        teamId: teamId,
        tmbId: rootUser.tmbId,
        type: AppTypeEnum.simple,
        parentId: parentApp._id
      });

      // 为子应用创建相关数据
      await createAllRelatedTestData(String(childApp._id), teamId);

      // 删除队列只清理已经由 API 事务标记的父子应用。
      await updateManyAppDocs({
        filter: { _id: { $in: [parentApp._id, childApp._id] } },
        update: { deleteTime: new Date() }
      });

      // 执行删除（应该级联删除子应用）
      await appDeleteProcessor({
        data: { teamId, appId: String(parentApp._id) }
      });

      // 验证父应用和子应用都被删除
      expect(await countAppDocs({ _id: parentApp._id })).toBe(0);
      expect(await countAppDocs({ _id: childApp._id })).toBe(0);

      // 验证子应用的相关数据也被删除
      await verifyAllDataDeleted(String(childApp._id), teamId);

      // 清理
      await deleteAppDocs({
        _id: { $in: [parentApp._id, childApp._id] },
        teamId
      });
    });

    it('should reject external cleanup when a nested app is not marked for deletion', async () => {
      const parentApp = await insertAppDoc({
        name: 'Safety Parent App',
        teamId,
        tmbId: rootUser.tmbId,
        type: AppTypeEnum.simple
      });
      const childApp = await insertAppDoc({
        name: 'Safety Child App',
        teamId,
        tmbId: rootUser.tmbId,
        type: AppTypeEnum.simple,
        parentId: parentApp._id
      });
      await updateOneAppDoc({ filter: { _id: parentApp._id }, update: { deleteTime: new Date() } });

      await expect(
        appDeleteProcessor({
          data: { teamId, appId: String(parentApp._id) }
        })
      ).rejects.toThrow('App delete safety check mismatch');

      expect(await countAppDocs({ _id: parentApp._id })).toBe(1);
      expect(await countAppDocs({ _id: childApp._id })).toBe(1);
      await deleteAppDocs({ _id: { $in: [parentApp._id, childApp._id] } });
    });

    it('should handle batch deletion of multiple apps', async () => {
      // 创建多个应用
      const app2 = await insertAppDoc({
        name: 'Test App 2',
        teamId: teamId,
        tmbId: rootUser.tmbId,
        type: AppTypeEnum.simple
      });

      const app2Id = String(app2._id);
      await createAllRelatedTestData(app2Id, teamId);

      // 标记两个应用为删除状态
      await updateManyAppDocs({
        filter: { _id: { $in: [appId, app2Id] } },
        update: { deleteTime: new Date() }
      });

      // 删除第一个应用
      await appDeleteProcessor({
        data: { teamId, appId }
      });

      // 验证第一个应用的数据被删除
      await verifyAllDataDeleted(appId, teamId);
      expect(await countAppDocs({ _id: appId })).toBe(0);

      // 第二个应用的数据应该仍然存在
      await verifyTestDataExists(app2Id, teamId);

      // 清理
      await cleanupTestData(app2Id, teamId);
      await deleteOneAppDoc({ _id: app2Id });
    });

    it('should remove system tool association when deleting a workflow tool app', async () => {
      const workflowToolApp = await insertAppDoc({
        name: 'Workflow Tool App',
        teamId,
        tmbId: rootUser.tmbId,
        type: AppTypeEnum.workflowTool
      });
      const workflowToolAppId = String(workflowToolApp._id);
      const pluginId = `commercial-delete-test-${Date.now()}`;

      const systemPluginToolRepo = injectRepo(SystemPluginToolRepoToken);
      await systemPluginToolRepo.create({
        data: {
          pluginId,
          customConfig: {
            name: 'System Workflow Tool',
            version: 'test-version',
            associatedPluginId: workflowToolAppId
          }
        }
      });

      await updateOneAppDoc({
        filter: { _id: workflowToolAppId },
        update: { deleteTime: new Date() }
      });

      await appDeleteProcessor({
        data: { teamId, appId: workflowToolAppId }
      });

      const systemTool = await systemPluginToolRepo.findByPluginId({ pluginId });
      expect(systemTool).not.toBeNull();
      expect(systemTool?.customConfig?.associatedPluginId).toBeUndefined();
      expect(systemTool?.customConfig?.name).toBe('System Workflow Tool');
      expect(await countAppDocs({ _id: workflowToolAppId })).toBe(0);

      await connectionMongo.connection.db
        ?.collection('system_plugin_tools')
        .deleteOne({ pluginId });
    });

    it('should clean up cross-team root log keys as well as app owner log keys on permanent app deletion', async () => {
      const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const ownerAuth = await getUser(`app-log-keys-owner-${uniqueSuffix}`);
      const targetApp = await insertAppDoc({
        name: 'Cross Team Target App',
        teamId: ownerAuth.teamId,
        tmbId: ownerAuth.tmbId,
        type: AppTypeEnum.simple
      });
      const siblingApp = await insertAppDoc({
        name: 'Cross Team Sibling App',
        teamId: ownerAuth.teamId,
        tmbId: ownerAuth.tmbId,
        type: AppTypeEnum.simple
      });
      const targetAppId = String(targetApp._id);
      const siblingAppId = String(siblingApp._id);
      const repo = injectRepo(AppLogKeysRepoToken);

      try {
        const ownerSave = await Call(updateLogKeys, {
          auth: ownerAuth,
          headers: {},
          body: {
            appId: targetAppId,
            logKeys: [{ key: AppLogKeysEnum.USER, enable: false }]
          }
        });
        expect(ownerSave.code).toBe(200);

        const rootSave = await Call(updateLogKeys, {
          auth: rootUser,
          headers: {},
          body: {
            appId: targetAppId,
            logKeys: [{ key: AppLogKeysEnum.TITLE, enable: true }]
          }
        });
        expect(rootSave.code).toBe(200);

        const siblingSave = await Call(updateLogKeys, {
          auth: ownerAuth,
          headers: {},
          body: {
            appId: siblingAppId,
            logKeys: [{ key: AppLogKeysEnum.SOURCE, enable: true }]
          }
        });
        expect(siblingSave.code).toBe(200);

        expect(
          await repo.findByTeamAndApp({ teamId: ownerAuth.teamId, appId: targetAppId })
        ).not.toBeNull();
        expect(
          await repo.findByTeamAndApp({ teamId: rootUser.teamId, appId: targetAppId })
        ).not.toBeNull();
        expect(
          await repo.findByTeamAndApp({ teamId: ownerAuth.teamId, appId: siblingAppId })
        ).not.toBeNull();

        await updateOneAppDoc({
          filter: { _id: targetApp._id },
          update: { deleteTime: new Date() }
        });

        await appDeleteProcessor({
          data: { teamId: ownerAuth.teamId, appId: targetAppId }
        });

        expect(
          await repo.findByTeamAndApp({ teamId: ownerAuth.teamId, appId: targetAppId })
        ).toBeNull();
        expect(
          await repo.findByTeamAndApp({ teamId: rootUser.teamId, appId: targetAppId })
        ).toBeNull();
        expect(
          await repo.findByTeamAndApp({ teamId: ownerAuth.teamId, appId: siblingAppId })
        ).not.toBeNull();
      } finally {
        await appLogKeysService.deleteByAppId({ appId: targetAppId });
        await appLogKeysService.deleteByAppId({ appId: siblingAppId });
        await deleteAppDocs({ _id: { $in: [targetApp._id, siblingApp._id] } });
        await injectRepo(TeamMemberRepoToken).deleteByTeam({ teamId: ownerAuth.teamId });
        await injectRepo(TeamRepoToken).deleteById({ id: ownerAuth.teamId });
        await connectionMongo.connection
          .collection('users')
          .deleteOne({ _id: new Types.ObjectId(ownerAuth.userId) });
      }
    });
  });

  // 辅助函数：创建所有相关测试数据
  async function createAllRelatedTestData(appId: string, teamId: string) {
    const timestamp = Date.now();

    // 1. 创建聊天记录
    await insertChatDoc({
      appId: appId,
      teamId: teamId,
      tmbId: rootUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      chatId: `test-chat-${timestamp}`,
      title: 'Test Chat',
      source: ChatSourceEnum.test
    });

    // 2. 创建聊天项
    await insertChatItemDoc({
      appId: appId,
      teamId: teamId,
      tmbId: rootUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      chatId: `test-chat-${timestamp}`,
      time: new Date(timestamp),
      obj: 'Human',
      value: [{ text: { content: 'Hello, this is a test message' } }],
      userBadFeedback: null
    });

    // 3. 创建聊天项响应
    await insertChatItemResponseDocs([
      {
        appId: appId,
        teamId: teamId,
        sourceType: ChatSourceTypeEnum.app,
        chatId: `test-chat-${timestamp}`,
        chatItemDataId: `test-chat-item-${timestamp}`,
        time: new Date(timestamp),
        data: { id: `test-response-${timestamp}` }
      }
    ]);

    // 4. 创建分享链接
    await injectRepo(OutLinkRepoToken).create({
      data: {
        appId: String(appId),
        teamId: String(teamId),
        tmbId: String(rootUser.tmbId),
        name: 'Test Share Link',
        shareId: `test_share_${timestamp}`,
        type: PublishChannelEnum.share,
        allowAnonymous: true,
        limit: { maxUsagePoints: 100 }
      }
    });

    // 5. 创建 OpenAPI 配置
    await injectRepo(OpenApiRepoToken).create({
      data: {
        type: ApiKeyTypeEnum.app,
        appId: String(appId),
        teamId: String(teamId),
        tmbId: String(rootUser.tmbId),
        apiKey: `test_api_${timestamp}`,
        limit: { maxUsagePoints: 1000 }
      }
    });

    // 6. 创建应用版本
    await createAppVersionDoc({
      appId: appId,
      tmbId: rootUser.tmbId,
      nodes: [],
      edges: []
    });

    // 7. 创建聊天输入引导
    await chatInputGuideService.createMany({
      appId: String(appId),
      textList: ['Test input guide']
    });

    // 8. 创建精选应用记录
    await injectRepo(ChatFavouriteAppRepoToken).upsertManyByTeamAndApp({
      teamId: String(teamId),
      items: [{ appId: String(appId), order: 0 }]
    });

    // 9. 创建快捷应用设置（包含此应用）
    await injectRepo(ChatSettingRepoToken).deleteByTeam({ teamId: String(teamId) });
    await injectRepo(ChatSettingRepoToken).create({
      data: {
        teamId: String(teamId),
        appId: createEntityId(),
        quickAppIds: [String(appId)]
      }
    });

    // 10. 创建权限记录
    await insertResourcePermissionDoc({
      resourceType: PerResourceTypeEnum.app,
      teamId: teamId,
      tmbId: rootUser.tmbId,
      resourceId: appId,
      permission: 100 // 100 = write permission
    });

    // 11. 创建日志列配置
    await appLogKeysService.updateLogKeys({
      teamId: String(teamId),
      appId: String(appId),
      logKeys: []
    });
  }

  // 辅助函数：验证测试数据存在
  async function verifyTestDataExists(appId: string, teamId: string) {
    expect(await countChatDocs({ appId })).toBeGreaterThan(0);
    expect(await countChatItemDocs({ appId })).toBeGreaterThan(0);
    expect(await countChatItemResponseDocs({ appId })).toBeGreaterThan(0);
    expect(await countOutLinksByAppId(appId)).toBeGreaterThan(0);
    expect(await countOpenApiDocs({ appId })).toBeGreaterThan(0);
    expect(await countAppVersionDocs({ appId })).toBeGreaterThan(0);
    expect(await chatInputGuideService.countTotal({ appId: String(appId) })).toBeGreaterThan(0);
    expect(
      await injectRepo(ChatFavouriteAppRepoToken).listAppIdsByTeam({ teamId: String(teamId) })
    ).toContain(String(appId));

    const chatSettings = await injectRepo(ChatSettingRepoToken).findByTeam({
      teamId: String(teamId)
    });
    expect(chatSettings?.quickAppIds).toContain(String(appId));

    expect(
      await countResourcePermissionDocs({
        resourceType: PerResourceTypeEnum.app,
        teamId,
        resourceId: appId
      })
    ).toBeGreaterThan(0);

    expect(
      await injectRepo(AppLogKeysRepoToken).findByTeamAndApp({
        teamId: String(teamId),
        appId: String(appId)
      })
    ).not.toBeNull();
  }

  // 辅助函数：验证所有数据被删除
  async function verifyAllDataDeleted(appId: string, teamId: string) {
    // 验证聊天相关数据被删除
    expect(await countChatDocs({ appId })).toBe(0);
    expect(await countChatItemDocs({ appId })).toBe(0);
    expect(await countChatItemResponseDocs({ appId })).toBe(0);

    // 验证应用配置数据被删除
    expect(await countOutLinksByAppId(appId)).toBe(0);
    expect(await countOpenApiDocs({ appId })).toBe(0);
    expect(await countAppVersionDocs({ appId })).toBe(0);
    expect(await chatInputGuideService.countTotal({ appId: String(appId) })).toBe(0);

    // 验证用户相关数据被删除
    expect(
      await injectRepo(ChatFavouriteAppRepoToken).listAppIdsByTeam({ teamId: String(teamId) })
    ).not.toContain(String(appId));

    // 验证快捷应用设置被更新
    const chatSettings = await injectRepo(ChatSettingRepoToken).findByTeam({
      teamId: String(teamId)
    });
    expect(chatSettings?.quickAppIds).not.toContain(String(appId));

    // 验证权限数据被删除
    expect(
      await countResourcePermissionDocs({
        resourceType: PerResourceTypeEnum.app,
        teamId,
        resourceId: appId
      })
    ).toBe(0);

    // 验证日志列配置被删除
    expect(
      await injectRepo(AppLogKeysRepoToken).findByTeamAndApp({
        teamId: String(teamId),
        appId: String(appId)
      })
    ).toBeNull();
  }

  // 辅助函数：清理测试数据
  async function cleanupTestData(appId: string, teamId: string) {
    await mongoSessionRun(async (session) => {
      await clearChatCollection({ appId }, { session });
      await clearChatItemCollection({ appId }, { session });
      await clearChatItemResponseCollection({ appId }, { session });
      await injectRepo(OutLinkRepoToken).deleteByTeamAndApps({
        teamId: String(teamId),
        appIds: [String(appId)],
        tx: bridgeClientSessionToDbSession(session, 'main')
      });
      await injectRepo(OpenApiRepoToken).deleteAppKeysByApps({
        teamId: String(teamId),
        appIds: [String(appId)],
        tx: bridgeClientSessionToDbSession(session, 'main')
      });
      await deleteAppVersionDocs({ appId }, { session });
      await chatInputGuideService.deleteByAppId({
        appId: String(appId),
        tx: bridgeClientSessionToDbSession(session, 'main')
      });
      await injectRepo(ChatFavouriteAppRepoToken).deleteByTeamAndApps({
        teamId: String(teamId),
        appIds: [String(appId)],
        tx: bridgeClientSessionToDbSession(session, 'main')
      });
      await deleteResourcePermissionDocs({
        resourceType: PerResourceTypeEnum.app,
        teamId,
        resourceId: appId
      });
      await appLogKeysService.deleteByAppId({
        appId: String(appId),
        tx: bridgeClientSessionToDbSession(session, 'main')
      });
      await connectionMongo.connection.db
        ?.collection('system_plugin_tools')
        .deleteMany({ 'customConfig.associatedPluginId': appId }, { session });
      await injectRepo(ChatSettingRepoToken).deleteByTeam({
        teamId: String(teamId),
        tx: bridgeClientSessionToDbSession(session, 'main')
      });
    });
  }
});
