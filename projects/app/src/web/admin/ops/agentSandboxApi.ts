import { GET, POST } from '@/web/common/api/request';
import type { SandboxArchiveRun } from '@fastgpt/global/core/ai/sandbox/type';
import type {
  AgentSandboxOpsActionBody,
  AgentSandboxOpsActionResponse,
  AgentSandboxOpsArchiveBody,
  AgentSandboxOpsArchiveResponse,
  GetAgentSandboxOpsDetailResponse,
  GetAgentSandboxOpsListQueryInput,
  GetAgentSandboxOpsListResponse,
  GetAgentSandboxOpsOverviewResponse
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';

/** 获取 Agent 沙盒运维总览统计（主站接口，社区版与商业版通用）。 */
export const getAgentSandboxOpsOverview = () =>
  GET<GetAgentSandboxOpsOverviewResponse>({ url: '/admin/ops/agentSandbox/overview' });

/** 分页查询 Agent 沙盒实例列表。 */
export const getAgentSandboxOpsList = (params: GetAgentSandboxOpsListQueryInput) =>
  GET<GetAgentSandboxOpsListResponse>({ url: '/admin/ops/agentSandbox/list', params });

/** 按需获取单个 Agent 沙盒实例详情及实时探针数据。 */
export const getAgentSandboxOpsDetail = (sandboxId: string) =>
  GET<GetAgentSandboxOpsDetailResponse>({
    url: '/admin/ops/agentSandbox/detail',
    params: { sandboxId }
  });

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
