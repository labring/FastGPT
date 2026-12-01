import {
  S3AccessLinkErrCode,
  S3AccessLinkError,
  type S3DownloadAliasRecord,
  type S3DownloadAliasStore
} from '@fastgpt-sdk/storage';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import type { S3DownloadAliasDomainDTO } from '@fastgpt/dal/db/repos/s3DownloadAlias/repo.type';
import { s3DownloadAliasService, type S3DownloadAliasService } from './aliasService';

const toAliasRecord = (dto: S3DownloadAliasDomainDTO): S3DownloadAliasRecord => ({
  aliasId: dto.aliasId,
  aliasKey: dto.aliasKey,
  bucketName: dto.bucketName,
  objectKey: dto.objectKey,
  ...(dto.filename !== undefined ? { filename: dto.filename } : {}),
  ...(dto.responseContentType !== undefined
    ? { responseContentType: dto.responseContentType }
    : {}),
  createTime: dto.createTime,
  updateTime: dto.updateTime,
  lastIssuedAt: dto.lastIssuedAt,
  purgeAt: dto.purgeAt,
  ...(dto.disabledAt !== undefined ? { disabledAt: dto.disabledAt } : {})
});

/** 构建基于 `S3DownloadAliasService` 的 SDK `S3DownloadAliasStore` 适配器。 */
export const createS3DownloadAliasStore = (
  service: S3DownloadAliasService = s3DownloadAliasService
): S3DownloadAliasStore => ({
  findByAliasKeys: async (aliasKeys) => {
    if (aliasKeys.length === 0) return [];
    const { items } = await service.findByAliasKeysWithServerTime({ aliasKeys });
    return items.map(toAliasRecord);
  },
  findByAliasKeysWithNow: async (aliasKeys) => {
    const { items, serverTime } = await service.findByAliasKeysWithServerTime({ aliasKeys });
    return {
      records: items.map(toAliasRecord),
      now: serverTime
    };
  },
  findByAliasId: async (aliasId) => {
    const record = await service.findByAliasId({ aliasId });
    return record ? toAliasRecord(record) : null;
  },
  createMany: async (records) => {
    if (records.length === 0) return [];

    try {
      const created = await service.createMany({ items: records });
      return created.map(toAliasRecord);
    } catch (error) {
      if (error instanceof DbUniqueConflictError) {
        throw new S3AccessLinkError(S3AccessLinkErrCode.duplicateAliasKey, { cause: error });
      }
      throw error;
    }
  },
  touchLeases: async (params) => {
    await service.touchLeases({ items: params });
  },
  disableByAliasId: async ({ aliasId, disabledAt }) => {
    await service.disableByAliasId({ aliasId, disabledAt });
  },
  deleteByObject: async ({ bucketName, objectKey }) => {
    await service.deleteByObjects({ bucketName, objectKeys: [objectKey] });
  },
  deleteByObjects: async ({ bucketName, objectKeys }) => {
    await service.deleteByObjects({ bucketName, objectKeys });
  }
});

export const s3DownloadAliasStore = createS3DownloadAliasStore();
