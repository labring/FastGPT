import { sql, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import {
  MAX_OCEANBASE_DELETE_BATCH_LIMIT,
  OceanBaseRepositoryBase,
  sqlOceanBaseBinary,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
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
import { TTSBufferTableName, type TTSBufferDatabase, type TTSBufferOceanBaseRow } from './table';

/** TTSBuffer 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseTTSBufferRepository
  extends OceanBaseRepositoryBase<
    TTSBufferDatabase,
    typeof TTSBufferTableName,
    typeof TTSBufferDomainReadSchema
  >
  implements TTSBufferRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TTSBufferTableName,
      readSchema: TTSBufferDomainReadSchema,
      runtime
    });
  }

  private mapRow(row: Omit<TTSBufferOceanBaseRow, 'buffer_id_hash' | 'text_hash'>) {
    return {
      _id: row._id,
      bufferId: row.buffer_id.toString('utf8'),
      text: row.text,
      buffer: row.buffer,
      createTime: row.create_time
    };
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TTSBufferTableName)
      .select(['_id', 'buffer_id', 'text', 'buffer', 'create_time'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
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
    const executor = this.readDb({ tx, useReadReplica });
    const validMinCreateTime =
      minCreateTime !== undefined ? PersistedDateSchema.parse(minCreateTime) : undefined;
    const bufferIdHash = hashStr(bufferId);
    const textHash = hashStr(text);

    let query = executor
      .selectFrom(TTSBufferTableName)
      .select(['_id', 'buffer', 'create_time'])
      .where('buffer_id_hash', '=', bufferIdHash)
      .where('text_hash', '=', textHash)
      // 生成列仅加速等值定位，同时回表做字节精确核对以规避理论哈希碰撞并保持 NO-PAD 与 NO_BACKSLASH_ESCAPES 语义
      .where('buffer_id', '=', Buffer.from(bufferId, 'utf8'))
      .where(sql<SqlBool>`CAST(\`text\` AS BINARY) = ${sqlOceanBaseBinary(text)}`);

    if (validMinCreateTime !== undefined) {
      query = query.where('create_time', '>', validMinCreateTime);
    }

    const row = await query
      .orderBy('create_time', 'desc')
      .orderBy('_id', 'desc')
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            buffer: row.buffer,
            createTime: row.create_time
          }
        : undefined,
      TTSBufferAudioReadSchema
    );
  }

  async create({
    data,
    tx
  }: {
    data: CreateTTSBufferWriteInput;
    tx?: DbSession;
  }): Promise<TTSBufferDomainDTO> {
    const executor = this.db(tx);
    const parsed = CreateTTSBufferWriteSchema.parse(data);
    const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();
    const createTime = parsed.createTime ?? new Date();

    await this.withUniqueConflict(() =>
      executor
        .insertInto(TTSBufferTableName)
        .values({
          _id: id,
          buffer_id: Buffer.from(parsed.bufferId, 'utf8'),
          text: sqlOceanBaseUtf8Bin(parsed.text),
          buffer: parsed.buffer,
          create_time: createTime
        })
        .execute()
    );

    return this.parseRow({
      _id: id,
      bufferId: parsed.bufferId,
      text: parsed.text,
      buffer: parsed.buffer,
      createTime
    });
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
    const executor = this.db(tx);
    const validBefore = PersistedDateSchema.parse(before);
    if (!Number.isInteger(limit) || limit <= 0) {
      return 0;
    }
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TTS_BUFFER_DELETE_BATCH_LIMIT,
      maxLimit: MAX_OCEANBASE_DELETE_BATCH_LIMIT
    });

    const result = await executor
      .deleteFrom(TTSBufferTableName)
      .where('create_time', '<=', validBefore)
      .orderBy('create_time', 'asc')
      .orderBy('_id', 'asc')
      .limit(safeLimit)
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }
}
