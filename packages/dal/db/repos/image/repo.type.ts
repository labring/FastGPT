import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PersistedBinarySchema, PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/**
 * Image 元数据读路径归一化 Schema：
 * 保留历史 Mixed 对象中可能存在的透传字段（包括历史非字符串或空值 `relatedId`），
 * 同时将可选 `mime` 的显式 `null` 归一为 `undefined`。
 */
export const ImageMetadataReadSchema = z.looseObject({
  mime: optionalNullToUndefined(z.string())
});
export type ImageMetadataDTO = z.infer<typeof ImageMetadataReadSchema>;

/** Image 元数据写路径校验 Schema（保留历史透传字段以无损复制旧图片元数据）。 */
export const ImageMetadataWriteSchema = z.looseObject({
  mime: z.string().optional()
});
export type ImageMetadataWriteInput = z.input<typeof ImageMetadataWriteSchema>;

/**
 * Image 读路径归一化基准 Schema（兼容早期历史图片文档缺失或为 `null` 的 `teamId`、可选时间与元数据字段，统一归一为 `undefined`）。
 * 写路径 `CreateImageWriteSchema.teamId` 仍保持必填，租户隔离查询继续在数据库侧按 `teamId` 过滤。
 */
export const ImageDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: optionalNullToUndefined(EntityIdSchema),
  binary: PersistedBinarySchema,
  createTime: optionalNullToUndefined(PersistedDateSchema),
  expiredTime: optionalNullToUndefined(PersistedDateSchema),
  metadata: optionalNullToUndefined(ImageMetadataReadSchema)
});
export type ImageDomainDTO = z.infer<typeof ImageDomainReadSchema>;

export const CreateImageWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  binary: PersistedBinarySchema,
  createTime: PersistedDateSchema.optional(),
  expiredTime: PersistedDateSchema.optional(),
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
