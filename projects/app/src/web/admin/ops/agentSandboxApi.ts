import { GET, POST } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import { OpsEventLevelReadSchema } from '@fastgpt/global/common/opsEvent/type';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  SandboxErrorCategoryReadSchema,
  SandboxEventOperationReadSchema,
  SandboxSourceTypeOptionalReadSchema,
  type SandboxArchiveRun,
  type SandboxErrorCategory
} from '@fastgpt/global/core/ai/sandbox/type';
import type {
  AgentSandboxOpsActionBody,
  AgentSandboxOpsActionResponse,
  AgentSandboxOpsArchiveBody,
  AgentSandboxOpsArchiveResponse,
  AgentSandboxOpsEventItem,
  GetAgentSandboxOpsDetailResponse,
  GetAgentSandboxOpsEventsQueryInput,
  GetAgentSandboxOpsEventsResponse,
  GetAgentSandboxOpsListQueryInput,
  GetAgentSandboxOpsListResponse,
  GetAgentSandboxOpsOverviewResponse
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';

/** 前端读边界归一化异常事件枚举字段，防止滚动升级期新后端枚举值击穿未刷新旧页面。 */
const normalizeSandboxOpsEvent = (item: AgentSandboxOpsEventItem): AgentSandboxOpsEventItem => {
  const { sourceType: rawSourceType, ...rest } = item;
  const sourceType = SandboxSourceTypeOptionalReadSchema.parse(rawSourceType);
  return {
    ...rest,
    level: OpsEventLevelReadSchema.parse(item.level),
    operation: SandboxEventOperationReadSchema.parse(item.operation),
    errorCategory: SandboxErrorCategoryReadSchema.parse(item.errorCategory),
    ...(sourceType !== undefined ? { sourceType } : {})
  };
};

/** 获取 Agent 沙盒运维总览统计（主站接口，社区版与商业版通用）。 */
export const getAgentSandboxOpsOverview = () =>
  GET<GetAgentSandboxOpsOverviewResponse>({ url: '/admin/ops/agentSandbox/overview' });

/** 分页查询 Agent 沙盒实例列表。 */
export const getAgentSandboxOpsList = (params: GetAgentSandboxOpsListQueryInput) =>
  GET<GetAgentSandboxOpsListResponse>({ url: '/admin/ops/agentSandbox/list', params });

/** 分页查询 Agent 沙盒异常事件列表及分类汇总（读边界归一化跨版本枚举并折叠未知分类计数）。 */
export const getAgentSandboxOpsEvents = async (
  params: GetAgentSandboxOpsEventsQueryInput
): Promise<GetAgentSandboxOpsEventsResponse> => {
  const response = await GET<GetAgentSandboxOpsEventsResponse>({
    url: '/admin/ops/agentSandbox/events',
    params
  });
  const normalized = normalizeListResponse(response, normalizeSandboxOpsEvent);
  const rawSummary = Array.isArray(normalized.summaryByCategory)
    ? normalized.summaryByCategory
    : [];
  const foldedCounts = new Map<SandboxErrorCategory, number>();
  for (const entry of rawSummary) {
    if (!isPlainRecord(entry)) continue;
    const category = SandboxErrorCategoryReadSchema.parse(entry.category);
    const count =
      typeof entry.count === 'number' && Number.isFinite(entry.count) && entry.count >= 0
        ? entry.count
        : 0;
    foldedCounts.set(category, (foldedCounts.get(category) ?? 0) + count);
  }
  return {
    ...normalized,
    summaryByCategory: Array.from(foldedCounts.entries()).map(([category, count]) => ({
      category,
      count
    }))
  };
};

/** 按需获取单个 Agent 沙盒实例详情、实时探针数据及近期异常事件（读边界归一化事件枚举）。 */
export const getAgentSandboxOpsDetail = async (
  sandboxId: string
): Promise<GetAgentSandboxOpsDetailResponse> => {
  const response = assertResponseObject(
    await GET<GetAgentSandboxOpsDetailResponse>({
      url: '/admin/ops/agentSandbox/detail',
      params: { sandboxId }
    }),
    'agentSandbox detail'
  );
  return {
    ...response,
    // 滚动升级期旧节点 /detail 不含 recentEvents 字段时降级为空数组；显式 null 或非法类型仍走 normalizeArrayResponse 报错。
    recentEvents:
      response.recentEvents === undefined
        ? []
        : normalizeArrayResponse(response.recentEvents, (item) =>
            normalizeSandboxOpsEvent(assertResponseObject(item, 'agentSandbox detail event'))
          )
  };
};

/** 对单个 Agent 沙盒执行同步生命周期动作（暂停 / 彻底删除）。 */
export const executeAgentSandboxOpsAction = (data: AgentSandboxOpsActionBody) =>
  POST<AgentSandboxOpsActionResponse>({
    url: '/admin/ops/agentSandbox/action',
    data,
    config: {
      timeout: 60_000
    }
  });

/** 统一异步派发单实例或批量冷归档任务，返回服务端权威运行快照。 */
export const dispatchAgentSandboxOpsArchive = (data: AgentSandboxOpsArchiveBody) =>
  POST<AgentSandboxOpsArchiveResponse>({ url: '/admin/ops/agentSandbox/archive', data });

/** 查询异步冷归档任务的权威运行进度与终态（404 表示未知、过期或异常中断）。 */
export const getAgentSandboxOpsArchiveRun = (runId: string) =>
  GET<SandboxArchiveRun>({ url: '/admin/ops/agentSandbox/archiveRun', params: { runId } });
