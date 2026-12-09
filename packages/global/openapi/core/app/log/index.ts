import { XLSX_CONTENT_TYPE } from '../../../../common/file/constants';
import { createChatTargetQueryParameters } from '../../chat/api';
import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap, SystemOpenApiTagMap } from '../../../tag';
import {
  GetAppChatLogsBodySchema,
  GetAppChatLogsResponseSchema,
  SearchAppChatLogsBodySchema,
  SearchAppChatLogsResponseSchema,
  GetAppChatLogRowBodySchema,
  GetAppChatLogRowResponseSchema,
  ExportChatLogsBodySchema,
  ExportChatLogsResponseSchema,
  GetChartDataBodySchema,
  GetChartDataResponseSchema,
  GetTotalDataQuerySchema,
  GetTotalDataResponseSchema,
  GetLogKeysQuerySchema,
  GetLogKeysResponseSchema,
  UpdateLogKeysBodySchema,
  UpdateLogKeysResponseSchema,
  GetLogUsersBodySchema,
  GetLogUsersResponseSchema
} from './api';

export const AppLogPath: OpenAPIPath = {
  '/core/app/logs/getLogKeys': {
    get: {
      summary: '获取应用日志键',
      description: '获取应用的日志键列表',
      tags: [DevApiTagsMap.appLog],
      requestParams: {
        query: GetLogKeysQuerySchema
      },
      responses: {
        200: {
          description: '成功获取应用日志键',
          content: {
            'application/json': {
              schema: GetLogKeysResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/logs/updateLogKeys': {
    put: {
      summary: '更新应用日志键',
      description: '更新应用的日志键列表',
      tags: [DevApiTagsMap.appLog],
      requestBody: {
        content: {
          'application/json': {
            schema: UpdateLogKeysBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功更新应用日志键',
          content: {
            'application/json': {
              schema: UpdateLogKeysResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/logs/list': {
    post: {
      deprecated: true,
      summary: '获取应用日志列表',
      description: '分页获取应用的对话日志列表，支持按时间范围、来源、用户等条件筛选',
      tags: [DevApiTagsMap.appLog, SystemOpenApiTagMap.appLog],
      requestBody: {
        content: {
          'application/json': {
            schema: GetAppChatLogsBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功获取应用日志列表',
          content: {
            'application/json': {
              schema: GetAppChatLogsResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/logs/search': {
    post: {
      summary: '搜索应用日志列表',
      description: '按游标搜索应用的对话日志列表，每页固定 50 条且不查询总数',
      tags: [DevApiTagsMap.appLog, SystemOpenApiTagMap.appLog],
      'x-fastgpt-sdk': {
        resource: 'apps.logs',
        method: 'search'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: SearchAppChatLogsBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功搜索应用日志列表',
          content: {
            'application/json': {
              schema: SearchAppChatLogsResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/logs/getRow': {
    post: {
      summary: '获取应用日志行',
      description: '按行 ID 回读符合当前筛选的对话日志',
      tags: [DevApiTagsMap.appLog],
      requestBody: {
        content: { 'application/json': { schema: GetAppChatLogRowBodySchema } }
      },
      responses: {
        200: {
          description: '返回匹配的日志行或 null',
          content: { 'application/json': { schema: GetAppChatLogRowResponseSchema } }
        }
      }
    }
  },
  '/core/app/logs/exportLogs': {
    post: {
      summary: '导出应用日志',
      description: '导出应用的对话日志为 XLSX 文件，支持自定义导出字段和筛选条件',
      tags: [DevApiTagsMap.appLog],
      requestBody: {
        content: {
          'application/json': {
            schema: ExportChatLogsBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功导出应用日志，返回 XLSX 文件',
          content: {
            [XLSX_CONTENT_TYPE]: {
              schema: ExportChatLogsResponseSchema
            }
          }
        }
      }
    }
  },
  '/proApi/core/app/logs/getTotalData': {
    get: {
      summary: '获取应用总体数据统计',
      description: '获取应用的总体数据统计，包括总用户数、总对话数、总积分消耗',
      tags: [DevApiTagsMap.appLog, SystemOpenApiTagMap.appLog],
      'x-fastgpt-sdk': {
        resource: 'apps.logs',
        method: 'getTotalData'
      },
      parameters: createChatTargetQueryParameters(GetTotalDataQuerySchema),
      responses: {
        200: {
          description: '成功获取应用总体数据',
          content: {
            'application/json': {
              schema: GetTotalDataResponseSchema
            }
          }
        }
      }
    }
  },
  '/proApi/core/app/logs/getChartData': {
    post: {
      summary: '获取应用图表数据',
      description:
        '严格按起止绝对时间查询，不扩展查询窗口；用户、对话及应用数据统一按开始时间自带的固定偏移分组，无偏移时使用服务器时区，不接收独立时区参数。',
      tags: [DevApiTagsMap.appLog, SystemOpenApiTagMap.appLog],
      'x-fastgpt-sdk': {
        resource: 'apps.logs',
        method: 'getChartData'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: GetChartDataBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功获取应用图表数据',
          content: {
            'application/json': {
              schema: GetChartDataResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/logs/getUsers': {
    post: {
      summary: '获取日志用户列表',
      description:
        '获取应用日志中的用户列表，包括外链用户和团队成员，按对话数量排序，支持搜索和分页',
      tags: [DevApiTagsMap.appLog, SystemOpenApiTagMap.appLog],
      'x-fastgpt-sdk': {
        resource: 'apps.logs',
        method: 'listUsers'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: GetLogUsersBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功获取日志用户列表',
          content: {
            'application/json': {
              schema: GetLogUsersResponseSchema
            }
          }
        }
      }
    }
  }
};
