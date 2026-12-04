import { Schema } from 'mongoose';
import z from 'zod';
import { getMongoModel } from '..';
import { defineIndex } from '@fastgpt/service/common/mongo/schemaIndexes';
import {
  MarketplaceOfficialSource,
  MarketplacePkgSourceSchema
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { I18nStringSchema } from '@fastgpt/global/common/i18n/type';

export const MarketplaceToolIndexZodSchema = z.object({
  type: z.enum(['tool', 'moderation']),
  pluginId: z.string(),
  version: z.string(),
  etag: z.string(),
  source: MarketplacePkgSourceSchema.optional(),
  filename: z.string().optional(),
  publishId: z.string().optional(),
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

const marketplaceToolSchema = new Schema(
  {
    type: { type: String, required: true, enum: ['tool', 'moderation'] },
    pluginId: { type: String, required: true },
    version: { type: String, required: true },
    etag: { type: String, required: true },
    source: { type: String, required: true, default: MarketplaceOfficialSource },
    filename: { type: String },
    publishId: { type: String },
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

export const MongoMarketplaceTool = getMongoModel('marketplace_tools', marketplaceToolSchema);
