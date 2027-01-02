import { DevApiTagsMap, SystemOpenApiTagMap } from '../../../tag';
import type { OpenAPIPath } from '../../../type';
import {
  CreateModelBodySchema,
  CreateModelResponseSchema,
  CreateModelsFromTemplatesBodySchema,
  CreateModelsFromTemplatesResponseSchema,
  DeleteModelsBodySchema,
  GetModelDetailResponseSchema,
  GetModelConfigQuerySchema,
  GetModelConfigResponseSchema,
  GetModelCatalogQuerySchema,
  GetModelCatalogResponseSchema,
  GetModelTemplatesQuerySchema,
  GetModelTemplatesResponseSchema,
  PreviewImportFromChannelQuerySchema,
  PreviewImportFromChannelResponseSchema,
  ImportFromChannelBodySchema,
  ImportFromChannelResponseSchema,
  GetSystemModelConfigJsonResponseSchema,
  GetSystemModelsResponseSchema,
  ModelReferenceSchema,
  TestDraftModelBodySchema,
  TestModelQuerySchema,
  UpdateDefaultModelsBodySchema,
  UpdateModelBodySchema,
  UpdateModelChannelsBodySchema,
  UpdateModelOrderBodySchema,
  UpdateModelStatusBodySchema,
  UpdateSystemModelsWithJsonBodySchema
} from './api';
import { CollaboratorListSchema } from '../../../../support/permission/collaborator.schema';
import {
  ModelCollaboratorBatchListBodySchema,
  ModelCollaboratorBatchListResponseSchema,
  ModelCollaboratorListQuerySchema,
  ModelCollaboratorUpdateBodySchema
} from '../../../../support/permission/model/controller.schema';
import { GetModelSummariesBodySchema, GetModelSummariesResponseSchema } from './summary';
import {
  GetModelPresetStatusResponseSchema,
  SyncModelPresetsResponseSchema,
  UploadModelPresetsBodySchema,
  UploadModelPresetsResponseSchema
} from './preset';
import { ChannelPath } from './channel';
import {
  GetModelIssuesQuerySchema,
  GetModelIssuesResponseSchema,
  ModelImpactExistsResponseSchema,
  ModelImpactQuerySchema,
  ModelImpactResourcesQuerySchema,
  ModelImpactResourcesResponseSchema,
  ModelImpactSummaryResponseSchema,
  ModelReferenceSourcesResponseSchema,
  ReplaceModelReferencesBodySchema,
  ReplaceModelReferencesResponseSchema,
  ReplacePersonalModelReferencesBodySchema,
  ReplacePersonalModelReferencesResponseSchema
} from './references';

export const AIModelPath: OpenAPIPath = {
  ...ChannelPath,
  '/core/ai/model/references/issues': {
    get: {
      summary: '查询成员可修改的模型问题资源',
      description: '按权限返回模型问题和汇总。可按需补充当前页的发布版本名与知识库数据量。',
      tags: [DevApiTagsMap.model],
      requestParams: { query: GetModelIssuesQuerySchema },
      responses: {
        200: {
          description: '应用或知识库的问题资源分页与模型汇总',
          content: { 'application/json': { schema: GetModelIssuesResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/references/replace/personal': {
    post: {
      summary: '批量替换成员可修改的模型引用',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: ReplacePersonalModelReferencesBodySchema } }
      },
      responses: {
        200: {
          description: '批量替换结果及失败的资源',
          content: { 'application/json': { schema: ReplacePersonalModelReferencesResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/references/sources': {
    get: {
      summary: '获取团队模型引用替换的候选源模型',
      description:
        '仅团队 owner 或 root 可调用，返回当前团队的候选源模型（含停用和软删除模型）与提供商元数据。',
      tags: [DevApiTagsMap.model],
      responses: {
        200: {
          description: '候选源模型列表及提供商信息',
          content: { 'application/json': { schema: ModelReferenceSourcesResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/references/impact/summary': {
    get: {
      summary: '按模型查询引用影响汇总',
      tags: [DevApiTagsMap.model],
      requestParams: { query: ModelImpactQuerySchema },
      responses: {
        200: {
          description: '指定模型中仍被已发布应用或知识库引用的模型的影响数量',
          content: { 'application/json': { schema: ModelImpactSummaryResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/references/impact/resources': {
    get: {
      summary: '分页查询指定模型影响的资源',
      description: '仅团队 owner 或 root 可查询本团队当前发布应用或知识库的模型引用。',
      tags: [DevApiTagsMap.model],
      // 分页参数有两种结构，按 form 对象展开为查询参数。
      parameters: [
        ModelImpactResourcesQuerySchema.meta({
          param: {
            name: 'query',
            in: 'query',
            required: true,
            style: 'form',
            explode: true
          }
        })
      ],
      responses: {
        200: {
          description: '引用指定模型的资源分页',
          content: { 'application/json': { schema: ModelImpactResourcesResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/references/impact/exists': {
    get: {
      summary: '按模型检查是否存在引用影响',
      tags: [DevApiTagsMap.model],
      requestParams: { query: ModelImpactQuerySchema },
      responses: {
        200: {
          description: '当前团队是否存在至少一个引用了指定模型的已发布应用或知识库',
          content: { 'application/json': { schema: ModelImpactExistsResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/references/replace': {
    post: {
      summary: '替换团队内的模型引用',
      description:
        '仅团队 owner 或 root 可调用，按已知模型 ID 替换知识库和应用当前发布版本中的引用。',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: ReplaceModelReferencesBodySchema } }
      },
      responses: {
        200: {
          description: '批量替换是否完成及失败摘要',
          content: { 'application/json': { schema: ReplaceModelReferencesResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/create': {
    post: {
      summary: '创建自定义模型',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: CreateModelBodySchema } }
      },
      responses: {
        200: {
          description: '创建成功',
          content: { 'application/json': { schema: CreateModelResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/detail': {
    get: {
      summary: '获取模型详情',
      tags: [DevApiTagsMap.model],
      requestParams: { query: ModelReferenceSchema },
      responses: {
        200: {
          description: '完整模型参数、全部渠道展示信息及当前关联状态',
          content: { 'application/json': { schema: GetModelDetailResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/templates': {
    get: {
      summary: '实时获取 Plugin 模型模板',
      description: 'channelType=system 仅 root；channelType=team 需要“安装模型”权限（仅商业版）',
      tags: [DevApiTagsMap.model],
      requestParams: { query: GetModelTemplatesQuerySchema },
      responses: {
        200: {
          description: '模型模板列表',
          content: { 'application/json': { schema: GetModelTemplatesResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/preset/status': {
    get: {
      summary: '获取模型预设状态',
      description:
        '仅系统管理员（root）可调用，返回当前模型预设更新时间、模型与提供商数量及插件市场可达状态',
      tags: [DevApiTagsMap.model],
      responses: {
        200: {
          description: '当前模型预设状态',
          content: { 'application/json': { schema: GetModelPresetStatusResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/preset/sync': {
    post: {
      summary: '从插件市场增量同步模型预设',
      description:
        '仅系统管理员（root）可调用，按提供商 ETag 增量拉取变更的官方模型预设包并热更新',
      tags: [DevApiTagsMap.model],
      responses: {
        200: {
          description: '同步结果',
          content: { 'application/json': { schema: SyncModelPresetsResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/preset/upload': {
    post: {
      summary: '离线上传模型预设包',
      description:
        '仅系统管理员（root）可调用，支持上传 .zip 聚合预设包或单个/多个 .pkg 提供商预设包',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'multipart/form-data': { schema: UploadModelPresetsBodySchema } }
      },
      responses: {
        200: {
          description: '导入结果',
          content: { 'application/json': { schema: UploadModelPresetsResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/previewImportFromChannel': {
    get: {
      summary: '预览从渠道导入模型',
      description:
        '读取渠道上游模型目录并与模板匹配。system 仅 root 可用，team 需安装模型权限且仅访问当前成员的渠道',
      tags: [DevApiTagsMap.model],
      requestParams: { query: PreviewImportFromChannelQuerySchema },
      responses: {
        200: {
          description: '按 AIProxy 原始目录顺序返回模型匹配预览',
          content: { 'application/json': { schema: PreviewImportFromChannelResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/importFromChannel': {
    post: {
      summary: '从渠道创建模型',
      description:
        '逐条创建模型并关联到目标渠道。system 仅 root 可用，team 需安装模型权限且仅写入当前成员的模型和渠道',
      tags: [DevApiTagsMap.model],
      requestBody: { content: { 'application/json': { schema: ImportFromChannelBodySchema } } },
      responses: {
        200: {
          description: '与请求操作顺序一致的逐条结果',
          content: { 'application/json': { schema: ImportFromChannelResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/createFromTemplates': {
    post: {
      summary: '从模板批量创建模型',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: CreateModelsFromTemplatesBodySchema } }
      },
      responses: {
        200: {
          description: '实际创建的模型列表',
          content: {
            'application/json': { schema: CreateModelsFromTemplatesResponseSchema }
          }
        }
      }
    }
  },
  '/core/ai/model/delete': {
    delete: {
      summary: '批量删除模型',
      description: '按 modelIds 批量删除模型；支持系统模型和团队模型',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: DeleteModelsBodySchema } }
      },
      responses: { 200: { description: '删除成功' } }
    }
  },
  '/core/ai/model/test': {
    get: {
      summary: '测试模型配置',
      description:
        '校验模型配置权限后发起连通性测试；传入可选 channelId 时先校验渠道归属当前作用域，省略时沿用模型原有连接配置',
      tags: [DevApiTagsMap.model],
      requestParams: { query: TestModelQuerySchema },
      responses: {
        200: { description: '测试成功' }
      }
    },
    post: {
      summary: '测试新增或编辑中的模型草稿',
      description: '使用当前表单草稿和指定渠道发起测试，不持久化模型；先校验渠道归属当前作用域',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: TestDraftModelBodySchema } }
      },
      responses: {
        200: { description: '测试成功' }
      }
    }
  },
  '/core/ai/model/update': {
    put: {
      summary: '更新模型配置',
      description: '按 modelId 更新已有模型的可编辑参数，支持修改模型标识（model）',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: UpdateModelBodySchema } }
      },
      responses: { 200: { description: '更新成功' } }
    }
  },
  '/core/ai/model/updateChannels': {
    post: {
      summary: '调整模型关联的渠道',
      description:
        '按 modelId 追加或解除渠道关联；渠道只在模型所属桶（系统/当前成员）内解析，未命中按不存在处理。解除关联只清理渠道内该模型的映射，不删除渠道。',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: UpdateModelChannelsBodySchema } }
      },
      responses: { 200: { description: '更新成功' } }
    }
  },
  '/core/ai/model/updateStatus': {
    put: {
      summary: '批量更新模型启停状态',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: UpdateModelStatusBodySchema } }
      },
      responses: { 200: { description: '更新成功' } }
    }
  },
  '/core/ai/model/updateOrder': {
    put: {
      summary: '更新模型展示顺序',
      description: '按显式作用域提交完整模型 ID 列表；服务端按列表顺序写入连续排序值',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: UpdateModelOrderBodySchema } }
      },
      responses: { 200: { description: '更新成功' } }
    }
  },
  '/core/ai/model/getConfigJson': {
    get: {
      summary: '导出模型配置',
      tags: [DevApiTagsMap.model],
      responses: {
        200: {
          description: '最新模型配置 JSON',
          content: { 'application/json': { schema: GetSystemModelConfigJsonResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/updateWithJson': {
    put: {
      summary: '导入模型配置',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: UpdateSystemModelsWithJsonBodySchema } }
      },
      responses: { 200: { description: '导入成功' } }
    }
  },
  '/core/ai/model/updateDefault': {
    put: {
      summary: '更新默认模型',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: UpdateDefaultModelsBodySchema } }
      },
      responses: { 200: { description: '更新成功' } }
    }
  },
  '/core/ai/model/summary': {
    post: {
      summary: '批量获取模型展示详情',
      description: '返回模型名称、图标、类型及当前身份或应用基线内的可用状态，不返回执行配置',
      tags: [DevApiTagsMap.model, SystemOpenApiTagMap.model],
      'x-fastgpt-sdk': {
        resource: 'models',
        method: 'summary'
      },
      requestBody: { content: { 'application/json': { schema: GetModelSummariesBodySchema } } },
      responses: {
        200: {
          description: '正常、停用、已下架或无权限的展示详情',
          content: { 'application/json': { schema: GetModelSummariesResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/list': {
    get: {
      summary: '获取公开系统模型',
      description: '返回价格页展示所需的最小化 active 系统模型与价格信息，无需鉴权',
      tags: [DevApiTagsMap.model, SystemOpenApiTagMap.model],
      'x-fastgpt-sdk': {
        resource: 'models',
        method: 'list'
      },
      responses: {
        200: {
          description: '成功返回公开系统模型列表',
          content: { 'application/json': { schema: GetSystemModelsResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/config': {
    get: {
      summary: '获取模型管理配置',
      description: '按显式作用域返回系统或当前成员的模型、渠道和 Provider 配置',
      tags: [DevApiTagsMap.model],
      requestParams: { query: GetModelConfigQuerySchema },
      responses: {
        200: {
          description: '模型管理配置',
          content: { 'application/json': { schema: GetModelConfigResponseSchema } }
        }
      }
    }
  },
  '/core/ai/model/catalog': {
    get: {
      summary: '获取当前成员可用模型清单',
      description:
        '通过登录态或外链身份一次返回对应成员完整可用模型、Provider 和有效默认模型 ID；支持内容版本协商。orderBy=custom 时按自己的团队模型、共享给我的团队模型、系统模型依次展示，各组按自定义 rank 排列；省略时保留运行时顺序，默认模型不受展示排序影响。成员展示页可通过 includeSourceMember=true 补充创建人资料，此时始终返回完整目录；外链忽略该参数',
      tags: [DevApiTagsMap.model, SystemOpenApiTagMap.model],
      'x-fastgpt-sdk': {
        resource: 'models',
        method: 'catalog'
      },
      requestParams: { query: GetModelCatalogQuerySchema },
      responses: {
        200: {
          description: '版本变化或成员显式请求创建人资料时返回完整目录，否则未变化时仅返回版本',
          content: { 'application/json': { schema: GetModelCatalogResponseSchema } }
        }
      }
    }
  },
  '/proApi/system/model/collaborator/list': {
    get: {
      summary: '获取模型协作者',
      description:
        '按稳定模型 ID 获取协作者。系统模型可用范围对登录成员公开；团队私有模型仅所有者或具备模型管理权限的协作者可读。',
      tags: [DevApiTagsMap.model],
      requestParams: { query: ModelCollaboratorListQuerySchema },
      responses: {
        200: {
          description: '成功返回模型协作者',
          content: { 'application/json': { schema: CollaboratorListSchema } }
        }
      }
    }
  },
  '/proApi/system/model/collaborator/batchList': {
    post: {
      summary: '批量获取模型协作者',
      description:
        '批量获取多个稳定模型 ID 对应的协作者，读取策略与单条接口一致；不可见私有模型返回空项。',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: ModelCollaboratorBatchListBodySchema } }
      },
      responses: {
        200: {
          description: '成功返回模型协作者映射表',
          content: { 'application/json': { schema: ModelCollaboratorBatchListResponseSchema } }
        }
      }
    }
  },
  '/proApi/system/model/collaborator/update': {
    post: {
      summary: '更新模型协作者',
      description: '按稳定模型 ID 批量更新协作者',
      tags: [DevApiTagsMap.model],
      requestBody: {
        content: { 'application/json': { schema: ModelCollaboratorUpdateBodySchema } }
      },
      responses: { 200: { description: '更新成功' } }
    }
  }
};
