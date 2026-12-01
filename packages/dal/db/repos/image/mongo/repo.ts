import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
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

/** 将 MongoDB `.lean()` 返回的 BSON Binary 转为标准 Node Buffer（仅在 Mongo 仓储内部消解驱动类型）。 */
const extractBsonBinary = (value: unknown): unknown => {
  if (
    typeof value === 'object' &&
    value !== null &&
    '_bsontype' in value &&
    value._bsontype === 'Binary' &&
    'buffer' in value &&
    value.buffer instanceof Uint8Array
  ) {
    const rawLength =
      'position' in value &&
      typeof value.position === 'number' &&
      value.position >= 0 &&
      value.position <= value.buffer.byteLength
        ? value.position
        : value.buffer.byteLength;
    return Buffer.from(value.buffer.buffer, value.buffer.byteOffset, rawLength);
  }
  return value;
};

const normalizeMongoDoc = (doc: unknown): unknown => {
  if (doc === null || doc === undefined || typeof doc !== 'object' || !('binary' in doc)) {
    return doc;
  }
  const normalizedBinary = extractBsonBinary(doc.binary);
  if (normalizedBinary === doc.binary) {
    return doc;
  }
  return { ...doc, binary: normalizedBinary };
};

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
    if (!isValidEntityId(id)) {
      return null;
    }
    if (teamId !== undefined && !isValidEntityId(teamId)) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: this.oid(id),
          ...(teamId !== undefined ? { teamId: this.oid(teamId) } : {})
        },
        IMAGE_DOMAIN_PROJECTION,
        readOpts
      )
      .lean();

    return this.parseNullable(normalizeMongoDoc(doc));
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

    try {
      const [created] = await this.model.create(
        [
          {
            _id: this.oid(id),
            teamId: this.oid(parsed.teamId),
            binary: parsed.binary,
            createTime,
            ...(parsed.expiredTime !== undefined ? { expiredTime: parsed.expiredTime } : {}),
            ...(sanitizedMetadata !== undefined ? { metadata: sanitizedMetadata } : {})
          }
        ],
        {
          ...txOpts,
          ordered: true
        }
      );

      return this.parseRow(normalizeMongoDoc(created.toObject()));
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
  }

  async deleteById({ id, tx }: { id: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (!isValidEntityId(id)) {
      return 0;
    }

    const res = await this.model.deleteOne({ _id: this.oid(id) }, txOpts);
    return res.deletedCount ?? 0;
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
    if (!isValidEntityId(teamId)) {
      return 0;
    }

    const uniqueRelatedIds = Array.from(new Set(relatedIds.map((item) => String(item))));
    if (uniqueRelatedIds.length === 0) {
      return 0;
    }

    const res = await this.model.deleteMany(
      {
        teamId: this.oid(teamId),
        'metadata.relatedId': { $in: uniqueRelatedIds }
      },
      txOpts
    );
    return res.deletedCount ?? 0;
  }

  async deleteByTeam({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (!isValidEntityId(teamId)) {
      return 0;
    }

    const res = await this.model.deleteMany({ teamId: this.oid(teamId) }, txOpts);
    return res.deletedCount ?? 0;
  }
}
