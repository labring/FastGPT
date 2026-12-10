import { Schema } from 'mongoose';
import z from 'zod';
import { MarketplacePluginTypeStrictSchema } from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { getMongoModel } from '..';
import { defineIndex } from '@fastgpt/service/common/mongo/schemaIndexes';

export const pluginTypeEnum = MarketplacePluginTypeStrictSchema;

export const PluginZodSchema = z.object({
  type: pluginTypeEnum,
  toolId: z.string(),
  downloadCount: z.number(),
  time: z.coerce.date()
});

export type MongoPluginSchemaType = z.infer<typeof PluginZodSchema>;

const downloadCountSchema = new Schema({
  toolId: { type: String, required: true },
  type: { type: String, required: true, enum: Object.values(pluginTypeEnum.enum) },
  downloadCount: { type: Number, required: true, default: 0 },
  time: { type: Date, required: true }
});

// 复合索引：type + toolId + time
defineIndex(downloadCountSchema, {
  key: { type: 1, toolId: 1, time: 1 },
  options: { unique: true }
});

// 时间范围索引：支撑管理台全站近 N 天按日下载趋势聚合
defineIndex(downloadCountSchema, {
  key: { time: 1 },
  options: { name: 'fg_plugin_download_counts_time' }
});

export const MongoDownloadCount = getMongoModel('plugin_download_counts', downloadCountSchema);
