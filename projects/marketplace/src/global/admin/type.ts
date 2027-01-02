import z from 'zod';
import { PluginTextSchema } from '@fastgpt/global/core/plugin/type';
import {
  MarketplacePluginTypeReadSchema,
  MarketplacePluginTypeStrictSchema
} from '@fastgpt/global/core/plugin/marketplace/type';
import { PluginEnginesSchema } from '@fastgpt/global/sdk/fastgpt-plugin';

export const AdminDownloadDailyPointSchema = z.object({
  date: z.string(),
  count: z.number()
});
export type AdminDownloadDailyPoint = z.infer<typeof AdminDownloadDailyPointSchema>;

export const AdminPluginVersionSummarySchema = z.object({
  version: z.string(),
  etag: z.string(),
  source: z.string(),
  filename: z.string().optional(),
  engines: PluginEnginesSchema.optional(),
  createTime: z.string(),
  updateTime: z.string()
});
export type AdminPluginVersionSummary = z.infer<typeof AdminPluginVersionSummarySchema>;

export const AdminPluginListItemSchema = z.object({
  pluginId: z.string(),
  type: MarketplacePluginTypeReadSchema,
  source: z.string(),
  sources: z.array(z.string()),
  latestVersion: z.string(),
  etag: z.string(),
  versionCount: z.number(),
  versions: z.array(AdminPluginVersionSummarySchema),
  name: PluginTextSchema,
  description: PluginTextSchema,
  icon: z.string(),
  author: z.string().optional(),
  tags: z.array(z.string()),
  isToolset: z.boolean(),
  childCount: z.number(),
  hasSecret: z.boolean(),
  permission: z.array(z.string()),
  size: z.number(),
  downloadCount: z.number(),
  downloads7d: z.number(),
  downloads30d: z.number(),
  downloadUrl: z.string(),
  createTime: z.string(),
  updateTime: z.string(),
  manifestLoadError: z.string().optional()
});
export type AdminPluginListItem = z.infer<typeof AdminPluginListItemSchema>;

export const AdminPluginsSummarySchema = z.object({
  totalPlugins: z.number(),
  toolCount: z.number(),
  moderationCount: z.number(),
  totalVersions: z.number(),
  officialVersionCount: z.number(),
  communityVersionCount: z.number(),
  otherVersionCount: z.number(),
  totalDownloads: z.number(),
  downloads7d: z.number(),
  downloads30d: z.number(),
  dailyDownloads: z.array(AdminDownloadDailyPointSchema)
});
export type AdminPluginsSummary = z.infer<typeof AdminPluginsSummarySchema>;

export const AdminPluginsListResponseSchema = z.object({
  summary: AdminPluginsSummarySchema,
  list: z.array(AdminPluginListItemSchema),
  generatedAt: z.string()
});
export type AdminPluginsListResponse = z.infer<typeof AdminPluginsListResponseSchema>;

export const AdminPluginDetailQuerySchema = z.object({
  pluginId: z.string().trim().min(1),
  type: MarketplacePluginTypeStrictSchema.optional().default('tool'),
  version: z.string().trim().min(1).optional()
});
export type AdminPluginDetailQuery = z.infer<typeof AdminPluginDetailQuerySchema>;

export const AdminPluginManifestDetailSchema = z.object({
  type: MarketplacePluginTypeReadSchema,
  pluginId: z.string(),
  version: z.string(),
  etag: z.string(),
  source: z.string(),
  filename: z.string(),
  size: z.number(),
  downloadObjectKey: z.string(),
  downloadUrl: z.string(),
  engines: PluginEnginesSchema.optional(),
  readmeUrl: z.string().optional(),
  readmeUrls: z.record(z.string(), z.string()).optional(),
  createTime: z.string(),
  updateTime: z.string(),
  tool: z.record(z.string(), z.unknown())
});
export type AdminPluginManifestDetail = z.infer<typeof AdminPluginManifestDetailSchema>;

export const AdminPluginDownloadsDetailSchema = z.object({
  total: z.number(),
  last7d: z.number(),
  last30d: z.number(),
  daily: z.array(AdminDownloadDailyPointSchema)
});
export type AdminPluginDownloadsDetail = z.infer<typeof AdminPluginDownloadsDetailSchema>;

export const AdminPluginDetailResponseSchema = z.object({
  pluginId: z.string(),
  type: MarketplacePluginTypeReadSchema,
  latestVersion: z.string(),
  selectedVersion: z.string(),
  versions: z.array(AdminPluginVersionSummarySchema),
  manifest: AdminPluginManifestDetailSchema.nullable(),
  manifestLoadError: z.string().optional(),
  downloads: AdminPluginDownloadsDetailSchema
});
export type AdminPluginDetailResponse = z.infer<typeof AdminPluginDetailResponseSchema>;

export const AdminRefreshResponseSchema = z.object({
  message: z.string()
});
export type AdminRefreshResponse = z.infer<typeof AdminRefreshResponseSchema>;
