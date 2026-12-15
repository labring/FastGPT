import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap } from '../../../tag';
import {
  CopyAppBodySchema,
  CopyAppResponseSchema,
  CreateAppBodySchema,
  CreateAppResponseSchema,
  DeleteAppQuerySchema,
  DeleteAppResponseSchema,
  GetAppBasicInfoBodySchema,
  GetAppBasicInfoResponseSchema,
  GetAppDetailQuerySchema,
  GetAppDetailResponseSchema,
  GetReferencedAppsQuerySchema,
  ListAppBodySchema,
  ListAppResponseSchema,
  ListAppV2BodySchema,
  ListAppV2ResponseSchema,
  PinAppBodySchema,
  PinAppQuerySchema,
  PinAppResponseSchema,
  TransitionWorkflowBodySchema,
  TransitionWorkflowResponseSchema,
  UpdateAppBodySchema,
  UpdateAppQuerySchema
} from './api';
import { ReferencedAppsResponseSchema } from '../../../../core/app/type';

export const AppCommonPath: OpenAPIPath = {
  '/core/app/list': {
    post: {
      deprecated: true,
      summary: '获取应用列表',
      description:
        '已弃用，请使用 POST /core/app/listV2。旧接口保留兼容，返回当前团队下当前用户可读的应用或文件夹数组；V2 返回分页结构 { list, total }',
      tags: [DevApiTagsMap.appCommon],
      requestBody: {
        content: {
          'application/json': {
            schema: ListAppBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功获取应用列表',
          content: {
            'application/json': {
              schema: ListAppResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/listV2': {
    post: {
      summary: '获取应用列表 V2',
      description:
        '分页获取或按 appIds 精确查询当前团队下当前用户可读的应用或文件夹；提供 appIds 时优先按 ID 查询，解析时过滤 parentId 和分页参数，保留公共筛选字段',
      tags: [DevApiTagsMap.appCommon],
      requestBody: {
        content: {
          'application/json': {
            schema: ListAppV2BodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功获取应用列表',
          content: {
            'application/json': {
              schema: ListAppV2ResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/referencedApps': {
    get: {
      summary: '获取引用指定资源的应用',
      description:
        '列出请求者可读取的引用应用及其当前发布版本名。引用范围包含指定资源或其文件夹内资源。传入 offset 或 pageSize 时按可读应用分页，返回可读总数及隐藏数量，隐藏创建者列表为空。省略两个参数时沿用最新 100 条及隐藏创建者列表。',
      tags: [DevApiTagsMap.appCommon],
      requestParams: { query: GetReferencedAppsQuerySchema },
      responses: {
        200: {
          description: '成功获取引用应用',
          content: {
            'application/json': { schema: ReferencedAppsResponseSchema }
          }
        }
      }
    }
  },
  '/core/app/create': {
    post: {
      summary: '创建应用',
      description: '创建应用或文件夹',
      tags: [DevApiTagsMap.appCommon],
      requestBody: {
        content: {
          'application/json': {
            schema: CreateAppBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功创建',
          content: {
            'application/json': {
              schema: CreateAppResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/detail': {
    get: {
      summary: '获取应用详情',
      description: '返回应用元数据。拥有写权限时默认返回草稿编排，也可指定读取当前发布版。',
      tags: [DevApiTagsMap.appCommon],
      requestParams: {
        query: GetAppDetailQuerySchema
      },
      responses: {
        200: {
          description: '成功获取应用详情',
          content: {
            'application/json': {
              schema: GetAppDetailResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/update': {
    put: {
      summary: '更新应用',
      description: '更新应用基础信息、编排信息或移动应用位置',
      tags: [DevApiTagsMap.appCommon],
      requestParams: {
        query: UpdateAppQuerySchema
      },
      requestBody: {
        content: {
          'application/json': {
            schema: UpdateAppBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功更新应用'
        }
      }
    }
  },
  '/core/app/pin': {
    put: {
      summary: '置顶应用',
      description: '置顶或取消置顶应用、文件夹',
      tags: [DevApiTagsMap.appCommon],
      requestParams: {
        query: PinAppQuerySchema
      },
      requestBody: {
        content: {
          'application/json': {
            schema: PinAppBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功更新置顶状态',
          content: {
            'application/json': {
              schema: PinAppResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/del': {
    delete: {
      summary: '删除应用',
      description: '删除应用或文件夹，并返回被删除的非文件夹应用 ID 列表',
      tags: [DevApiTagsMap.appCommon],
      requestParams: {
        query: DeleteAppQuerySchema
      },
      responses: {
        200: {
          description: '成功删除应用',
          content: {
            'application/json': {
              schema: DeleteAppResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/copy': {
    post: {
      summary: '复制应用',
      description: '复制指定应用并返回新应用 ID',
      tags: [DevApiTagsMap.appCommon],
      requestBody: {
        content: {
          'application/json': {
            schema: CopyAppBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功复制应用',
          content: {
            'application/json': {
              schema: CopyAppResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/getBasicInfo': {
    post: {
      summary: '批量获取应用基础信息',
      description: '根据应用 ID 列表批量获取应用名称和头像',
      tags: [DevApiTagsMap.appCommon],
      requestBody: {
        content: {
          'application/json': {
            schema: GetAppBasicInfoBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功获取应用基础信息',
          content: {
            'application/json': {
              schema: GetAppBasicInfoResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/app/transitionWorkflow': {
    post: {
      summary: '转换为工作流应用',
      description: '将简易应用转换为工作流应用，可选择复制为新应用',
      tags: [DevApiTagsMap.appCommon],
      requestBody: {
        content: {
          'application/json': {
            schema: TransitionWorkflowBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功转换应用',
          content: {
            'application/json': {
              schema: TransitionWorkflowResponseSchema
            }
          }
        }
      }
    }
  }
};
