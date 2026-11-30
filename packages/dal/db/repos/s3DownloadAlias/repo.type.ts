import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import type { DbSession } from '../../types';

/** S3 下载别名 MongoDB TTL 索引过期延迟（0 秒，即按 `purgeAt` 绝对时间点过期）。 */
export const S3_DOWNLOAD_ALIAS_MONGO_TTL_EXPIRE_AFTER_SECONDS = 0;

/** 单次分批清理过期下载别名的默认上限，防止缺省调用触发全表无界删除。 */
export const DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT = 500;

const ValidDateSchema = z.date().refine((date) => !Number.isNaN(date.getTime()), {
  message: 'Invalid date'
});

/**
 * 持久化必填日期校验 Schema：接受有效 `Date` 或非空合法日期字符串，拒绝 `null`、`''` 与 `NaN`。
 */
export const RequiredPersistedDateSchema = z.preprocess((value) => {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return value;
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? value : parsed;
  }
  return value;
}, ValidDateSchema);

export const S3DownloadAliasDomainReadSchema = z.object({
  _id: EntityIdSchema,
  aliasId: z.string().min(1),
  aliasKey: z.string().min(1),
  bucketName: z.string().min(1),
  objectKey: z.string().min(1),
  filename: optionalNullToUndefined(z.string().min(1)),
  responseContentType: optionalNullToUndefined(z.string().min(1)),
  createTime: RequiredPersistedDateSchema,
  updateTime: RequiredPersistedDateSchema,
  lastIssuedAt: RequiredPersistedDateSchema,
  purgeAt: RequiredPersistedDateSchema,
  disabledAt: optionalNullToUndefined(RequiredPersistedDateSchema)
});
export type S3DownloadAliasDomainDTO = z.infer<typeof S3DownloadAliasDomainReadSchema>;

export const CreateS3DownloadAliasWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  aliasId: z.string().min(1),
  aliasKey: z.string().min(1),
  bucketName: z.string().min(1),
  objectKey: z.string().min(1),
  filename: z.string().min(1).optional(),
  responseContentType: z.string().min(1).optional(),
  createTime: ValidDateSchema.optional(),
  updateTime: ValidDateSchema.optional(),
  lastIssuedAt: ValidDateSchema,
  purgeAt: ValidDateSchema,
  disabledAt: ValidDateSchema.optional()
});
export type CreateS3DownloadAliasWriteInput = z.input<typeof CreateS3DownloadAliasWriteSchema>;

export const TouchS3DownloadAliasLeaseSchema = z.object({
  aliasId: z.string().min(1),
  purgeAt: ValidDateSchema,
  lastIssuedAt: ValidDateSchema
});
export type TouchS3DownloadAliasLeaseInput = z.input<typeof TouchS3DownloadAliasLeaseSchema>;

export type S3DownloadAliasRepository = {
  findById: (params: { id: string; tx?: DbSession }) => Promise<S3DownloadAliasDomainDTO | null>;
  findByAliasId: (params: {
    aliasId: string;
    /** 若提供，仅返回 `purgeAt > minPurgeAt` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    minPurgeAt?: Date;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO | null>;
  findByAliasKey: (params: {
    aliasKey: string;
    /** 若提供，仅返回 `purgeAt > minPurgeAt` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    minPurgeAt?: Date;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO | null>;
  findByAliasKeys: (params: {
    aliasKeys: string[];
    /** 若提供，仅返回 `purgeAt > minPurgeAt` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    minPurgeAt?: Date;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO[]>;
  findByObject: (params: {
    bucketName: string;
    objectKey: string;
    /** 若提供，仅返回 `purgeAt > minPurgeAt` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    minPurgeAt?: Date;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO[]>;
  create: (params: {
    data: CreateS3DownloadAliasWriteInput;
    /** 若提供，当同 `aliasKey` 存在 `purgeAt <= preemptExpiredBefore` 的已过期记录时原子抢占覆盖。 */
    preemptExpiredBefore?: Date;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO>;
  createMany: (params: {
    items: CreateS3DownloadAliasWriteInput[];
    /** 若提供，当同 `aliasKey` 存在 `purgeAt <= preemptExpiredBefore` 的已过期记录时原子抢占覆盖。 */
    preemptExpiredBefore?: Date;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO[]>;
  touchLeases: (params: {
    items: TouchS3DownloadAliasLeaseInput[];
    tx?: DbSession;
  }) => Promise<void>;
  touchPurgeAtByAliasKey: (params: {
    aliasKey: string;
    purgeAt: Date;
    now?: Date;
    tx?: DbSession;
  }) => Promise<boolean>;
  disableByAliasId: (params: {
    aliasId: string;
    disabledAt?: Date;
    tx?: DbSession;
  }) => Promise<boolean>;
  deleteByObject: (params: {
    bucketName: string;
    objectKey: string;
    tx?: DbSession;
  }) => Promise<number>;
  deleteByObjects: (params: {
    bucketName: string;
    objectKeys: string[];
    tx?: DbSession;
  }) => Promise<number>;
  deleteExpiredBefore: (params: {
    /** 删除 `purgeAt <= before` 的过期记录；省略 `limit` 时默认按 `DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT`（500）分批删除。 */
    before: Date;
    limit?: number;
    tx?: DbSession;
  }) => Promise<number>;
};
