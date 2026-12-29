import { z } from 'zod';
import { ObjectIdSchema } from '../../../../common/type/mongo';
import { EXTERNAL_DATASET_LIST_PAGE_SIZE } from '../../../../core/dataset/constants';
import {
  ExternalDatasetConfigSchema,
  ExternalDatasetSupportedEventReadSchema
} from '../../../../core/dataset/type';
import {
  PluginPermissionReadSchema,
  PluginTextSchema,
  I18nStringSchema
} from '../../../../core/plugin/type';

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
  pluginId: z.string(),
  version: z.string(),
  etag: z.string(),
  type: z.literal('externalDataset'),
  author: z.string().optional(),
  repoUrl: z.string().optional(),
  name: PluginTextSchema,
  icon: z.string(),
  tutorialUrl: z.url().optional(),
  readmeUrl: z.url().optional(),
  readmeUrls: z.partialRecord(I18nStringSchema.keyof(), z.url()).optional(),
  description: PluginTextSchema,
  toolDescription: z.unknown().optional(),
  tags: z.array(z.string()).optional(),
  versionDescription: PluginTextSchema.optional(),
  permission: z.array(PluginPermissionReadSchema).optional(),
  secretSchema: z.unknown().optional(),
  inputSchema: z.unknown().optional(),
  supportedEvents: ExternalDatasetPluginEventsReadSchema,
  meta: z
    .object({ provider: z.string().min(1).optional(), docUrl: z.string().optional() })
    .optional(),
  source: z.string(),
  isLatestVersion: z.boolean()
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
}).extend({
  datasetId: ObjectIdSchema.optional().meta({
    example: '68ad85a7463006c963799a05',
    description: '编辑已有第三方知识库时传入，用于自动合并已保存密文'
  })
});
export const ValidateExternalDatasetBodySchema = ExternalDatasetConnectionSchema.extend({
  remoteDatasetId: ExternalDatasetConfigSchema.shape.remoteDatasetId
});
export type ValidateExternalDatasetBody = z.infer<typeof ValidateExternalDatasetBodySchema>;
export const ValidateExternalDatasetResponseSchema = z
  .object({
    ok: z.boolean(),
    message: z.string().optional()
  })
  .meta({ description: '外部知识库连接与凭证校验结果' });
export type ValidateExternalDatasetResponse = z.infer<typeof ValidateExternalDatasetResponseSchema>;

export const ListRemoteExternalDatasetsBodySchema = ExternalDatasetConnectionSchema.extend({
  input: z
    .object({
      keyword: z.string().optional(),
      page: z.number().int().positive().optional(),
      pageSize: z.number().int().positive().max(EXTERNAL_DATASET_LIST_PAGE_SIZE).optional()
    })
    .optional()
    .meta({ description: '分页与关键词过滤参数' })
});
export type ListRemoteExternalDatasetsBody = z.infer<typeof ListRemoteExternalDatasetsBodySchema>;
export const ListRemoteExternalDatasetsResponseSchema = z
  .object({
    datasets: z.array(
      z.object({ id: z.string().min(1), name: z.string(), description: z.string().optional() })
    ),
    hasMore: z.boolean().optional()
  })
  .meta({ description: '远端第三方知识库列表结果' });
export type ListRemoteExternalDatasetsResponse = z.infer<
  typeof ListRemoteExternalDatasetsResponseSchema
>;
export type ExternalDatasetRemoteItemType = ListRemoteExternalDatasetsResponse['datasets'][number];
