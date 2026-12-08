import { Schema } from 'mongoose';
import z from 'zod';
import { getMongoModel } from '..';
import { defineIndex } from '@fastgpt/service/common/mongo/schemaIndexes';
import { MarketplacePkgSourceSchema } from '@fastgpt/global/openapi/core/plugin/marketplace/api';

const optionalString = z
  .string()
  .nullish()
  .transform((value) => (value ? value : undefined));

export const MarketplaceRevisionCleanupZodSchema = z.object({
  _id: z.string(),
  pluginId: z.string(),
  version: z.string(),
  etag: z.string(),
  source: MarketplacePkgSourceSchema.nullish().transform((value) => value ?? undefined),
  filename: optionalString,
  publishId: optionalString,
  deleteAfter: z.coerce.date(),
  claimedUntil: z.coerce
    .date()
    .nullish()
    .transform((value) => value ?? undefined),
  claimToken: optionalString,
  createTime: z.coerce.date()
});

export type MarketplaceRevisionCleanupSchemaType = z.infer<
  typeof MarketplaceRevisionCleanupZodSchema
>;

/**
 * 生成被覆盖旧版本回收任务的稳定唯一键，直接作为集合 `_id` 依托 MongoDB 内建 `_id_` 唯一索引去重。
 */
export const getMarketplaceRevisionCleanupKey = ({
  pluginId,
  version,
  etag,
  source,
  filename,
  publishId
}: {
  pluginId: string;
  version: string;
  etag: string;
  source?: string;
  filename?: string;
  publishId?: string;
}) => JSON.stringify([pluginId, version, etag, source ?? '', filename ?? '', publishId ?? '']);

const marketplaceRevisionCleanupSchema = new Schema(
  {
    _id: { type: String, required: true },
    pluginId: { type: String, required: true },
    version: { type: String, required: true },
    etag: { type: String, required: true },
    source: { type: String },
    filename: { type: String },
    publishId: { type: String },
    deleteAfter: { type: Date, required: true },
    claimedUntil: { type: Date },
    claimToken: { type: String },
    createTime: { type: Date, required: true, default: Date.now }
  },
  {
    versionKey: false
  }
);

defineIndex(marketplaceRevisionCleanupSchema, {
  key: { deleteAfter: 1, claimedUntil: 1 },
  options: { name: 'fg_mp_rev_cleanup_due' }
});

defineIndex(marketplaceRevisionCleanupSchema, {
  key: { pluginId: 1, version: 1, deleteAfter: 1 },
  options: { name: 'fg_mp_rev_cleanup_ver_due' }
});

export const MongoMarketplaceRevisionCleanup = getMongoModel(
  'marketplace_revision_cleanups',
  marketplaceRevisionCleanupSchema
);
