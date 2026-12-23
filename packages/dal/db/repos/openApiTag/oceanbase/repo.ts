import {
  toUniqueEntityIds,
  createEntityId,
  type EntityId
} from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateOpenApiTagWriteSchema,
  OpenApiTagDomainReadSchema,
  OpenApiTagIdReadSchema,
  OpenApiTagOrderReadSchema,
  UpdateOpenApiTagWriteSchema,
  type CreateOpenApiTagWriteInput,
  type OpenApiTagDomainDTO,
  type OpenApiTagOrderDTO,
  type OpenApiTagRepository,
  type UpdateOpenApiTagWriteInput
} from '../repo.type';
import {
  OpenApiTagTableName,
  type OpenApiTagDatabase,
  type OpenApiTagSelectableRow
} from './table';

const OPEN_API_TAG_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'tmb_id',
  'name',
  'normalized_name',
  'type',
  'order',
  'create_time',
  'update_time'
] as const;

type OpenApiTagUpdateFields = {
  name?: string;
  normalized_name?: string;
  order?: number;
  update_time: Date;
};

/** OpenApiTag 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseOpenApiTagRepository
  extends OceanBaseRepositoryBase<
    OpenApiTagDatabase,
    typeof OpenApiTagTableName,
    typeof OpenApiTagDomainReadSchema
  >
  implements OpenApiTagRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: OpenApiTagTableName,
      readSchema: OpenApiTagDomainReadSchema,
      runtime
    });
  }

  private mapRow(row: OpenApiTagSelectableRow) {
    return {
      _id: row._id,
      teamId: row.team_id,
      tmbId: row.tmb_id,
      name: row.name,
      normalizedName: row.normalized_name,
      type: row.type,
      order: row.order,
      createTime: row.create_time,
      updateTime: row.update_time
    };
  }

  async findByIdForMember({
    id,
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<OpenApiTagDomainDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedId === null || normalizedTeamId === null || normalizedTmbId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(OpenApiTagTableName)
      .select(OPEN_API_TAG_SELECT_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async existsByNormalizedName({
    teamId,
    tmbId,
    normalizedName,
    excludeId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    normalizedName: string;
    excludeId?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return false;
    }

    const normalizedExcludeId = excludeId !== undefined ? this.tryNormalizeId(excludeId) : null;
    let query = executor
      .selectFrom(OpenApiTagTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .where('normalized_name', '=', normalizedName);

    // 非法 excludeId 不可能匹配任何 24-hex 主键，直接忽略以对齐 MongoDB 行为。
    if (normalizedExcludeId !== null) {
      query = query.where('_id', '!=', normalizedExcludeId);
    }

    const row = await query.limit(1).executeTakeFirst();
    return row !== undefined;
  }

  async findFirstOrderByMember({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<OpenApiTagOrderDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(OpenApiTagTableName)
      .select(['_id', 'order'])
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .orderBy('sort_order', 'asc')
      .orderBy('create_time', 'asc')
      .orderBy('_id', 'asc')
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? row : undefined, OpenApiTagOrderReadSchema);
  }

  async findByMember({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<OpenApiTagDomainDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(OpenApiTagTableName)
      .select(OPEN_API_TAG_SELECT_COLUMNS)
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .orderBy('sort_order', 'asc')
      .orderBy('create_time', 'asc')
      .orderBy('_id', 'asc')
      .execute();

    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async findByIdsForMember({
    teamId,
    tmbId,
    tagIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tagIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<OpenApiTagDomainDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return [];
    }

    const validIds = toUniqueEntityIds(tagIds);
    if (validIds.length === 0) {
      return [];
    }

    const chunks = this.chunkBatch(validIds);
    const allRows: OpenApiTagSelectableRow[] = [];
    for (const chunk of chunks) {
      const rows = await executor
        .selectFrom(OpenApiTagTableName)
        .select(OPEN_API_TAG_SELECT_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('tmb_id', '=', normalizedTmbId)
        .where('_id', 'in', chunk)
        .orderBy('sort_order', 'asc')
        .orderBy('create_time', 'asc')
        .orderBy('_id', 'asc')
        .execute();
      allRows.push(...rows);
    }

    const parsed = this.parseList(allRows.map((row) => this.mapRow(row)));
    if (chunks.length > 1) {
      parsed.sort(
        (a, b) =>
          a.order - b.order ||
          a.createTime.getTime() - b.createTime.getTime() ||
          (a._id < b._id ? -1 : a._id > b._id ? 1 : 0)
      );
    }
    return parsed;
  }

  async findExistingIdsForMember({
    teamId,
    tmbId,
    tagIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tagIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EntityId[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTeamId === null || normalizedTmbId === null) {
      return [];
    }

    const validIds = toUniqueEntityIds(tagIds);
    if (validIds.length === 0) {
      return [];
    }

    const chunks = this.chunkBatch(validIds);
    const allRows: Array<{ _id: string }> = [];
    for (const chunk of chunks) {
      const rows = await executor
        .selectFrom(OpenApiTagTableName)
        .select('_id')
        .where('team_id', '=', normalizedTeamId)
        .where('tmb_id', '=', normalizedTmbId)
        .where('_id', 'in', chunk)
        .orderBy('_id', 'asc')
        .execute();
      allRows.push(...rows);
    }

    const ids = this.parseList(allRows, OpenApiTagIdReadSchema).map((row) => row._id);
    if (chunks.length > 1) {
      ids.sort();
    }
    return ids;
  }

  async create({
    data,
    tx
  }: {
    data: CreateOpenApiTagWriteInput;
    tx?: DbSession;
  }): Promise<OpenApiTagDomainDTO> {
    const executor = this.db(tx);
    const parsed = CreateOpenApiTagWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const now = new Date();
    const createTime = parsed.createTime ?? now;
    const updateTime = parsed.updateTime ?? now;

    await this.withUniqueConflict(() =>
      executor
        .insertInto(OpenApiTagTableName)
        .values({
          _id: id,
          team_id: parsed.teamId,
          tmb_id: parsed.tmbId,
          name: parsed.name,
          normalized_name: parsed.normalizedName,
          type: parsed.type,
          order: parsed.order,
          create_time: createTime,
          update_time: updateTime
        })
        .execute()
    );

    return this.parseRow({
      _id: id,
      teamId: parsed.teamId,
      tmbId: parsed.tmbId,
      name: parsed.name,
      normalizedName: parsed.normalizedName,
      type: parsed.type,
      order: parsed.order,
      createTime,
      updateTime
    });
  }

  async updateByIdForMember({
    id,
    teamId,
    tmbId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    tmbId: string;
    data: UpdateOpenApiTagWriteInput;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    const executor = this.db(tx);
    const parsed = UpdateOpenApiTagWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedId === null || normalizedTeamId === null || normalizedTmbId === null) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const updateFields: OpenApiTagUpdateFields = {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.normalizedName !== undefined ? { normalized_name: parsed.normalizedName } : {}),
      ...(parsed.order !== undefined ? { order: parsed.order } : {}),
      update_time: parsed.updateTime ?? new Date()
    };

    const res = await this.withUniqueConflict(() =>
      executor
        .updateTable(OpenApiTagTableName)
        .set(updateFields)
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .where('tmb_id', '=', normalizedTmbId)
        .executeTakeFirst()
    );

    const matchedCount = Number(res.numUpdatedRows ?? 0n);
    const modifiedCount = Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
    return { matchedCount, modifiedCount };
  }

  async deleteByIdForMember({
    id,
    teamId,
    tmbId,
    tx
  }: {
    id: string;
    teamId: string;
    tmbId: string;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedId === null || normalizedTeamId === null || normalizedTmbId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(OpenApiTagTableName)
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('tmb_id', '=', normalizedTmbId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }
}
