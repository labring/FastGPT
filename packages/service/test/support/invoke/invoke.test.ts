import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  PluginPermissionEnum,
  PluginPermissionEnumSchema,
  PluginPermissionListSchema
} from '@fastgpt/global/sdk/fastgpt-plugin';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { ChatFileTypeEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { OrgMemberRepoToken } from '@fastgpt/dal/db/repos/orgMember/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';

const mockGetToolFilePrefix = vi.hoisted(() => vi.fn());
const mockUploadChatFile = vi.hoisted(() => vi.fn());
const mockCreateUploadChatFileURL = vi.hoisted(() => vi.fn());
const mockRemoveS3TTL = vi.hoisted(() => vi.fn());
const mockGetSystemToolDisplayInfo = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  getS3ChatSource: () => ({
    getToolFilePrefix: mockGetToolFilePrefix,
    uploadChatFile: mockUploadChatFile,
    createUploadChatFileURL: mockCreateUploadChatFileURL
  })
}));

vi.mock('@fastgpt/service/common/s3/utils', () => ({
  removeS3TTL: mockRemoveS3TTL
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: () => ({
      getSystemToolDisplayInfo: mockGetSystemToolDisplayInfo
    })
  }
}));

import { AIModelDataSchema } from '@fastgpt/global/core/ai/model/schema';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import * as modelCatalogService from '@fastgpt/service/core/ai/model/catalog/service';
import {
  DEFAULT_INVOKE_TOOL_NAME,
  InvokeProcessor,
  isDebugInvokeToolId,
  prepareSystemToolInvoke,
  resolveInvokeToolName
} from '@fastgpt/service/support/invoke/invoke';

const createProcessor = () =>
  new InvokeProcessor({
    appId: 'app-1',
    chatId: 'chat-1',
    uId: 'user-1',
    teamId: 'team-1',
    tmbId: 'member-1',
    permissions: [PluginPermissionEnum['file-upload:allow']]
  });

describe('InvokeProcessor.handleFileUpload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    mockRemoveS3TTL.mockResolvedValue(undefined);
    mockGetToolFilePrefix.mockReturnValue('chat/app-1/user-1/chat-1');
    mockUploadChatFile.mockResolvedValue({
      key: 'chat/app-1/user-1/chat-1/image.png',
      accessUrl: {
        bucket: 'fastgpt-private',
        key: 'chat/app-1/user-1/chat-1/image.png',
        url: 'https://example.com/api/system/file/download/token?filename=image.png'
      }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('上传文件内容并返回最终访问 URL', async () => {
    const body = Buffer.from('image');
    const result = await createProcessor().handleFileUpload({
      filename: 'image.png',
      body,
      contentType: 'image/png'
    });

    expect(mockUploadChatFile).toHaveBeenCalledWith({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      filename: 'image.png',
      body,
      contentType: 'image/png',
      expiredTime: null
    });
    expect(mockCreateUploadChatFileURL).not.toHaveBeenCalled();
    expect(mockRemoveS3TTL).not.toHaveBeenCalled();
    expect(result).toEqual({
      url: 'https://example.com/api/system/file/download/token?filename=image.png',
      key: 'chat/app-1/user-1/chat-1/image.png',
      filename: 'image.png',
      contentType: 'image/png',
      type: ChatFileTypeEnum.image
    });
  });

  it('缺少文件内容时不创建上传 URL', async () => {
    await expect(
      createProcessor().handleFileUpload({
        filename: 'image.png',
        contentType: 'image/png'
      } as any)
    ).rejects.toThrow();

    expect(mockUploadChatFile).not.toHaveBeenCalled();
    expect(mockCreateUploadChatFileURL).not.toHaveBeenCalled();
    expect(mockRemoveS3TTL).not.toHaveBeenCalled();
  });

  it.each([
    ['report.pdf', ChatFileTypeEnum.document],
    ['archive.zip', ChatFileTypeEnum.unknown]
  ])('普通上传文件 %s 返回具体分类，访问字段保持不变', async (filename, type) => {
    const result = await createProcessor().handleFileUpload({
      filename,
      body: Buffer.from('attachment'),
      contentType: 'application/octet-stream'
    });
    expect(result).toMatchObject({
      type,
      filename,
      key: 'chat/app-1/user-1/chat-1/image.png',
      url: 'https://example.com/api/system/file/download/token?filename=image.png'
    });
  });
});

describe('InvokeProcessor.session', () => {
  it('返回构造时传入的 session，而不是 getter 自递归', () => {
    const processor = createProcessor();

    expect(() => processor.session).not.toThrow();
    expect(processor.session).toEqual({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      permissions: [PluginPermissionEnum['file-upload:allow']]
    });
  });

  it('权限不足时 getSessionWithPermission 抛未授权', () => {
    const processor = createProcessor();

    expect(() =>
      processor.getSessionWithPermission(PluginPermissionEnum['userInfo:read'])
    ).toThrow();
  });

  it('暴露无重复的 model:invoke 权限枚举与 Schema', () => {
    expect(PluginPermissionEnum['model:invoke']).toBe('model:invoke');
    expect(PluginPermissionEnumSchema.safeParse('model:invoke')).toEqual({
      success: true,
      data: 'model:invoke'
    });
    expect(new Set(PluginPermissionEnumSchema.unwrap().options).size).toBe(
      PluginPermissionEnumSchema.unwrap().options.length
    );
    expect(
      PluginPermissionListSchema.parse([
        PluginPermissionEnum['file-upload:allow'],
        PluginPermissionEnum['model:invoke']
      ])
    ).toEqual(['file-upload:allow', 'model:invoke']);
  });

  it('编解码 invokeToken 时保留 usageId 与 toolId 且体积保持轻量', () => {
    const processor = new InvokeProcessor({
      appId: '67f000000000000000000001',
      chatId: '67f000000000000000000002',
      uId: '67f000000000000000000003',
      teamId: '67f000000000000000000004',
      tmbId: '67f000000000000000000005',
      permissions: [PluginPermissionEnum['model:invoke']],
      usageId: '67f000000000000000000006',
      toolId: 'systemTool-webSearch'
    });

    const token = processor.generateToken();
    expect(token.length).toBeLessThanOrEqual(500);

    const restored = InvokeProcessor.getInstanceFromToken(token);
    expect(restored.getModelInvokeSession()).toEqual({
      appId: '67f000000000000000000001',
      chatId: '67f000000000000000000002',
      uId: '67f000000000000000000003',
      teamId: '67f000000000000000000004',
      tmbId: '67f000000000000000000005',
      permissions: ['model:invoke'],
      usageId: '67f000000000000000000006',
      toolId: 'systemTool-webSearch'
    });
  });

  it('向后兼容不含 usageId 与 toolId 的旧版 invokeToken', () => {
    const legacyToken = jwt.sign(
      {
        appId: 'app-1',
        chatId: 'chat-1',
        uId: 'user-1',
        teamId: 'team-1',
        tmbId: 'member-1',
        permissions: ['file-upload:allow']
      },
      InvokeProcessor.jwtSecret,
      { expiresIn: 3600 }
    );

    const restored = InvokeProcessor.getInstanceFromToken(legacyToken);
    expect(restored.session).toEqual({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      permissions: ['file-upload:allow']
    });
  });

  it('校验 model:invoke 权限并在缺失时抛出未授权错误', () => {
    const unauthorizedProcessor = createProcessor();
    expect(() => unauthorizedProcessor.assertModelInvokePermission()).toThrow(
      ERROR_ENUM.unAuthorization
    );
    expect(() => unauthorizedProcessor.getModelInvokeSession()).toThrow(ERROR_ENUM.unAuthorization);
    expect(() =>
      unauthorizedProcessor.assertPermission(PluginPermissionEnum['model:invoke'])
    ).toThrow(ERROR_ENUM.unAuthorization);

    const authorizedProcessor = new InvokeProcessor({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      permissions: [PluginPermissionEnum['model:invoke']],
      usageId: 'usage-1',
      toolId: 'systemTool-search'
    });
    expect(() => authorizedProcessor.assertModelInvokePermission()).not.toThrow();
    expect(
      authorizedProcessor.getSessionWithPermission(PluginPermissionEnum['model:invoke'])
    ).toMatchObject({
      teamId: 'team-1',
      tmbId: 'member-1',
      usageId: 'usage-1',
      toolId: 'systemTool-search'
    });
  });
});

describe('resolveInvokeToolName', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('优先从 SystemToolRepo 解析多语言工具展示名', async () => {
    mockGetSystemToolDisplayInfo.mockResolvedValueOnce({
      id: 'systemTool-webSearch/news',
      name: {
        'zh-CN': '联网新闻检索',
        en: 'Web News Search'
      }
    });

    await expect(
      resolveInvokeToolName({
        toolId: 'systemTool-webSearch/news',
        lang: 'zh-CN'
      })
    ).resolves.toBe('联网新闻检索');
    expect(mockGetSystemToolDisplayInfo).toHaveBeenCalledWith({
      pluginId: 'systemTool-webSearch/news',
      source: 'system',
      lang: 'zh-CN'
    });
  });

  it('系统工具未命中时回退尝试团队插件 source', async () => {
    mockGetSystemToolDisplayInfo
      .mockRejectedValueOnce(new Error('not found in system'))
      .mockResolvedValueOnce({
        id: 'systemTool-teamTool',
        name: 'Team Report Tool'
      })
      .mockRejectedValueOnce(new Error('not found in system'))
      .mockResolvedValueOnce({
        id: 'systemTool-teamTool',
        name: 'Team Report Tool'
      });

    const processor = new InvokeProcessor({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-42',
      tmbId: 'member-1',
      permissions: [PluginPermissionEnum['model:invoke']],
      toolId: 'teamTool'
    });

    await expect(processor.resolveToolName('en')).resolves.toBe('Team Report Tool');
    await expect(processor.resolveToolName({ lang: 'en' })).resolves.toBe('Team Report Tool');
    expect(mockGetSystemToolDisplayInfo).toHaveBeenNthCalledWith(1, {
      pluginId: 'systemTool-teamTool',
      source: 'system',
      lang: 'en'
    });
    expect(mockGetSystemToolDisplayInfo).toHaveBeenNthCalledWith(2, {
      pluginId: 'systemTool-teamTool',
      source: 'teamId:team-42',
      lang: 'en'
    });
  });

  it('查询抛错或未命中时安全兜底为原始 toolId，绝不抛错中断计费', async () => {
    mockGetSystemToolDisplayInfo.mockRejectedValue(new Error('DB connection lost'));

    await expect(
      resolveInvokeToolName({
        toolId: 'systemTool-broken-tool',
        teamId: 'team-1',
        tmbId: 'member-1',
        lang: 'zh-CN'
      })
    ).resolves.toBe('systemTool-broken-tool');
  });

  it('toolId 为空或缺失时兜底返回通用系统工具 i18n 标签', async () => {
    await expect(resolveInvokeToolName({})).resolves.toBe(DEFAULT_INVOKE_TOOL_NAME);
    await expect(resolveInvokeToolName({ toolId: '   ' })).resolves.toBe(DEFAULT_INVOKE_TOOL_NAME);
    expect(mockGetSystemToolDisplayInfo).not.toHaveBeenCalled();
  });
});

describe('prepareSystemToolInvoke & InvokeProcessor dataset:read', () => {
  const datasetToolSchema = {
    type: 'object',
    properties: {
      model: {
        type: 'string',
        format: 'modelId'
      },
      datasetIds: {
        type: 'array',
        items: { type: 'string' },
        format: 'datasetIds'
      },
      extraDatasets: {
        type: 'array',
        items: { type: 'string' },
        format: 'datasetIds',
        default: ['507f1f77bcf86cd799439013']
      },
      query: {
        type: 'string'
      }
    }
  };

  it('校验 dataset:read 权限并透传 authorizedDatasetIds 与 isRoot', () => {
    const unauthorized = createProcessor();
    expect(() => unauthorized.getDatasetReadSession()).toThrow(ERROR_ENUM.unAuthorization);

    const processor = new InvokeProcessor({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      permissions: [PluginPermissionEnum['dataset:read']],
      isRoot: true,
      authorizedDatasetIds: ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012']
    });

    const token = processor.generateToken();
    const restored = InvokeProcessor.getInstanceFromToken(token);
    expect(restored.getDatasetReadSession()).toMatchObject({
      teamId: 'team-1',
      tmbId: 'member-1',
      isRoot: true,
      permissions: [PluginPermissionEnum['dataset:read']],
      authorizedDatasetIds: ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439012']
    });
  });

  it('prepareSystemToolInvoke 规范化大小写实体 ID 并按权限与同团队快照收窄模型和知识库授权', async () => {
    const lowerModelId = '68ad85a7463006c963799a05';
    const upperModelId = lowerModelId.toUpperCase();
    const lowerDatasetId = '507f1f77bcf86cd799439011';
    const upperDatasetId = lowerDatasetId.toUpperCase();
    const resourceContext = {
      teamId: 'team-1',
      resourceMap: new Map([
        [`model:${upperModelId}`, { type: 'model', id: ` ${upperModelId} ` }],
        [`dataset:${upperDatasetId}`, { type: 'dataset', id: ` ${upperDatasetId} ` }],
        ['dataset:507f1f77bcf86cd799439013', { type: 'dataset', id: '507f1f77bcf86cd799439013' }],
        ['dataset:507f1f77bcf86cd799439099', { type: 'dataset', id: '507f1f77bcf86cd799439099' }]
      ])
    };

    // 仅声明 dataset:read：可同时继承显式绑定的 selectLLMModel 与 selectDataset 快照授权，且拒绝静态默认值、动态运行时入参与快照外/他节点资源
    const boundToolInput = {
      model: ` ${upperModelId} `,
      datasetIds: [{ datasetId: ` ${upperDatasetId} `, name: 'KB 1' }, '507f1f77bcf86cd799439088'],
      query: '507f1f77bcf86cd799439099'
    };
    const datasetReadPrepared = await prepareSystemToolInvoke({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      toolId: 'systemTool-kbSearch',
      isAnonymousVisitor: true,
      permissions: [PluginPermissionEnum['dataset:read']],
      resourceContext,
      inputSchema: datasetToolSchema,
      rawToolInput: {
        ...boundToolInput,
        // 运行时动态引用带入同应用其他节点已绑定的快照知识库，不得进入当前工具的预授权白名单
        datasetIds: [
          { datasetId: ` ${upperDatasetId} `, name: 'KB 1' },
          '507f1f77bcf86cd799439099',
          '507f1f77bcf86cd799439088'
        ]
      },
      boundToolInput
    });
    expect(
      InvokeProcessor.getInstanceFromToken(datasetReadPrepared.invokeToken).getDatasetReadSession()
    ).toMatchObject({
      isAnonymousVisitor: true,
      authorizedModelIds: [lowerModelId],
      authorizedDatasetIds: [lowerDatasetId]
    });

    // 未提供 boundToolInput 时 fail-closed，不签发任何快照预授权
    const dynamicOnlyPrepared = await prepareSystemToolInvoke({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      toolId: 'systemTool-kbSearch',
      permissions: [PluginPermissionEnum['dataset:read']],
      resourceContext,
      inputSchema: datasetToolSchema,
      rawToolInput: {
        model: upperModelId,
        datasetIds: [lowerDatasetId]
      }
    });
    const dynamicOnlySession = InvokeProcessor.getInstanceFromToken(
      dynamicOnlyPrepared.invokeToken
    ).getDatasetReadSession();
    expect(dynamicOnlySession.authorizedModelIds).toBeUndefined();
    expect(dynamicOnlySession.authorizedDatasetIds).toBeUndefined();

    // 仅声明 model:invoke：签发模型授权，不签发知识库授权
    const modelOnlyPrepared = await prepareSystemToolInvoke({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      toolId: 'systemTool-kbSearch',
      permissions: [PluginPermissionEnum['model:invoke']],
      resourceContext,
      inputSchema: datasetToolSchema,
      rawToolInput: {
        model: upperModelId,
        datasetIds: [lowerDatasetId]
      },
      boundToolInput: {
        model: upperModelId,
        datasetIds: [lowerDatasetId]
      }
    });
    const modelOnlySession = InvokeProcessor.getInstanceFromToken(
      modelOnlyPrepared.invokeToken
    ).getModelInvokeSession();
    expect(modelOnlySession.authorizedModelIds).toEqual([lowerModelId]);
    expect(modelOnlySession.authorizedDatasetIds).toBeUndefined();

    // 跨团队快照或无关权限均不签发任何快照授权
    const crossTeamPrepared = await prepareSystemToolInvoke({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      toolId: 'systemTool-kbSearch',
      permissions: [PluginPermissionEnum['dataset:read']],
      resourceContext: { ...resourceContext, teamId: 'team-other' },
      inputSchema: datasetToolSchema,
      rawToolInput: { model: lowerModelId, datasetIds: [lowerDatasetId] }
    });
    const crossTeamSession = InvokeProcessor.getInstanceFromToken(
      crossTeamPrepared.invokeToken
    ).getDatasetReadSession();
    expect(crossTeamSession.authorizedModelIds).toBeUndefined();
    expect(crossTeamSession.authorizedDatasetIds).toBeUndefined();

    const unrelatedPermPrepared = await prepareSystemToolInvoke({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      toolId: 'systemTool-kbSearch',
      permissions: [PluginPermissionEnum['file-upload:allow']],
      resourceContext,
      inputSchema: datasetToolSchema,
      rawToolInput: { model: lowerModelId, datasetIds: [lowerDatasetId] }
    });
    const unrelatedSession = InvokeProcessor.getInstanceFromToken(
      unrelatedPermPrepared.invokeToken
    ).getSessionWithPermission(PluginPermissionEnum['file-upload:allow']);
    expect(unrelatedSession.authorizedModelIds).toBeUndefined();
    expect(unrelatedSession.authorizedDatasetIds).toBeUndefined();
  });

  it('prepareSystemToolInvoke 统一完成 selectDataset 去重归一、未填可选字段清理与 invokeToken 签发', async () => {
    const resourceContext = {
      teamId: 'team-1',
      isRoot: true,
      resourceMap: new Map([
        ['dataset:507f1f77bcf86cd799439011', { type: 'dataset', id: '507f1f77bcf86cd799439011' }],
        ['dataset:507f1f77bcf86cd799439099', { type: 'dataset', id: '507f1f77bcf86cd799439099' }]
      ])
    };

    const prepared = await prepareSystemToolInvoke({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      hasVerifiedMember: true,
      usageId: 'usage-1',
      toolId: 'systemTool-kbSearch',
      permissions: [PluginPermissionEnum['dataset:read']],
      resourceContext,
      inputSchema: datasetToolSchema,
      rawToolInput: {
        datasetIds: [
          { datasetId: '507f1f77bcf86cd799439011', name: 'KB 1' },
          ' 507f1f77bcf86cd799439011 ',
          '507f1f77bcf86cd799439088'
        ],
        extraDatasets: undefined,
        query: 'hello'
      },
      boundToolInput: {
        datasetIds: [
          { datasetId: '507f1f77bcf86cd799439011', name: 'KB 1' },
          ' 507f1f77bcf86cd799439011 ',
          '507f1f77bcf86cd799439088'
        ]
      }
    });

    expect(prepared.toolInput).toEqual({
      datasetIds: ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439088'],
      extraDatasets: undefined,
      query: 'hello'
    });
    expect(prepared.pluginInput).toEqual({
      datasetIds: ['507f1f77bcf86cd799439011', '507f1f77bcf86cd799439088'],
      query: 'hello'
    });
    expect(prepared.invokeToken).toBeDefined();

    const session = InvokeProcessor.getInstanceFromToken(
      prepared.invokeToken
    ).getDatasetReadSession();
    expect(session).toMatchObject({
      appId: 'app-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      usageId: 'usage-1',
      toolId: 'systemTool-kbSearch',
      isRoot: true,
      hasVerifiedMember: true,
      authorizedDatasetIds: ['507f1f77bcf86cd799439011']
    });
    expect(session.isAnonymousVisitor).toBeUndefined();

    const withoutAppId = await prepareSystemToolInvoke({
      chatId: 'chat-1',
      uId: 'user-1',
      teamId: 'team-1',
      tmbId: 'member-1',
      toolId: 'systemTool-kbSearch',
      permissions: [PluginPermissionEnum['dataset:read']],
      resourceContext,
      inputSchema: datasetToolSchema,
      rawToolInput: { datasetIds: ['507f1f77bcf86cd799439011'] }
    });
    expect(withoutAppId.invokeToken).toBeUndefined();
  });

  it('prepareSystemToolInvoke 为匿名分享访客写入 isAnonymousVisitor 而不写入 hasVerifiedMember', async () => {
    const prepared = await prepareSystemToolInvoke({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'share-visitor-1',
      teamId: 'team-1',
      tmbId: 'publisher-member-1',
      toolId: 'systemTool-kbSearch',
      isAnonymousVisitor: true,
      permissions: [PluginPermissionEnum['dataset:read']],
      inputSchema: datasetToolSchema,
      rawToolInput: { query: 'hello' }
    });

    const anonymousSession = InvokeProcessor.getInstanceFromToken(
      prepared.invokeToken
    ).getDatasetReadSession();
    expect(anonymousSession.isAnonymousVisitor).toBe(true);
    expect(anonymousSession.hasVerifiedMember).toBeUndefined();
  });

  it('prepareSystemToolInvoke 未显式传入 hasVerifiedMember 时不写入成员校验标记（应用 API Key 场景）', async () => {
    const prepared = await prepareSystemToolInvoke({
      appId: 'app-1',
      chatId: 'chat-1',
      uId: 'external-uid-1',
      teamId: 'team-1',
      tmbId: 'key-owner-member-1',
      toolId: 'systemTool-kbSearch',
      hasVerifiedMember: false,
      permissions: [PluginPermissionEnum['dataset:read']],
      inputSchema: datasetToolSchema,
      rawToolInput: { query: 'hello' }
    });

    const appKeySession = InvokeProcessor.getInstanceFromToken(
      prepared.invokeToken
    ).getDatasetReadSession();
    expect(appKeySession.hasVerifiedMember).toBeUndefined();
    expect(appKeySession.isAnonymousVisitor).toBeUndefined();
  });

  it('prepareSystemToolInvoke 按需读取团队目录，仅为静态绑定多库且快照含默认重排模型时签发受限 autoRerankAuthorization', async () => {
    const ds1 = '507f1f77bcf86cd799439021';
    const ds2 = '507f1f77bcf86cd799439022';
    const rerankId = '507f1f77bcf86cd799439023';
    const otherModelId = '507f1f77bcf86cd799439024';
    const catalogHandle = createModelHandle({
      models: [
        AIModelDataSchema.parse({
          scope: 'system',
          isActive: true,
          modelId: rerankId,
          model: 'rerank-default',
          name: 'Default Rerank',
          provider: 'OpenAI',
          type: 'rerank',
          config: {}
        })
      ],
      configuredDefaultModelIds: { rerank: rerankId },
      revision: 1,
      version: 'invoke-auto-rerank-v1'
    });
    const getTeamModelHandleSpy = vi
      .spyOn(modelCatalogService, 'getTeamModelHandle')
      .mockResolvedValue(catalogHandle);
    const resourceContext = {
      teamId: 'team-1',
      resourceMap: new Map([
        [`dataset:${ds1}`, { type: 'dataset', id: ds1 }],
        [`dataset:${ds2}`, { type: 'dataset', id: ds2 }],
        [`model:${rerankId}`, { type: 'model', id: rerankId }],
        [`model:${otherModelId}`, { type: 'model', id: otherModelId }]
      ])
    };

    try {
      const multiPrepared = await prepareSystemToolInvoke({
        appId: 'app-1',
        chatId: 'chat-1',
        uId: 'member-1',
        teamId: 'team-1',
        tmbId: 'tmb-1',
        hasVerifiedMember: true,
        toolId: 'systemTool-dsTool',
        permissions: [PluginPermissionEnum['dataset:read']],
        resourceContext,
        inputSchema: datasetToolSchema,
        rawToolInput: { datasetIds: [ds1, ds2] },
        boundToolInput: { datasetIds: [{ datasetId: ds1.toUpperCase() }, { datasetId: ds2 }] }
      });
      expect(getTeamModelHandleSpy).toHaveBeenCalledExactlyOnceWith({ teamId: 'team-1' });
      const multiSession = InvokeProcessor.getInstanceFromToken(
        multiPrepared.invokeToken
      ).getDatasetReadSession();
      expect(multiSession.authorizedModelIds).toBeUndefined();
      expect(multiSession.autoRerankAuthorization).toEqual({
        modelId: rerankId,
        datasetGroups: [[ds1, ds2]]
      });

      // 单库工具绝不读取模型目录，也不签发 autoRerankAuthorization
      getTeamModelHandleSpy.mockClear();
      const singlePrepared = await prepareSystemToolInvoke({
        appId: 'app-1',
        chatId: 'chat-1',
        uId: 'member-1',
        teamId: 'team-1',
        tmbId: 'tmb-1',
        hasVerifiedMember: true,
        toolId: 'systemTool-dsTool',
        permissions: [PluginPermissionEnum['dataset:read']],
        resourceContext,
        inputSchema: datasetToolSchema,
        rawToolInput: { datasetIds: [ds1] },
        boundToolInput: { datasetIds: [{ datasetId: ds1 }] }
      });
      expect(getTeamModelHandleSpy).not.toHaveBeenCalled();
      expect(
        InvokeProcessor.getInstanceFromToken(singlePrepared.invokeToken).getDatasetReadSession()
          .autoRerankAuthorization
      ).toBeUndefined();
    } finally {
      getTeamModelHandleSpy.mockRestore();
    }
  });

  it('isDebugInvokeToolId 识别调试前缀并忽略普通工具或空值', () => {
    expect(isDebugInvokeToolId(undefined)).toBe(false);
    expect(isDebugInvokeToolId('   ')).toBe(false);
    expect(isDebugInvokeToolId('systemTool-kbSearch')).toBe(false);
    expect(isDebugInvokeToolId(' debug:tmbId:123 ')).toBe(true);
    expect(isDebugInvokeToolId('debug-local-tool')).toBe(true);
  });
});

describe('InvokeProcessor.handleGetUserInfo', () => {
  it('按窄投影返回插件用户所属部门，不被历史记录的 path: null 静默丢弃', async () => {
    const user = await injectRepo(UserRepoToken).create({
      data: {
        username: `invoke-userinfo-${Date.now()}`,
        password: 'password',
        status: UserStatusEnum.active
      }
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Invoke UserInfo Team',
        ownerId: user._id
      }
    });
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(team._id),
        userId: String(user._id),
        name: 'Invoke Member',
        nameSortKey: buildTeamMemberNameSortKey('Invoke Member'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active
      }
    });

    const legacyOrgId = new Types.ObjectId();
    await connectionMongo.connection.collection('team_orgs').insertOne({
      _id: legacyOrgId,
      teamId: team._id,
      pathId: 'legacy-dept-path',
      path: null,
      name: 'Legacy Dept'
    });
    await injectRepo(OrgMemberRepoToken).createMany({
      items: [
        {
          teamId: String(team._id),
          orgId: legacyOrgId.toHexString(),
          tmbId: String(member._id)
        }
      ]
    });

    const processor = new InvokeProcessor({
      appId: String(new Types.ObjectId()),
      chatId: String(new Types.ObjectId()),
      uId: String(user._id),
      teamId: String(team._id),
      tmbId: String(member._id),
      hasVerifiedMember: true,
      permissions: [PluginPermissionEnum['userInfo:read']]
    });

    const userInfo = await processor.handleGetUserInfo();
    expect(userInfo.orgs).toEqual([
      {
        name: 'Legacy Dept',
        pathId: 'legacy-dept-path'
      }
    ]);
    expect(userInfo.groups).toEqual([{ name: 'Invoke UserInfo Team' }]);
  });

  it('拒绝匿名访客和应用级 API Key 通过 handleGetUserInfo 读取发布者用户信息', async () => {
    const baseSession = {
      appId: String(new Types.ObjectId()),
      chatId: String(new Types.ObjectId()),
      uId: 'external-visitor',
      teamId: String(new Types.ObjectId()),
      tmbId: String(new Types.ObjectId()),
      permissions: [PluginPermissionEnum['userInfo:read']]
    };

    const anonymousProcessor = new InvokeProcessor({
      ...baseSession,
      isAnonymousVisitor: true
    });
    const appApiKeyProcessor = new InvokeProcessor({
      ...baseSession,
      hasVerifiedMember: false
    });
    const unverifiedProcessor = new InvokeProcessor({
      ...baseSession
    });

    await expect(anonymousProcessor.handleGetUserInfo()).rejects.toBe(ERROR_ENUM.unAuthorization);
    await expect(appApiKeyProcessor.handleGetUserInfo()).rejects.toBe(ERROR_ENUM.unAuthorization);
    await expect(unverifiedProcessor.handleGetUserInfo()).rejects.toBe(ERROR_ENUM.unAuthorization);
  });
});
