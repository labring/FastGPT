import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap, SystemOpenApiTagMap } from '../../../tag';
import {
  GetDatasetDataDetailQuerySchema,
  UpdateDatasetDataBodySchema,
  DeleteDatasetDataQuerySchema,
  GetQuoteDataBodyRawSchema,
  GetQuoteDataResponseSchema,
  InsertDataBodySchema,
  InsertImagesBodySchema,
  PushDataBodySchema,
  PushDataResponseSchema,
  GetDatasetDataListBodySchema,
  GetDatasetDataListResponseSchema,
  GetDatasetDataMediaTimelineBodySchema,
  GetDatasetDataMediaTimelineResponseSchema,
  UpdateDatasetDataResponseSchema,
  CreateDatasetDataIndexBodySchema,
  DatasetDataIndexResponseSchema,
  UpdateDatasetDataIndexBodySchema,
  DeleteDatasetDataIndexBodySchema,
  DeleteDatasetDataIndexResponseSchema,
  GetDatasetDataDetailResponseSchema,
  DeleteDatasetDataResponseSchema
} from './api';

export const DatasetDataPath: OpenAPIPath = {
  '/core/dataset/data/v2/list': {
    post: {
      summary: '获取数据列表',
      description: '分页查询集合内的数据列表，支持关键词搜索，包含图片预览 URL',
      tags: [DevApiTagsMap.datasetData, SystemOpenApiTagMap.datasetData],
      'x-fastgpt-sdk': {
        resource: 'datasets.data',
        method: 'list'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: GetDatasetDataListBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回分页数据列表',
          content: {
            'application/json': {
              schema: GetDatasetDataListResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/dataset/data/mediaTimeline': {
    post: {
      summary: '获取音视频集合轻量时间轴',
      description: '仅投影分块 ID、序号与音视频时间轴元数据，供播放器绘制全片分段进度条',
      tags: [DevApiTagsMap.datasetData],
      requestBody: {
        content: {
          'application/json': {
            schema: GetDatasetDataMediaTimelineBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回轻量媒体时间轴',
          content: {
            'application/json': {
              schema: GetDatasetDataMediaTimelineResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/dataset/data/detail': {
    get: {
      summary: '获取数据详情',
      description: '获取单条数据集数据的详细信息，包括向量索引',
      tags: [DevApiTagsMap.datasetData, SystemOpenApiTagMap.datasetData],
      'x-fastgpt-sdk': {
        resource: 'datasets.data',
        method: 'detail'
      },
      requestParams: {
        query: GetDatasetDataDetailQuerySchema
      },
      responses: {
        200: {
          description: '成功返回数据详情',
          content: {
            'application/json': {
              schema: GetDatasetDataDetailResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/dataset/data/update': {
    put: {
      summary: '更新数据',
      description: '更新数据集数据的 q、a 和向量索引，触发重新向量化',
      tags: [DevApiTagsMap.datasetData, SystemOpenApiTagMap.datasetData],
      'x-fastgpt-sdk': {
        resource: 'datasets.data',
        method: 'update'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: UpdateDatasetDataBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '更新成功',
          content: {
            'application/json': {
              schema: UpdateDatasetDataResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/dataset/data/index/create': {
    post: {
      summary: '新增数据索引',
      description: '新增指定数据下的单个自定义索引，不覆盖其它索引',
      tags: [DevApiTagsMap.datasetData],
      requestBody: {
        content: {
          'application/json': {
            schema: CreateDatasetDataIndexBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '保存成功',
          content: {
            'application/json': {
              schema: DatasetDataIndexResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/dataset/data/index/update': {
    post: {
      summary: '更新数据索引',
      description: '更新指定数据下的单个自定义索引，不覆盖其它索引',
      tags: [DevApiTagsMap.datasetData],
      requestBody: {
        content: {
          'application/json': {
            schema: UpdateDatasetDataIndexBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '更新成功',
          content: {
            'application/json': {
              schema: DatasetDataIndexResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/dataset/data/index/delete': {
    post: {
      summary: '删除数据索引',
      description: '删除指定数据下的单个索引，不触发整条数据重建',
      tags: [DevApiTagsMap.datasetData],
      requestBody: {
        content: {
          'application/json': {
            schema: DeleteDatasetDataIndexBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '删除成功',
          content: {
            'application/json': {
              schema: DeleteDatasetDataIndexResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/dataset/data/delete': {
    delete: {
      summary: '删除数据',
      description: '删除指定数据集数据，需要写权限',
      tags: [DevApiTagsMap.datasetData, SystemOpenApiTagMap.datasetData],
      'x-fastgpt-sdk': {
        resource: 'datasets.data',
        method: 'delete'
      },
      requestParams: {
        query: DeleteDatasetDataQuerySchema
      },
      responses: {
        200: {
          description: '删除成功',
          content: {
            'application/json': {
              schema: DeleteDatasetDataResponseSchema
            }
          }
        }
      }
    }
  },

  '/core/dataset/data/getQuoteData': {
    post: {
      summary: '获取引用数据',
      description: '获取数据详情用于展示引用，支持直接访问或通过对话鉴权',
      tags: [DevApiTagsMap.datasetData],
      requestBody: {
        content: {
          'application/json': {
            schema: GetQuoteDataBodyRawSchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回引用数据和所属集合最小展示信息',
          content: {
            'application/json': {
              schema: GetQuoteDataResponseSchema
            }
          }
        }
      }
    }
  },
  '/core/dataset/data/insertData': {
    post: {
      summary: '插入单条数据',
      description: '立即插入一条数据到数据集并生成向量索引',
      tags: [DevApiTagsMap.datasetData],
      requestBody: {
        content: {
          'application/json': {
            schema: InsertDataBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回新数据的 ID'
        }
      }
    }
  },
  '/core/dataset/data/insertImages': {
    post: {
      summary: '插入图片',
      description: '上传图片文件并推送到训练队列（multipart/form-data）',
      tags: [DevApiTagsMap.datasetData],
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: InsertImagesBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '上传成功，图片已加入训练队列'
        }
      }
    }
  },
  '/core/dataset/data/pushData': {
    post: {
      summary: '推送数据到训练队列',
      description: '批量推送数据到训练队列，最多 200 条',
      tags: [DevApiTagsMap.datasetData, SystemOpenApiTagMap.datasetData],
      'x-fastgpt-sdk': {
        resource: 'datasets.data',
        method: 'pushBatch'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: PushDataBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回插入条数及数据 ID',
          content: { 'application/json': { schema: PushDataResponseSchema } }
        },
        400: {
          description: '提供的账单无效或不能用于本轮训练'
        },
        409: {
          description: '文档本轮已有不同的训练账单'
        }
      }
    }
  }
};
