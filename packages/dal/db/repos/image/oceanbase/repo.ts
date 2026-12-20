import { sql, type RawBuilder, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlOceanBaseJsonLiteral
} from '../../../oceanbase/base';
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
import { ImageTableName, type ImageDatabase, type ImageOceanBaseRow } from './table';

const MAX_INDEXED_RELATED_ID_LENGTH = 512;

type ImageSelectedRow = Omit<ImageOceanBaseRow, 'metadata'> & {
  metadata: unknown;
  metadata_is_null: number;
  __db_now: Date;
};

const sanitizeMetadataForWrite = (metadata: ImageMetadataWriteInput | undefined): unknown => {
  if (metadata === undefined) {
    return undefined;
  }
  const entries = Object.entries(metadata).filter(([, value]) => value !== undefined);
  return Object.fromEntries(entries);
};

const extractIndexedRelatedId = (metadata: unknown): string | null => {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return null;
  }
  const raw = Reflect.get(metadata, 'relatedId');
  if (typeof raw !== 'string' || raw.length > MAX_INDEXED_RELATED_ID_LENGTH) {
    return null;
  }
  return raw;
};

const serializeJsonColumn = (value: unknown): RawBuilder<unknown> | null => {
  if (value === undefined) {
    return null;
  }
  const encoded = JSON.stringify(value);
  // 经 Buffer + CONVERT(utf8mb4) AS JSON 写入，防止 mysql2 文本协议在 NO_BACKSLASH_ESCAPES 下翻倍转义触发 ERROR 3140。
  return encoded !== undefined ? sqlOceanBaseJsonLiteral(encoded) : null;
};

/** Image 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseImageRepository
  extends OceanBaseRepositoryBase<
    ImageDatabase,
    typeof ImageTableName,
    typeof ImageDomainReadSchema
  >
  implements ImageRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ImageTableName,
      readSchema: ImageDomainReadSchema,
      runtime
    });
  }

  private mapRow(row: ImageSelectedRow) {
    // 通过 `(metadata IS NULL)` 区分 SQL NULL 与 JSON 字面量 `null`；metadata 列经 CAST AS CHAR 输出单层 JSON 文本，避免双次 JSON.parse。
    const hasMetadata = Number(row.metadata_is_null) !== 1;
    return {
      _id: row._id,
      teamId: row.team_id,
      binary: row.binary,
      createTime: row.create_time,
      expiredTime: row.expired_time,
      ...(hasMetadata ? { metadata: parseOceanBaseJsonColumn(row.metadata) } : {})
    };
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
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }
    const normalizedTeamId = teamId !== undefined ? this.tryNormalizeId(teamId) : undefined;
    if (normalizedTeamId === null) {
      return null;
    }

    let query = executor
      .selectFrom(ImageTableName)
      .select([
        '_id',
        'team_id',
        'related_id',
        'create_time',
        'expired_time',
        'binary',
        // 统一由数据库输出单层 JSON 文本，避免 mysql2 提前解包后被 parseOceanBaseJsonColumn 二次解析（如 JSON 字符串 "null" / "{}"）。
        sql<string | null>`CAST(\`metadata\` AS CHAR)`.as('metadata'),
        sql<number>`(\`metadata\` IS NULL)`.as('metadata_is_null'),
        sql<Date>`UTC_TIMESTAMP(3)`.as('__db_now')
      ])
      .where('_id', '=', normalizedId)
      // 过期判定下推 SQL；保留永久图片（expired_time IS NULL）及 binary/metadata（含非法 mime 类型）损坏行以对齐 Mongo 校验先于过期过滤的契约。
      .where((eb) =>
        eb.or([
          eb('expired_time', 'is', null),
          eb('expired_time', '>', sql<Date>`UTC_TIMESTAMP(3)`),
          eb('binary', 'is', null),
          sql<SqlBool>`(\`metadata\` IS NOT NULL AND JSON_TYPE(\`metadata\`) NOT IN ('OBJECT', 'NULL'))`,
          sql<SqlBool>`(JSON_TYPE(\`metadata\`) = 'OBJECT' AND JSON_CONTAINS_PATH(\`metadata\`, 'one', '$.mime') = 1 AND JSON_TYPE(JSON_EXTRACT(\`metadata\`, '$.mime')) NOT IN ('STRING', 'NULL'))`
        ])
      );

    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }

    const row = await query.executeTakeFirst();
    const parsed = this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
    // 仅为校验损坏数据而放行的过期行绝不能作为有效 DTO 返回。
    if (
      parsed !== null &&
      row !== undefined &&
      parsed.expiredTime !== undefined &&
      row.__db_now instanceof Date &&
      parsed.expiredTime.getTime() <= row.__db_now.getTime()
    ) {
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
    const executor = this.db(tx);
    const parsed = CreateImageWriteSchema.parse(data);
    const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();
    const teamId = this.normalizeId(parsed.teamId);
    const createTime = parsed.createTime ?? new Date();
    const sanitizedMetadata = sanitizeMetadataForWrite(parsed.metadata);
    const indexedRelatedId = extractIndexedRelatedId(sanitizedMetadata);

    await this.withUniqueConflict(() =>
      executor
        .insertInto(ImageTableName)
        .values({
          _id: id,
          team_id: teamId,
          related_id: indexedRelatedId !== null ? Buffer.from(indexedRelatedId, 'utf8') : null,
          create_time: createTime,
          expired_time: parsed.expiredTime ?? null,
          binary: parsed.binary,
          metadata: serializeJsonColumn(sanitizedMetadata)
        })
        .execute()
    );

    return this.parseRow({
      _id: id,
      teamId,
      binary: parsed.binary,
      createTime,
      ...(parsed.expiredTime !== undefined ? { expiredTime: parsed.expiredTime } : {}),
      ...(sanitizedMetadata !== undefined ? { metadata: sanitizedMetadata } : {})
    });
  }

  async deleteById({ id, tx }: { id: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return 0;
    }

    const result = await executor
      .deleteFrom(ImageTableName)
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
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
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const uniqueRelatedIds = Array.from(new Set(relatedIds.map((item) => String(item))));
    if (uniqueRelatedIds.length === 0) {
      return 0;
    }

    const indexedIds = uniqueRelatedIds.filter(
      (item) => item.length <= MAX_INDEXED_RELATED_ID_LENGTH
    );
    const overflowIds = uniqueRelatedIds.filter(
      (item) => item.length > MAX_INDEXED_RELATED_ID_LENGTH
    );

    let deletedCount = 0;
    for (const chunk of this.chunkBatch(indexedIds)) {
      const result = await executor
        .deleteFrom(ImageTableName)
        .where('team_id', '=', normalizedTeamId)
        .where(
          'related_id',
          'in',
          chunk.map((item) => Buffer.from(item, 'utf8'))
        )
        .executeTakeFirst();
      deletedCount += Number(result.numDeletedRows ?? 0n);
    }

    for (const overflowId of overflowIds) {
      const result = await executor
        .deleteFrom(ImageTableName)
        .where('team_id', '=', normalizedTeamId)
        .where('related_id', 'is', null)
        .where(
          sql<SqlBool>`JSON_EXTRACT(\`metadata\`, '$.relatedId') = ${sqlOceanBaseJsonLiteral(JSON.stringify(overflowId))}`
        )
        .executeTakeFirst();
      deletedCount += Number(result.numDeletedRows ?? 0n);
    }

    return deletedCount;
  }

  async deleteByTeam({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const result = await executor
      .deleteFrom(ImageTableName)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }
}
