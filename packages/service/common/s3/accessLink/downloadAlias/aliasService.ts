import { injectRepo } from '@fastgpt/dal/db/container';
import { S3DownloadAliasRepoToken } from '@fastgpt/dal/db/repos/s3DownloadAlias/repo';
import type {
  CreateS3DownloadAliasWriteInput,
  S3DownloadAliasDomainDTO,
  S3DownloadAliasLookupBatchResult,
  S3DownloadAliasRepository,
  TouchS3DownloadAliasLeaseInput
} from '@fastgpt/dal/db/repos/s3DownloadAlias/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';

export type S3DownloadAliasServiceDeps = {
  s3DownloadAliasRepo?: S3DownloadAliasRepository;
};

/** S3 下载短链别名领域服务，封装仓储注入与空批量短路。 */
export class S3DownloadAliasService {
  private readonly s3DownloadAliasRepo: S3DownloadAliasRepository;

  constructor(deps: S3DownloadAliasServiceDeps = {}) {
    this.s3DownloadAliasRepo = deps.s3DownloadAliasRepo ?? injectRepo(S3DownloadAliasRepoToken);
  }

  /** 按 `aliasId` 查询未过期的下载别名。 */
  async findByAliasId({
    aliasId,
    tx
  }: {
    aliasId: string;
    tx?: DbSession;
  }): Promise<S3DownloadAliasDomainDTO | null> {
    return this.s3DownloadAliasRepo.findByAliasId({ aliasId, tx });
  }

  /** 按 `aliasKeys` 批量查询未过期的下载别名，并在单次往返内返回数据库服务端权威时刻。 */
  async findByAliasKeysWithServerTime({
    aliasKeys,
    tx
  }: {
    aliasKeys: string[];
    tx?: DbSession;
  }): Promise<S3DownloadAliasLookupBatchResult> {
    return this.s3DownloadAliasRepo.findByAliasKeysWithServerTime({ aliasKeys, tx });
  }

  /** 批量创建下载别名，同 `aliasKey` 存在已过期历史记录时原子抢占覆盖。 */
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
    return this.s3DownloadAliasRepo.createMany({ items, tx });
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

  /** 吊销指定 `aliasId` 的下载别名。 */
  async disableByAliasId({
    aliasId,
    disabledAt,
    tx
  }: {
    aliasId: string;
    disabledAt: Date;
    tx?: DbSession;
  }): Promise<boolean> {
    return this.s3DownloadAliasRepo.disableByAliasId({ aliasId, disabledAt, tx });
  }

  /** 按对象键批量删除下载别名。 */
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
    return this.s3DownloadAliasRepo.deleteByObjects({ bucketName, objectKeys, tx });
  }
}

export const s3DownloadAliasService = new S3DownloadAliasService();
