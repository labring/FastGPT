import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { DbUniqueConflictError, isDbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateTTSBufferWriteSchema,
  DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT,
  TTSBufferAudioReadSchema,
  TTSBufferDomainReadSchema,
  type CreateTTSBufferWriteInput,
  type TTSBufferAudioDTO,
  type TTSBufferDomainDTO,
  type TTSBufferRepository
} from '../repo.type';
import { ttsBufferMongoCollection, type TTSBufferMongoDoc } from './schema';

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
  if (doc === null || doc === undefined || typeof doc !== 'object' || !('buffer' in doc)) {
    return doc;
  }
  const normalizedBuffer = extractBsonBinary(doc.buffer);
  if (normalizedBuffer === doc.buffer) {
    return doc;
  }
  return { ...doc, buffer: normalizedBuffer };
};

const TTS_BUFFER_DOMAIN_PROJECTION = {
  _id: 1,
  bufferId: 1,
  text: 1,
  buffer: 1,
  createTime: 1
} as const;

const TTS_BUFFER_AUDIO_PROJECTION = {
  _id: 1,
  buffer: 1,
  createTime: 1
} as const;

/** TTSBuffer 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoTTSBufferRepository
  extends MongoRepositoryBase<TTSBufferMongoDoc, typeof TTSBufferDomainReadSchema>
  implements TTSBufferRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: ttsBufferMongoCollection,
      readSchema: TTSBufferDomainReadSchema,
      runtime
    });
  }

  async findById({ id, tx }: { id: string; tx?: DbSession }): Promise<TTSBufferDomainDTO | null> {
    if (!isValidEntityId(id)) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: this.oid(id) }, TTS_BUFFER_DOMAIN_PROJECTION, this.txOpts(tx))
      .lean();

    return this.parseNullable(normalizeMongoDoc(doc));
  }

  async findAudioByKey({
    bufferId,
    text,
    minCreateTime,
    tx
  }: {
    bufferId: string;
    text: string;
    minCreateTime?: Date;
    tx?: DbSession;
  }): Promise<TTSBufferAudioDTO | null> {
    const doc = await this.model
      .findOne(
        {
          bufferId,
          text,
          ...(minCreateTime !== undefined ? { createTime: { $gt: minCreateTime } } : {})
        },
        TTS_BUFFER_AUDIO_PROJECTION,
        {
          ...this.txOpts(tx),
          sort: { createTime: -1, _id: -1 }
        }
      )
      .lean();

    return this.parseNullable(normalizeMongoDoc(doc), TTSBufferAudioReadSchema);
  }

  async create({
    data,
    tx
  }: {
    data: CreateTTSBufferWriteInput;
    tx?: DbSession;
  }): Promise<TTSBufferDomainDTO> {
    const parsed = CreateTTSBufferWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const createTime = parsed.createTime ?? new Date();

    try {
      const [created] = await this.model.create(
        [
          {
            _id: this.oid(id),
            bufferId: parsed.bufferId,
            text: parsed.text,
            buffer: parsed.buffer,
            createTime
          }
        ],
        this.txOpts(tx)
      );

      return this.parseRow(normalizeMongoDoc(created.toObject()));
    } catch (error) {
      if (isDbUniqueConflictError(error)) {
        throw new DbUniqueConflictError({ table: this.tableName, cause: error });
      }
      throw error;
    }
  }

  async deleteExpiredBefore({
    before,
    limit = DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT,
    tx
  }: {
    before: Date;
    limit?: number;
    tx?: DbSession;
  }): Promise<number> {
    if (!Number.isInteger(limit) || limit <= 0) {
      return 0;
    }

    // 统一走有界分批删除：仅投影 _id 并沿 createTime_1 索引排序取批，避免全表扫描与音频大字段载入内存。
    const expiredDocs = await this.model
      .find(
        { createTime: { $lte: before } },
        { _id: 1 },
        {
          ...this.txOpts(tx),
          sort: { createTime: 1 },
          limit
        }
      )
      .lean();
    if (expiredDocs.length === 0) {
      return 0;
    }

    const res = await this.model.deleteMany(
      { _id: { $in: expiredDocs.map((doc) => doc._id) } },
      this.txOpts(tx)
    );
    return res.deletedCount ?? 0;
  }
}
