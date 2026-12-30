import type { OpenAPIPath } from '../../type';
import { DevApiTagsMap } from '../../tag';
import {
  GetAdminOpsQueueEventsQuerySchema,
  GetAdminOpsQueueEventsResponseSchema,
  GetAdminOpsQueueJobsQuerySchema,
  GetAdminOpsQueueJobsResponseSchema,
  GetAdminOpsQueueOverviewResponseSchema,
  GetAdminOpsQueueSchedulersQuerySchema,
  GetAdminOpsQueueSchedulersResponseSchema
} from './queue';

/** 管理员运维看板-后台任务（BullMQ 队列）纯只读监控接口路由定义（仅站内使用，不声明 x-fastgpt-sdk）。 */
export const AdminOpsQueuePath: OpenAPIPath = {
  '/admin/ops/queue/overview': {
    get: {
      summary: '获取后台任务队列实时总览',
      description:
        '单连接 O(1) 巡检当前版本可见的全部受管 BullMQ 队列实时计数、最长排队等待时长、废弃队列残留检测及近 24 小时异常事件计数',
      tags: [DevApiTagsMap.adminOpsQueue],
      responses: {
        200: {
          description: '后台任务实时总览快照',
          content: {
            'application/json': {
              schema: GetAdminOpsQueueOverviewResponseSchema
            }
          }
        }
      }
    }
  },
  '/admin/ops/queue/jobs': {
    get: {
      summary: '分页查询指定队列的只读脱敏任务列表',
      description:
        '按状态分页读取受管队列任务（单页上限 50），强制经队列白名单脱敏并安全回表资源名称，绝不透传裸 job.data',
      tags: [DevApiTagsMap.adminOpsQueue],
      parameters: [
        GetAdminOpsQueueJobsQuerySchema.optional().meta({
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
          description: '脱敏后的分页队列任务列表',
          content: {
            'application/json': {
              schema: GetAdminOpsQueueJobsResponseSchema
            }
          }
        }
      }
    }
  },
  '/admin/ops/queue/schedulers': {
    get: {
      summary: '分页查询指定队列的只读定时规则',
      description:
        '按预计执行时间升序分页读取队列的 BullMQ Job Schedulers（单页上限 50），模板数据经白名单脱敏并回表资源名称',
      tags: [DevApiTagsMap.adminOpsQueue],
      parameters: [
        GetAdminOpsQueueSchedulersQuerySchema.optional().meta({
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
          description: '分页定时调度规则列表',
          content: {
            'application/json': {
              schema: GetAdminOpsQueueSchedulersResponseSchema
            }
          }
        }
      }
    }
  },
  '/admin/ops/queue/events': {
    get: {
      summary: '分页查询后台任务历史异常事件流',
      description:
        '按有界时间范围、队列名、级别、操作类型、错误分类及关键词分页检索 ops_events（domain: queue），并返回分类汇总计数',
      tags: [DevApiTagsMap.adminOpsQueue],
      parameters: [
        GetAdminOpsQueueEventsQuerySchema.optional().meta({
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
          description: '分页后台任务异常事件列表与分类计数汇总',
          content: {
            'application/json': {
              schema: GetAdminOpsQueueEventsResponseSchema
            }
          }
        }
      }
    }
  }
};
