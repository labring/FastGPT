import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase } from '../../../mongo/base';
import { isMongoDocExpiredByProjectedNow, normalizeMongoBinaryField } from '../../../mongo/query';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateImageWriteSchema,
  ImageDomainReadSchema,
  type CreateImageWriteInput,
  type ImageDomainDTO,
  type ImageMetadataWriteInput,
  type ImageRepository
} from '../repo.type';
import { imageMongoCollection, type ImageMongoDoc } from './schema';

const IMAGE_DOMAIN_PROJECTION = {
  _id: 1,
  teamId: 1,
  binary: 1,
  createTime: 1,
  expiredTime: 1,
  metadata: 1
} as const;

const IMAGE_DOMAIN_PROJECTION_WITH_NOW = {
  ...IMAGE_DOMAIN_PROJECTION,
  __dbNow: '$$NOW'
} as const;

/** 剔除 Mixed `metadata` 顶层显式 `undefined` 键，防止 Mongoose 将其持久化为 `null`。 */
const sanitizeMetadataForWrite = (
  metadata: ImageMetadataWriteInput | undefined
): Record<string, unknown> | undefined => {
  if (metadata === undefined) {
    return undefined;
  }
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (value !== undefined) {
      sanitized[key] = value;
    }
  }
  return sanitized;
};

/** Image 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoImageRepository
  extends MongoRepositoryBase<ImageMongoDoc, typeof ImageDomainReadSchema>
  implements ImageRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: imageMongoCollection,
      readSchema: ImageDomainReadSchema,
      runtime
    });
  }

  async findById({
    id,
    teamId,
    tx,
    useReadReplica = false
  }: {
    id: string;
    teamId?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ImageDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    // 先执行 ReadSchema 校验再按同次查询投影 $$NOW 过滤过期，确保损坏日期仍 fail-fast 且永久/无 expiredTime 图片不被过滤。
    const doc = await this.model
      .findOne(
        {
          _id: idOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {})
        },
        IMAGE_DOMAIN_PROJECTION_WITH_NOW,
        readOpts
      )
      .lean();

    const parsed = this.parseNullable(normalizeMongoBinaryField(doc, 'binary'));
    if (parsed !== null && isMongoDocExpiredByProjectedNow(doc, parsed.expiredTime)) {
      return null;
    }
    return parsed;
  }

  async create({
    data,
    tx
  }: {
    data: CreateImageWriteInput;
    tx?: DbSession;
  }): Promise<ImageDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateImageWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const createTime = parsed.createTime ?? new Date();
    const sanitizedMetadata = sanitizeMetadataForWrite(parsed.metadata);

    return this.createOne({
      doc: {
        _id: this.oid(id),
        teamId: this.oid(parsed.teamId),
        binary: parsed.binary,
        createTime,
        ...(parsed.expiredTime !== undefined ? { expiredTime: parsed.expiredTime } : {}),
        ...(sanitizedMetadata !== undefined ? { metadata: sanitizedMetadata } : {})
      },
      transformRaw: (raw) => normalizeMongoBinaryField(raw, 'binary'),
      txOpts
    });
  }

  async deleteById({ id, tx }: { id: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return 0;
    }

    return this.deleteOneCount({ _id: idOid }, txOpts);
  }

  async deleteByRelatedIds({
    teamId,
    relatedIds,
    tx
  }: {
    teamId: string;
    relatedIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    const uniqueRelatedIds = Array.from(new Set(relatedIds.map((item) => String(item))));
    if (uniqueRelatedIds.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: uniqueRelatedIds,
      txOpts,
      buildFilter: (relatedIdFilter) => ({
        teamId: teamOid,
        'metadata.relatedId': relatedIdFilter
      })
    });
  }

  async deleteByTeam({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }
}
