import type { OpenAPIPath } from '../../type';
import { DevApiTagsMap } from '../../tag';
import { SandboxArchiveRunSchema } from '../../../core/ai/sandbox/type';
import {
  AgentSandboxOpsActionBodySchema,
  AgentSandboxOpsActionResponseSchema,
  AgentSandboxOpsArchiveBodySchema,
  AgentSandboxOpsArchiveResponseSchema,
  GetAgentSandboxOpsArchiveRunQuerySchema,
  GetAgentSandboxOpsDetailQuerySchema,
  GetAgentSandboxOpsDetailResponseSchema,
  GetAgentSandboxOpsListQuerySchema,
  GetAgentSandboxOpsListResponseSchema,
  GetAgentSandboxOpsOverviewResponseSchema
} from './agentSandbox';

/** 管理员运维看板-Agent 沙盒运维接口路由定义（仅站内使用，不声明 x-fastgpt-sdk）。 */
export const AdminOpsAgentSandboxPath: OpenAPIPath = {
  '/admin/ops/agentSandbox/overview': {
    get: {
      summary: '获取 Agent 沙盒运维总览',
      description:
        '返回全局与团队配额水位、状态及异常计数、S3 归档总占用、待暂停/待归档积压、旧镜像数量及 Top 活跃团队',
      tags: [DevApiTagsMap.adminOpsAgentSandbox],
      responses: {
        200: {
          description: 'Agent 沙盒运行总览',
          content: {
            'application/json': {
              schema: GetAgentSandboxOpsOverviewResponseSchema
            }
          }
        }
      }
    }
  },
  '/admin/ops/agentSandbox/list': {
    get: {
      summary: '分页查询 Agent 沙盒实例列表',
      description: '支持按状态、来源类型、团队、关键词、异常态与旧镜像筛选并分页展示沙盒实例',
      tags: [DevApiTagsMap.adminOpsAgentSandbox],
      parameters: [
        GetAgentSandboxOpsListQuerySchema.optional().meta({
          param: {
            name: 'query',
            in: 'query',
            required: false,
            style: 'form',
            explode: true
          }
        })
      ],
      responses: {
        200: {
          description: '分页沙盒实例列表',
          content: {
            'application/json': {
              schema: GetAgentSandboxOpsListResponseSchema
            }
          }
        }
      }
    }
  },
  '/admin/ops/agentSandbox/detail': {
    get: {
      summary: '获取单个 Agent 沙盒实例详情及实时探针',
      description: '返回完整持久化元数据及按需并发探测的远端容器、CPU/内存、磁盘与持久卷状态',
      tags: [DevApiTagsMap.adminOpsAgentSandbox],
      requestParams: {
        query: GetAgentSandboxOpsDetailQuerySchema
      },
      responses: {
        200: {
          description: '沙盒实例详情与实时探针数据',
          content: {
            'application/json': {
              schema: GetAgentSandboxOpsDetailResponseSchema
            }
          }
        }
      }
    }
  },
  '/admin/ops/agentSandbox/action': {
    post: {
      summary: '执行 Agent 沙盒单实例运维管控动作',
      description: '复用分布式租约与生命周期状态机执行单实例暂停或彻底删除',
      tags: [DevApiTagsMap.adminOpsAgentSandbox],
      requestBody: {
        content: {
          'application/json': {
            schema: AgentSandboxOpsActionBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '操作执行结果',
          content: {
            'application/json': {
              schema: AgentSandboxOpsActionResponseSchema
            }
          }
        }
      }
    }
  },
  '/admin/ops/agentSandbox/archive': {
    post: {
      summary: '异步派发 Agent 沙盒冷归档',
      description: '复用分布式租约异步派发单实例或批量冷归档任务，并返回权威运行快照（含 runId）',
      tags: [DevApiTagsMap.adminOpsAgentSandbox],
      requestBody: {
        content: {
          'application/json': {
            schema: AgentSandboxOpsArchiveBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '归档派发结果',
          content: {
            'application/json': {
              schema: AgentSandboxOpsArchiveResponseSchema
            }
          }
        }
      }
    }
  },
  '/admin/ops/agentSandbox/archiveRun': {
    get: {
      summary: '查询 Agent 沙盒异步归档运行状态',
      description: '按 runId 读取服务端权威异步归档进度与终态；未知、过期或中断时返回 404',
      tags: [DevApiTagsMap.adminOpsAgentSandbox],
      requestParams: {
        query: GetAgentSandboxOpsArchiveRunQuerySchema
      },
      responses: {
        200: {
          description: '归档运行快照',
          content: {
            'application/json': {
              schema: SandboxArchiveRunSchema
            }
          }
        }
      }
    }
  }
};
