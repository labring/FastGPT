import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap } from '../../../tag';
import {
  UpdateTrainingDataBodySchema,
  RebuildEmbeddingBodySchema,
  DeleteTrainingDataBodySchema,
  GetTrainingDataDetailBodySchema,
  GetTrainingErrorBodySchema,
  GetTrainingErrorResponseSchema,
  GetDatasetTrainingErrorBodySchema,
  GetDatasetTrainingErrorResponseSchema,
  HasDatasetTrainingErrorQuerySchema,
  HasDatasetTrainingErrorResponseSchema,
  GetDatasetTrainingQueueQuerySchema,
  GetDatasetTrainingQueueResponseSchema
} from './api';

export const DatasetTrainingPath: OpenAPIPath = {
  '/core/dataset/training/updateTrainingData': {
    put: {
      summary: '更新训练数据或重试训练异常',
      description:
        '更新或重试训练异常：传 dataId 时重试或编辑后重训单个 chunk；不传 dataId 时，可按 collectionId 或 datasetId 重试全部最终/阻塞异常',
      tags: [DevApiTagsMap.datasetTraining],
      requestBody: {
        content: {
          'application/json': {
            schema: UpdateTrainingDataBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '更新成功'
        },
        409: {
          description: '知识库正在准备索引重建，请在准备完成后重试'
        }
      }
    }
  },

  '/core/dataset/training/rebuildEmbedding': {
    post: {
      summary: '重建数据集向量索引',
      description: '切换向量模型并重建知识库所有数据的向量索引，需要所有者权限',
      tags: [DevApiTagsMap.datasetTraining],
      requestBody: {
        content: {
          'application/json': {
            schema: RebuildEmbeddingBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '重建任务已启动'
        }
      }
    }
  },

  '/core/dataset/training/deleteTrainingData': {
    post: {
      summary: '删除训练数据',
      description:
        '删除指定的训练任务，需要管理权限。索引重建任务会同时删除对应原始数据及全部索引；首次训练任务仅取消训练。',
      tags: [DevApiTagsMap.datasetTraining],
      requestBody: {
        content: {
          'application/json': {
            schema: DeleteTrainingDataBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '删除成功'
        }
      }
    }
  },

  '/core/dataset/training/getTrainingDataDetail': {
    post: {
      summary: '获取训练数据详情',
      description: '获取单条训练数据的详细信息，包括图片预览 URL',
      tags: [DevApiTagsMap.datasetTraining],
      requestBody: {
        content: {
          'application/json': {
            schema: GetTrainingDataDetailBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回训练数据详情，数据不存在时返回空'
        }
      }
    }
  },

  '/core/dataset/training/getTrainingError': {
    post: {
      summary: '获取集合训练错误列表',
      description: '分页查询集合内最终/阻塞异常训练记录',
      tags: [DevApiTagsMap.datasetTraining],
      requestBody: {
        content: {
          'application/json': {
            schema: GetTrainingErrorBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回错误数据分页列表',
          content: {
            'application/json': { schema: GetTrainingErrorResponseSchema }
          }
        }
      }
    }
  },

  '/core/dataset/training/getDatasetTrainingError': {
    post: {
      summary: '获取知识库训练错误列表',
      description:
        '分页查询当前用户可读集合内的最终或阻塞异常。指定 collectionId 时校验集合读权限，并分页返回该集合的异常分块。',
      tags: [DevApiTagsMap.datasetTraining],
      requestBody: {
        content: {
          'application/json': {
            schema: GetDatasetTrainingErrorBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回知识库错误数据分页列表',
          content: {
            'application/json': { schema: GetDatasetTrainingErrorResponseSchema }
          }
        }
      }
    }
  },

  '/core/dataset/training/hasDatasetTrainingError': {
    get: {
      summary: '检查知识库是否存在训练错误',
      description: '检查当前用户可读集合内是否存在最终或阻塞的训练异常，用于列表状态提示。',
      tags: [DevApiTagsMap.datasetTraining],
      requestParams: {
        query: HasDatasetTrainingErrorQuerySchema
      },
      responses: {
        200: {
          description: '成功返回是否存在训练错误',
          content: {
            'application/json': { schema: HasDatasetTrainingErrorResponseSchema }
          }
        }
      }
    }
  },

  '/core/dataset/training/getDatasetTrainingQueue': {
    get: {
      summary: '获取训练队列状态',
      description: '判断知识库是否存在普通训练任务或尚未处理完的重建数据，包含失败记录',
      tags: [DevApiTagsMap.datasetTraining],
      requestParams: {
        query: GetDatasetTrainingQueueQuerySchema
      },
      responses: {
        200: {
          description: '成功返回是否存在训练任务',
          content: {
            'application/json': { schema: GetDatasetTrainingQueueResponseSchema }
          }
        }
      }
    }
  }
};
