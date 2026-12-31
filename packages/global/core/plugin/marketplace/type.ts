import type z from 'zod';
import { fallbackEnum, strictEnum } from '../../../common/zod/enum';

/** 插件市场支持的插件类型全集（单一可信源，供查询、模型、DTO 与下载统计共用）。 */
export const MARKETPLACE_PLUGIN_TYPES = ['tool', 'moderation', 'externalDataset', 'model'] as const;

export const MarketplacePluginTypeStrictSchema = strictEnum(MARKETPLACE_PLUGIN_TYPES, {
  reason: '精确插件定位与删除操作入参强校验，拒绝无效 type 防止误查、误统计或误删错误插件类型'
});
export type MarketplacePluginType = z.infer<typeof MarketplacePluginTypeStrictSchema>;

/** 读路径插件类型 Schema：未知新类型回退为中性的 'unknown'，禁止伪装成可操作的 'tool'。 */
export const MarketplacePluginTypeReadSchema = fallbackEnum(MARKETPLACE_PLUGIN_TYPES);
export type MarketplacePluginTypeRead = z.infer<typeof MarketplacePluginTypeReadSchema>;
