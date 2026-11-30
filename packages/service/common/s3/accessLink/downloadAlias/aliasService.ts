import { injectRepo } from '@fastgpt/dal/db/container';
import { S3DownloadAliasRepoToken } from '@fastgpt/dal/db/repos/s3DownloadAlias/repo';
import {
  DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT,
  type CreateS3DownloadAliasWriteInput,
  type S3DownloadAliasDomainDTO,
  type S3DownloadAliasRepository,
  type TouchS3DownloadAliasLeaseInput
} from '@fastgpt/dal/db/repos/s3DownloadAlias/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

export type S3DownloadAliasServiceDeps = {
  s3DownloadAliasRepo?: S3DownloadAliasRepository;
  now?: () => Date;
};

/** S3 下载短链别名领域服务，封装内联 TTL 过滤、过期别名抢占与批量续租并通过构造函数注入仓储。 */
export class S3DownloadAliasService {
  private readonly s3DownloadAliasRepo: S3DownloadAliasRepository;
  private readonly now: () => Date;

  constructor(deps: S3DownloadAliasServiceDeps = {}) {
    this.s3DownloadAliasRepo = deps.s3DownloadAliasRepo ?? injectRepo(S3DownloadAliasRepoToken);
    this.now = deps.now ?? (() => new Date());
  }

  /** 按 `aliasId` 查询未过期的下载别名（读路径按 `purgeAt > now` 内联过滤）。 */
  async findByAliasId({
    aliasId,
    tx
  }: {
    aliasId: string;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO | null> {
    return this.s3DownloadAliasRepo.findByAliasId({
      aliasId,
      minPurgeAt: this.now(),
      tx
    });
  }

  /** 按 `aliasKey` 查询未过期的下载别名（读路径按 `purgeAt > now` 内联过滤）。 */
  async findByAliasKey({
    aliasKey,
    tx
  }: {
    aliasKey: string;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO | null> {
    return this.s3DownloadAliasRepo.findByAliasKey({
      aliasKey,
      minPurgeAt: this.now(),
      tx
    });
  }

  /** 按 `aliasKeys` 批量查询未过期的下载别名。 */
  async findByAliasKeys({
    aliasKeys,
    tx
  }: {
    aliasKeys: string[];
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO[]> {
    if (aliasKeys.length === 0) {
      return [];
    }
    return this.s3DownloadAliasRepo.findByAliasKeys({
      aliasKeys,
      minPurgeAt: this.now(),
      tx
    });
  }

  /** 按存储对象 `(bucketName, objectKey)` 查询未过期的下载别名列表。 */
  async findByObject({
    bucketName,
    objectKey,
    tx
  }: {
    bucketName: string;
    objectKey: string;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO[]> {
    return this.s3DownloadAliasRepo.findByObject({
      bucketName,
      objectKey,
      minPurgeAt: this.now(),
      tx
    });
  }

  /** 创建下载别名，遇到同 `aliasKey` 已过期的历史记录时原子抢占覆盖。 */
  async create({
    data,
    tx
  }: {
    data: CreateS3DownloadAliasWriteInput;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO> {
    const currentTime = this.now();
    return this.s3DownloadAliasRepo.create({
      data: {
        ...data,
        createTime: data.createTime ?? currentTime,
        updateTime: data.updateTime ?? currentTime
      },
      preemptExpiredBefore: currentTime,
      tx
    });
  }

  /** 批量创建下载别名，遇到同 `aliasKey` 已过期记录时原子抢占覆盖。 */
  async createMany({
    items,
    tx
  }: {
    items: CreateS3DownloadAliasWriteInput[];
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO[]> {
    if (items.length === 0) {
      return [];
    }
    const currentTime = this.now();
    return this.s3DownloadAliasRepo.createMany({
      items: items.map((item) => ({
        ...item,
        createTime: item.createTime ?? currentTime,
        updateTime: item.updateTime ?? currentTime
      })),
      preemptExpiredBefore: currentTime,
      tx
    });
  }

  /** 批量单调续租下载别名 `purgeAt`。 */
  async touchLeases({
    items,
    tx
  }: {
    items: TouchS3DownloadAliasLeaseInput[];
    tx?: DbSession;
  }): Promise<void> {
    if (items.length === 0) {
      return;
    }
    return this.s3DownloadAliasRepo.touchLeases({ items, tx });
  }

  /** 按 `aliasKey` 单调延长下载别名 `purgeAt`。 */
  async touchPurgeAtByAliasKey({
    aliasKey,
    purgeAt,
    now,
    tx
  }: {
    aliasKey: string;
    purgeAt: Date;
    now?: Date;
    tx?: DbSession;
  }): Promise<boolean> {
    return this.s3DownloadAliasRepo.touchPurgeAtByAliasKey({
      aliasKey,
      purgeAt,
      now: now ?? this.now(),
      tx
    });
  }

  /** 吊销指定 `aliasId` 的下载别名。 */
  async disableByAliasId({
    aliasId,
    disabledAt,
    tx
  }: {
    aliasId: string;
    disabledAt?: Date;
    tx?: DbSession;
  }): Promise<boolean> {
    return this.s3DownloadAliasRepo.disableByAliasId({
      aliasId,
      disabledAt: disabledAt ?? this.now(),
      tx
    });
  }

  /** 删除指定对象的全部下载别名。 */
  async deleteByObject({
    bucketName,
    objectKey,
    tx
  }: {
    bucketName: string;
    objectKey: string;
    tx?: DbSession;
  }): Promise<number> {
    return this.s3DownloadAliasRepo.deleteByObject({
      bucketName,
      objectKey,
      tx
    });
  }

  /** 批量删除指定多个对象的全部下载别名。 */
  async deleteByObjects({
    bucketName,
    objectKeys,
    tx
  }: {
    bucketName: string;
    objectKeys: string[];
    tx?: DbSession;
  }): Promise<number> {
    if (objectKeys.length === 0) {
      return 0;
    }
    return this.s3DownloadAliasRepo.deleteByObjects({
      bucketName,
      objectKeys,
      tx
    });
  }

  /** 分批删除 `purgeAt <= before` 的过期下载别名（供后续定时物理回收复用）。 */
  async deleteExpiredAliases({
    before,
    limit = DEFAULT_S3_DOWNLOAD_ALIAS_DELETE_BATCH_LIMIT,
    tx
  }: {
    before?: Date;
    limit?: number;
    tx?: DbSession;
  } = {}): Promise<number> {
    return this.s3DownloadAliasRepo.deleteExpiredBefore({
      before: before ?? this.now(),
      limit,
      tx
    });
  }
}

export const s3DownloadAliasService = new S3DownloadAliasService();
