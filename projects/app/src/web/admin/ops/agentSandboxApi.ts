import { GET, POST } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import { OpsEventLevelReadSchema } from '@fastgpt/global/common/opsEvent/type';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import {
  OpenSandboxRuntimeReadSchema,
  SandboxErrorCategoryReadSchema,
  SandboxEventOperationReadSchema,
  SandboxInstanceStatusReadSchema,
  SandboxOperationTypeReadSchema,
  SandboxRemoteStateReadSchema,
  SandboxSourceTypeOptionalReadSchema,
  SandboxSourceTypeReadSchema,
  SandboxStableStatusReadSchema,
  type SandboxArchiveRun,
  type SandboxErrorCategory
} from '@fastgpt/global/core/ai/sandbox/type';
import {
  AgentSandboxOpsActionOutcomeReadSchema,
  AgentSandboxProbeStatusReadSchema,
  type AgentSandboxOpsActionBody,
  type AgentSandboxOpsActionResponse,
  type AgentSandboxOpsArchiveBody,
  type AgentSandboxOpsArchiveResponse,
  type AgentSandboxOpsDetailProbes,
  type AgentSandboxOpsEventItem,
  type AgentSandboxOpsInstanceItem,
  type AgentSandboxProbeStatusRead,
  type GetAgentSandboxOpsDetailResponse,
  type GetAgentSandboxOpsEventsQueryInput,
  type GetAgentSandboxOpsEventsResponse,
  type GetAgentSandboxOpsListQueryInput,
  type GetAgentSandboxOpsListResponse,
  type GetAgentSandboxOpsOverviewResponse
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

/** 前端读边界归一化沙盒实例枚举字段，防止跨版本未知状态/来源/操作类型击穿列表与详情抽屉。 */
const normalizeSandboxOpsInstance = (
  item: AgentSandboxOpsInstanceItem
): AgentSandboxOpsInstanceItem => {
  const normalizedOp =
    item.operation && isPlainRecord(item.operation)
      ? (() => {
          const { previousStatus: rawPreviousStatus, ...opRest } = item.operation;
          return {
            ...opRest,
            type: SandboxOperationTypeReadSchema.parse(item.operation.type),
            ...(rawPreviousStatus !== undefined
              ? { previousStatus: SandboxStableStatusReadSchema.parse(rawPreviousStatus) }
              : {})
          };
        })()
      : item.operation;

  return {
    ...item,
    sourceType: SandboxSourceTypeReadSchema.parse(item.sourceType),
    status: SandboxInstanceStatusReadSchema.parse(item.status),
    ...(normalizedOp !== undefined ? { operation: normalizedOp } : {})
  };
};

/** 前端读边界归一化四路实时探针状态与远端容器状态。 */
const normalizeSandboxOpsProbes = (
  probes: AgentSandboxOpsDetailProbes
): AgentSandboxOpsDetailProbes => {
  const normalizeProbe = <TProbe extends { status: AgentSandboxProbeStatusRead }>(
    probe: TProbe,
    label: string
  ): TProbe => {
    const valid = assertResponseObject(probe, label);
    return {
      ...valid,
      status: AgentSandboxProbeStatusReadSchema.parse(valid.status)
    };
  };

  const remote = normalizeProbe(probes.remote, 'agentSandbox detail remote probe');
  return {
    ...probes,
    remote: {
      ...remote,
      ...(remote.data && isPlainRecord(remote.data)
        ? {
            data: {
              ...remote.data,
              state: SandboxRemoteStateReadSchema.parse(remote.data.state)
            }
          }
        : {})
    },
    metrics: normalizeProbe(probes.metrics, 'agentSandbox detail metrics probe'),
    diskUsage: normalizeProbe(probes.diskUsage, 'agentSandbox detail diskUsage probe'),
    volume: normalizeProbe(probes.volume, 'agentSandbox detail volume probe')
  };
};

/** 获取 Agent 沙盒运维总览统计（主站接口，社区版与商业版通用）。 */
export const getAgentSandboxOpsOverview = async (): Promise<GetAgentSandboxOpsOverviewResponse> => {
  const response = assertResponseObject(
    await GET<GetAgentSandboxOpsOverviewResponse>({ url: '/admin/ops/agentSandbox/overview' }),
    'agentSandbox overview'
  );
  const config = assertResponseObject(response.config, 'agentSandbox overview config');
  return {
    ...response,
    config: {
      ...config,
      runtime: OpenSandboxRuntimeReadSchema.parse(config.runtime)
    }
  };
};

/** 分页查询 Agent 沙盒实例列表。 */
export const getAgentSandboxOpsList = async (
  params: GetAgentSandboxOpsListQueryInput
): Promise<GetAgentSandboxOpsListResponse> => {
  const response = await GET<GetAgentSandboxOpsListResponse>({
    url: '/admin/ops/agentSandbox/list',
    params
  });
  return normalizeListResponse(response, normalizeSandboxOpsInstance);
};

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

/** 按需获取单个 Agent 沙盒实例详情、实时探针数据及近期异常事件（读边界归一化实例、探针与事件枚举）。 */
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
    instance:
      response.instance === null
        ? null
        : normalizeSandboxOpsInstance(
            assertResponseObject(response.instance, 'agentSandbox detail instance')
          ),
    probes:
      response.probes === null
        ? null
        : normalizeSandboxOpsProbes(
            assertResponseObject(response.probes, 'agentSandbox detail probes')
          ),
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
export const executeAgentSandboxOpsAction = async (
  data: AgentSandboxOpsActionBody
): Promise<AgentSandboxOpsActionResponse> => {
  const response = assertResponseObject(
    await POST<AgentSandboxOpsActionResponse>({
      url: '/admin/ops/agentSandbox/action',
      data,
      config: {
        timeout: 60_000
      }
    }),
    'agentSandbox action'
  );
  const { status: rawStatus, ...rest } = response;
  return {
    ...rest,
    outcome: AgentSandboxOpsActionOutcomeReadSchema.parse(response.outcome),
    ...(rawStatus !== undefined ? { status: SandboxInstanceStatusReadSchema.parse(rawStatus) } : {})
  };
};

/** 统一异步派发单实例或批量冷归档任务，返回服务端权威运行快照。 */
export const dispatchAgentSandboxOpsArchive = (data: AgentSandboxOpsArchiveBody) =>
  POST<AgentSandboxOpsArchiveResponse>({ url: '/admin/ops/agentSandbox/archive', data });

/** 查询异步冷归档任务的权威运行进度与终态（404 表示未知、过期或异常中断）。 */
export const getAgentSandboxOpsArchiveRun = (runId: string) =>
  GET<SandboxArchiveRun>({ url: '/admin/ops/agentSandbox/archiveRun', params: { runId } });
