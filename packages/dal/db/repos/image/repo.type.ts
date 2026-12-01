import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import type { DbSession } from '../../types';

/**
 * 持久化图片时间戳校验 Schema：仅接受有效 BSON/JS `Date` 实例，
 * 拒绝字符串日期、`null`、`''` 与 `NaN`，确保读路径与 TTL/索引语义口径一致。
 */
export const ValidImageDateSchema = z
  .date()
  .refine((date) => !Number.isNaN(date.getTime()), { message: 'Invalid date' });

/**
 * 数据库无关的二进制图片载荷校验与归一化 Schema。
 * 接受 `Buffer` 或 `Uint8Array`，输出按精确 `byteOffset`/`byteLength` 视图构造的标准 Node.js `Buffer`，
 * 避免底层驱动子类原型泄露或共享 ArrayBuffer Slab 越界读取。
 */
export const ImageBinarySchema = z
  .custom<Uint8Array>((val) => Buffer.isBuffer(val) || val instanceof Uint8Array, {
    message: 'Expected Buffer or Uint8Array binary payload'
  })
  .transform((val): Buffer => {
    if (Buffer.isBuffer(val) && Object.getPrototypeOf(val) === Buffer.prototype) {
      return val;
    }
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength);
  });

/**
 * Image 元数据读路径归一化 Schema：
 * 保留历史 Mixed 对象中可能存在的透传字段，同时将可选 `mime`/`relatedId` 的显式 `null` 归一为 `undefined`。
 */
export const ImageMetadataReadSchema = z.looseObject({
  mime: optionalNullToUndefined(z.string()),
  relatedId: optionalNullToUndefined(z.string())
});
export type ImageMetadataDTO = z.infer<typeof ImageMetadataReadSchema>;

/** Image 元数据写路径校验 Schema。 */
export const ImageMetadataWriteSchema = z.looseObject({
  mime: z.string().optional(),
  relatedId: z.string().optional()
});
export type ImageMetadataWriteInput = z.input<typeof ImageMetadataWriteSchema>;

/**
 * Image 读路径归一化基准 Schema（兼容历史缺失或 `null` 的可选时间与元数据字段，统一归一为 `undefined`）。
 */
export const ImageDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  binary: ImageBinarySchema,
  createTime: optionalNullToUndefined(ValidImageDateSchema),
  expiredTime: optionalNullToUndefined(ValidImageDateSchema),
  metadata: optionalNullToUndefined(ImageMetadataReadSchema)
});
export type ImageDomainDTO = z.infer<typeof ImageDomainReadSchema>;

export const CreateImageWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  binary: ImageBinarySchema,
  createTime: ValidImageDateSchema.optional(),
  expiredTime: ValidImageDateSchema.optional(),
  metadata: ImageMetadataWriteSchema.optional()
});
export type CreateImageWriteInput = z.input<typeof CreateImageWriteSchema>;

export type ImageRepository = {
  /** 按 `_id`（及可选 `teamId` 租户隔离条件）查询图片记录；非法 ID 返回 `null`。 */
  findById: (params: {
    id: string;
    teamId?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<ImageDomainDTO | null>;
  /** 创建图片记录。 */
  create: (params: { data: CreateImageWriteInput; tx?: DbSession }) => Promise<ImageDomainDTO>;
  /** 按 `_id` 删除单条图片记录，返回实际删除条数；非法 ID 返回 `0`。 */
  deleteById: (params: { id: string; tx?: DbSession }) => Promise<number>;
  /** 按 `teamId` 与 `metadata.relatedId` 列表批量删除关联图片，返回实际删除条数。 */
  deleteByRelatedIds: (params: {
    teamId: string;
    relatedIds: readonly string[];
    tx?: DbSession;
  }) => Promise<number>;
  /** 删除指定团队下的全部图片记录，返回实际删除条数。 */
  deleteByTeam: (params: { teamId: string; tx?: DbSession }) => Promise<number>;
};
