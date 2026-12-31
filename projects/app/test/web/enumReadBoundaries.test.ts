import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppLogTimespanEnum } from '@fastgpt/global/core/app/logs/constants';
import { ChatRoleEnum, ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import {
  BillPayWayEnum,
  BillStatusEnum,
  BillTypeEnum
} from '@fastgpt/global/support/wallet/bill/constants';
import { InvoiceStatusEnum } from '@fastgpt/global/support/wallet/bill/invoice/constants';
import {
  StandardSubLevelEnum,
  SubModeEnum,
  SubTypeEnum
} from '@fastgpt/global/support/wallet/sub/constants';
import {
  DiscountCouponStatusEnum,
  DiscountCouponTypeEnum
} from '@fastgpt/global/support/wallet/sub/discountCoupon/constants';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  adminGet: vi.fn(),
  adminPost: vi.fn()
}));

vi.mock('@/web/common/api/request', () => ({
  GET: mocks.get,
  POST: mocks.post,
  POSTRawFile: vi.fn(),
  PUT: vi.fn(),
  DELETE: vi.fn()
}));

vi.mock('@/web/admin/common/request', () => ({
  GET: mocks.adminGet,
  POST: mocks.adminPost,
  PUT: vi.fn(),
  DELETE: vi.fn()
}));

import { getEvalItemsList } from '@/web/core/app/api/evaluation';
import { getAppDetailById, getMyApps, getMyAppsV2 } from '@/web/core/app/api';
import { getAppFolderPath, getReferencedApps } from '@/web/core/app/api/app';
import {
  getTemplateMarketItemDetail,
  getTemplateMarketItemList
} from '@/web/core/app/api/template';
import { getTeamAppTemplates, getToolSetListV2 } from '@/web/core/app/api/tool';
import { getSystemTemplates } from '@/web/admin/app/templates/api';
import { getInitChatInfo, getInitOutLinkChatInfo } from '@/web/core/chat/api';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getChannelPageList } from '@/web/core/ai/model/channel';
import { getAppChartData, searchAppChatLogs } from '@/web/core/app/api/log';
import {
  getAppLatestVersion,
  getAppVersionDetail,
  getAppVersionList,
  postPublishApp
} from '@/web/core/app/api/version';
import { ContentTypes } from '@fastgpt/global/core/workflow/constants';
import type { NodeToolConfigReadType } from '@fastgpt/global/core/workflow/type/node';
import {
  getDatasetById,
  getDatasetPaths,
  getDatasets,
  getDatasetsV2,
  postDatasetSearch
} from '@/web/core/dataset/api';
import {
  getAllTags,
  getDatasetCollectionById,
  getDatasetCollectionPathById,
  getDatasetCollections,
  getDatasetCollectionTrainingDetail,
  postLinkCollectionSync
} from '@/web/core/dataset/api/collection';
import {
  getApiDatasetCatalog,
  getApiDatasetFileList,
  getApiDatasetSyncState
} from '@/web/core/dataset/api/apiDataset';
import {
  createDatasetDataIndex,
  getDatasetDataItemById,
  getDatasetDataList,
  getQuoteData,
  updateDatasetDataIndex
} from '@/web/core/dataset/api/data';
import {
  getDatasetTrainingError,
  getDatasetTrainingErrorItems,
  getTrainingDataDetail,
  getTrainingError
} from '@/web/core/dataset/api/training';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { isDatasetDataEditableStatus } from '@fastgpt/global/core/dataset/data/utils';
import { getCollectionIcon, isKnownTrainingMode } from '@fastgpt/global/core/dataset/utils';
import { canEditTrainingErrorItem } from '@/pageComponents/dataset/detail/CollectionCard/trainingErrorUtils';
import {
  getSkillDetail,
  getSkillFolderPath,
  getSkillListV2,
  getSkillVersionList
} from '@/web/core/skill/api';
import { getModelStatus, postModelStatusProbe } from '@/web/core/ai/model/statusApi';
import { getUserModelCatalog, getUserModelSummaries } from '@/web/core/ai/model/catalogApi';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { getSystemMigrationList } from '@/web/common/system/migrations/api';
import { getMarketplaceToolDetail, getMarketplaceTools } from '@/web/core/plugin/marketplace/api';
import {
  enablePluginDebugChannel,
  getPluginDebugChannel,
  refreshPluginDebugConnectionKey
} from '@/web/core/plugin/debug/api';
import { getTeamSystemPluginList, getTeamToolDetail } from '@/web/core/plugin/team/api';
import { getAdminSystemToolDetail, getAdminSystemTools } from '@/web/core/plugin/admin/tool/api';
import { SystemToolSystemSecretStatusEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import {
  TeamPluginInstallSourceEnum,
  TeamPluginPolicyStatusEnum,
  TeamPluginRegistrySourceEnum
} from '@fastgpt/global/core/plugin/schema/type';
import { getOperationLogs as getAdminOperationLogs } from '@/web/admin/system/audit/api';
import { getInvoiceList } from '@/web/admin/wallet/bill/invoice/api';
import { getPays } from '@/web/admin/wallet/pay/api';
import { getOpenApiKeys } from '@/web/support/openapi/api';
import {
  checkBalancePayResult,
  getBillDetail,
  getBills,
  postCreatePayBill
} from '@/web/support/wallet/bill/api';
import { getInvoiceBillsList, getInvoiceRecords } from '@/web/support/wallet/bill/invoice/api';
import { getDiscountCouponList } from '@/web/support/wallet/sub/discountCoupon/api';
import {
  getDashboardData,
  getUsageFilterOptions,
  getUserUsages
} from '@/web/support/wallet/usage/api';
import { getUsers } from '@/web/admin/user/api';
import {
  postListModelDeprecationFailures,
  postListModelDeprecationInforms
} from '@/web/admin/system/inform/api';
import { getInforms, getUnreadCount } from '@/web/support/user/inform/api';
import { getAccountCancellationStatus } from '@/web/support/user/account/cancellation/api';
import {
  getChatRecords,
  getChatResDataNode,
  getChatResDataSkeleton
} from '@/web/core/chat/record/api';
import { handleEventSourceData } from '@/web/common/api/fetch';
import { postWorkflowDebug } from '@/web/core/workflow/api';
import { failDebugStep } from '@/web/core/workflow/editor/debug/workflowDebugOverlay';
import { loadWorkflowBuilderVersion } from '@/pageComponents/app/detail/WorkflowComponents/WorkflowBuilder/api';
import { getErrText } from '@fastgpt/global/common/error/utils';
import {
  DatasetCollectionTypeEnum,
  DatasetSearchModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { WORKFLOW_DOCUMENT_SCHEMA_VERSION } from '@fastgpt/global/core/workflow/type/document';
import { checkSandboxExist } from '@/pageComponents/chat/SandboxEditor/api';
import { getTeamList } from '@/web/support/user/team/api';
import { useSystemStore } from '@/web/common/system/useSystemStore';

describe('frontend HTTP read boundary enum normalization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('normalizes unknown numeric evaluation item status to undefined while preserving valid states', async () => {
    mocks.post.mockResolvedValueOnce({
      total: 2,
      list: [
        { evalItemId: '1', evalId: 'e1', status: EvaluationStatusEnum.completed },
        { evalItemId: '2', evalId: 'e1', status: 99 }
      ]
    });

    const res = await getEvalItemsList({ evalId: 'e1', pageNum: 1, pageSize: 20 });
    expect(res.list.map((item) => item.status)).toEqual([
      EvaluationStatusEnum.completed,
      undefined
    ]);
  });

  it('normalizes unknown model status probe values and recomputes summary counts from normalized models', async () => {
    // 模拟新版服务端将新状态 degraded 单独分桶，原始 summary.unknown 为 0
    mocks.get.mockResolvedValueOnce({
      config: { enabled: true, intervalMinutes: 5, webhookTokenConfigured: false },
      summary: { enabledModels: 2, green: 1, yellow: 0, red: 0, unknown: 0, degraded: 1 },
      lastProbeTime: null,
      models: [
        {
          modelId: 'm0',
          name: 'GPT-Green',
          model: 'gpt-4o',
          provider: 'OpenAI',
          type: 'llm',
          status: 'green',
          latest: { status: 'green', attempts: 1 },
          points: [{ status: 'green', totalChecks: 1, failedChecks: 0 }],
          stabilityPercent: 100,
          totalChecks: 1
        },
        {
          modelId: 'm1',
          name: 'GPT',
          model: 'gpt-5',
          provider: 'OpenAI',
          type: 'future_modality',
          status: 'degraded',
          latest: { type: 'future_modality', status: 'degraded', attempts: 1 },
          points: [
            { status: 'green', totalChecks: 1, failedChecks: 0 },
            { status: 'degraded', totalChecks: 1, failedChecks: 0 }
          ],
          stabilityPercent: 50,
          totalChecks: 2
        }
      ]
    });

    const statusRes = await getModelStatus();
    expect(statusRes.models.map((m) => m.type)).toEqual(['llm', UNKNOWN_ENUM_VALUE]);
    expect(statusRes.models.map((m) => m.status)).toEqual(['green', UNKNOWN_ENUM_VALUE]);
    expect(statusRes.models[1]?.latest?.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(statusRes.models[1]?.latest?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(statusRes.models[1]?.points.map((p) => p.status)).toEqual(['green', UNKNOWN_ENUM_VALUE]);
    expect(statusRes.summary).toEqual({
      enabledModels: 2,
      green: 1,
      yellow: 0,
      red: 0,
      unknown: 1
    });

    mocks.post.mockResolvedValueOnce({
      skipped: false,
      startedAt: '2026-01-01T00:00:00.000Z',
      records: [{ modelId: 'm1', type: 'future_modality', status: 'future_state' }]
    });
    const probeRes = await postModelStatusProbe();
    expect(probeRes.records[0]?.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(probeRes.records[0]?.status).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('normalizes unknown invoice statuses and uninvoiced bill types at admin and account boundaries', async () => {
    mocks.adminPost.mockResolvedValueOnce({
      total: 2,
      list: [
        { _id: 'inv-1', status: InvoiceStatusEnum.submitted, createTime: '2026-01-01T00:00:00Z' },
        { _id: 'inv-2', status: 99, createTime: '2026-01-01T00:00:00Z' }
      ]
    });
    const adminRes = await getInvoiceList({ offset: 0, pageSize: 20 });
    expect(adminRes.list.map((item) => item.status)).toEqual([
      InvoiceStatusEnum.submitted,
      undefined
    ]);

    mocks.post.mockResolvedValueOnce({
      total: 2,
      list: [
        { _id: 'inv-1', status: InvoiceStatusEnum.completed, createTime: '2026-01-01T00:00:00Z' },
        { _id: 'inv-2', status: 'completed', createTime: '2026-01-01T00:00:00Z' }
      ]
    });
    const accountRes = await getInvoiceRecords({ pageNum: 1, pageSize: 20 });
    expect(accountRes.list.map((item) => item.status)).toEqual([
      InvoiceStatusEnum.completed,
      undefined
    ]);

    mocks.get.mockResolvedValueOnce([
      { _id: 'b1', price: 100, type: BillTypeEnum.extraPoints, orderId: 'o1' },
      { _id: 'b2', price: 200, type: 'futureBillType', orderId: 'o2' }
    ]);
    const bills = await getInvoiceBillsList();
    expect(bills.map((bill) => bill.type)).toEqual([BillTypeEnum.extraPoints, UNKNOWN_ENUM_VALUE]);
  });

  it('rejects null or malformed required outer payloads while preserving valid empty lists', async () => {
    // 模型状态缺失外层对象、config 或 models 非数组时必须抛错，避免页面读取 data.config.enabled 崩溃
    mocks.get.mockResolvedValueOnce(null);
    await expect(getModelStatus()).rejects.toThrow(TypeError);
    mocks.get.mockResolvedValueOnce({ models: [] });
    await expect(getModelStatus()).rejects.toThrow(TypeError);
    mocks.get.mockResolvedValueOnce({
      config: { enabled: true, intervalMinutes: 5, webhookTokenConfigured: false },
      summary: { enabledModels: 0, green: 0, yellow: 0, red: 0, unknown: 0 },
      lastProbeTime: null,
      models: []
    });
    await expect(getModelStatus()).resolves.toMatchObject({ models: [], summary: { unknown: 0 } });

    // 手动探测返回 null 或缺少 records 数组时必须抛错，避免弹出伪成功提示
    mocks.post.mockResolvedValueOnce(null);
    await expect(postModelStatusProbe()).rejects.toThrow(TypeError);
    mocks.post.mockResolvedValueOnce({
      skipped: true,
      startedAt: '2026-01-01T00:00:00Z',
      records: []
    });
    await expect(postModelStatusProbe()).resolves.toMatchObject({ records: [] });

    // 系统升级列表返回 null 或缺失 migrations/progress 数组时必须抛错，避免空数组 every() 误停轮询
    mocks.get.mockResolvedValueOnce(null);
    await expect(getSystemMigrationList()).rejects.toThrow(TypeError);
    mocks.get.mockResolvedValueOnce({
      migrations: [{ id: 'm1', status: 'running', progress: null }]
    });
    await expect(getSystemMigrationList()).rejects.toThrow(TypeError);
    mocks.get.mockResolvedValueOnce({ migrations: [] });
    await expect(getSystemMigrationList()).resolves.toEqual({ migrations: [] });

    // 分页与详情接口对损坏外层结构保留失败语义，交给 usePagination / useRequest 错误处理
    mocks.get.mockResolvedValueOnce({ total: 5, list: null });
    await expect(
      getChannelPageList({ offset: 0, pageSize: 20, channelType: 'system' })
    ).rejects.toThrow(TypeError);
    mocks.post.mockResolvedValueOnce(null);
    await expect(getEvalItemsList({ evalId: 'e1', pageNum: 1, pageSize: 20 })).rejects.toThrow(
      TypeError
    );
    mocks.post.mockResolvedValueOnce({ total: 1, list: 'invalid' });
    await expect(getInvoiceRecords({ pageNum: 1, pageSize: 20 })).rejects.toThrow(TypeError);
    mocks.adminPost.mockResolvedValueOnce(null);
    await expect(getInvoiceList({ offset: 0, pageSize: 20 })).rejects.toThrow(TypeError);
    mocks.post.mockResolvedValueOnce({ total: 0, list: 'bad' });
    await expect(getMarketplaceTools({ pageNum: 1, pageSize: 20 })).rejects.toThrow(TypeError);
    mocks.get.mockResolvedValueOnce(null);
    await expect(getMarketplaceToolDetail({ toolId: 't1' })).rejects.toThrow(TypeError);
  });

  it('normalizes unknown app chat log sources and folds unknown chart source keys into unknown', async () => {
    mocks.post.mockResolvedValueOnce({
      list: [
        {
          _id: 'log-1',
          chatId: 'c1',
          source: 'future_channel',
          publishSource: { type: 'future_channel', name: 'Future Bot' }
        },
        {
          _id: 'log-2',
          chatId: 'c2',
          source: ChatSourceEnum.online
        }
      ]
    });
    const logs = await searchAppChatLogs({
      appId: '68ad85a7463006c963799a05',
      dateStart: '2026-01-01T00:00:00Z',
      dateEnd: '2026-01-02T00:00:00Z'
    });
    expect(logs.list[0]?.source).toBe(ChatSourceEnum.unknown);
    expect(logs.list[0]?.publishSource?.type).toBe(ChatSourceEnum.unknown);
    expect(logs.list[1]?.source).toBe(ChatSourceEnum.online);

    mocks.post.mockResolvedValueOnce({
      userData: [
        {
          timestamp: 1704067200,
          summary: {
            userCount: 10,
            newUserCount: 4,
            retentionUserCount: 2,
            points: 100,
            inputTokens: 10,
            outputTokens: 20,
            sourceCountMap: {
              [ChatSourceEnum.online]: 5,
              [ChatSourceEnum.unknown]: 1,
              future_channel_a: 2,
              future_channel_b: 3
            }
          }
        }
      ],
      chatData: [],
      appData: []
    });
    const chart = await getAppChartData({
      appId: '68ad85a7463006c963799a05',
      dateStart: '2026-01-01T00:00:00Z',
      dateEnd: '2026-01-02T00:00:00Z',
      offset: 0,
      userTimespan: AppLogTimespanEnum.day,
      chatTimespan: AppLogTimespanEnum.day,
      appTimespan: AppLogTimespanEnum.day
    });
    expect(chart.userData[0]?.summary.sourceCountMap).toEqual({
      [ChatSourceEnum.online]: 5,
      [ChatSourceEnum.unknown]: 6
    });

    mocks.post.mockResolvedValueOnce(null);
    await expect(
      searchAppChatLogs({
        appId: '68ad85a7463006c963799a05',
        dateStart: '2026-01-01T00:00:00Z',
        dateEnd: '2026-01-02T00:00:00Z'
      })
    ).rejects.toThrow(TypeError);
    mocks.post.mockResolvedValueOnce(null);
    await expect(
      getAppChartData({
        appId: '68ad85a7463006c963799a05',
        dateStart: '2026-01-01T00:00:00Z',
        dateEnd: '2026-01-02T00:00:00Z',
        offset: 0,
        userTimespan: AppLogTimespanEnum.day,
        chatTimespan: AppLogTimespanEnum.day,
        appTimespan: AppLogTimespanEnum.day
      })
    ).rejects.toThrow(TypeError);
  });

  it('normalizes unknown sourceMember status across usage, openapi, audit, logs, apps, datasets, and versions', async () => {
    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          id: 'u1',
          source: 'future_source',
          sourceMember: { name: 'Legacy', status: 'waiting' },
          list: []
        }
      ],
      context: {
        canManageMembers: true,
        scope: 'team',
        subjectFilter: { type: 'member', ids: [] },
        selectedItems: [{ id: 'm1', name: 'Future', status: 'future_status' }],
        notices: [],
        selectionChanged: false,
        scopeChanged: false,
        resetPagination: false
      }
    });
    const usages = await getUserUsages({ pageNum: 1, pageSize: 20 });
    expect(usages.list[0]?.source).toBe(UNKNOWN_ENUM_VALUE);
    expect(usages.list[0]?.sourceMember?.status).toBe('waiting');
    expect(usages.context?.selectedItems[0]?.status).toBe(UNKNOWN_ENUM_VALUE);

    mocks.post.mockResolvedValueOnce({
      list: [],
      context: {
        canManageMembers: true,
        scope: 'team',
        subjectFilter: { type: 'member', ids: [] },
        selectedItems: [{ id: 'm1', name: 'Future', status: 'future_status' }],
        notices: [],
        selectionChanged: false,
        scopeChanged: false,
        resetPagination: false
      }
    });
    const dashboard = await getDashboardData({
      dateStart: '2026-01-01T00:00:00Z',
      dateEnd: '2026-01-02T00:00:00Z',
      unit: 'day'
    });
    expect(!Array.isArray(dashboard) && dashboard.context.selectedItems[0]?.status).toBe(
      UNKNOWN_ENUM_VALUE
    );

    mocks.post.mockResolvedValueOnce({
      context: {
        canManageMembers: true,
        scope: 'team',
        subjectFilter: { type: 'member', ids: [] },
        selectedItems: [{ id: 'm1', name: 'Future', status: 'future_status' }],
        notices: [],
        selectionChanged: false,
        scopeChanged: false,
        resetPagination: false
      },
      list: [{ id: 'm2', name: 'Legacy', status: 'waiting' }],
      total: 1,
      hasMore: false,
      breadcrumbs: []
    });
    const filterOptions = await getUsageFilterOptions({
      subjectFilter: { type: 'member', ids: [] }
    });
    expect(filterOptions.context.selectedItems[0]?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(filterOptions.list[0]?.status).toBe('waiting');

    mocks.get.mockResolvedValueOnce([
      { _id: 'k1', sourceMember: { name: 'Alice', status: 'future_status' }, tags: [] }
    ]);
    const apiKeys = await getOpenApiKeys();
    expect(apiKeys[0]?.sourceMember?.status).toBe(UNKNOWN_ENUM_VALUE);

    mocks.adminPost.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          _id: 'a1',
          sourceMember: { name: 'Admin', status: 'future_status' },
          event: 'FUTURE_ADMIN_EVENT',
          timestamp: '2026-01-01T00:00:00Z'
        }
      ]
    });
    const adminLogs = await getAdminOperationLogs({ pageNum: 1, pageSize: 20 });
    expect(adminLogs.list[0]?.sourceMember.status).toBe(UNKNOWN_ENUM_VALUE);

    mocks.post.mockResolvedValueOnce({
      list: [
        {
          _id: 'l1',
          chatId: 'c1',
          source: ChatSourceEnum.online,
          sourceMember: { name: 'User', status: 'future_status' },
          authMember: { name: 'Auth', status: 'waiting' }
        }
      ]
    });
    const chatLogs = await searchAppChatLogs({
      appId: '68ad85a7463006c963799a05',
      dateStart: '2026-01-01T00:00:00Z',
      dateEnd: '2026-01-02T00:00:00Z'
    });
    expect(chatLogs.list[0]?.sourceMember?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(chatLogs.list[0]?.authMember?.status).toBe('waiting');

    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [{ _id: 'v1', sourceMember: { name: 'Pub', status: 'future_status' } }]
    });
    const appVersions = await getAppVersionList({ appId: 'a1', pageNum: 1, pageSize: 20 });
    expect(appVersions.list[0]?.sourceMember.status).toBe(UNKNOWN_ENUM_VALUE);

    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [{ _id: 'sv1', sourceMember: { name: 'Pub', status: 'future_status' } }]
    });
    const skillVersions = await getSkillVersionList({ skillId: 's1', offset: 0, pageSize: 20 });
    expect(skillVersions.list[0]?.sourceMember.status).toBe(UNKNOWN_ENUM_VALUE);

    mocks.post.mockResolvedValueOnce([
      { _id: 'app1', sourceMember: { name: 'Owner', status: 'future_status' } }
    ]);
    expect((await getMyApps())[0]?.sourceMember?.status).toBe(UNKNOWN_ENUM_VALUE);

    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [{ _id: 'app1', sourceMember: { name: 'Owner', status: 'future_status' } }]
    });
    expect((await getMyAppsV2({ pageNum: 1, pageSize: 20 })).list[0]?.sourceMember?.status).toBe(
      UNKNOWN_ENUM_VALUE
    );

    mocks.post.mockResolvedValueOnce([
      { _id: 'ds1', sourceMember: { name: 'Owner', status: 'future_status' } }
    ]);
    expect((await getDatasets({}))[0]?.sourceMember?.status).toBe(UNKNOWN_ENUM_VALUE);

    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [{ _id: 'ds1', sourceMember: { name: 'Owner', status: 'future_status' } }]
    });
    expect((await getDatasetsV2({ pageNum: 1, pageSize: 20 })).list[0]?.sourceMember?.status).toBe(
      UNKNOWN_ENUM_VALUE
    );

    mocks.post.mockResolvedValueOnce({
      total: 2,
      list: [
        { _id: 'sk1', sourceMember: { name: 'Legacy', status: 'waiting' } },
        { _id: 'sk2', sourceMember: { name: 'Future', status: 'future_status' } }
      ]
    });
    const skills = await getSkillListV2({ page: 1, pageSize: 20 });
    expect(skills.list.map((item) => item.sourceMember?.status)).toEqual([
      'waiting',
      UNKNOWN_ENUM_VALUE
    ]);

    mocks.get.mockResolvedValueOnce({
      list: [{ _id: 'app1', sourceMember: { name: 'Future', status: 'future_status' } }],
      hiddenApps: [{ sourceMember: { name: 'Legacy', status: 'waiting' } }],
      hiddenCount: 1
    });
    const cancelToken = new AbortController();
    const params = {
      resourceType: 'dataset',
      resourceId: '68ad85a7463006c963799a05',
      offset: 0,
      pageSize: 20
    } as const;
    const referencedApps = await getReferencedApps(params, cancelToken);
    expect(mocks.get).toHaveBeenLastCalledWith({
      url: '/core/app/referencedApps',
      params,
      config: { cancelToken }
    });
    expect(referencedApps.list[0]?.sourceMember?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(referencedApps.hiddenApps[0]?.sourceMember?.status).toBe('waiting');
  });

  it('normalizes account cancellation, user informs, and admin users at frontend read boundaries', async () => {
    const baseState = useSystemStore.getState();
    const systemStateSpy = vi.spyOn(useSystemStore, 'getState').mockReturnValue({
      ...baseState,
      feConfigs: { ...baseState.feConfigs, isPlus: true }
    });
    try {
      mocks.get.mockResolvedValueOnce({
        status: 'none',
        canRequestCancellation: true,
        verificationMethod: 'passkey',
        maskedAccount: 'u***@example.com',
        unavailableReason: 'future_block'
      });
      await expect(getAccountCancellationStatus()).resolves.toMatchObject({
        status: 'none',
        verificationMethod: UNKNOWN_ENUM_VALUE,
        unavailableReason: UNKNOWN_ENUM_VALUE
      });
      mocks.get.mockResolvedValueOnce(null);
      await expect(getAccountCancellationStatus()).rejects.toThrow(TypeError);
    } finally {
      systemStateSpy.mockRestore();
    }

    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          _id: 'inf-1',
          userId: 'u-1',
          time: new Date('2026-01-01T00:00:00.000Z'),
          level: 'critical_v2',
          title: 'Notice',
          content: 'Body',
          read: false
        }
      ]
    });
    const informs = await getInforms({ pageNum: 1, pageSize: 20 });
    expect(informs.list[0]?.level).toBe(UNKNOWN_ENUM_VALUE);

    mocks.get.mockResolvedValueOnce(0);
    await expect(getUnreadCount()).resolves.toBe(0);
    mocks.get.mockResolvedValueOnce({
      unReadCount: 1,
      importantInforms: [
        {
          _id: 'inf-2',
          userId: 'u-1',
          time: new Date('2026-01-01T00:00:00.000Z'),
          level: 'critical_v2',
          title: 'Alert',
          content: 'Body',
          read: false
        }
      ]
    });
    await expect(getUnreadCount()).resolves.toMatchObject({
      unReadCount: 1,
      importantInforms: [{ level: UNKNOWN_ENUM_VALUE }]
    });
    mocks.get.mockResolvedValueOnce(null);
    await expect(getUnreadCount()).rejects.toThrow(TypeError);

    mocks.adminPost.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          _id: 'u-1',
          username: 'alice',
          teams: [],
          status: 'suspended_v2',
          createTime: new Date('2026-01-01T00:00:00.000Z'),
          isSsoUser: false
        }
      ]
    });
    const adminUsers = await getUsers({ pageNum: 1, pageSize: 20 });
    expect(adminUsers.list[0]?.status).toBe(UNKNOWN_ENUM_VALUE);
    mocks.adminPost.mockResolvedValueOnce(null);
    await expect(getUsers({ pageNum: 1, pageSize: 20 })).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce([
      {
        teamId: 't-1',
        teamName: 'Team A',
        accountCancellation: { status: 'future_cancel_phase' }
      }
    ]);
    const teams = await getTeamList('active');
    expect(teams[0]?.accountCancellation?.status).toBe(UNKNOWN_ENUM_VALUE);

    mocks.adminPost.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          id: 'plan-1',
          models: ['m-1'],
          plannedDeprecationAt: '2026-12-31T23:59:00+08:00',
          createdAt: '2026-10-29T00:00:00.000Z',
          runs: [
            {
              runIndex: 0,
              kind: 'future_kind',
              status: 'paused_v2',
              channels: ['inApp', 'webhook'],
              failureCount: 0
            }
          ]
        }
      ]
    });
    const deprecationInforms = await postListModelDeprecationInforms({ pageNum: 1, pageSize: 20 });
    expect(deprecationInforms.list[0]?.runs[0]).toMatchObject({
      kind: UNKNOWN_ENUM_VALUE,
      status: UNKNOWN_ENUM_VALUE,
      channels: ['inApp', UNKNOWN_ENUM_VALUE]
    });
    mocks.adminPost.mockResolvedValueOnce(null);
    await expect(postListModelDeprecationInforms({ pageNum: 1, pageSize: 20 })).rejects.toThrow(
      TypeError
    );

    mocks.adminPost.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          id: 'fail-1',
          runIndex: 0,
          teamId: 't-1',
          channel: 'webhook',
          targetId: 'target-1',
          errorSummary: 'failed',
          failedAt: '2026-10-30T00:01:00.000Z',
          status: 'archived_v2'
        }
      ]
    });
    const deprecationFailures = await postListModelDeprecationFailures({
      campaignId: 'plan-1',
      runIndex: 0,
      pageNum: 1,
      pageSize: 20
    });
    expect(deprecationFailures.list[0]).toMatchObject({
      channel: UNKNOWN_ENUM_VALUE,
      status: UNKNOWN_ENUM_VALUE
    });
    mocks.adminPost.mockResolvedValueOnce(null);
    await expect(
      postListModelDeprecationFailures({
        campaignId: 'plan-1',
        runIndex: 0,
        pageNum: 1,
        pageSize: 20
      })
    ).rejects.toThrow(TypeError);
  });

  it('normalizes unknown folderAccessMode to navigate while preserving omitted values across folder list and path APIs', async () => {
    mocks.post.mockResolvedValueOnce([
      { _id: 'a1', folderAccessMode: 'read' },
      {
        _id: 'a2',
        folderAccessMode: 'future_mode',
        sourceMember: { name: 'Alice', avatar: '', status: 'future_status' }
      },
      { _id: 'a3' }
    ]);
    const apps = await getMyApps();
    expect(apps.map((item) => item.folderAccessMode)).toEqual(['read', 'navigate', undefined]);
    expect(apps[1]?.sourceMember?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(Object.hasOwn(apps[2]!, 'folderAccessMode')).toBe(false);
    expect(Object.hasOwn(apps[2]!, 'sourceMember')).toBe(false);

    mocks.post.mockResolvedValueOnce({
      total: 2,
      list: [
        { _id: 'a1', folderAccessMode: 'navigate' },
        {
          _id: 'a2',
          folderAccessMode: null,
          sourceMember: { name: 'Bob', avatar: '', status: 'future_status' }
        }
      ]
    });
    const appsV2 = await getMyAppsV2();
    expect(appsV2.list.map((item) => item.folderAccessMode)).toEqual(['navigate', 'navigate']);
    expect(appsV2.list[1]?.sourceMember?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(Object.hasOwn(appsV2.list[0]!, 'sourceMember')).toBe(false);

    mocks.get.mockResolvedValueOnce([
      { parentId: 'p1', parentName: 'Root', folderAccessMode: 'future_mode' },
      { parentId: 'p2', parentName: 'Leaf' }
    ]);
    const appPath = await getAppFolderPath({ sourceId: 'p2' });
    expect(appPath.map((item) => item.folderAccessMode)).toEqual(['navigate', undefined]);

    mocks.post.mockResolvedValueOnce([
      {
        _id: 'd0',
        folderAccessMode: 'future_mode',
        sourceMember: { name: 'Carol', avatar: '', status: 'future_status' }
      },
      { _id: 'd_bare' }
    ]);
    const datasets = await getDatasets({});
    expect(datasets[0]?.folderAccessMode).toBe('navigate');
    expect(datasets[0]?.sourceMember?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(Object.hasOwn(datasets[1]!, 'folderAccessMode')).toBe(false);
    expect(Object.hasOwn(datasets[1]!, 'sourceMember')).toBe(false);

    mocks.post.mockResolvedValueOnce({
      total: 2,
      list: [
        {
          _id: 'd1',
          folderAccessMode: 'future_mode',
          sourceMember: { name: 'Dan', avatar: '', status: 'future_status' }
        },
        { _id: 'd2', folderAccessMode: 'read' }
      ]
    });
    const datasetsV2 = await getDatasetsV2({});
    expect(datasetsV2.list.map((item) => item.folderAccessMode)).toEqual(['navigate', 'read']);
    expect(datasetsV2.list[0]?.sourceMember?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(Object.hasOwn(datasetsV2.list[1]!, 'sourceMember')).toBe(false);

    mocks.get.mockResolvedValueOnce([
      { parentId: 'dp1', parentName: 'Folder', folderAccessMode: 'future_mode' }
    ]);
    const datasetPaths = await getDatasetPaths({ sourceId: 'dp1' });
    expect(datasetPaths[0]?.folderAccessMode).toBe('navigate');

    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [{ _id: 'c1', folderAccessMode: 'future_mode' }]
    });
    const collections = await getDatasetCollections({ datasetId: 'd1', offset: 0, pageSize: 20 });
    expect(collections.list[0]?.folderAccessMode).toBe('navigate');

    mocks.get.mockResolvedValueOnce([
      { parentId: 'cp1', parentName: 'ColFolder', folderAccessMode: 'future_mode' }
    ]);
    const colPaths = await getDatasetCollectionPathById('cp1');
    expect(colPaths[0]?.folderAccessMode).toBe('navigate');

    mocks.post.mockResolvedValueOnce({
      total: 2,
      list: [
        {
          _id: 's1',
          folderAccessMode: 'future_mode',
          sourceMember: { name: 'Eve', avatar: '', status: 'future_status' }
        },
        { _id: 's2' }
      ]
    });
    const skills = await getSkillListV2({});
    expect(skills.list[0]?.folderAccessMode).toBe('navigate');
    expect(skills.list[0]?.sourceMember?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(Object.hasOwn(skills.list[1]!, 'folderAccessMode')).toBe(false);
    expect(Object.hasOwn(skills.list[1]!, 'sourceMember')).toBe(false);

    mocks.get.mockResolvedValueOnce([
      { parentId: 'sp1', parentName: 'SkillFolder', folderAccessMode: 'future_mode' }
    ]);
    const skillPaths = await getSkillFolderPath({ sourceId: 'sp1', type: 'current' });
    expect(skillPaths[0]?.folderAccessMode).toBe('navigate');

    mocks.get.mockResolvedValueOnce(null);
    await expect(getAppFolderPath({ sourceId: 'p2' })).rejects.toThrow(TypeError);
  });

  it('normalizes unknown sandbox unavailableReason to truthy unknown (fail-closed) while preserving undefined', async () => {
    mocks.post.mockResolvedValueOnce({
      exists: false,
      unavailableReason: 'futureQuotaFreeze'
    });
    const unavailable = await checkSandboxExist({
      appId: '68ad85a7463006c963799a05',
      chatId: 'chat-1'
    });
    expect(unavailable).toEqual({ exists: false, unavailableReason: UNKNOWN_ENUM_VALUE });

    mocks.post.mockResolvedValueOnce({ exists: true });
    const available = await checkSandboxExist({
      appId: '68ad85a7463006c963799a05',
      chatId: 'chat-1'
    });
    expect(available).toEqual({ exists: true });
    expect('unavailableReason' in available).toBe(false);
  });

  it('normalizes wallet bill and admin pay read boundaries while preserving null detail and omitted metadata', async () => {
    mocks.post.mockResolvedValueOnce({
      total: 2,
      list: [
        {
          _id: 'b1',
          teamId: 't1',
          tmbId: 'm1',
          createTime: '2026-01-01T00:00:00Z',
          orderId: 'o1',
          status: BillStatusEnum.SUCCESS,
          type: BillTypeEnum.standSubPlan,
          price: 9900,
          metadata: { month: 1 }
        },
        {
          _id: 'b2',
          teamId: 't1',
          tmbId: 'm1',
          createTime: '2026-01-01T00:00:00Z',
          orderId: 'o2',
          status: 'PROCESSING_V2',
          type: 'future_bill_type',
          price: 9900,
          metadata: {
            payWay: 'apple_pay',
            subMode: 'quarter',
            standSubLevel: 'platinum',
            extraField: 'kept'
          }
        }
      ]
    });
    const bills = await getBills({ pageNum: 1, pageSize: 20 });
    expect(bills.list[0]?.status).toBe(BillStatusEnum.SUCCESS);
    expect(bills.list[0]?.type).toBe(BillTypeEnum.standSubPlan);
    expect(Object.hasOwn(bills.list[0]!.metadata, 'payWay')).toBe(false);
    expect(bills.list[1]).toMatchObject({
      status: UNKNOWN_ENUM_VALUE,
      type: UNKNOWN_ENUM_VALUE,
      metadata: {
        payWay: UNKNOWN_ENUM_VALUE,
        subMode: UNKNOWN_ENUM_VALUE,
        standSubLevel: UNKNOWN_ENUM_VALUE,
        extraField: 'kept'
      }
    });
    mocks.post.mockResolvedValueOnce(null);
    await expect(getBills({ pageNum: 1, pageSize: 20 })).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce(null);
    await expect(getBillDetail('b-missing')).resolves.toBeNull();

    mocks.get.mockResolvedValueOnce(undefined);
    await expect(getBillDetail('b-undefined')).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce({
      _id: 'b2',
      teamId: 't1',
      tmbId: 'm1',
      createTime: '2026-01-01T00:00:00Z',
      orderId: 'o2',
      status: 'PROCESSING_V2',
      type: 'future_bill_type',
      price: 0,
      metadata: { payWay: 'apple_pay', extraField: 'kept' },
      couponDetail: {
        key: 'coupon-1',
        type: 'partner_v2',
        subscriptions: [
          { type: 'future_sub_type', durationDay: 30, level: 'platinum' },
          { type: SubTypeEnum.extraPoints, durationDay: 30, level: '' }
        ]
      }
    });
    const detail = await getBillDetail('b2');
    expect(detail).toMatchObject({
      status: UNKNOWN_ENUM_VALUE,
      type: UNKNOWN_ENUM_VALUE,
      metadata: { payWay: UNKNOWN_ENUM_VALUE, extraField: 'kept' },
      couponDetail: {
        key: 'coupon-1',
        type: UNKNOWN_ENUM_VALUE,
        subscriptions: [
          { type: UNKNOWN_ENUM_VALUE, durationDay: 30 },
          { type: SubTypeEnum.extraPoints, durationDay: 30 }
        ]
      }
    });
    expect(Object.hasOwn(detail!.couponDetail!.subscriptions[0]!, 'level')).toBe(false);
    expect(Object.hasOwn(detail!.couponDetail!.subscriptions[1]!, 'level')).toBe(false);
    mocks.get.mockResolvedValueOnce('malformed');
    await expect(getBillDetail('b-bad')).rejects.toThrow(TypeError);

    mocks.post.mockResolvedValueOnce({
      billId: 'b3',
      readPrice: 99,
      payment: 'apple_pay',
      payUrl: 'https://pay.example.com/3'
    });
    const created = await postCreatePayBill({
      type: BillTypeEnum.standSubPlan,
      level: StandardSubLevelEnum.basic,
      subMode: SubModeEnum.month
    });
    expect(created.payment).toBe(UNKNOWN_ENUM_VALUE);
    mocks.post.mockResolvedValueOnce(null);
    await expect(
      postCreatePayBill({
        type: BillTypeEnum.standSubPlan,
        level: StandardSubLevelEnum.basic,
        subMode: SubModeEnum.month
      })
    ).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce({ status: 'PROCESSING_V2' });
    await expect(checkBalancePayResult('b3')).resolves.toEqual({ status: UNKNOWN_ENUM_VALUE });
    mocks.get.mockResolvedValueOnce(null);
    await expect(checkBalancePayResult('b3')).rejects.toThrow(TypeError);

    mocks.adminPost.mockResolvedValueOnce({
      total: 2,
      list: [
        {
          _id: 'p1',
          teamId: 't1',
          tmbId: 'm1',
          username: 'alice',
          createTime: '2026-01-01T00:00:00Z',
          orderId: 'o1',
          status: BillStatusEnum.SUCCESS,
          type: BillTypeEnum.standSubPlan,
          price: 9900,
          metadata: {
            payWay: BillPayWayEnum.wx,
            subMode: SubModeEnum.month,
            standSubLevel: StandardSubLevelEnum.basic
          }
        },
        {
          _id: 'p2',
          teamId: 't1',
          tmbId: 'm1',
          username: 'bob',
          createTime: '2026-01-01T00:00:00Z',
          orderId: 'o2',
          status: 'PENDING_SETTLEMENT',
          type: 'aiCreditsV2',
          price: 9900,
          metadata: {
            payWay: 'retired_channel',
            subMode: 'quarter',
            standSubLevel: 'platinum',
            wecomLicense: { buyStatus: 'failed' }
          }
        }
      ]
    });
    const pays = await getPays({ pageNum: 1, pageSize: 20 });
    expect(pays.list[0]?.metadata).toEqual({
      payWay: BillPayWayEnum.wx,
      subMode: SubModeEnum.month,
      standSubLevel: StandardSubLevelEnum.basic
    });
    expect(pays.list[1]?.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(pays.list[1]?.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(pays.list[1]?.metadata).toEqual({
      payWay: undefined,
      subMode: undefined,
      standSubLevel: undefined,
      wecomLicense: { buyStatus: 'failed' }
    });
    mocks.adminPost.mockResolvedValueOnce(null);
    await expect(getPays({ pageNum: 1, pageSize: 20 })).rejects.toThrow(TypeError);
  });

  it('normalizes dataset, collection, training, tag, apiDataset, data detail, and search read boundaries', async () => {
    mocks.get.mockResolvedValueOnce({
      _id: 'ds1',
      type: 'futureDatasetType',
      status: 'futureStatus',
      permissionSyncStatus: 'futureSyncStatus',
      chunkSettings: { trainingType: 'futureProcessMode', chunkSplitMode: 'futureSplit' }
    });
    const datasetDetail = await getDatasetById('ds1');
    expect(datasetDetail.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(datasetDetail.status).toBe(UNKNOWN_ENUM_VALUE);
    expect(datasetDetail.permissionSyncStatus).toBe(UNKNOWN_ENUM_VALUE);
    expect(datasetDetail.chunkSettings?.trainingType).toBeUndefined();
    expect(datasetDetail.chunkSettings?.chunkSplitMode).toBeUndefined();

    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          _id: 'c1',
          type: 'futureColType',
          trainingType: 'futureProcessMode',
          slowestTrainingMode: 'futureStage',
          slowestTrainingStatus: 'futureStatus',
          pausedStatus: 'futurePause'
        }
      ]
    });
    const colList = await getDatasetCollections({ datasetId: 'ds1', offset: 0, pageSize: 20 });
    expect(colList.list[0]).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      trainingType: undefined,
      slowestTrainingMode: UNKNOWN_ENUM_VALUE,
      slowestTrainingStatus: UNKNOWN_ENUM_VALUE,
      pausedStatus: undefined
    });

    mocks.get.mockResolvedValueOnce({
      _id: 'c1',
      type: 'futureColType',
      chunkSplitMode: 'futureSplit',
      slowestTrainingStatus: 'futureStatus',
      dataset: { _id: 'ds1', type: 'futureDatasetType' }
    });
    const colDetail = await getDatasetCollectionById('c1');
    expect(colDetail.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(colDetail.chunkSplitMode).toBeUndefined();
    expect(colDetail.slowestTrainingStatus).toBe(UNKNOWN_ENUM_VALUE);
    expect(colDetail.dataset.type).toBe(UNKNOWN_ENUM_VALUE);

    mocks.get.mockResolvedValueOnce({
      trainingType: 'futureProcessMode',
      advancedTraining: { customPdfParse: false, imageIndex: false, autoIndexes: false },
      queuedCounts: { futureMode: 2 },
      trainingCounts: {},
      errorCounts: { futureA: 1, futureB: 3 },
      trainedCount: 10
    });
    const trainingDetail = await getDatasetCollectionTrainingDetail('c1');
    expect(trainingDetail.trainingType).toBeUndefined();
    expect(trainingDetail.queuedCounts[UNKNOWN_ENUM_VALUE]).toBe(2);
    expect(trainingDetail.errorCounts[UNKNOWN_ENUM_VALUE]).toBe(4);

    mocks.post.mockResolvedValueOnce('futureSyncResult');
    expect(await postLinkCollectionSync('c1')).toBe(UNKNOWN_ENUM_VALUE);
    mocks.post.mockResolvedValueOnce(null);
    await expect(postLinkCollectionSync('c1')).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce({
      list: [
        { _id: 't1', tag: 'legacy' },
        { _id: 't2', tag: 'future', tagType: 'futureTagType' }
      ]
    });
    const tags = await getAllTags('ds1');
    expect(tags.list.map((item) => item.tagType)).toEqual(['string', UNKNOWN_ENUM_VALUE]);

    mocks.post.mockResolvedValueOnce([{ id: 'f1', type: 'futureNodeType', name: 'Node' }]);
    expect((await getApiDatasetFileList({ datasetId: 'ds1' }))[0]?.type).toBe(UNKNOWN_ENUM_VALUE);
    mocks.post.mockResolvedValueOnce([{ id: 'd1', type: 'futureNodeType', name: 'Dir' }]);
    expect((await getApiDatasetCatalog({}))[0]?.type).toBe(UNKNOWN_ENUM_VALUE);
    mocks.get.mockResolvedValueOnce({
      syncAll: false,
      collections: [{ collectionId: 'c1', sourceId: 's1', type: 'futureColType' }]
    });
    expect((await getApiDatasetSyncState({ datasetId: 'ds1' })).collections[0]?.type).toBe(
      UNKNOWN_ENUM_VALUE
    );

    mocks.get.mockResolvedValueOnce({
      id: 'data1',
      indexes: [
        { dataId: 'v1', type: 'futureIndexType', text: 'abc' },
        { dataId: 'v2', text: 'legacy-missing-type' },
        { dataId: 'v3', type: null, text: 'legacy-null-type' }
      ],
      indexStatus: 'futureChunkStatus'
    });
    const dataDetail = await getDatasetDataItemById('data1');
    expect(dataDetail.indexes.map((idx) => idx.type)).toEqual([
      UNKNOWN_ENUM_VALUE,
      'custom',
      'custom'
    ]);
    expect(dataDetail.indexStatus).toBe(UNKNOWN_ENUM_VALUE);

    mocks.post.mockResolvedValueOnce({
      total: 2,
      list: [{ _id: 'd1', indexStatus: 'futureStatus' }, { _id: 'd2' }]
    });
    const dataList = await getDatasetDataList({ collectionId: 'c1', offset: 0, pageSize: 20 });
    expect(dataList.list.map((item) => item.indexStatus)).toEqual([UNKNOWN_ENUM_VALUE, undefined]);
    expect(isDatasetDataEditableStatus(dataList.list[0]?.indexStatus)).toBe(false);
    expect(isDatasetDataEditableStatus(dataList.list[1]?.indexStatus)).toBe(true);

    mocks.post.mockResolvedValueOnce({
      index: { dataId: 'v9', type: 'futureIndexType', text: 'created' }
    });
    expect(
      (
        await createDatasetDataIndex({
          dataId: 'd1',
          type: DatasetDataIndexTypeEnum.custom,
          text: 'created'
        })
      ).index.type
    ).toBe(UNKNOWN_ENUM_VALUE);

    mocks.post.mockResolvedValueOnce({
      index: { dataId: 'v9', type: 'futureIndexType', text: 'updated' }
    });
    expect(
      (
        await updateDatasetDataIndex({
          dataId: 'd1',
          indexDataId: 'v9',
          type: DatasetDataIndexTypeEnum.custom,
          text: 'updated'
        })
      ).index.type
    ).toBe(UNKNOWN_ENUM_VALUE);

    mocks.post.mockResolvedValueOnce({
      q: 'Cited question',
      a: 'Cited answer',
      collection: {
        _id: '68ad85a7463006c963799a06',
        datasetId: '68ad85a7463006c963799a09',
        name: 'guide.pdf',
        type: 'futureType'
      }
    });
    const unknownQuote = await getQuoteData({ id: '68ad85a7463006c963799a05' });
    expect(unknownQuote.q).toBe('Cited question');
    expect(unknownQuote.a).toBe('Cited answer');
    expect(unknownQuote.collection.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(
      getCollectionIcon({
        type: unknownQuote.collection.type,
        name: unknownQuote.collection.name
      })
    ).toBe('file/fill/file');

    mocks.post.mockResolvedValueOnce({
      q: 'Link question',
      a: 'Link answer',
      collection: {
        _id: '68ad85a7463006c963799a06',
        datasetId: '68ad85a7463006c963799a09',
        name: 'Product Docs',
        type: DatasetCollectionTypeEnum.link
      }
    });
    const knownQuote = await getQuoteData({ id: '68ad85a7463006c963799a05' });
    expect(knownQuote.collection.type).toBe(DatasetCollectionTypeEnum.link);
    expect(
      getCollectionIcon({
        type: knownQuote.collection.type,
        name: knownQuote.collection.name
      })
    ).toBe('common/linkBlue');

    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          _id: 'err1',
          mode: 'future_mode',
          indexes: [{ type: 'futureIndex', text: 'x' }, { text: 'legacy' }]
        }
      ]
    });
    const trainingErrors = await getTrainingError({ collectionId: 'c1', offset: 0, pageSize: 20 });
    expect(trainingErrors.list[0]?.mode).toBe(UNKNOWN_ENUM_VALUE);
    expect(trainingErrors.list[0]?.indexes.map((idx) => idx.type)).toEqual([
      UNKNOWN_ENUM_VALUE,
      'custom'
    ]);
    expect(isKnownTrainingMode(trainingErrors.list[0]!.mode)).toBe(false);
    expect(canEditTrainingErrorItem(trainingErrors.list[0]!.mode)).toBe(false);

    mocks.post.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          collection: { _id: 'c1', collectionId: 'c1', name: 'Future', type: 'futureColType' },
          items: [
            {
              _id: 'err2',
              mode: 'future_mode',
              indexes: [{ type: 'futureIndex', text: 'y' }]
            }
          ],
          errorCount: 1,
          hasMoreItems: false
        }
      ]
    });
    const datasetTrainingErrors = await getDatasetTrainingError({
      datasetId: 'ds1',
      offset: 0,
      pageSize: 20
    });
    expect(datasetTrainingErrors.list[0]?.collection.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(datasetTrainingErrors.list[0]?.items[0]?.mode).toBe(UNKNOWN_ENUM_VALUE);
    expect(datasetTrainingErrors.list[0]?.items[0]?.indexes[0]?.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(isKnownTrainingMode(datasetTrainingErrors.list[0]!.items[0]!.mode)).toBe(false);

    const group = { ...datasetTrainingErrors.list[0], errorCount: 8, hasMoreItems: true };
    mocks.post.mockResolvedValueOnce({ total: 1, list: [group] });
    const items = await getDatasetTrainingErrorItems({
      datasetId: 'ds1',
      collectionId: 'c1',
      offset: 5,
      pageSize: 1
    });
    expect(mocks.post).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: {
          datasetId: 'ds1',
          collectionId: 'c1',
          offset: 0,
          pageSize: 1,
          itemPagination: { offset: 5, pageSize: 1 }
        }
      })
    );
    expect(items).toEqual({ list: group.items, total: 8, hasMore: true });

    mocks.post.mockResolvedValueOnce({ _id: 'td1', mode: 'future_mode' });
    expect((await getTrainingDataDetail({ collectionId: 'c1', dataId: 'td1' }))?.mode).toBe(
      UNKNOWN_ENUM_VALUE
    );
    mocks.post.mockResolvedValueOnce(null);
    expect(await getTrainingDataDetail({ collectionId: 'c1', dataId: 'missing' })).toBeNull();

    mocks.post.mockResolvedValueOnce({
      list: [
        {
          id: 'data1',
          score: [{ type: 'futureScoreType', value: 0.8, index: 0 }],
          indexStatus: 'futureChunkStatus'
        }
      ],
      meta: { durationMs: 10, usingReRank: false }
    });
    const searchRes = await postDatasetSearch({
      scope: { datasetIds: ['ds1'] },
      query: { text: 'hello' }
    });
    expect(searchRes.list[0]?.score[0]?.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(searchRes.list[0]?.indexStatus).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('normalizes plugin debug channel status and team plugin list enums at client read boundaries', async () => {
    mocks.get.mockResolvedValueOnce({
      tmbId: 'tmb-1',
      status: 'reconnecting',
      enabled: true,
      plugins: []
    });
    expect((await getPluginDebugChannel()).status).toBe(UNKNOWN_ENUM_VALUE);

    mocks.post.mockResolvedValueOnce({
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      status: 'connected',
      enabled: true
    });
    expect((await enablePluginDebugChannel({})).status).toBe('connected');

    mocks.post.mockResolvedValueOnce({
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      status: 'future_debug_state',
      enabled: true,
      connectionKey: 'fgdbg_xxx'
    });
    expect((await refreshPluginDebugConnectionKey({})).status).toBe(UNKNOWN_ENUM_VALUE);

    mocks.get.mockResolvedValueOnce(null);
    await expect(getPluginDebugChannel()).rejects.toThrow(TypeError);
    mocks.post.mockResolvedValueOnce('invalid');
    await expect(enablePluginDebugChannel({})).rejects.toThrow(TypeError);
    mocks.post.mockResolvedValueOnce([]);
    await expect(refreshPluginDebugConnectionKey({})).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce([
      {
        id: 'systemTool-sys',
        registrySource: TeamPluginRegistrySourceEnum.system,
        teamInstallStatus: 'system',
        systemSecretStatus: SystemToolSystemSecretStatusEnum.configured
      },
      {
        id: 'systemTool-team',
        registrySource: TeamPluginRegistrySourceEnum.team,
        installSource: TeamPluginInstallSourceEnum.marketplace,
        teamInstallStatus: TeamPluginPolicyStatusEnum.installed,
        systemSecretStatus: SystemToolSystemSecretStatusEnum.unconfigured
      },
      {
        id: 'systemTool-future',
        registrySource: 'future_registry',
        installSource: 'future_install',
        teamInstallStatus: 'suspended',
        systemSecretStatus: 'expired_v2'
      },
      {
        id: 'systemTool-omitted'
      }
    ]);

    const teamTools = await getTeamSystemPluginList({});
    expect(teamTools[0]).toMatchObject({
      registrySource: TeamPluginRegistrySourceEnum.system,
      teamInstallStatus: 'system',
      systemSecretStatus: SystemToolSystemSecretStatusEnum.configured
    });
    expect(teamTools[1]).toMatchObject({
      registrySource: TeamPluginRegistrySourceEnum.team,
      installSource: TeamPluginInstallSourceEnum.marketplace,
      teamInstallStatus: TeamPluginPolicyStatusEnum.installed,
      systemSecretStatus: SystemToolSystemSecretStatusEnum.unconfigured
    });
    expect(teamTools[2]?.registrySource).toBeUndefined();
    expect(teamTools[2]?.installSource).toBeUndefined();
    expect(teamTools[2]?.teamInstallStatus).toBe(UNKNOWN_ENUM_VALUE);
    expect(teamTools[2]?.systemSecretStatus).toBe(UNKNOWN_ENUM_VALUE);
    expect(teamTools[3]?.systemSecretStatus).toBe(SystemToolSystemSecretStatusEnum.none);
    expect(Object.hasOwn(teamTools[3]!, 'registrySource')).toBe(false);
    expect(Object.hasOwn(teamTools[3]!, 'installSource')).toBe(false);
    expect(Object.hasOwn(teamTools[3]!, 'teamInstallStatus')).toBe(false);

    mocks.get.mockResolvedValueOnce([]);
    await expect(getTeamSystemPluginList({})).resolves.toEqual([]);
    mocks.get.mockResolvedValueOnce(null);
    await expect(getTeamSystemPluginList({})).rejects.toThrow(TypeError);
    mocks.get.mockResolvedValueOnce([null]);
    await expect(getTeamSystemPluginList({})).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce({
      id: 'systemTool-detail-future',
      systemSecretStatus: 'expired_v2'
    });
    expect(
      (await getTeamToolDetail({ toolId: 'systemTool-detail-future' })).systemSecretStatus
    ).toBe(UNKNOWN_ENUM_VALUE);
    mocks.get.mockResolvedValueOnce({
      id: 'systemTool-detail-omitted'
    });
    expect(
      (await getTeamToolDetail({ toolId: 'systemTool-detail-omitted' })).systemSecretStatus
    ).toBe(SystemToolSystemSecretStatusEnum.none);
    mocks.get.mockResolvedValueOnce(null);
    await expect(getTeamToolDetail({ toolId: 'systemTool-null' })).rejects.toThrow(TypeError);
  });

  it('normalizes admin system tool list and detail systemSecretStatus while rejecting malformed outer payloads', async () => {
    mocks.get.mockResolvedValueOnce([
      { id: 'systemTool-1', systemSecretStatus: SystemToolSystemSecretStatusEnum.configured },
      { id: 'systemTool-2', systemSecretStatus: 'expired_v2' },
      { id: 'systemTool-3' }
    ]);
    const adminTools = await getAdminSystemTools({});
    expect(adminTools.map((tool) => tool.systemSecretStatus)).toEqual([
      SystemToolSystemSecretStatusEnum.configured,
      UNKNOWN_ENUM_VALUE,
      SystemToolSystemSecretStatusEnum.none
    ]);

    mocks.get.mockResolvedValueOnce([]);
    await expect(getAdminSystemTools({})).resolves.toEqual([]);
    mocks.get.mockResolvedValueOnce(null);
    await expect(getAdminSystemTools({})).rejects.toThrow(TypeError);
    mocks.get.mockResolvedValueOnce([null]);
    await expect(getAdminSystemTools({})).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce({
      id: 'systemTool-detail-1',
      systemSecretStatus: SystemToolSystemSecretStatusEnum.unconfigured
    });
    expect(
      (await getAdminSystemToolDetail({ toolId: 'systemTool-detail-1' })).systemSecretStatus
    ).toBe(SystemToolSystemSecretStatusEnum.unconfigured);

    mocks.get.mockResolvedValueOnce({
      id: 'systemTool-detail-2',
      systemSecretStatus: 'expired_v2'
    });
    expect(
      (await getAdminSystemToolDetail({ toolId: 'systemTool-detail-2' })).systemSecretStatus
    ).toBe(UNKNOWN_ENUM_VALUE);

    mocks.get.mockResolvedValueOnce({
      id: 'systemTool-detail-3'
    });
    expect(
      (await getAdminSystemToolDetail({ toolId: 'systemTool-detail-3' })).systemSecretStatus
    ).toBe(SystemToolSystemSecretStatusEnum.none);

    mocks.get.mockResolvedValueOnce(null);
    await expect(getAdminSystemToolDetail({ toolId: 'systemTool-null' })).rejects.toThrow(
      TypeError
    );
  });

  it('normalizes unknown model catalog scope and model summary type while rejecting malformed outer payloads', async () => {
    mocks.get.mockResolvedValueOnce({
      version: 'v-1',
      data: {
        models: [
          {
            modelId: 'm-sys',
            model: 'gpt-5',
            name: 'GPT-5',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            scope: ModelScopeEnum.system,
            config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
          },
          {
            modelId: 'm-future',
            model: 'future-1',
            name: 'Future',
            provider: 'OpenAI',
            type: ModelTypeEnum.llm,
            scope: 'future_scope',
            config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
          }
        ],
        providers: [],
        defaultModelIds: {}
      }
    });
    const catalogRes = await getUserModelCatalog();
    expect(catalogRes.data?.models.map((item) => item.scope)).toEqual([
      ModelScopeEnum.system,
      UNKNOWN_ENUM_VALUE
    ]);

    mocks.get.mockResolvedValueOnce({ version: 'v-1', data: { models: 'bad' } });
    await expect(getUserModelCatalog()).rejects.toThrow(TypeError);

    mocks.post.mockResolvedValueOnce({
      models: [
        { modelId: 'm-1', name: 'GPT-5', type: ModelTypeEnum.llm, status: 'active' },
        { modelId: 'm-2', name: 'Future', type: 'future_modality', status: 'active' },
        { modelId: 'm-3', name: 'Legacy', status: 'disabled' },
        { modelId: 'm-4', status: 'deleted' }
      ]
    });
    const summaryRes = await getUserModelSummaries({ modelIds: ['m-1', 'm-2', 'm-3', 'm-4'] });
    expect(summaryRes.models[0]).toMatchObject({ modelId: 'm-1', type: ModelTypeEnum.llm });
    expect(summaryRes.models[1]).toMatchObject({ modelId: 'm-2', type: undefined });
    expect(Object.hasOwn(summaryRes.models[2]!, 'type')).toBe(false);
    expect(summaryRes.models[3]).toEqual({ modelId: 'm-4', status: 'deleted' });

    mocks.post.mockResolvedValueOnce(null);
    await expect(getUserModelSummaries({ modelIds: ['m-1'] })).rejects.toThrow(TypeError);
    mocks.post.mockResolvedValueOnce({ models: 'bad' });
    await expect(getUserModelSummaries({ modelIds: ['m-1'] })).rejects.toThrow(TypeError);
  });

  it('normalizes unknown skill enum fields in getSkillListV2 and getSkillDetail while rejecting malformed detail payloads', async () => {
    mocks.post.mockResolvedValueOnce({
      total: 2,
      list: [
        {
          _id: 'sk-valid',
          source: 'personal',
          type: 'skill',
          category: ['coding', 'future_cat'],
          creationStatus: 'ready'
        },
        {
          _id: 'sk-future',
          source: 'enterprise_store',
          type: 'bundle_v2',
          category: ['future_cat'],
          creationStatus: 'archiving'
        }
      ]
    });
    const listRes = await getSkillListV2({ page: 1, pageSize: 20 });
    expect(listRes.list[0]).toMatchObject({
      source: 'personal',
      type: 'skill',
      category: ['coding', UNKNOWN_ENUM_VALUE],
      creationStatus: 'ready'
    });
    expect(listRes.list[1]).toMatchObject({
      source: UNKNOWN_ENUM_VALUE,
      type: UNKNOWN_ENUM_VALUE,
      category: [UNKNOWN_ENUM_VALUE],
      creationStatus: UNKNOWN_ENUM_VALUE
    });

    mocks.get.mockResolvedValueOnce({
      _id: 'sk-detail-future',
      source: 'enterprise_store',
      type: 'bundle_v2',
      category: ['tool', 'future_cat'],
      creationStatus: 'archiving',
      name: 'Future Skill',
      description: '',
      avatar: '',
      createTime: '2026-01-01T00:00:00Z',
      updateTime: '2026-01-01T00:00:00Z'
    });
    const detailFuture = await getSkillDetail({ skillId: 'sk-detail-future' });
    expect(detailFuture).toMatchObject({
      source: UNKNOWN_ENUM_VALUE,
      type: UNKNOWN_ENUM_VALUE,
      category: ['tool', UNKNOWN_ENUM_VALUE],
      creationStatus: UNKNOWN_ENUM_VALUE
    });

    mocks.get.mockResolvedValueOnce({
      _id: 'sk-detail-minimal',
      source: 'personal',
      category: ['coding'],
      name: 'Minimal Skill',
      description: '',
      avatar: '',
      createTime: '2026-01-01T00:00:00Z',
      updateTime: '2026-01-01T00:00:00Z'
    });
    const detailMinimal = await getSkillDetail({ skillId: 'sk-detail-minimal' });
    expect(detailMinimal.source).toBe('personal');
    expect(detailMinimal.category).toEqual(['coding']);
    expect(Object.hasOwn(detailMinimal, 'type')).toBe(false);
    expect(Object.hasOwn(detailMinimal, 'creationStatus')).toBe(false);

    mocks.get.mockResolvedValueOnce(null);
    await expect(getSkillDetail({ skillId: 'sk-null' })).rejects.toThrow(TypeError);
  });

  it('normalizes unknown chat response, workflow debug, and workflow builder version enums at client read boundaries', async () => {
    // 1. getChatResDataSkeleton & getChatResDataNode：递归归一化根响应与嵌套子响应中的未知枚举，拒绝 null/非数组外层与畸形条目。
    mocks.get.mockResolvedValueOnce([
      {
        id: 'root-1',
        nodeId: 'node-root',
        moduleName: 'Agent',
        moduleType: 'future_agent_node',
        agentPlanStatus: 'future_plan_status',
        finishReason: 'future_finish_reason',
        searchMode: 'future_search_mode',
        historyPreview: [
          null,
          { obj: '', value: 'bad' },
          { obj: 'FutureRole', value: 'hi' },
          { obj: ChatRoleEnum.Human, value: '提问' }
        ],
        childrenResponses: [
          {
            id: 'child-1',
            nodeId: 'node-child',
            moduleName: 'Dataset',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            searchMode: DatasetSearchModeEnum.embedding,
            agentPlanStatus: 'set_plan'
          }
        ],
        toolDetail: [
          {
            id: 'legacy-tool-1',
            nodeId: 'node-legacy-tool',
            moduleName: 'Legacy Tool',
            moduleType: 'removed_tool_node',
            searchMode: null
          }
        ]
      }
    ]);
    const resData = await getChatResDataSkeleton({
      appId: '68ad85a7463006c963799a05',
      chatId: 'c1',
      dataId: 'd1'
    });
    expect(resData[0]).toMatchObject({
      id: 'root-1',
      moduleType: FlowNodeTypeEnum.emptyNode,
      searchMode: UNKNOWN_ENUM_VALUE,
      historyPreview: [
        { obj: UNKNOWN_ENUM_VALUE, value: 'hi' },
        { obj: ChatRoleEnum.Human, value: '提问' }
      ],
      childrenResponses: [
        {
          id: 'child-1',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          searchMode: DatasetSearchModeEnum.embedding,
          agentPlanStatus: 'set_plan'
        }
      ],
      toolDetail: [
        {
          id: 'legacy-tool-1',
          moduleType: FlowNodeTypeEnum.emptyNode
        }
      ]
    });
    expect(Object.hasOwn(resData[0]!, 'agentPlanStatus')).toBe(false);
    expect(Object.hasOwn(resData[0]!, 'finishReason')).toBe(false);
    expect(Object.hasOwn(resData[0]!.toolDetail![0]!, 'searchMode')).toBe(false);

    mocks.get.mockResolvedValueOnce(null);
    await expect(
      getChatResDataSkeleton({ appId: '68ad85a7463006c963799a05', chatId: 'c1', dataId: 'd1' })
    ).rejects.toThrow(TypeError);
    mocks.get.mockResolvedValueOnce(['not-an-object']);
    await expect(
      getChatResDataNode({
        appId: '68ad85a7463006c963799a05',
        chatId: 'c1',
        dataId: 'd1',
        nodeResponseId: 'root-1'
      })
    ).rejects.toThrow(TypeError);

    // 2. getChatRecords：同步归一化 AI 记录中携带的 responseData 节点响应枚举。
    mocks.post.mockResolvedValueOnce({
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false,
      prevCursor: null,
      nextCursor: null,
      list: [
        {
          dataId: 'ai-1',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'answer' } }],
          responseData: [
            {
              id: 'resp-1',
              nodeId: 'node-1',
              moduleName: 'Search',
              moduleType: 'future_node',
              searchMode: 'future_mode',
              agentPlanStatus: 'future_plan'
            }
          ]
        }
      ]
    });
    const records = await getChatRecords({ appId: '68ad85a7463006c963799a05', chatId: 'c1' });
    const aiRecord = records.list[0];
    expect(aiRecord?.obj).toBe(ChatRoleEnum.AI);
    if (aiRecord?.obj === ChatRoleEnum.AI) {
      expect(aiRecord.responseData?.[0]).toMatchObject({
        moduleType: FlowNodeTypeEnum.emptyNode,
        searchMode: UNKNOWN_ENUM_VALUE
      });
      expect(Object.hasOwn(aiRecord.responseData![0]!, 'agentPlanStatus')).toBe(false);
    }

    // 2b. SSE flowNodeResponse：与 HTTP 共享 historyPreview 过滤归一规则，丢弃 null 与空角色，保留合法与非空未知角色。
    const onSseMessage = vi.fn();
    handleEventSourceData({
      event: SseResponseEventEnum.flowNodeResponse,
      data: JSON.stringify({
        id: 'sse-node-1',
        nodeId: 'node-sse',
        moduleName: 'AI',
        moduleType: 'future_sse_node',
        searchMode: 'future_sse_mode',
        agentPlanStatus: 'future_sse_plan',
        historyPreview: [
          null,
          { obj: '', value: 'bad' },
          { obj: 'FutureRole', value: 'hi' },
          { obj: ChatRoleEnum.Human, value: '提问' }
        ]
      }),
      enqueue: vi.fn(),
      onmessage: onSseMessage,
      onerror: vi.fn()
    });
    expect(onSseMessage).toHaveBeenCalledTimes(1);
    const ssePayload = onSseMessage.mock.calls[0]?.[0];
    expect(ssePayload?.nodeResponse).toMatchObject({
      id: 'sse-node-1',
      moduleType: FlowNodeTypeEnum.emptyNode,
      searchMode: UNKNOWN_ENUM_VALUE,
      historyPreview: [
        { obj: UNKNOWN_ENUM_VALUE, value: 'hi' },
        { obj: ChatRoleEnum.Human, value: '提问' }
      ]
    });
    expect(Object.hasOwn(ssePayload?.nodeResponse ?? {}, 'agentPlanStatus')).toBe(false);

    // 3. postWorkflowDebug：强校验 nodeResponses 与 run/skip 状态机协议，归一化合法响应详情，拒绝跨版本未知调试状态并进入失败分支。
    mocks.post.mockResolvedValueOnce({
      memoryEdges: [],
      memoryNodes: [],
      entryNodeIds: [],
      nodeResponses: {
        n1: {
          nodeId: 'n1',
          type: 'run',
          response: {
            id: 'debug-1',
            nodeId: 'n1',
            moduleName: 'Dataset',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            searchMode: 'future_debug_mode',
            agentPlanStatus: 'future_debug_plan',
            historyPreview: [null, { obj: '', value: 'bad' }, { obj: 'Developer', value: 'ctx' }]
          }
        },
        n2: {
          nodeId: 'n2',
          type: 'skip'
        }
      },
      newVariables: {},
      usageId: 'usage-1'
    });
    const debugRes = await postWorkflowDebug({ appId: '68ad85a7463006c963799a05' });
    expect(debugRes.nodeResponses.n1?.response).toMatchObject({
      searchMode: UNKNOWN_ENUM_VALUE,
      historyPreview: [{ obj: UNKNOWN_ENUM_VALUE, value: 'ctx' }]
    });
    expect(debugRes.nodeResponses.n2).toEqual({ nodeId: 'n2', type: 'skip' });
    expect(Object.hasOwn(debugRes.nodeResponses.n1!.response!, 'agentPlanStatus')).toBe(false);

    mocks.post.mockResolvedValueOnce({
      memoryEdges: [],
      memoryNodes: [],
      entryNodeIds: [],
      nodeResponses: {
        n1: {
          nodeId: 'n1',
          type: 'paused'
        }
      },
      newVariables: {},
      usageId: 'usage-paused'
    });
    let pausedError: unknown;
    try {
      await postWorkflowDebug({ appId: '68ad85a7463006c963799a05' });
    } catch (error) {
      pausedError = error;
    }
    expect(pausedError).toBeInstanceOf(ZodError);
    if (pausedError instanceof ZodError) {
      expect(pausedError.issues[0]?.path).toEqual(['n1', 'type']);
    }
    const failedTransition = failDebugStep({
      writtenNodeIds: [],
      selectedNodeIds: [],
      entryNodeIds: ['n1'],
      message: getErrText(pausedError, 'Debug failed')
    });
    expect(failedTransition.overlayPatches[0]?.values.debugResult).toEqual(
      expect.objectContaining({ status: 'failed' })
    );

    mocks.post.mockResolvedValueOnce({
      memoryEdges: [],
      memoryNodes: [],
      entryNodeIds: [],
      nodeResponses: null,
      newVariables: {},
      usageId: 'usage-null-map'
    });
    await expect(postWorkflowDebug({ appId: '68ad85a7463006c963799a05' })).rejects.toBeInstanceOf(
      ZodError
    );

    mocks.post.mockResolvedValueOnce(null);
    await expect(postWorkflowDebug({ appId: '68ad85a7463006c963799a05' })).rejects.toThrow(
      TypeError
    );

    // 4. loadWorkflowBuilderVersion：兼容未知非空 source 降级为 unknown 且容忍新版服务端扩展字段，缺失 source 仍拒绝。
    const validLoadIdentity = {
      appId: '68ad85a7463006c963799a05',
      chatId: 'wf-builder-chat-1',
      responseChatItemId: 'ai-resp-1'
    };
    const validChecksum = `sha256:${'b'.repeat(64)}`;
    mocks.post.mockResolvedValueOnce({
      versionNo: 2,
      document: {
        schemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
        app: {},
        nodes: [],
        executionEdges: [],
        chatConfig: {}
      },
      checksum: validChecksum,
      source: 'oss',
      futureMetadata: 'ignored'
    });
    const loadedFuture = await loadWorkflowBuilderVersion(validLoadIdentity);
    expect(loadedFuture.source).toBe(UNKNOWN_ENUM_VALUE);
    expect(loadedFuture).not.toHaveProperty('futureMetadata');

    mocks.post.mockResolvedValueOnce({
      versionNo: 2,
      document: {
        schemaVersion: WORKFLOW_DOCUMENT_SCHEMA_VERSION,
        app: {},
        nodes: [],
        executionEdges: [],
        chatConfig: {}
      },
      checksum: validChecksum,
      source: ''
    });
    await expect(loadWorkflowBuilderVersion(validLoadIdentity)).rejects.toThrow();
  });

  it('normalizes unknown HTTP tool staticBody.type across app detail and version web APIs', async () => {
    const createMixedNodes = () => [
      {
        nodeId: 'http-toolset-root',
        name: 'HTTP ToolSet',
        flowNodeType: 'toolSet',
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            baseUrl: 'https://api.example.com',
            futureOption: true,
            toolList: [
              {
                name: 'jsonTool',
                description: 'JSON tool',
                path: '/json',
                method: 'post',
                staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
              },
              {
                name: 'graphqlTool',
                description: 'Future GraphQL tool',
                path: '/graphql',
                method: 'post',
                staticBody: { type: 'graphql', content: '{ viewer { id } }' }
              },
              {
                name: 'noBodyTool',
                description: 'GET tool without staticBody',
                path: '/items',
                method: 'get'
              }
            ]
          }
        }
      },
      {
        nodeId: 'http-external-ref',
        name: 'External HTTP Ref',
        flowNodeType: 'toolSet',
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            toolId: 'http-external-toolset-1',
            toolList: [{ name: 'summaryOnly', description: 'Preview summary' }]
          }
        }
      }
    ];

    const assertNormalizedNodes = (nodes: { toolConfig?: NodeToolConfigReadType }[]) => {
      expect(nodes[0]).toMatchObject({
        toolConfig: {
          httpToolSet: {
            baseUrl: 'https://api.example.com',
            futureOption: true,
            toolList: [
              {
                name: 'jsonTool',
                staticBody: { type: ContentTypes.json, content: '{"ok":true}' }
              },
              {
                name: 'graphqlTool',
                staticBody: { type: UNKNOWN_ENUM_VALUE, content: '{ viewer { id } }' }
              },
              {
                name: 'noBodyTool',
                path: '/items',
                method: 'get'
              }
            ]
          }
        }
      });
      const rootToolSet = nodes[0]?.toolConfig?.httpToolSet;
      expect(rootToolSet && !('toolId' in rootToolSet)).toBe(true);
      if (rootToolSet && !('toolId' in rootToolSet)) {
        expect(Object.hasOwn(rootToolSet.toolList[2] ?? {}, 'staticBody')).toBe(false);
      }
      expect(nodes[1]).toEqual({
        nodeId: 'http-external-ref',
        name: 'External HTTP Ref',
        flowNodeType: 'toolSet',
        inputs: [],
        outputs: [],
        toolConfig: {
          httpToolSet: {
            toolId: 'http-external-toolset-1',
            toolList: [{ name: 'summaryOnly', description: 'Preview summary' }]
          }
        }
      });
    };

    mocks.get.mockResolvedValueOnce({
      _id: '68ad85a7463006c963799a05',
      name: 'HTTP App',
      nodes: createMixedNodes(),
      edges: []
    });
    const cancelToken = new AbortController();
    const detailRes = await getAppDetailById('68ad85a7463006c963799a05', { cancelToken });
    expect(mocks.get.mock.lastCall?.[0].config.cancelToken).toBe(cancelToken);
    assertNormalizedNodes(detailRes.nodes);

    mocks.get.mockResolvedValueOnce({
      versionId: '68ad85a7463006c963799a06',
      versionName: 'v1',
      nodes: createMixedNodes(),
      edges: []
    });
    const latestRes = await getAppLatestVersion({ appId: '68ad85a7463006c963799a05' });
    assertNormalizedNodes(latestRes.nodes);

    mocks.get.mockResolvedValueOnce({
      _id: '68ad85a7463006c963799a06',
      appId: '68ad85a7463006c963799a05',
      versionName: 'v1',
      nodes: createMixedNodes(),
      edges: []
    });
    const versionDetailRes = await getAppVersionDetail(
      '68ad85a7463006c963799a06',
      '68ad85a7463006c963799a05'
    );
    assertNormalizedNodes(versionDetailRes.nodes);

    mocks.post.mockResolvedValueOnce({
      workflow: {
        nodes: createMixedNodes(),
        edges: [],
        chatConfig: {}
      }
    });
    const publishWithWorkflowRes = await postPublishApp('68ad85a7463006c963799a05', {
      returnWorkflow: true
    });
    expect(publishWithWorkflowRes?.workflow).toBeDefined();
    assertNormalizedNodes(publishWithWorkflowRes?.workflow?.nodes ?? []);

    // 跨 PR 联合校验（#9126 + #9129）：同一响应同时携带未知 type、future_tts 与未知 HTTP staticBody.type
    mocks.get.mockResolvedValueOnce({
      _id: '68ad85a7463006c963799a05',
      name: 'Combined Future App',
      type: 'future_app',
      chatConfig: {
        ttsConfig: { type: 'future_tts', model: 'legacy-tts' }
      },
      nodes: createMixedNodes(),
      edges: []
    });
    const combinedDetail = await getAppDetailById('68ad85a7463006c963799a05');
    expect(combinedDetail.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(combinedDetail.chatConfig?.ttsConfig).toEqual({ type: 'none', model: 'legacy-tts' });
    assertNormalizedNodes(combinedDetail.nodes);

    mocks.get.mockResolvedValueOnce({
      _id: '68ad85a7463006c963799a05',
      name: 'Combined Future App Bad Nodes',
      type: 'future_app',
      chatConfig: {
        ttsConfig: { type: 'future_tts', model: 'legacy-tts' }
      },
      nodes: null,
      edges: []
    });
    await expect(getAppDetailById('68ad85a7463006c963799a05')).rejects.toThrow(TypeError);

    // postPublishApp 联合校验：无 workflow 时保留 { versionId }；有 workflow 时同时保留 versionId 并归一化 nodes；workflow.nodes 为 null 抛 TypeError
    const v2Id = '68ad85a7463006c963799a99';
    mocks.post.mockResolvedValueOnce({ versionId: v2Id });
    await expect(postPublishApp('68ad85a7463006c963799a05', {})).resolves.toEqual({
      versionId: v2Id
    });

    mocks.post.mockResolvedValueOnce({
      versionId: v2Id,
      workflow: {
        nodes: createMixedNodes(),
        edges: [],
        chatConfig: {}
      }
    });
    const publishVersionAndWorkflow = await postPublishApp('68ad85a7463006c963799a05', {
      returnWorkflow: true
    });
    expect(publishVersionAndWorkflow?.versionId).toBe(v2Id);
    assertNormalizedNodes(publishVersionAndWorkflow?.workflow?.nodes ?? []);

    mocks.post.mockResolvedValueOnce({
      versionId: v2Id,
      workflow: {
        nodes: null,
        edges: [],
        chatConfig: {}
      }
    });
    await expect(
      postPublishApp('68ad85a7463006c963799a05', { returnWorkflow: true })
    ).rejects.toThrow(TypeError);

    // returnWorkflow 为 false/未传时服务端可返回空值，客户端读边界必须原样保留 undefined；合法空 nodes 数组保留 []
    mocks.post.mockResolvedValueOnce(undefined);
    await expect(postPublishApp('68ad85a7463006c963799a05', {})).resolves.toBeUndefined();
    mocks.get.mockResolvedValueOnce({
      _id: '68ad85a7463006c963799a05',
      name: 'Empty App',
      nodes: [],
      edges: []
    });
    await expect(getAppDetailById('68ad85a7463006c963799a05')).resolves.toMatchObject({
      nodes: []
    });
    mocks.post.mockResolvedValueOnce({
      workflow: { nodes: [], edges: [], chatConfig: {} }
    });
    await expect(
      postPublishApp('68ad85a7463006c963799a05', { returnWorkflow: true })
    ).resolves.toMatchObject({
      workflow: { nodes: [] }
    });

    // 必需外层对象缺失或合法外层仅将 nodes 替换为非数组（null / {}）时必须拒绝并抛 TypeError
    mocks.get.mockResolvedValueOnce(null);
    await expect(getAppDetailById('68ad85a7463006c963799a05')).rejects.toThrow(TypeError);
    mocks.get.mockResolvedValueOnce(null);
    await expect(getAppLatestVersion({ appId: '68ad85a7463006c963799a05' })).rejects.toThrow(
      TypeError
    );
    mocks.get.mockResolvedValueOnce(null);
    await expect(
      getAppVersionDetail('68ad85a7463006c963799a06', '68ad85a7463006c963799a05')
    ).rejects.toThrow(TypeError);

    for (const badNodes of [null, {}]) {
      mocks.get.mockResolvedValueOnce({
        _id: '68ad85a7463006c963799a05',
        name: 'Bad Nodes App',
        nodes: badNodes,
        edges: []
      });
      await expect(getAppDetailById('68ad85a7463006c963799a05')).rejects.toThrow(TypeError);

      mocks.get.mockResolvedValueOnce({
        versionId: '68ad85a7463006c963799a06',
        versionName: 'v1',
        nodes: badNodes,
        edges: []
      });
      await expect(getAppLatestVersion({ appId: '68ad85a7463006c963799a05' })).rejects.toThrow(
        TypeError
      );

      mocks.get.mockResolvedValueOnce({
        _id: '68ad85a7463006c963799a06',
        appId: '68ad85a7463006c963799a05',
        versionName: 'v1',
        nodes: badNodes,
        edges: []
      });
      await expect(
        getAppVersionDetail('68ad85a7463006c963799a06', '68ad85a7463006c963799a05')
      ).rejects.toThrow(TypeError);

      mocks.post.mockResolvedValueOnce({
        workflow: {
          nodes: badNodes,
          edges: [],
          chatConfig: {}
        }
      });
      await expect(
        postPublishApp('68ad85a7463006c963799a05', { returnWorkflow: true })
      ).rejects.toThrow(TypeError);
    }
  });

  it('normalizes unknown app, template, toolSet, and chat init enum fields while falling back TTS to none', async () => {
    mocks.post.mockResolvedValueOnce([
      { _id: 'a-valid', type: AppTypeEnum.simple },
      { _id: 'a-future', type: 'future_app_type' }
    ]);
    const myApps = await getMyApps();
    expect(myApps.map((item) => item.type)).toEqual([AppTypeEnum.simple, UNKNOWN_ENUM_VALUE]);

    mocks.post.mockResolvedValueOnce({
      total: 2,
      list: [
        { _id: 'a-valid', type: AppTypeEnum.workflow },
        { _id: 'a-future', type: 'future_app_type' }
      ]
    });
    const myAppsV2 = await getMyAppsV2({ pageNum: 1, pageSize: 20 });
    expect(myAppsV2.list.map((item) => item.type)).toEqual([
      AppTypeEnum.workflow,
      UNKNOWN_ENUM_VALUE
    ]);

    mocks.get.mockResolvedValueOnce({
      _id: 'a-detail',
      type: 'future_app_type',
      version: 'v3',
      nodes: [],
      chatConfig: {
        ttsConfig: { type: 'future_tts', model: 'legacy-tts' }
      }
    });
    const detail = await getAppDetailById('a-detail');
    expect(detail.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(Object.hasOwn(detail, 'version')).toBe(false);
    expect(detail.chatConfig?.ttsConfig).toEqual({ type: 'none', model: 'legacy-tts' });

    mocks.get.mockResolvedValueOnce(null);
    await expect(getAppDetailById('a-null')).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce({
      total: 1,
      hiddenCount: 0,
      hiddenApps: [],
      list: [
        {
          _id: 'ref-1',
          name: 'Future Ref',
          type: 'future_app_type',
          sourceMember: { name: 'Owner', avatar: '', status: 'future_status' }
        }
      ]
    });
    const refs = await getReferencedApps({
      resourceType: 'skill',
      resourceId: '68ad85a7463006c963799a05'
    });
    expect(refs.list[0]).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      sourceMember: { status: UNKNOWN_ENUM_VALUE }
    });

    mocks.get.mockResolvedValueOnce({
      total: 2,
      list: [
        {
          templateId: 'tpl-future',
          type: 'future_app_type',
          userGuide: { type: 'video', link: 'https://example.com/guide' }
        },
        {
          templateId: 'tpl-empty-guide',
          type: AppTypeEnum.simple,
          userGuide: {}
        }
      ]
    });
    const marketList = await getTemplateMarketItemList({ type: 'all' });
    expect(marketList.list[0]).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      userGuide: { type: UNKNOWN_ENUM_VALUE, link: 'https://example.com/guide' }
    });
    expect(marketList.list[1]?.type).toBe(AppTypeEnum.simple);
    expect(Object.hasOwn(marketList.list[1]!, 'userGuide')).toBe(false);

    mocks.get.mockResolvedValueOnce({
      templateId: 'tpl-detail',
      type: 'future_app_type',
      promoteTags: ['wecom', 'future_tag'],
      hideTags: ['future_hide'],
      userGuide: { type: 'video', content: '# Video' }
    });
    const marketDetail = await getTemplateMarketItemDetail('tpl-detail');
    expect(marketDetail).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      promoteTags: ['wecom'],
      hideTags: [],
      userGuide: { type: UNKNOWN_ENUM_VALUE, content: '# Video' }
    });

    mocks.adminGet.mockResolvedValueOnce([
      {
        templateId: 'sys-1',
        type: 'future_app_type',
        promoteTags: ['wecom', 'future_tag'],
        userGuide: { type: 'video', link: 'https://example.com/sys' }
      }
    ]);
    const sysTemplates = await getSystemTemplates();
    expect(sysTemplates[0]).toMatchObject({
      type: UNKNOWN_ENUM_VALUE,
      promoteTags: ['wecom'],
      userGuide: { type: UNKNOWN_ENUM_VALUE, link: 'https://example.com/sys' }
    });
    mocks.adminGet.mockResolvedValueOnce({ list: [], total: 0 });
    await expect(getSystemTemplates()).resolves.toEqual([]);
    mocks.adminGet.mockResolvedValueOnce([null]);
    await expect(getSystemTemplates()).rejects.toThrow(TypeError);

    mocks.get.mockResolvedValueOnce({
      type: 'future_toolset',
      tools: [{ id: 'tool-1', name: 'Tool 1' }]
    });
    mocks.post.mockResolvedValueOnce([
      { _id: 'known-tool', type: AppTypeEnum.workflowTool, name: 'Known', avatar: '', intro: '' },
      { _id: 'unknown-tool', type: 'future_app_type', name: 'Unknown', avatar: '', intro: '' }
    ]);
    const teamTools = await getTeamAppTemplates({
      parentId: 'ts-1',
      parentType: AppTypeEnum.mcpToolSet
    });
    expect(teamTools.map((item) => item.id)).toEqual(['known-tool']);

    mocks.post.mockResolvedValueOnce({
      total: 2,
      list: [
        { id: 't1', appType: AppTypeEnum.mcpToolSet },
        { id: 't2', appType: 'future_toolset' }
      ]
    });
    const toolSetList = await getToolSetListV2({ parentId: 'ts-1', pageNum: 1, pageSize: 20 });
    expect(toolSetList.list.map((item) => item.appType)).toEqual([
      AppTypeEnum.mcpToolSet,
      UNKNOWN_ENUM_VALUE
    ]);
    mocks.post.mockResolvedValueOnce({ total: 1, list: 'bad' });
    await expect(getToolSetListV2({ parentId: 'ts-1', pageNum: 1, pageSize: 20 })).rejects.toThrow(
      TypeError
    );

    mocks.get.mockResolvedValueOnce({
      chatId: 'c1',
      title: 'Chat',
      app: {
        name: 'Future Chat App',
        type: 'future_app_type',
        chatConfig: { ttsConfig: { type: 'future_tts', voice: 'alloy' } }
      }
    });
    const initChat = await getInitChatInfo({ appId: 'a1', chatId: 'c1' });
    expect(initChat.app.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(initChat.app.chatConfig?.ttsConfig).toEqual({ type: 'none', voice: 'alloy' });

    mocks.get.mockResolvedValueOnce({
      chatId: 'c2',
      title: 'Share Chat',
      app: {
        name: 'Future Share App',
        type: 'future_app_type',
        chatConfig: { ttsConfig: { type: 'future_tts' } }
      }
    });
    const initOutLink = await getInitOutLinkChatInfo({
      chatId: 'c2',
      outLinkAuthData: { shareId: 's1', outLinkUid: 'u1' }
    });
    expect(initOutLink.app.type).toBe(UNKNOWN_ENUM_VALUE);
    expect(initOutLink.app.chatConfig?.ttsConfig).toEqual({ type: 'none' });

    mocks.get.mockResolvedValueOnce({ chatId: 'c3', app: null });
    await expect(getInitChatInfo({ appId: 'a1', chatId: 'c3' })).rejects.toThrow(TypeError);
  });

  it('normalizes unknown discount coupon enums and usage filter context notices/scope at frontend boundaries', async () => {
    mocks.get.mockResolvedValueOnce([
      {
        _id: 'c1',
        teamId: 't1',
        type: DiscountCouponTypeEnum.monthStandardDiscount70,
        status: DiscountCouponStatusEnum.active,
        name: 'common:old_user_month_discount_70',
        description: '',
        discount: 0.7,
        iconZh: '/imgs/system/discount70CN.svg',
        iconEn: '/imgs/system/discount70EN.svg',
        expiredTime: new Date('2026-12-31T00:00:00.000Z'),
        createTime: new Date('2026-01-01T00:00:00.000Z')
      },
      {
        _id: 'c2',
        teamId: 't1',
        type: 'future_discount_v9',
        status: 'future_status_v9',
        name: 'common:UnKnow',
        description: '',
        discount: 1,
        iconZh: '',
        iconEn: '',
        expiredTime: new Date('2026-12-31T00:00:00.000Z'),
        createTime: new Date('2026-01-02T00:00:00.000Z')
      }
    ]);
    const coupons = await getDiscountCouponList('t1');
    expect(coupons.map((item) => [item.type, item.status])).toEqual([
      [DiscountCouponTypeEnum.monthStandardDiscount70, DiscountCouponStatusEnum.active],
      [UNKNOWN_ENUM_VALUE, UNKNOWN_ENUM_VALUE]
    ]);

    mocks.get.mockResolvedValueOnce([]);
    await expect(getDiscountCouponList('t1')).resolves.toEqual([]);
    mocks.get.mockResolvedValueOnce(null);
    await expect(getDiscountCouponList('t1')).rejects.toThrow(TypeError);
    mocks.get.mockResolvedValueOnce([null]);
    await expect(getDiscountCouponList('t1')).rejects.toThrow(TypeError);

    const buildContext = (overrides: Record<string, unknown> = {}) => ({
      canManageMembers: true,
      scope: 'future_scope',
      subjectFilter: { type: 'member', ids: [] },
      selectedItems: [],
      notices: ['GROUP_INVALID', 'FUTURE_NOTICE'],
      selectionChanged: false,
      scopeChanged: false,
      resetPagination: false,
      ...overrides
    });

    mocks.post.mockResolvedValueOnce({
      total: 0,
      list: [],
      context: buildContext()
    });
    const usages = await getUserUsages({ pageNum: 1, pageSize: 20 });
    expect(usages.context?.scope).toBe('self');
    expect(usages.context?.notices).toEqual(['GROUP_INVALID', UNKNOWN_ENUM_VALUE]);

    mocks.post.mockResolvedValueOnce({
      list: [],
      context: buildContext({ scope: 'team', notices: ['FUTURE_ONLY'] })
    });
    const dashboard = await getDashboardData({
      dateStart: '2026-01-01T00:00:00Z',
      dateEnd: '2026-01-02T00:00:00Z',
      unit: 'day'
    });
    expect(!Array.isArray(dashboard) && dashboard.context.scope).toBe('team');
    expect(!Array.isArray(dashboard) && dashboard.context.notices).toEqual([UNKNOWN_ENUM_VALUE]);

    mocks.post.mockResolvedValueOnce({
      context: buildContext(),
      list: [],
      total: 0,
      hasMore: false,
      breadcrumbs: []
    });
    const filterOptions = await getUsageFilterOptions({
      subjectFilter: { type: 'member', ids: [] }
    });
    expect(filterOptions.context.scope).toBe('self');
    expect(filterOptions.context.notices).toEqual(['GROUP_INVALID', UNKNOWN_ENUM_VALUE]);

    mocks.post.mockResolvedValueOnce({
      context: buildContext({ notices: null }),
      list: [],
      total: 0,
      hasMore: false,
      breadcrumbs: []
    });
    await expect(
      getUsageFilterOptions({ subjectFilter: { type: 'member', ids: [] } })
    ).rejects.toThrow(TypeError);
  });
});
