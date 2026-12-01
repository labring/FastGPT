import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import type { DbSession } from '../../types';

/** 单次分批清理过期下载别名的默认上限，防止缺省调用触发全表无界删除。 */
export const DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT = 500;

/**
 * 持久化必填日期校验 Schema：仅接受有效 BSON/JS `Date` 实例，
 * 拒绝字符串日期、`null`、`''` 与 `NaN`，保证读路径、内联 `purgeAt` 筛选与过期抢占口径一致。
 */
const ValidDateSchema = z.date().refine((date) => !Number.isNaN(date.getTime()), {
  message: 'Invalid date'
});

export const S3DownloadAliasDomainReadSchema = z.object({
  _id: EntityIdSchema,
  aliasId: z.string().min(1),
  aliasKey: z.string().min(1),
  bucketName: z.string().min(1),
  objectKey: z.string().min(1),
  filename: optionalNullToUndefined(z.string().min(1)),
  responseContentType: optionalNullToUndefined(z.string().min(1)),
  createTime: ValidDateSchema,
  updateTime: ValidDateSchema,
  lastIssuedAt: ValidDateSchema,
  purgeAt: ValidDateSchema,
  disabledAt: optionalNullToUndefined(ValidDateSchema)
});
export type S3DownloadAliasDomainDTO = z.infer<typeof S3DownloadAliasDomainReadSchema>;

export const CreateS3DownloadAliasWriteSchema = z.object({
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
  /** 省略时由数据库服务端时钟 `$$NOW` 写入。 */
  lastIssuedAt: ValidDateSchema.optional()
});
export type TouchS3DownloadAliasLeaseInput = z.input<typeof TouchS3DownloadAliasLeaseSchema>;

export type S3DownloadAliasLookupBatchResult = {
  items: S3DownloadAliasDomainDTO[];
  /** 数据库服务端权威当前时刻（与 `onlyActive` 过滤同源）。 */
  serverTime: Date;
};

export type S3DownloadAliasRepository = {
  findById: (params: { id: string; tx?: DbSession }) => Promise<S3DownloadAliasDomainDTO | null>;
  findByAliasId: (params: {
    aliasId: string;
    /** 若为 `true`，按数据库服务端时钟仅返回 `purgeAt > dbNow` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    onlyActive?: boolean;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO | null>;
  findByAliasKey: (params: {
    aliasKey: string;
    /** 若为 `true`，按数据库服务端时钟仅返回 `purgeAt > dbNow` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    onlyActive?: boolean;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO | null>;
  findByAliasKeys: (params: {
    aliasKeys: string[];
    /** 若为 `true`，按数据库服务端时钟仅返回 `purgeAt > dbNow` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    onlyActive?: boolean;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO[]>;
  findByAliasKeysWithServerTime: (params: {
    aliasKeys: string[];
    /** 若为 `true`，按数据库服务端时钟仅返回 `purgeAt > dbNow` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    onlyActive?: boolean;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasLookupBatchResult>;
  findByObject: (params: {
    bucketName: string;
    objectKey: string;
    /** 若为 `true`，按数据库服务端时钟仅返回 `purgeAt > dbNow` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    onlyActive?: boolean;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO[]>;
  create: (params: {
    data: CreateS3DownloadAliasWriteInput;
    /** 若为 `true`，当同 `aliasKey` 存在按数据库服务端时钟已过期（`purgeAt <= dbNow`）的历史记录时原子抢占覆盖。 */
    preemptExpired?: boolean;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO>;
  createMany: (params: {
    items: CreateS3DownloadAliasWriteInput[];
    /** 若为 `true`，当同 `aliasKey` 存在按数据库服务端时钟已过期（`purgeAt <= dbNow`）的历史记录时原子抢占覆盖。 */
    preemptExpired?: boolean;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO[]>;
  touchLeases: (params: {
    items: TouchS3DownloadAliasLeaseInput[];
    tx?: DbSession;
  }) => Promise<void>;
  disableByAliasId: (params: {
    aliasId: string;
    /** 省略时使用数据库服务端当前时间。 */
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
  deleteExpiredBefore: (params?: {
    /** 删除 `purgeAt <= before` 的过期记录；省略 `before` 时使用数据库服务端当前时间；省略 `limit` 时默认按 `DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT`（500）分批删除。 */
    before?: Date;
    limit?: number;
    tx?: DbSession;
  }) => Promise<number>;
};
