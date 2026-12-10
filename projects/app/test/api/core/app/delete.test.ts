import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { describe, expect, it, beforeEach, vi, afterEach } from 'vitest';
import type { AppDeleteJobData } from '@fastgpt/service/core/app/delete';
import { addAppDeleteJob } from '@fastgpt/service/core/app/delete';
import { appDeleteProcessor } from '@fastgpt/service/core/app/delete/processor';
import handler from '@/pages/api/core/app/del';
import { MongoApp } from '@fastgpt/service/core/app/schema';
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
import { AppLogKeysEnum } from '@fastgpt/global/core/app/logs/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import updateLogKeys from '@/pages/api/core/app/logs/updateLogKeys';
import { MongoTeam } from '@fastgpt/service/support/user/team/teamSchema';
import { MongoTeamMember } from '@fastgpt/service/support/user/team/teamMemberSchema';
import { MongoUser } from '@fastgpt/service/support/user/schema';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import {
  clearChatItemResponseCollection,
  countChatItemResponseDocs,
  insertChatItemResponseDocs
} from '@test/utils/chatItemResponseFixture';
import { MongoAppVersion } from '@fastgpt/service/core/app/version/schema';
import { countOpenApiDocs } from '@test/utils/openApiFixture';
import { countOutLinksByAppId } from '@test/utils/outLinkFixture';
import { chatInputGuideService } from '@fastgpt/service/core/chat/inputGuide/service';
import { ChatFavouriteAppRepoToken } from '@fastgpt/dal/db/repos/chatFavouriteApp/repo';
import { ChatSettingRepoToken } from '@fastgpt/dal/db/repos/chatSetting/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  countResourcePermissionDocs,
  deleteResourcePermissionDocs,
  insertResourcePermissionDoc
} from '@test/utils/resourcePermissionFixture';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { appLogKeysService } from '@fastgpt/service/core/app/logs/logKeysService';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { appRecordService } from '@fastgpt/service/core/app/record/service';

// Mock dependencies for queue functionality
vi.mock('@fastgpt/dal/redis/bullmq', () => {
  const bullMQ = {
    getQueue: vi.fn(),
    getWorker: vi.fn()
  };

  return {
    bullMQ,
    appDeleteMQService: {
      addJob: (data: AppDeleteJobData) =>
        bullMQ
          .getQueue('appDelete', {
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
    QueueNames: {
      appDelete: 'appDelete'
    }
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

const { revokeMcpOAuthForAppMock } = vi.hoisted(() => ({
  // 删除路径会直接 `.catch()` 撤销结果，mock 必须返回 Promise；
  // 未显式覆盖时视为撤销成功。
  revokeMcpOAuthForAppMock: vi.fn(async () => undefined)
}));

vi.mock('@fastgpt/service/core/app/mcpOAuth/runtime', () => ({
  revokeMcpOAuthForApp: revokeMcpOAuthForAppMock
}));

// Import mocked modules for type access
import { bullMQ, QueueNames } from '@fastgpt/dal/redis/bullmq';

const mockGetQueue = vi.mocked(bullMQ.getQueue);

describe('App Delete Queue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('addAppDeleteJob', () => {
    it('should add job to queue with correct parameters', async () => {
      const mockQueue = {
        add: vi.fn().mockResolvedValue({ id: 'job-123' })
      };
      mockGetQueue.mockReturnValue(mockQueue as any);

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
      const mockQueue = {
        add: vi.fn().mockResolvedValue({ id: 'job-456' })
      };
      mockGetQueue.mockReturnValue(mockQueue as any);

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
  let rootUser: any;

  beforeEach(async () => {
    // Get root user for testing
    rootUser = await getRootUser();
  });

  it('should successfully delete an app and mark it for deletion', async () => {
    // Create a test app first
    const testApp = await MongoApp.create({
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
    const mockQueue = {
      add: vi.fn().mockResolvedValue({ id: 'job-123' })
    };
    mockGetQueue.mockReturnValue(mockQueue as any);

    // Call the delete API
    const result = await Call(handler, {
      auth: rootUser,
      query: { appId: String(testApp._id) }
    });

    expect(result.code).toBe(200);
    expect(Array.isArray(result.data)).toBe(true);

    // Verify the app is marked for deletion
    const deletedApp = await MongoApp.findOne({ _id: testApp._id });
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
    await MongoApp.deleteOne({ _id: testApp._id });
    await mcpKeyRepo.deleteById({ id: mcpKey._id });
  });

  it('revokes MCP OAuth credentials before deleting a toolset', async () => {
    const toolset = await MongoApp.create({
      name: 'OAuth toolset for deletion',
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      type: AppTypeEnum.mcpToolSet
    });

    const mockQueue = {
      add: vi.fn().mockResolvedValue({ id: 'job-oauth' })
    };
    mockGetQueue.mockReturnValue(mockQueue as any);

    const result = await Call(handler, {
      auth: rootUser,
      query: { appId: String(toolset._id) }
    });

    expect(result.code).toBe(200);
    expect(revokeMcpOAuthForAppMock).toHaveBeenCalledWith(String(toolset._id));

    await MongoApp.deleteOne({ _id: toolset._id });
  });

  it('still deletes when OAuth revocation fails', async () => {
    const toolset = await MongoApp.create({
      name: 'OAuth revoke failure toolset',
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      type: AppTypeEnum.mcpToolSet
    });
    revokeMcpOAuthForAppMock.mockRejectedValueOnce(new Error('revoke network failure'));

    const mockQueue = {
      add: vi.fn().mockResolvedValue({ id: 'job-oauth-failed' })
    };
    mockGetQueue.mockReturnValue(mockQueue as any);

    const result = await Call(handler, {
      auth: rootUser,
      query: { appId: String(toolset._id) }
    });

    expect(result.code).toBe(200);
    const deleted = await MongoApp.findOne({ _id: toolset._id });
    expect(deleted?.deleteTime).not.toBeNull();

    await MongoApp.deleteOne({ _id: toolset._id });
  });

  it('should handle folder deletion correctly', async () => {
    // Create a folder
    const testFolder = await MongoApp.create({
      name: 'Test Folder',
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      type: AppTypeEnum.folder,
      parentId: null
    });

    // Create a child app in the folder
    const childApp = await MongoApp.create({
      name: 'Child App',
      teamId: rootUser.teamId,
      tmbId: rootUser.tmbId,
      type: AppTypeEnum.simple,
      parentId: testFolder._id
    });

    // Mock the queue
    const mockQueue = {
      add: vi.fn().mockResolvedValue({ id: 'job-folder' })
    };
    mockGetQueue.mockReturnValue(mockQueue as any);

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
      await MongoApp.deleteOne({ _id: testFolder._id }, { session });
      await MongoApp.deleteOne({ _id: childApp._id }, { session });
    });
  });

  it('should immediately remove system tool association when deleting a workflow tool app', async () => {
    const workflowToolApp = await MongoApp.create({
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

    const mockQueue = {
      add: vi.fn().mockResolvedValue({ id: 'job-workflow-tool' })
    };
    mockGetQueue.mockReturnValue(mockQueue as any);

    const result = await Call(handler, {
      auth: rootUser,
      query: { appId: String(workflowToolApp._id) }
    });

    expect(result.code).toBe(200);

    const systemTool = await systemPluginToolRepo.findByPluginId({ pluginId });
    expect(systemTool).not.toBeNull();
    expect(systemTool?.customConfig?.associatedPluginId).toBeUndefined();

    await connectionMongo.connection.db?.collection('system_plugin_tools').deleteOne({ pluginId });
    await MongoApp.deleteOne({ _id: workflowToolApp._id });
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
});

describe('App Delete Data Cleanup Verification', () => {
  let rootUser: any;
  let testApp: any;
  let teamId: string;
  let appId: string;

  beforeEach(async () => {
    rootUser = await getRootUser();
    teamId = rootUser.teamId;

    // 创建测试应用
    testApp = await MongoApp.create({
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
      await MongoApp.updateOne({ _id: appId }, { deleteTime: new Date() });

      // 3. 执行删除处理器（模拟队列任务执行）
      const mockJob = {
        data: { teamId, appId },
        id: 'test-job-id'
      };

      await appDeleteProcessor(mockJob);

      // 4. 验证所有相关数据都被删除
      await verifyAllDataDeleted(appId, teamId);

      // 5. 验证应用本身被删除
      const deletedApp = await MongoApp.findOne({ _id: appId });
      expect(deletedApp).toBeNull();
    });

    it('should handle deletion of nested apps and their data', async () => {
      // 创建父子应用结构
      const parentApp = await MongoApp.create({
        name: 'Parent App',
        teamId: teamId,
        tmbId: rootUser.tmbId,
        type: AppTypeEnum.simple
      });

      const childApp = await MongoApp.create({
        name: 'Child App',
        teamId: teamId,
        tmbId: rootUser.tmbId,
        type: AppTypeEnum.simple,
        parentId: parentApp._id
      });

      // 为子应用创建相关数据
      await createAllRelatedTestData(String(childApp._id), teamId);

      // 删除队列只清理已经由 API 事务标记的父子应用。
      await MongoApp.updateMany(
        { _id: { $in: [parentApp._id, childApp._id] } },
        { deleteTime: new Date() }
      );

      // 执行删除（应该级联删除子应用）
      const mockJob = {
        data: { teamId, appId: String(parentApp._id) },
        id: 'test-nested-job'
      };

      await appDeleteProcessor(mockJob);

      // 验证父应用和子应用都被删除
      expect(await MongoApp.countDocuments({ _id: parentApp._id })).toBe(0);
      expect(await MongoApp.countDocuments({ _id: childApp._id })).toBe(0);

      // 验证子应用的相关数据也被删除
      await verifyAllDataDeleted(String(childApp._id), teamId);

      // 清理
      await MongoApp.deleteMany({
        _id: { $in: [parentApp._id, childApp._id] },
        teamId
      });
    });

    it('should reject external cleanup when a nested app is not marked for deletion', async () => {
      const parentApp = await MongoApp.create({
        name: 'Safety Parent App',
        teamId,
        tmbId: rootUser.tmbId,
        type: AppTypeEnum.simple
      });
      const childApp = await MongoApp.create({
        name: 'Safety Child App',
        teamId,
        tmbId: rootUser.tmbId,
        type: AppTypeEnum.simple,
        parentId: parentApp._id
      });
      await MongoApp.updateOne({ _id: parentApp._id }, { deleteTime: new Date() });

      await expect(
        appDeleteProcessor({
          data: { teamId, appId: String(parentApp._id) },
          id: 'test-delete-safety-job'
        })
      ).rejects.toThrow('App delete safety check mismatch');

      expect(await MongoApp.countDocuments({ _id: parentApp._id })).toBe(1);
      expect(await MongoApp.countDocuments({ _id: childApp._id })).toBe(1);
      await MongoApp.deleteMany({ _id: { $in: [parentApp._id, childApp._id] } });
    });

    it('should handle batch deletion of multiple apps', async () => {
      // 创建多个应用
      const app2 = await MongoApp.create({
        name: 'Test App 2',
        teamId: teamId,
        tmbId: rootUser.tmbId,
        type: AppTypeEnum.simple
      });

      const app2Id = String(app2._id);
      await createAllRelatedTestData(app2Id, teamId);

      // 标记两个应用为删除状态
      await MongoApp.updateMany({ _id: { $in: [appId, app2Id] } }, { deleteTime: new Date() });

      // 删除第一个应用
      const mockJob1 = {
        data: { teamId, appId },
        id: 'test-batch-job-1'
      };

      await appDeleteProcessor(mockJob1);

      // 验证第一个应用的数据被删除
      await verifyAllDataDeleted(appId, teamId);
      expect(await MongoApp.countDocuments({ _id: appId })).toBe(0);

      // 第二个应用的数据应该仍然存在
      await verifyTestDataExists(app2Id, teamId);

      // 清理
      await cleanupTestData(app2Id, teamId);
      await MongoApp.deleteOne({ _id: app2Id });
    });

    it('should remove system tool association when deleting a workflow tool app', async () => {
      const workflowToolApp = await MongoApp.create({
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

      await MongoApp.updateOne({ _id: workflowToolAppId }, { deleteTime: new Date() });

      await appDeleteProcessor({
        data: { teamId, appId: workflowToolAppId },
        id: 'test-workflow-tool-cleanup-job'
      });

      const systemTool = await systemPluginToolRepo.findByPluginId({ pluginId });
      expect(systemTool).not.toBeNull();
      expect(systemTool?.customConfig?.associatedPluginId).toBeUndefined();
      expect(systemTool?.customConfig?.name).toBe('System Workflow Tool');
      expect(await MongoApp.countDocuments({ _id: workflowToolAppId })).toBe(0);

      await connectionMongo.connection.db
        ?.collection('system_plugin_tools')
        .deleteOne({ pluginId });
    });

    it('should clean up cross-team root log keys as well as app owner log keys on permanent app deletion', async () => {
      const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const ownerAuth = await getUser(`app-log-keys-owner-${uniqueSuffix}`);
      const targetApp = await MongoApp.create({
        name: 'Cross Team Target App',
        teamId: ownerAuth.teamId,
        tmbId: ownerAuth.tmbId,
        type: AppTypeEnum.simple
      });
      const siblingApp = await MongoApp.create({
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

        await MongoApp.updateOne({ _id: targetApp._id }, { deleteTime: new Date() });

        await appDeleteProcessor({
          data: { teamId: ownerAuth.teamId, appId: targetAppId },
          id: 'test-cross-team-log-keys-job'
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
        await MongoApp.deleteMany({ _id: { $in: [targetApp._id, siblingApp._id] } });
        await MongoTeamMember.deleteMany({ teamId: ownerAuth.teamId });
        await MongoTeam.deleteOne({ _id: ownerAuth.teamId });
        await MongoUser.deleteOne({ _id: ownerAuth.userId });
      }
    });
  });

  // 辅助函数：创建所有相关测试数据
  async function createAllRelatedTestData(appId: string, teamId: string) {
    const timestamp = Date.now();

    // 1. 创建聊天记录
    await MongoChat.create({
      appId: appId,
      teamId: teamId,
      tmbId: rootUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      chatId: `test-chat-${timestamp}`,
      title: 'Test Chat',
      source: ChatSourceEnum.test,
      customTitle: false,
      variables: [],
      status: 'finish'
    });

    // 2. 创建聊天项
    await MongoChatItem.create({
      appId: appId,
      teamId: teamId,
      tmbId: rootUser.tmbId,
      sourceType: ChatSourceTypeEnum.app,
      chatId: `test-chat-${timestamp}`,
      time: timestamp,
      obj: 'Human',
      value: 'Hello, this is a test message',
      userBadFeedback: null,
      adminBadFeedback: null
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
    await MongoAppVersion.create({
      appId: appId,
      teamId: teamId,
      tmbId: rootUser.tmbId,
      version: '1.0.0',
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
    expect(await MongoChat.countDocuments({ appId })).toBeGreaterThan(0);
    expect(await MongoChatItem.countDocuments({ appId })).toBeGreaterThan(0);
    expect(await countChatItemResponseDocs({ appId })).toBeGreaterThan(0);
    expect(await countOutLinksByAppId(appId)).toBeGreaterThan(0);
    expect(await countOpenApiDocs({ appId })).toBeGreaterThan(0);
    expect(await MongoAppVersion.countDocuments({ appId })).toBeGreaterThan(0);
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
    expect(await MongoChat.countDocuments({ appId })).toBe(0);
    expect(await MongoChatItem.countDocuments({ appId })).toBe(0);
    expect(await countChatItemResponseDocs({ appId })).toBe(0);

    // 验证应用配置数据被删除
    expect(await countOutLinksByAppId(appId)).toBe(0);
    expect(await countOpenApiDocs({ appId })).toBe(0);
    expect(await MongoAppVersion.countDocuments({ appId })).toBe(0);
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
      await MongoChat.deleteMany({ appId }, { session });
      await MongoChatItem.deleteMany({ appId }, { session });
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
      await MongoAppVersion.deleteMany({ appId }, { session });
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
