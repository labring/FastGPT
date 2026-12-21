import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

export const S3DownloadAliasDomainReadSchema = z.object({
  _id: EntityIdSchema,
  aliasId: z.string().min(1),
  aliasKey: z.string().min(1),
  bucketName: z.string().min(1),
  objectKey: z.string().min(1),
  filename: optionalNullToUndefined(z.string().min(1)),
  responseContentType: optionalNullToUndefined(z.string().min(1)),
  createTime: PersistedDateSchema,
  updateTime: PersistedDateSchema,
  lastIssuedAt: PersistedDateSchema,
  purgeAt: PersistedDateSchema,
  disabledAt: optionalNullToUndefined(PersistedDateSchema)
});
export type S3DownloadAliasDomainDTO = z.infer<typeof S3DownloadAliasDomainReadSchema>;

export const CreateS3DownloadAliasWriteSchema = z.object({
  aliasId: z.string().min(1),
  aliasKey: z.string().min(1),
  bucketName: z.string().min(1),
  objectKey: z.string().min(1),
  filename: z.string().min(1).optional(),
  responseContentType: z.string().min(1).optional(),
  /** 省略时默认对齐 `lastIssuedAt`，不额外查询数据库时间。 */
  createTime: PersistedDateSchema.optional(),
  /** 省略时默认对齐 `lastIssuedAt`，不额外查询数据库时间。 */
  updateTime: PersistedDateSchema.optional(),
  lastIssuedAt: PersistedDateSchema,
  purgeAt: PersistedDateSchema,
  disabledAt: PersistedDateSchema.optional()
});
export type CreateS3DownloadAliasWriteInput = z.input<typeof CreateS3DownloadAliasWriteSchema>;

export const TouchS3DownloadAliasLeaseSchema = z.object({
  aliasId: z.string().min(1),
  purgeAt: PersistedDateSchema,
  lastIssuedAt: PersistedDateSchema
});
export type TouchS3DownloadAliasLeaseInput = z.input<typeof TouchS3DownloadAliasLeaseSchema>;

export type S3DownloadAliasLookupBatchResult = {
  items: S3DownloadAliasDomainDTO[];
  /** 数据库服务端权威当前时刻（与内联活跃过滤同源）。 */
  serverTime: Date;
};

export const DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT = 500;

export type S3DownloadAliasRepository = {
  /** 按 `aliasId` 查询未过期下载别名（单次查询内基于数据库服务端时钟判定 `purgeAt > dbNow`）。 */
  findByAliasId: (params: {
    aliasId: string;
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO | null>;
  /** 按 `aliasKeys` 批量查询未过期下载别名，并在单次往返内返回数据库服务端权威当前时刻。 */
  findByAliasKeysWithServerTime: (params: {
    aliasKeys: string[];
    tx?: DbSession;
  }) => Promise<S3DownloadAliasLookupBatchResult>;
  /** 批量创建下载别名；同 `aliasKey` 存在按数据库服务端时钟已过期（`purgeAt <= dbNow`）的历史记录时原子抢占覆盖。 */
  createMany: (params: {
    items: CreateS3DownloadAliasWriteInput[];
    tx?: DbSession;
  }) => Promise<S3DownloadAliasDomainDTO[]>;
  /** 批量单调续租未过期下载别名 `purgeAt`，同步刷新 `lastIssuedAt` 与 `updateTime`。 */
  touchLeases: (params: {
    items: TouchS3DownloadAliasLeaseInput[];
    tx?: DbSession;
  }) => Promise<void>;
  /** 吊销指定 `aliasId` 的下载别名。 */
  disableByAliasId: (params: {
    aliasId: string;
    disabledAt: Date;
    tx?: DbSession;
  }) => Promise<boolean>;
  /** 按存储对象键批量删除下载别名。 */
  deleteByObjects: (params: {
    bucketName: string;
    objectKeys: string[];
    tx?: DbSession;
  }) => Promise<number>;
  /** 按 `purgeAt <= before` 有界分批清理已过期下载别名（缺省 `before` 取数据库服务端时间，提前对齐无 TTL 引擎清理契约）。 */
  deleteExpiredBefore: (params?: {
    before?: Date;
    limit?: number;
    tx?: DbSession;
  }) => Promise<number>;
};
