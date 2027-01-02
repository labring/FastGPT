import { Schema } from 'mongoose';
import z from 'zod';
import { getMongoModel } from '..';
import { defineIndex } from '../indexes';
import {
  MARKETPLACE_PLUGIN_TYPES,
  MarketplacePluginTypeStrictSchema
} from '@fastgpt/global/core/plugin/marketplace/type';
import {
  MarketplaceOfficialSource,
  MarketplacePkgSourceSchema
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { I18nStringSchema } from '@fastgpt/global/common/i18n/type';
import { PluginEnginesSchema } from '@fastgpt/global/sdk/fastgpt-plugin';
import { MarketplaceRevisionCleanupZodSchema } from './revisionCleanup';

export const MarketplacePendingCleanupRevisionZodSchema = MarketplaceRevisionCleanupZodSchema.pick({
  pluginId: true,
  version: true,
  etag: true,
  source: true,
  filename: true,
  publishId: true,
  deleteAfter: true
});

export type MarketplacePendingCleanupRevisionType = z.infer<
  typeof MarketplacePendingCleanupRevisionZodSchema
>;

export const MarketplaceToolIndexZodSchema = z.object({
  type: MarketplacePluginTypeStrictSchema,
  pluginId: z.string(),
  version: z.string(),
  etag: z.string(),
  source: MarketplacePkgSourceSchema.optional(),
  filename: z.string().optional(),
  publishId: z.string().optional(),
  engines: PluginEnginesSchema.optional(),
  createTime: z.coerce.date(),
  updateTime: z.coerce.date()
});

export type MarketplaceToolIndexSchemaType = z.infer<typeof MarketplaceToolIndexZodSchema>;

export const MarketplaceToolManifestZodSchema = MarketplaceToolIndexZodSchema.extend({
  tool: z.record(z.string(), z.unknown()),
  downloadObjectKey: z.string(),
  downloadUrl: z.string(),
  readmeUrl: z.string().optional(),
  // 使用部分对象而非带 catch 的 record key，避免未知语言键被重映射并覆写 en 链接。
  readmeUrls: I18nStringSchema.partial().optional(),
  source: MarketplacePkgSourceSchema.optional().default(MarketplaceOfficialSource),
  filename: z.string(),
  size: z.number()
});

export type MarketplaceToolManifestSchemaType = z.infer<typeof MarketplaceToolManifestZodSchema>;

const pendingCleanupRevisionSchema = new Schema(
  {
    pluginId: { type: String, required: true },
    version: { type: String, required: true },
    etag: { type: String, required: true },
    source: { type: String },
    filename: { type: String },
    publishId: { type: String },
    deleteAfter: { type: Date, required: true }
  },
  {
    _id: false
  }
);

const marketplaceToolSchema = new Schema(
  {
    type: { type: String, required: true, enum: [...MARKETPLACE_PLUGIN_TYPES] },
    pluginId: { type: String, required: true },
    version: { type: String, required: true },
    etag: { type: String, required: true },
    source: { type: String, required: true, default: MarketplaceOfficialSource },
    filename: { type: String },
    publishId: { type: String },
    engines: {
      type: {
        pluginServer: { type: String }
      },
      _id: false,
      default: undefined
    },
    // 覆盖提交时与活跃字段切换在同一单文档原子写内暂存被替换旧 revision，
    // 防止写后丢应答导致旧版本遗漏持久化回收记录；提升入队列后立即清空该字段。
    pendingCleanupRevisions: { type: [pendingCleanupRevisionSchema], default: undefined },
    createTime: { type: Date, required: true, default: Date.now },
    updateTime: { type: Date, required: true, default: Date.now }
  },
  {
    minimize: false
  }
);

defineIndex(marketplaceToolSchema, {
  key: { pluginId: 1, version: 1 },
  options: { unique: true }
});
defineIndex(marketplaceToolSchema, { key: { pluginId: 1, updateTime: -1 } });
defineIndex(marketplaceToolSchema, {
  key: { type: 1, pluginId: 1, updateTime: -1 }
});
defineIndex(marketplaceToolSchema, {
  key: { source: 1, pluginId: 1, updateTime: -1 }
});
defineIndex(marketplaceToolSchema, {
  key: { 'pendingCleanupRevisions.deleteAfter': 1 },
  options: { sparse: true, name: 'fg_mp_tool_pending_cleanup' }
});

export const MongoMarketplaceTool = getMongoModel('marketplace_tools', marketplaceToolSchema);
