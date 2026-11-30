import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import type {
  CreateS3DownloadAliasWriteInput,
  S3DownloadAliasDomainDTO
} from '@fastgpt/dal/db/repos/s3DownloadAlias/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { s3DownloadAliasService } from './aliasService';

export const findS3DownloadAliasByAliasKey = (
  aliasKey: string,
  tx?: DbSession
): Promise<S3DownloadAliasDomainDTO | null> =>
  s3DownloadAliasService.findByAliasKey({ aliasKey, tx });

export const findS3DownloadAliasByAliasId = (
  aliasId: string,
  tx?: DbSession
): Promise<S3DownloadAliasDomainDTO | null> =>
  s3DownloadAliasService.findByAliasId({ aliasId, tx });

export const createS3DownloadAlias = async (
  data: CreateS3DownloadAliasWriteInput,
  tx?: DbSession
): Promise<S3DownloadAliasDomainDTO | null> => {
  if (tx !== undefined) {
    // 事务内先查活跃 aliasKey 复用，避免直接写入触发 E11000 后沿用已中止事务会话回查报 251 NoSuchTransaction；
    // 真实并发竞态交由外层 runInTransaction 重试边界处理。
    const existing = await s3DownloadAliasService.findByAliasKey({
      aliasKey: data.aliasKey,
      tx
    });
    if (existing !== null) {
      return existing;
    }

    return s3DownloadAliasService.create({ data, tx });
  }

  try {
    return await s3DownloadAliasService.create({ data });
  } catch (error) {
    if (error instanceof DbUniqueConflictError) {
      return s3DownloadAliasService.findByAliasKey({ aliasKey: data.aliasKey });
    }
    throw error;
  }
};

export const touchS3DownloadAliasPurgeAt = ({
  aliasKey,
  purgeAt,
  now,
  tx
}: {
  aliasKey: string;
  purgeAt: Date;
  now?: Date;
  tx?: DbSession;
}): Promise<boolean> =>
  s3DownloadAliasService.touchPurgeAtByAliasKey({
    aliasKey,
    purgeAt,
    now,
    tx
  });

export const disableS3DownloadAliasByAliasId = (
  aliasId: string,
  tx?: DbSession
): Promise<boolean> => s3DownloadAliasService.disableByAliasId({ aliasId, tx });

export const deleteS3DownloadAliasByObject = ({
  bucketName,
  objectKey,
  tx
}: {
  bucketName: string;
  objectKey: string;
  tx?: DbSession;
}): Promise<number> =>
  s3DownloadAliasService.deleteByObject({
    bucketName,
    objectKey,
    tx
  });

export const deleteS3DownloadAliasByObjects = ({
  bucketName,
  objectKeys,
  tx
}: {
  bucketName: string;
  objectKeys: string[];
  tx?: DbSession;
}): Promise<number> =>
  s3DownloadAliasService.deleteByObjects({
    bucketName,
    objectKeys,
    tx
  });
