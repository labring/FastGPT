import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { MongoRepositoryBase, normalizeMongoBinaryField } from '../../../mongo/base';
import { clampQueryLimit, PersistedDateSchema } from '../../../parse';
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

const MAX_DELETE_BATCH_LIMIT = 10_000;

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

  async findById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<TTSBufferDomainDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, TTS_BUFFER_DOMAIN_PROJECTION, readOpts)
      .lean();

    return this.parseNullable(normalizeMongoBinaryField(doc, 'buffer'));
  }

  async findAudioByKey({
    bufferId,
    text,
    minCreateTime,
    tx,
    useReadReplica
  }: {
    bufferId: string;
    text: string;
    minCreateTime?: Date;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<TTSBufferAudioDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validMinCreateTime =
      minCreateTime !== undefined ? PersistedDateSchema.parse(minCreateTime) : undefined;

    const doc = await this.model
      .findOne(
        {
          bufferId,
          text,
          ...(validMinCreateTime !== undefined ? { createTime: { $gt: validMinCreateTime } } : {})
        },
        TTS_BUFFER_AUDIO_PROJECTION,
        {
          ...readOpts,
          sort: { createTime: -1, _id: -1 }
        }
      )
      .lean();

    return this.parseNullable(normalizeMongoBinaryField(doc, 'buffer'), TTSBufferAudioReadSchema);
  }

  async create({
    data,
    tx
  }: {
    data: CreateTTSBufferWriteInput;
    tx?: DbSession;
  }): Promise<TTSBufferDomainDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateTTSBufferWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const createTime = parsed.createTime ?? new Date();

    const [created] = await this.withUniqueConflict(() =>
      this.model.create(
        [
          {
            _id: this.oid(id),
            bufferId: parsed.bufferId,
            text: parsed.text,
            buffer: parsed.buffer,
            createTime
          }
        ],
        txOpts
      )
    );

    return this.parseRow(normalizeMongoBinaryField(created.toObject(), 'buffer'));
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
    const txOpts = this.txOpts(tx);
    const validBefore = PersistedDateSchema.parse(before);
    if (!Number.isInteger(limit) || limit <= 0) {
      return 0;
    }
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT,
      maxLimit: MAX_DELETE_BATCH_LIMIT
    });

    // 统一走有界分批删除：仅投影 _id 并沿 createTime_1 索引排序取批，避免全表扫描与音频大字段载入内存。
    const expiredDocs = await this.model
      .find(
        { createTime: { $lte: validBefore } },
        { _id: 1 },
        {
          ...txOpts,
          sort: { createTime: 1 },
          limit: safeLimit
        }
      )
      .lean();
    if (expiredDocs.length === 0) {
      return 0;
    }

    return this.deleteManyCount({ _id: { $in: expiredDocs.map((doc) => doc._id) } }, txOpts);
  }
}
