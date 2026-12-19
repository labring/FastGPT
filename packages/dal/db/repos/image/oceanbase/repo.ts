import { sql, type SqlBool } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase, parseOceanBaseJsonColumn } from '../../../oceanbase/base';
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

const serializeJsonColumn = (value: unknown): string | null => {
  if (value === undefined) {
    return null;
  }
  return JSON.stringify(value) ?? null;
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

  private mapRow(row: ImageOceanBaseRow) {
    return {
      _id: row._id,
      teamId: row.team_id,
      binary: row.binary,
      createTime: row.create_time,
      expiredTime: row.expired_time,
      metadata: parseOceanBaseJsonColumn(row.metadata)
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
      .select(['_id', 'team_id', 'related_id', 'create_time', 'expired_time', 'binary', 'metadata'])
      .where('_id', '=', normalizedId)
      // 过期判定下推 SQL；保留永久图片（expired_time IS NULL）与 binary/非 object 且非 JSON null 的损坏 metadata 行以维持 fail-fast 契约。
      .where((eb) =>
        eb.or([
          eb('expired_time', 'is', null),
          eb('expired_time', '>', sql<Date>`UTC_TIMESTAMP(3)`),
          eb('binary', 'is', null),
          sql<SqlBool>`(\`metadata\` IS NOT NULL AND JSON_TYPE(\`metadata\`) NOT IN ('OBJECT', 'NULL'))`
        ])
      );

    if (normalizedTeamId !== undefined) {
      query = query.where('team_id', '=', normalizedTeamId);
    }

    const row = await query.executeTakeFirst();
    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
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
          related_id: indexedRelatedId,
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
        .where((eb) =>
          chunk.length === 1 ? eb('related_id', '=', chunk[0]) : eb('related_id', 'in', chunk)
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
          sql<SqlBool>`JSON_EXTRACT(\`metadata\`, '$.relatedId') = CAST(${JSON.stringify(overflowId)} AS JSON)`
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
