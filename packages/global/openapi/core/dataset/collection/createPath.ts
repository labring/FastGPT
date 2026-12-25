import { DevApiTagsMap, SystemOpenApiTagMap } from '../../../tag';
import type { OpenAPIPath } from '../../../type';
import {
  CreateApiCollectionBodySchema,
  CreateApiCollectionV2BodySchema,
  CreateApiCollectionV2ResponseSchema,
  CreateAsyncCollectionResponseSchema,
  CreateBackupCollectionMultipartSchema,
  CreateCollectionBodySchema,
  CreateCollectionByFileIdBodySchema,
  CreateCollectionByLocalFileFormSchema,
  CreateCollectionResponseSchema,
  CreateCollectionWithResultResponseSchema,
  CreateImageCollectionMultipartSchema,
  CreateLinkCollectionBodySchema,
  CreateMediaCollectionByFileIdBodySchema,
  CreateTemplateCollectionMultipartSchema,
  CreateTextCollectionBodySchema,
  ReTrainingCollectionBodySchema,
  ReTrainingCollectionResponseSchema
} from './createApi';

export const DatasetCollectionCreatePath: OpenAPIPath = {
  /* ============================================================
   * 通用创建（直接写入集合记录，不触发训练）
   * ============================================================ */
  '/core/dataset/collection/create': {
    post: {
      summary: '创建空集合/目录',
      description: '创建空数据集合或者目录',
      tags: [DevApiTagsMap.datasetCollectionCrteate, SystemOpenApiTagMap.datasetCollectionCreate],
      'x-fastgpt-sdk': {
        resource: 'datasets.collections',
        method: 'create'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: CreateCollectionBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回新创建的集合 ID',
          content: {
            'application/json': {
              schema: CreateCollectionResponseSchema
            }
          }
        }
      }
    }
  },

  /* ============================================================
   * 重新训练已有集合
   * ============================================================ */
  '/core/dataset/collection/create/reTrainingCollection': {
    post: {
      summary: '重新训练集合',
      description: '在原集合上按新参数异步重训。解析完成后分批替换旧分块，保留集合 ID 和权限',
      tags: [DevApiTagsMap.datasetCollectionCrteate],
      requestBody: {
        content: {
          'application/json': {
            schema: ReTrainingCollectionBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '重训任务已提交，返回原集合 ID',
          content: { 'application/json': { schema: ReTrainingCollectionResponseSchema } }
        },
        409: {
          description: '知识库正在准备索引重建，请在准备完成后重试'
        }
      }
    }
  },

  /* ============================================================
   * 通过已上传的文件 ID 创建集合
   * ============================================================ */
  '/core/dataset/collection/create/fileId': {
    post: {
      summary: '通过文件 ID 创建集合',
      description: '使用已上传至 S3 的文件对象键创建集合并触发训练',
      tags: [DevApiTagsMap.datasetCollectionCrteate],
      requestBody: {
        content: {
          'application/json': {
            schema: CreateCollectionByFileIdBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回集合 ID 及数据插入结果'
        }
      }
    }
  },

  /* ============================================================
   * 通过已上传的音视频文件 ID 创建媒体集合
   * ============================================================ */
  '/core/dataset/collection/create/media': {
    post: {
      summary: '通过音视频文件 ID 创建媒体集合',
      description: '使用已上传至 S3 的音频或视频对象键创建媒体集合并入队后台多模态解析（仅商业版）',
      tags: [DevApiTagsMap.datasetCollectionCrteate],
      requestBody: {
        content: {
          'application/json': {
            schema: CreateMediaCollectionByFileIdBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回集合 ID 及数据插入结果',
          content: {
            'application/json': {
              schema: CreateCollectionWithResultResponseSchema
            }
          }
        }
      }
    }
  },

  /* ============================================================
   * 上传本地文件创建集合（multipart/form-data）
   * ============================================================ */
  '/core/dataset/collection/create/localFile': {
    post: {
      summary: '上传本地文件创建集合',
      description:
        '通过 multipart/form-data 上传文件，自动存储至 S3 后创建集合并触发训练。`file` 字段为二进制文件，`data` 字段为 JSON 序列化的集合参数对象',
      tags: [DevApiTagsMap.datasetCollectionCrteate, SystemOpenApiTagMap.datasetCollectionCreate],
      'x-fastgpt-sdk': {
        resource: 'datasets.collections',
        method: 'createByLocalFile'
      },
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: CreateCollectionByLocalFileFormSchema,
            encoding: {
              data: { contentType: 'application/json' }
            }
          }
        }
      },
      responses: {
        200: {
          description: '成功返回集合 ID 及数据插入结果',
          content: {
            'application/json': {
              schema: CreateCollectionWithResultResponseSchema
            }
          }
        }
      }
    }
  },

  /* ============================================================
   * 通过链接创建集合
   * ============================================================ */
  '/core/dataset/collection/create/link': {
    post: {
      summary: '通过链接创建集合',
      description: '抓取指定 URL 内容创建集合并触发训练',
      tags: [DevApiTagsMap.datasetCollectionCrteate, SystemOpenApiTagMap.datasetCollectionCreate],
      'x-fastgpt-sdk': {
        resource: 'datasets.collections',
        method: 'createByLink'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: CreateLinkCollectionBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回集合 ID 及数据插入结果',
          content: {
            'application/json': {
              schema: CreateCollectionWithResultResponseSchema
            }
          }
        }
      }
    }
  },

  /* ============================================================
   * 通过文本创建集合
   * ============================================================ */
  '/core/dataset/collection/create/text': {
    post: {
      summary: '通过文本创建集合',
      description: '将文本内容存储为文件后创建集合并触发训练',
      tags: [DevApiTagsMap.datasetCollectionCrteate, SystemOpenApiTagMap.datasetCollectionCreate],
      'x-fastgpt-sdk': {
        resource: 'datasets.collections',
        method: 'createByText'
      },
      requestBody: {
        content: {
          'application/json': {
            schema: CreateTextCollectionBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功返回集合 ID 及数据插入结果',
          content: {
            'application/json': {
              schema: CreateCollectionWithResultResponseSchema
            }
          }
        },
        409: {
          description: '知识库正在准备索引重建，请在准备完成后重试'
        }
      }
    }
  },

  /* ============================================================
   * 通过 API 数据集创建集合（V1，单文件）
   * ============================================================ */
  '/core/dataset/collection/create/apiCollection': {
    post: {
      summary: '通过 API 数据集创建集合（V1）',
      description: '根据 apiFileId 从第三方 API 数据源拉取单个文件并创建集合',
      deprecated: true,
      tags: [DevApiTagsMap.datasetCollectionCrteate, SystemOpenApiTagMap.datasetCollectionCreate],
      requestBody: {
        content: {
          'application/json': {
            schema: CreateApiCollectionBodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功创建集合',
          content: {
            'application/json': {
              schema: CreateApiCollectionV2ResponseSchema
            }
          }
        }
      }
    }
  },

  /* ============================================================
   * 通过 API 数据集创建集合（V2，批量/文件夹递归）
   * ============================================================ */
  '/core/dataset/collection/create/apiCollectionV2': {
    post: {
      summary: '通过 API 数据集批量创建集合（V2）',
      description: '支持传入文件列表或选择根目录，递归拉取 API 数据源文件并批量创建集合',
      tags: [DevApiTagsMap.datasetCollectionCrteate],
      requestBody: {
        content: {
          'application/json': {
            schema: CreateApiCollectionV2BodySchema
          }
        }
      },
      responses: {
        200: {
          description: '成功批量创建集合，返回新建与失败的节点计数',
          content: {
            'application/json': {
              schema: CreateApiCollectionV2ResponseSchema
            }
          }
        }
      }
    }
  },

  /* ============================================================
   * 上传图片集创建集合（multipart/form-data）
   * ============================================================ */
  '/core/dataset/collection/create/images': {
    post: {
      summary: '上传图片集创建集合',
      description:
        '通过 multipart/form-data 批量上传图片，使用 VLM 模型解析后创建集合。`file` 为多个图片文件（多选），`data` 为 JSON 序列化的集合参数对象',
      tags: [DevApiTagsMap.datasetCollectionCrteate],
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: CreateImageCollectionMultipartSchema,
            encoding: {
              data: { contentType: 'application/json' }
            }
          }
        }
      },
      responses: {
        200: {
          description: '成功返回集合 ID 及数据插入结果'
        }
      }
    }
  },

  /* ============================================================
   * 导入备份 CSV 或 Excel 文件创建集合（V1 同步，已弃用，上限 50,000 分块）
   * ============================================================ */
  '/core/dataset/collection/create/backup': {
    post: {
      summary: '导入备份文件创建集合（V1，已弃用）',
      description:
        '【已弃用，请改用 /core/dataset/collection/create/backupV2】同步上传并全量事务写入 CSV 或 Excel 备份文件，单次最多支持 50,000 条分块。表头由 q、a、index、metadata 组成，q/a/metadata 各一列，index 可多列且顺序任意，metadata 单元格为 JSON object；Excel 仅支持单工作表且不能包含合并单元格；同时兼容旧版 q、a、indexes 表头。`file` 为上传文件，`data` 为 JSON 序列化的集合参数对象',
      deprecated: true,
      tags: [DevApiTagsMap.datasetCollectionCrteate],
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: CreateBackupCollectionMultipartSchema,
            encoding: {
              data: { contentType: 'application/json' }
            }
          }
        }
      },
      responses: {
        200: {
          description: '成功返回集合 ID 及数据插入结果',
          content: {
            'application/json': {
              schema: CreateCollectionWithResultResponseSchema
            }
          }
        }
      }
    }
  },

  /* ============================================================
   * 导入备份 CSV 或 Excel 文件创建集合（V2 异步，支持超大文件分页落库）
   * ============================================================ */
  '/core/dataset/collection/create/backupV2': {
    post: {
      summary: '导入备份文件创建集合（V2 异步）',
      description:
        '上传并校验 CSV 或 Excel 备份文件，按用户容量估算放行后立即创建集合并进入后台异步解析与分页落库队列，仅返回 `collectionId`。表头由 q、a、index、metadata 组成，q/a/metadata 各一列，index 可多列且顺序任意，metadata 单元格为 JSON object；Excel 仅支持单工作表且不能包含合并单元格；同时兼容旧版 q、a、indexes 表头。`file` 为上传文件，`data` 为 JSON 序列化的集合参数对象',
      tags: [DevApiTagsMap.datasetCollectionCrteate],
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: CreateBackupCollectionMultipartSchema,
            encoding: {
              data: { contentType: 'application/json' }
            }
          }
        }
      },
      responses: {
        200: {
          description: '成功创建集合并进入异步解析队列，返回集合 ID',
          content: {
            'application/json': {
              schema: CreateAsyncCollectionResponseSchema
            }
          }
        }
      }
    }
  },

  /* ============================================================
   * 导入模板 CSV 或 Excel 文件创建集合（V1 同步，已弃用，上限 50,000 分块）
   * ============================================================ */
  '/core/dataset/collection/create/template': {
    post: {
      summary: '导入模板文件创建集合（V1，已弃用）',
      description:
        '【已弃用，请改用 /core/dataset/collection/create/templateV2】同步上传并全量事务写入 CSV 或 Excel 模板文件，单次最多支持 50,000 条分块。表头由 q、a、index、metadata 组成，q/a/metadata 各一列，index 可多列且顺序任意，metadata 单元格为 JSON object；Excel 仅支持单工作表且不能包含合并单元格；同时兼容旧版 q、a、indexes 表头。`file` 为上传文件，multipart filename 使用原始 UTF-8 文件名；`data` 为 JSON 序列化的集合参数对象',
      deprecated: true,
      tags: [DevApiTagsMap.datasetCollectionCrteate],
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: CreateTemplateCollectionMultipartSchema,
            encoding: {
              data: { contentType: 'application/json' }
            }
          }
        }
      },
      responses: {
        200: {
          description: '成功返回集合 ID 及数据插入结果',
          content: {
            'application/json': {
              schema: CreateCollectionWithResultResponseSchema
            }
          }
        }
      }
    }
  },

  /* ============================================================
   * 导入模板 CSV 或 Excel 文件创建集合（V2 异步，支持超大文件分页落库）
   * ============================================================ */
  '/core/dataset/collection/create/templateV2': {
    post: {
      summary: '导入模板文件创建集合（V2 异步）',
      description:
        '上传并校验 CSV 或 Excel 模板文件，按用户容量估算放行后立即创建集合并进入后台异步解析与分页落库队列，仅返回 `collectionId`。表头由 q、a、index、metadata 组成，q/a/metadata 各一列，index 可多列且顺序任意，metadata 单元格为 JSON object；Excel 仅支持单工作表且不能包含合并单元格；同时兼容旧版 q、a、indexes 表头。`file` 为上传文件，multipart filename 使用原始 UTF-8 文件名；`data` 为 JSON 序列化的集合参数对象',
      tags: [DevApiTagsMap.datasetCollectionCrteate],
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: CreateTemplateCollectionMultipartSchema,
            encoding: {
              data: { contentType: 'application/json' }
            }
          }
        }
      },
      responses: {
        200: {
          description: '成功创建集合并进入异步解析队列，返回集合 ID',
          content: {
            'application/json': {
              schema: CreateAsyncCollectionResponseSchema
            }
          }
        }
      }
    }
  }
};
