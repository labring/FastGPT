import { z } from 'zod';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { EXTERNAL_DATASET_LIST_PAGE_SIZE } from '../../../../core/dataset/constants';
import {
  ExternalDatasetConfigSchema,
  ExternalDatasetSupportedEventReadSchema
} from '../../../../core/dataset/type';
import { PluginPermissionReadSchema, PluginTextSchema } from '../../../../core/plugin/type';

/* ============================================================================
 * API: 第三方只读知识库插件列表 / 连接校验 / 远端库列表
 * Routes:
 *   GET  /api/core/dataset/external/pluginList
 *   POST /api/core/dataset/external/validate
 *   POST /api/core/dataset/external/listRemoteDatasets
 * ============================================================================ */
// 插件列表必须具备检索能力，新增事件只能降级为 unknown，不能替代 search。
const ExternalDatasetPluginEventsReadSchema = z
  .array(ExternalDatasetSupportedEventReadSchema)
  .min(1)
  .default(['search'])
  .refine((events) => events.includes('search'));

// 这里只声明 App 对外提供的读契约。插件执行及发布校验由服务端 SDK 负责。
const ExternalDatasetPluginReadSchema = z.object({
  pluginId: ExternalDatasetConfigSchema.shape.pluginId,
  version: z.string().meta({ example: '1.0.0', description: '当前启用的插件版本' }),
  etag: z.string().meta({ example: 'sha256:abc123', description: '插件包内容标识' }),
  type: z
    .literal('externalDataset')
    .meta({ example: 'externalDataset', description: '第三方知识库插件类型' }),
  author: z.string().optional().meta({ example: 'FastGPT', description: '插件作者' }),
  repoUrl: z.string().optional().meta({
    example: 'https://github.com/labring/fastgpt-official-plugins',
    description: '插件源码仓库地址'
  }),
  name: PluginTextSchema.meta({
    example: { en: 'Dify Knowledge Base', 'zh-CN': 'Dify 知识库' },
    description: '插件显示名称，支持多语言'
  }),
  icon: z.string().meta({ example: 'https://example.com/dify.svg', description: '插件图标地址' }),
  tutorialUrl: z
    .url()
    .optional()
    .meta({ example: 'https://example.com/tutorial', description: '插件教程地址' }),
  readmeUrl: z
    .url()
    .optional()
    .meta({ example: 'https://example.com/README.md', description: '默认插件说明文档地址' }),
  // 仅校验当前插件契约支持的语言，忽略新增语言，避免覆盖已有链接。
  readmeUrls: z
    .object({
      en: z
        .url()
        .optional()
        .meta({ example: 'https://example.com/README.md', description: '英文说明文档' }),
      'zh-CN': z
        .url()
        .optional()
        .meta({ example: 'https://example.com/README.zh-CN.md', description: '简体中文说明文档' }),
      'zh-Hant': z
        .url()
        .optional()
        .meta({ example: 'https://example.com/README.zh-Hant.md', description: '繁体中文说明文档' })
    })
    .optional()
    .meta({
      example: { en: 'https://example.com/README.md' },
      description: '多语言插件说明文档地址'
    }),
  description: PluginTextSchema.meta({
    example: '检索 Dify 知识库',
    description: '插件简介，支持多语言'
  }),
  toolDescription: z
    .unknown()
    .optional()
    .meta({ example: '检索远端知识库', description: '旧版插件调用说明' }),
  tags: z
    .array(z.string())
    .optional()
    .meta({ example: ['search'], description: '插件标签 ID 列表' }),
  versionDescription: PluginTextSchema.optional().meta({
    example: '首次发布',
    description: '版本更新说明'
  }),
  permission: z
    .array(PluginPermissionReadSchema)
    .optional()
    .meta({ example: ['dataset:read'], description: '插件声明的权限，未识别的权限显示为 unknown' }),
  secretSchema: z
    .unknown()
    .optional()
    .meta({
      example: { type: 'object', properties: { apiKey: { type: 'string' } } },
      description: '连接配置字段定义，不含实际凭证'
    }),
  inputSchema: z
    .unknown()
    .optional()
    .meta({
      example: { type: 'object', properties: { query: { type: 'string' } } },
      description: '插件检索参数定义'
    }),
  supportedEvents: ExternalDatasetPluginEventsReadSchema.meta({
    example: ['search', 'validate', 'listDatasets', 'getDocument', 'getChunks'],
    description: '插件支持的事件，至少包含 search，未识别的事件显示为 unknown'
  }),
  meta: z
    .object({
      provider: z.string().min(1).optional().meta({ example: 'dify', description: '远端平台标识' }),
      docUrl: z
        .string()
        .optional()
        .meta({ example: 'https://docs.dify.ai', description: '远端平台文档地址' })
    })
    .optional()
    .meta({
      example: { provider: 'dify', docUrl: 'https://docs.dify.ai' },
      description: '远端平台信息'
    }),
  source: z.string().meta({ example: 'system', description: '插件来源' }),
  isLatestVersion: z.boolean().meta({ example: true, description: '当前插件是否已是最新版本' })
});
export type ExternalDatasetPluginReadType = z.infer<typeof ExternalDatasetPluginReadSchema>;
export const GetExternalDatasetPluginListResponseSchema = z
  .array(ExternalDatasetPluginReadSchema)
  .meta({ description: '当前已激活的第三方只读知识库插件详情列表' });
export type GetExternalDatasetPluginListResponse = z.infer<
  typeof GetExternalDatasetPluginListResponseSchema
>;

const ExternalDatasetConnectionSchema = ExternalDatasetConfigSchema.pick({
  pluginId: true,
  source: true,
  secrets: true
})
  .extend({
    datasetId: ObjectIdSchema.optional().meta({
      example: '68ad85a7463006c963799a05',
      description: '编辑已有第三方知识库时传入，用于合并已保存密文。与 parentId 互斥'
    }),
    parentId: ObjectIdSchema.optional().meta({
      example: '68ad85a7463006c963799a06',
      description: '在文件夹内新建时传入父文件夹 ID。根目录新建时省略，与 datasetId 互斥'
    })
  })
  .refine(({ datasetId, parentId }) => !(datasetId && parentId), {
    path: ['parentId'],
    message: 'parentId and datasetId are mutually exclusive'
  });
export const ValidateExternalDatasetBodySchema = ExternalDatasetConnectionSchema.safeExtend({
  remoteDatasetId: ExternalDatasetConfigSchema.shape.remoteDatasetId
});
export type ValidateExternalDatasetBody = z.infer<typeof ValidateExternalDatasetBodySchema>;
export const ValidateExternalDatasetResponseSchema = z
  .object({
    ok: z
      .boolean()
      .meta({ example: true, description: '连接校验是否通过，插件未声明 validate 时返回 true' }),
    message: z
      .string()
      .optional()
      .meta({ example: '连接成功', description: '插件返回的校验结果说明' })
  })
  .meta({ description: '外部知识库连接与凭证校验结果' });
export type ValidateExternalDatasetResponse = z.infer<typeof ValidateExternalDatasetResponseSchema>;

export const ListRemoteExternalDatasetsBodySchema = ExternalDatasetConnectionSchema.safeExtend({
  input: z
    .object({
      keyword: z.string().optional().meta({ example: '产品', description: '远端知识库检索关键词' }),
      page: z
        .number()
        .int()
        .positive()
        .optional()
        .meta({ example: 1, description: '远端列表页码，从 1 开始' }),
      pageSize: z
        .number()
        .int()
        .positive()
        .max(EXTERNAL_DATASET_LIST_PAGE_SIZE)
        .optional()
        .meta({
          example: 20,
          description: `每页知识库数量，范围为 1～${EXTERNAL_DATASET_LIST_PAGE_SIZE}`
        })
    })
    .optional()
    .meta({
      example: { keyword: '产品', page: 1, pageSize: 20 },
      description: '分页与关键词过滤参数'
    })
});
export type ListRemoteExternalDatasetsBody = z.infer<typeof ListRemoteExternalDatasetsBodySchema>;
export const ListRemoteExternalDatasetsResponseSchema = z
  .object({
    datasets: z
      .array(
        z.object({
          id: z.string().min(1).meta({
            example: 'kb-001',
            description: '选库后作为 remoteDatasetId 提交的远端知识库 ID'
          }),
          name: z.string().meta({ example: '产品手册', description: '远端知识库名称' }),
          description: z
            .string()
            .optional()
            .meta({ example: '产品使用说明', description: '远端知识库简介' })
        })
      )
      .meta({
        example: [{ id: 'kb-001', name: '产品手册' }],
        description: '当前页可选的远端知识库'
      }),
    hasMore: z.boolean().optional().meta({ example: false, description: '远端平台是否还有下一页' })
  })
  .meta({ description: '远端第三方知识库列表结果' });
export type ListRemoteExternalDatasetsResponse = z.infer<
  typeof ListRemoteExternalDatasetsResponseSchema
>;
export type ExternalDatasetRemoteItemType = ListRemoteExternalDatasetsResponse['datasets'][number];
