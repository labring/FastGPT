import { sql, type Kysely } from 'kysely';
import z from 'zod';
import {
  createEntityId,
  EntityIdStringSchema,
  isValidEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn
} from '../../../oceanbase/base';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateOpenApiWriteSchema,
  OPEN_API_DEFAULT_MAX_USAGE_POINTS,
  OpenApiAppCleanupImpactReadSchema,
  OpenApiDomainReadSchema,
  OpenApiNameReadSchema,
  OpenApiTagKeyCountReadSchema,
  OpenApiTransferKeyReadSchema,
  UpdateOpenApiWriteSchema,
  type CreateOpenApiWriteInput,
  type OpenApiAppCleanupImpactDTO,
  type OpenApiDomainDTO,
  type OpenApiNameDTO,
  type OpenApiRepository,
  type OpenApiTagKeyCountDTO,
  type OpenApiTeamMemberPair,
  type OpenApiTransferKeyDTO,
  type UpdateOpenApiWriteInput
} from '../repo.type';
import {
  OpenApiKeyTagTableName,
  OpenApiTableName,
  type OpenApiDatabase,
  type OpenApiSelectableRow
} from './table';

const OPEN_API_PARENT_SELECT_COLUMNS = [
  `${OpenApiTableName}._id`,
  `${OpenApiTableName}.team_id`,
  `${OpenApiTableName}.tmb_id`,
  `${OpenApiTableName}.api_key`,
  `${OpenApiTableName}.type`,
  `${OpenApiTableName}.create_time`,
  `${OpenApiTableName}.last_used_time`,
  `${OpenApiTableName}.app_id`,
  `${OpenApiTableName}.app_name`,
  `${OpenApiTableName}.auth_proxy`,
  `${OpenApiTableName}.disabled`,
  `${OpenApiTableName}.name`,
  `${OpenApiTableName}.usage_points`,
  `${OpenApiTableName}.limit_config`
] as const;

const OPEN_API_DERIVED_SELECT_COLUMNS = [
  'p._id',
  'p.team_id',
  'p.tmb_id',
  'p.api_key',
  'p.type',
  'p.create_time',
  'p.last_used_time',
  'p.app_id',
  'p.app_name',
  'p.auth_proxy',
  'p.disabled',
  'p.name',
  'p.usage_points',
  'p.limit_config'
] as const;

type OpenApiUpdateFields = {
  name?: string;
  auth_proxy?: number;
  limit_config?: string;
};

type OpenApiJoinedRow = OpenApiSelectableRow & {
  tag_id: string | null;
};

const serializeLimitConfig = (limit: { expiredTime?: Date; maxUsagePoints: number }): string =>
  JSON.stringify({
    ...(limit.expiredTime !== undefined ? { expiredTime: limit.expiredTime.toISOString() } : {}),
    maxUsagePoints: limit.maxUsagePoints
  });

const mapLimitColumn = (raw: unknown): unknown => {
  const parsed = parseOceanBaseJsonColumn(raw);
  if (parsed === null || parsed === undefined) {
    return undefined;
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return parsed;
  }
  const rawExpiredTime = 'expiredTime' in parsed ? parsed.expiredTime : undefined;
  const expiredTime =
    typeof rawExpiredTime === 'string' ? new Date(rawExpiredTime) : rawExpiredTime;
  return {
    ...(expiredTime !== undefined ? { expiredTime } : {}),
    ...('maxUsagePoints' in parsed ? { maxUsagePoints: parsed.maxUsagePoints } : {})
  };
};

/** OpenAPI Key 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseOpenApiRepository
  extends OceanBaseRepositoryBase<
    OpenApiDatabase,
    typeof OpenApiTableName,
    typeof OpenApiDomainReadSchema
  >
  implements OpenApiRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: OpenApiTableName,
      readSchema: OpenApiDomainReadSchema,
      runtime
    });
  }

  private mapDomainRow(row: OpenApiSelectableRow, tagIds: readonly string[]) {
    return {
      _id: row._id,
      teamId: row.team_id,
      tmbId: row.tmb_id,
      apiKey: row.api_key,
      type: row.type,
      createTime: row.create_time,
      lastUsedTime: row.last_used_time,
      appId: row.app_id,
      appName: row.app_name,
      tagIds,
      authProxy: row.auth_proxy === null ? null : Boolean(row.auth_proxy),
      disabled: row.disabled === null ? null : Boolean(row.disabled),
      name: row.name,
      usagePoints: row.usage_points,
      limit: mapLimitColumn(row.limit_config)
    };
  }

  private collectJoinedRows(
    joinedRows: readonly OpenApiJoinedRow[]
  ): Array<ReturnType<OceanBaseOpenApiRepository['mapDomainRow']>> {
    const grouped: Array<{ parent: OpenApiSelectableRow; tagIds: string[] }> = [];
    const byId = new Map<string, { parent: OpenApiSelectableRow; tagIds: string[] }>();

    for (const row of joinedRows) {
      let entry = byId.get(row._id);
      if (entry === undefined) {
        entry = { parent: row, tagIds: [] };
        byId.set(row._id, entry);
        grouped.push(entry);
      }
      if (row.tag_id !== null) {
        entry.tagIds.push(row.tag_id);
      }
    }

    return grouped.map(({ parent, tagIds }) => this.mapDomainRow(parent, tagIds));
  }

  private buildValidMemberPairs(pairs: readonly OpenApiTeamMemberPair[]): OpenApiTeamMemberPair[] {
    const seen = new Set<string>();
    const result: OpenApiTeamMemberPair[] = [];
    for (const pair of pairs) {
      const normalizedTeamId = this.tryNormalizeId(pair.teamId);
      const normalizedTmbId = this.tryNormalizeId(pair.tmbId);
      if (normalizedTeamId === null || normalizedTmbId === null) {
        continue;
      }
      const dedupeKey = `${normalizedTeamId}:${normalizedTmbId}`;
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);
      result.push({ teamId: normalizedTeamId, tmbId: normalizedTmbId });
    }
    return result;
  }

  private async deleteKeysInBatches({
    executor,
    selectBatchIds
  }: {
    executor: Kysely<OpenApiDatabase>;
    selectBatchIds: (batchSize: number) => Promise<string[]>;
  }): Promise<number> {
    let deleted = 0;
    const batchSize = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;

    while (true) {
      const keyIds = await selectBatchIds(batchSize);
      if (keyIds.length === 0) {
        break;
      }
      await executor.deleteFrom(OpenApiKeyTagTableName).where('key_id', 'in', keyIds).execute();
      const res = await executor
        .deleteFrom(OpenApiTableName)
        .where('_id', 'in', keyIds)
        .executeTakeFirst();
      deleted += Number(res.numDeletedRows ?? 0n);
      if (keyIds.length < batchSize) {
        break;
      }
    }

    return deleted;
  }

  async findByApiKey({
    apiKey,
    tx,
    useReadReplica
  }: { apiKey: string } & DbReadOptions): Promise<OpenApiDomainDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (!apiKey) {
      return null;
    }

    const joinedRows = await executor
      .selectFrom((eb) =>
        eb
          .selectFrom(OpenApiTableName)
          .select(OPEN_API_PARENT_SELECT_COLUMNS)
          .where('api_key', '=', apiKey)
          .limit(1)
          .as('p')
      )
      .leftJoin(OpenApiKeyTagTableName, `${OpenApiKeyTagTableName}.key_id`, 'p._id')
      .select([...OPEN_API_DERIVED_SELECT_COLUMNS, `${OpenApiKeyTagTableName}.tag_id`])
      .orderBy(`${OpenApiKeyTagTableName}.seq`, 'asc')
      .orderBy(`${OpenApiKeyTagTableName}.tag_id`, 'asc')
      .execute();

    const mapped = this.collectJoinedRows(joinedRows)[0];
    return this.parseNullable(mapped);
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<OpenApiDomainDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const joinedRows = await executor
      .selectFrom(OpenApiTableName)
      .leftJoin(
        OpenApiKeyTagTableName,
        `${OpenApiKeyTagTableName}.key_id`,
        `${OpenApiTableName}._id`
      )
      .select([...OPEN_API_PARENT_SELECT_COLUMNS, `${OpenApiKeyTagTableName}.tag_id`])
      .where(`${OpenApiTableName}._id`, '=', normalizedId)
      .orderBy(`${OpenApiKeyTagTableName}.seq`, 'asc')
      .orderBy(`${OpenApiKeyTagTableName}.tag_id`, 'asc')
      .execute();

    const mapped = this.collectJoinedRows(joinedRows)[0];
    return this.parseNullable(mapped);
  }

  async findByIdInTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<OpenApiDomainDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const joinedRows = await executor
      .selectFrom(OpenApiTableName)
      .leftJoin(
        OpenApiKeyTagTableName,
        `${OpenApiKeyTagTableName}.key_id`,
        `${OpenApiTableName}._id`
      )
      .select([...OPEN_API_PARENT_SELECT_COLUMNS, `${OpenApiKeyTagTableName}.tag_id`])
      .where(`${OpenApiTableName}._id`, '=', normalizedId)
      .where(`${OpenApiTableName}.team_id`, '=', normalizedTeamId)
      .orderBy(`${OpenApiKeyTagTableName}.seq`, 'asc')
      .orderBy(`${OpenApiKeyTagTableName}.tag_id`, 'asc')
      .execute();

    const mapped = this.collectJoinedRows(joinedRows)[0];
    return this.parseNullable(mapped);
  }

  async findNamesByTeamAndIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<OpenApiNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validIds = toUniqueEntityIds(ids);
    if (normalizedTeamId === null || validIds.length === 0) {
      return [];
    }

    const results: OpenApiNameDTO[] = [];
    for (const chunk of this.chunkBatch(validIds)) {
      const rows = await executor
        .selectFrom(OpenApiTableName)
        .select(['_id', 'name'])
        .where('team_id', '=', normalizedTeamId)
        .where('_id', 'in', chunk)
        .execute();
      for (const item of this.parseList(rows, OpenApiNameReadSchema)) {
        results.push(item);
      }
    }
    return results;
  }

  async listForManage({
    teamId,
    type,
    tmbId,
    appId,
    tags,
    tx,
    useReadReplica
  }: {
    teamId: string;
    type: ApiKeyTypeEnum;
    tmbId?: string;
    appId?: string;
    tags?: readonly string[];
  } & DbReadOptions): Promise<OpenApiDomainDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }

    let query = executor
      .selectFrom(OpenApiTableName)
      .leftJoin(
        OpenApiKeyTagTableName,
        `${OpenApiKeyTagTableName}.key_id`,
        `${OpenApiTableName}._id`
      )
      .select([...OPEN_API_PARENT_SELECT_COLUMNS, `${OpenApiKeyTagTableName}.tag_id`])
      .where(`${OpenApiTableName}.team_id`, '=', normalizedTeamId)
      .where(`${OpenApiTableName}.type`, '=', type);

    if (tmbId !== undefined) {
      const normalizedTmbId = this.tryNormalizeId(tmbId);
      if (normalizedTmbId === null) {
        return [];
      }
      query = query.where(`${OpenApiTableName}.tmb_id`, '=', normalizedTmbId);
    }

    if (appId !== undefined) {
      const normalizedAppId = this.tryNormalizeId(appId);
      if (normalizedAppId === null) {
        return [];
      }
      query = query.where(`${OpenApiTableName}.app_id`, '=', normalizedAppId);
    }

    if (tags !== undefined && tags.length > 0) {
      const normalizedTags = tags.map((tagId) => tagId.trim()).filter(Boolean);
      if (normalizedTags.length !== tags.length || !normalizedTags.every(isValidEntityId)) {
        return [];
      }
      const uniqueTagIds = toUniqueEntityIds(normalizedTags);
      for (const tagChunk of this.chunkBatch(uniqueTagIds)) {
        query = query.where(`${OpenApiTableName}._id`, 'in', (eb) =>
          eb
            .selectFrom(OpenApiKeyTagTableName)
            .select('key_id')
            .where('tag_id', 'in', tagChunk)
            .groupBy('key_id')
            .having(sql`COUNT(DISTINCT ${sql.ref('tag_id')})`, '=', tagChunk.length)
        );
      }
    }

    const joinedRows = await query
      .orderBy(`${OpenApiTableName}._id`, 'desc')
      .orderBy(`${OpenApiKeyTagTableName}.seq`, 'asc')
      .orderBy(`${OpenApiKeyTagTableName}.tag_id`, 'asc')
      .execute();

    if (joinedRows.length === 0) {
      return [];
    }

    return this.parseList(this.collectJoinedRows(joinedRows));
  }

  async countForCreateQuota({
    teamId,
    type,
    appId,
    tmbId,
    excludeDisabled,
    tx,
    useReadReplica
  }: {
    teamId: string;
    type: ApiKeyTypeEnum;
    appId?: string;
    tmbId?: string;
    excludeDisabled?: boolean;
  } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    let query = executor
      .selectFrom(OpenApiTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', type);

    if (appId !== undefined) {
      const normalizedAppId = this.tryNormalizeId(appId);
      if (normalizedAppId === null) {
        return 0;
      }
      query = query.where('app_id', '=', normalizedAppId);
    }

    if (tmbId !== undefined) {
      const normalizedTmbId = this.tryNormalizeId(tmbId);
      if (normalizedTmbId === null) {
        return 0;
      }
      query = query.where('tmb_id', '=', normalizedTmbId);
    }

    if (excludeDisabled) {
      query = query.where((eb) => eb.or([eb('disabled', 'is', null), eb('disabled', '!=', 1)]));
    }

    const row = await query.executeTakeFirstOrThrow();
    return Number(row.count);
  }

  async findAppKeysForTransfer({
    teamId,
    tmbIds,
    appIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbIds: readonly string[];
    appIds?: readonly string[];
  } & DbReadOptions): Promise<OpenApiTransferKeyDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validTmbIds = toUniqueEntityIds(tmbIds);
    if (normalizedTeamId === null || validTmbIds.length === 0) {
      return [];
    }

    const mapTransferRows = (
      rows: Array<{ _id: string; name: string | null; app_id: string | null; tmb_id: string }>
    ) =>
      rows.map((row) => ({
        _id: row._id,
        name: row.name,
        appId: row.app_id,
        tmbId: row.tmb_id
      }));

    if (appIds === undefined) {
      const results: OpenApiTransferKeyDTO[] = [];
      for (const tmbChunk of this.chunkBatch(validTmbIds)) {
        const rows = await executor
          .selectFrom(OpenApiTableName)
          .select(['_id', 'name', 'app_id', 'tmb_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('type', '=', ApiKeyTypeEnum.app)
          .where('tmb_id', 'in', tmbChunk)
          .execute();
        for (const item of this.parseList(mapTransferRows(rows), OpenApiTransferKeyReadSchema)) {
          results.push(item);
        }
      }
      return results;
    }

    const validAppIds = toUniqueEntityIds(appIds);
    if (validAppIds.length === 0) {
      return [];
    }

    const results: OpenApiTransferKeyDTO[] = [];
    for (const tmbChunk of this.chunkBatch(validTmbIds)) {
      for (const appChunk of this.chunkBatch(validAppIds)) {
        const rows = await executor
          .selectFrom(OpenApiTableName)
          .select(['_id', 'name', 'app_id', 'tmb_id'])
          .where('team_id', '=', normalizedTeamId)
          .where('type', '=', ApiKeyTypeEnum.app)
          .where('tmb_id', 'in', tmbChunk)
          .where('app_id', 'in', appChunk)
          .execute();
        for (const item of this.parseList(mapTransferRows(rows), OpenApiTransferKeyReadSchema)) {
          results.push(item);
        }
      }
    }
    return results;
  }

  async create({
    data,
    tx
  }: { data: CreateOpenApiWriteInput } & DbWriteOptions): Promise<OpenApiDomainDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreateOpenApiWriteSchema.parse(data);
    const id = parsed._id ?? createEntityId();
    const createTime = parsed.createTime ?? new Date();
    const uniqueTagIds = toUniqueEntityIds(parsed.tagIds);
    // 1:1 对齐 Mongoose schema 默认行为：新建 Key 即使省略 limit 也补齐 { maxUsagePoints: -1 }
    const effectiveLimit = {
      ...(parsed.limit?.expiredTime !== undefined ? { expiredTime: parsed.limit.expiredTime } : {}),
      maxUsagePoints: parsed.limit?.maxUsagePoints ?? OPEN_API_DEFAULT_MAX_USAGE_POINTS
    };

    const insertParent = async (exec: Kysely<OpenApiDatabase>) => {
      await this.withUniqueConflict(() =>
        exec
          .insertInto(OpenApiTableName)
          .values({
            _id: id,
            team_id: parsed.teamId,
            tmb_id: parsed.tmbId,
            api_key: parsed.apiKey,
            type: parsed.type,
            create_time: createTime,
            last_used_time: parsed.lastUsedTime ?? null,
            app_id: parsed.appId ?? null,
            app_name: null,
            auth_proxy: parsed.authProxy ? 1 : 0,
            disabled: parsed.disabled ? 1 : 0,
            name: parsed.name,
            usage_points: parsed.usagePoints,
            limit_config: serializeLimitConfig(effectiveLimit)
          })
          .execute()
      );
    };

    if (uniqueTagIds.length === 0) {
      await insertParent(writeTx.executor);
    } else {
      await writeTx.run(async (exec, activeTx) => {
        await insertParent(exec);
        await this.insertChunked({
          table: OpenApiKeyTagTableName,
          rows: uniqueTagIds.map((tagId, seq) => ({
            key_id: id,
            tag_id: tagId,
            seq
          })),
          tx: activeTx
        });
      });
    }

    return this.parseRow({
      _id: id,
      teamId: parsed.teamId,
      tmbId: parsed.tmbId,
      apiKey: parsed.apiKey,
      type: parsed.type,
      createTime,
      lastUsedTime: parsed.lastUsedTime,
      appId: parsed.appId,
      tagIds: uniqueTagIds,
      authProxy: parsed.authProxy,
      disabled: parsed.disabled,
      name: parsed.name,
      usagePoints: parsed.usagePoints,
      limit: effectiveLimit
    });
  }

  async updateById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    data: UpdateOpenApiWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateOpenApiWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return false;
    }

    const updateFields: OpenApiUpdateFields = {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.authProxy !== undefined ? { auth_proxy: parsed.authProxy ? 1 : 0 } : {}),
      ...(parsed.limit !== undefined
        ? {
            limit_config: serializeLimitConfig({
              ...(parsed.limit.expiredTime !== undefined
                ? { expiredTime: parsed.limit.expiredTime }
                : {}),
              maxUsagePoints: parsed.limit.maxUsagePoints ?? OPEN_API_DEFAULT_MAX_USAGE_POINTS
            })
          }
        : {})
    };

    if (parsed.tagIds === undefined) {
      const res = await writeTx.executor
        .updateTable(OpenApiTableName)
        .set(updateFields)
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .executeTakeFirst();
      return Number(res.numUpdatedRows ?? 0n) === 1;
    }

    const uniqueTagIds = toUniqueEntityIds(parsed.tagIds);
    return writeTx.run(async (exec, activeTx) => {
      const existing = await exec
        .selectFrom(OpenApiTableName)
        .select('_id')
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (existing === undefined) {
        return false;
      }

      if (Object.keys(updateFields).length > 0) {
        await exec
          .updateTable(OpenApiTableName)
          .set(updateFields)
          .where('_id', '=', normalizedId)
          .where('team_id', '=', normalizedTeamId)
          .executeTakeFirst();
      }

      await exec.deleteFrom(OpenApiKeyTagTableName).where('key_id', '=', normalizedId).execute();
      if (uniqueTagIds.length > 0) {
        await this.insertChunked({
          table: OpenApiKeyTagTableName,
          rows: uniqueTagIds.map((tagId, seq) => ({
            key_id: normalizedId,
            tag_id: tagId,
            seq
          })),
          tx: activeTx
        });
      }

      return true;
    });
  }

  async transferAppKeyOwner({
    id,
    teamId,
    expectedTmbId,
    expectedAppId,
    nextTmbId,
    tx
  }: {
    id: string;
    teamId: string;
    expectedTmbId: string;
    expectedAppId: string;
    nextTmbId: string;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validNextTmbId = EntityIdStringSchema.parse(nextTmbId);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedExpectedTmbId = this.tryNormalizeId(expectedTmbId);
    const normalizedExpectedAppId = this.tryNormalizeId(expectedAppId);
    if (
      normalizedId === null ||
      normalizedTeamId === null ||
      normalizedExpectedTmbId === null ||
      normalizedExpectedAppId === null
    ) {
      return false;
    }

    const res = await executor
      .updateTable(OpenApiTableName)
      .set({ tmb_id: validNextTmbId })
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .where('type', '=', ApiKeyTypeEnum.app)
      .where('tmb_id', '=', normalizedExpectedTmbId)
      .where('app_id', '=', normalizedExpectedAppId)
      .limit(1)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async touchLastUsedTime({
    id,
    lastUsedTime,
    tx
  }: { id: string; lastUsedTime?: Date } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const parsedTime =
      lastUsedTime !== undefined ? PersistedDateSchema.parse(lastUsedTime) : new Date();
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(OpenApiTableName)
      .set({ last_used_time: parsedTime })
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async incrementUsagePointsByApiKey({
    apiKey,
    delta,
    tx
  }: { apiKey: string; delta: number } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validDelta = z.number().parse(delta);
    if (!apiKey) {
      return false;
    }

    const res = await executor
      .updateTable(OpenApiTableName)
      .set({
        usage_points: sql<number>`COALESCE(${sql.ref('usage_points')}, 0) + ${validDelta}`
      })
      .where('api_key', '=', apiKey)
      .limit(1)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async disablePersonalKeysByMembers({
    teamId,
    tmbIds,
    tx
  }: { teamId: string; tmbIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validTmbIds = toUniqueEntityIds(tmbIds);
    if (normalizedTeamId === null || validTmbIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(validTmbIds)) {
      const res = await executor
        .updateTable(OpenApiTableName)
        .set({ disabled: 1 })
        .where('team_id', '=', normalizedTeamId)
        .where('tmb_id', 'in', chunk)
        // 显式兼容 type IS NULL 与 disabled IS NULL 的历史脏行，对齐 Mongo $ne 语义。
        .where((eb) => eb.or([eb('type', 'is', null), eb('type', '!=', ApiKeyTypeEnum.app)]))
        .where((eb) => eb.or([eb('disabled', 'is', null), eb('disabled', '!=', 1)]))
        .executeTakeFirst();
      modified += Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
    }
    return modified;
  }

  async deleteById({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return 0;
    }

    return writeTx.run(async (exec) => {
      const target = await exec
        .selectFrom(OpenApiTableName)
        .select('_id')
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (target === undefined) {
        return 0;
      }

      await exec.deleteFrom(OpenApiKeyTagTableName).where('key_id', '=', normalizedId).execute();
      const res = await exec
        .deleteFrom(OpenApiTableName)
        .where('_id', '=', normalizedId)
        .where('team_id', '=', normalizedTeamId)
        .executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    });
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    return writeTx.run((exec) =>
      this.deleteKeysInBatches({
        executor: exec,
        selectBatchIds: async (batchSize) => {
          const rows = await exec
            .selectFrom(OpenApiTableName)
            .select('_id')
            .where('team_id', '=', normalizedTeamId)
            .limit(batchSize)
            .forUpdate()
            .execute();
          return rows.map((row) => row._id);
        }
      })
    );
  }

  async deleteAppKeysByApps({
    teamId,
    appIds,
    tx
  }: { teamId: string; appIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return 0;
    }

    return writeTx.run(async (exec) => {
      let deleted = 0;
      for (const appChunk of this.chunkBatch(validAppIds)) {
        deleted += await this.deleteKeysInBatches({
          executor: exec,
          selectBatchIds: async (batchSize) => {
            const rows = await exec
              .selectFrom(OpenApiTableName)
              .select('_id')
              .where('team_id', '=', normalizedTeamId)
              .where('type', '=', ApiKeyTypeEnum.app)
              .where('app_id', 'in', appChunk)
              .limit(batchSize)
              .forUpdate()
              .execute();
            return rows.map((row) => row._id);
          }
        });
      }
      return deleted;
    });
  }

  async unsetDefaultAppByApps({
    teamId,
    appIds,
    tx
  }: { teamId: string; appIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(validAppIds)) {
      const res = await executor
        .updateTable(OpenApiTableName)
        .set({ app_id: null, app_name: null })
        .where('team_id', '=', normalizedTeamId)
        .where('type', '=', ApiKeyTypeEnum.personal)
        .where('app_id', 'is not', null)
        .where(sql<string>`LOWER(${sql.ref('app_id')})`, 'in', chunk)
        .executeTakeFirst();
      modified += Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
    }
    return modified;
  }

  async countAppCleanupImpactByApps({
    teamId,
    appIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appIds: readonly string[];
  } & DbReadOptions): Promise<OpenApiAppCleanupImpactDTO> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return { appKeyCount: 0, appKeyTagCount: 0, personalKeyCount: 0 };
    }

    let appKeyCount = 0;
    let appKeyTagCount = 0;
    let personalKeyCount = 0;
    for (const chunk of this.chunkBatch(validAppIds)) {
      const appKeyRow = await executor
        .selectFrom(OpenApiTableName)
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('team_id', '=', normalizedTeamId)
        .where('type', '=', ApiKeyTypeEnum.app)
        .where('app_id', 'in', chunk)
        .executeTakeFirstOrThrow();
      const appKeyTagRow = await executor
        .selectFrom(OpenApiKeyTagTableName)
        .innerJoin(OpenApiTableName, `${OpenApiKeyTagTableName}.key_id`, `${OpenApiTableName}._id`)
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where(`${OpenApiTableName}.team_id`, '=', normalizedTeamId)
        .where(`${OpenApiTableName}.type`, '=', ApiKeyTypeEnum.app)
        .where(`${OpenApiTableName}.app_id`, 'in', chunk)
        .executeTakeFirstOrThrow();
      const personalKeyRow = await executor
        .selectFrom(OpenApiTableName)
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('team_id', '=', normalizedTeamId)
        .where('type', '=', ApiKeyTypeEnum.personal)
        .where('app_id', 'is not', null)
        .where(sql<string>`LOWER(${sql.ref('app_id')})`, 'in', chunk)
        .executeTakeFirstOrThrow();
      appKeyCount += Number(appKeyRow.count);
      appKeyTagCount += Number(appKeyTagRow.count);
      personalKeyCount += Number(personalKeyRow.count);
    }

    return this.parseRow(
      { appKeyCount, appKeyTagCount, personalKeyCount },
      OpenApiAppCleanupImpactReadSchema
    );
  }

  async countPersonalKeysByTagIds({
    teamId,
    tmbId,
    tagIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId: string;
    tagIds: readonly string[];
  } & DbReadOptions): Promise<OpenApiTagKeyCountDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    const validTagIds = toUniqueEntityIds(tagIds);
    if (normalizedTeamId === null || normalizedTmbId === null || validTagIds.length === 0) {
      return [];
    }

    const counts: OpenApiTagKeyCountDTO[] = [];
    for (const chunk of this.chunkBatch(validTagIds)) {
      const rows = await executor
        .selectFrom(OpenApiKeyTagTableName)
        .innerJoin(OpenApiTableName, `${OpenApiKeyTagTableName}.key_id`, `${OpenApiTableName}._id`)
        .select([
          `${OpenApiKeyTagTableName}.tag_id as tagId`,
          (eb) => eb.fn.count<string>(`${OpenApiKeyTagTableName}.key_id`).distinct().as('count')
        ])
        .where(`${OpenApiTableName}.team_id`, '=', normalizedTeamId)
        .where(`${OpenApiTableName}.tmb_id`, '=', normalizedTmbId)
        .where(`${OpenApiTableName}.type`, '=', ApiKeyTypeEnum.personal)
        .where(`${OpenApiKeyTagTableName}.tag_id`, 'in', chunk)
        .groupBy(`${OpenApiKeyTagTableName}.tag_id`)
        .execute();

      for (const item of this.parseList(
        rows.map((row) => ({ tagId: row.tagId, count: Number(row.count) })),
        OpenApiTagKeyCountReadSchema
      )) {
        counts.push(item);
      }
    }
    return counts;
  }

  async unbindTagFromPersonalKeys({
    teamId,
    tmbId,
    tagId,
    tx
  }: { teamId: string; tmbId: string; tagId: string } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    const normalizedTagId = this.tryNormalizeId(tagId);
    if (normalizedTeamId === null || normalizedTmbId === null || normalizedTagId === null) {
      return 0;
    }

    return writeTx.run(async (exec) => {
      let modified = 0;
      const batchSize = DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;

      while (true) {
        const matched = await exec
          .selectFrom(OpenApiKeyTagTableName)
          .innerJoin(
            OpenApiTableName,
            `${OpenApiKeyTagTableName}.key_id`,
            `${OpenApiTableName}._id`
          )
          .select(`${OpenApiKeyTagTableName}.key_id as keyId`)
          .where(`${OpenApiTableName}.team_id`, '=', normalizedTeamId)
          .where(`${OpenApiTableName}.tmb_id`, '=', normalizedTmbId)
          .where(`${OpenApiTableName}.type`, '=', ApiKeyTypeEnum.personal)
          .where(`${OpenApiKeyTagTableName}.tag_id`, '=', normalizedTagId)
          .limit(batchSize)
          .forUpdate()
          .execute();

        if (matched.length === 0) {
          break;
        }
        const keyIds = matched.map((row) => row.keyId);
        const res = await exec
          .deleteFrom(OpenApiKeyTagTableName)
          .where('tag_id', '=', normalizedTagId)
          .where('key_id', 'in', keyIds)
          .executeTakeFirst();
        modified += Number(res.numDeletedRows ?? 0n);

        if (matched.length < batchSize) {
          break;
        }
      }

      return modified;
    });
  }

  async deleteByTeamMemberPairs({
    pairs,
    tx
  }: { pairs: readonly OpenApiTeamMemberPair[] } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const validPairs = this.buildValidMemberPairs(pairs);
    if (validPairs.length === 0) {
      return 0;
    }

    return writeTx.run(async (exec) => {
      let deleted = 0;
      for (const batch of this.chunkBatch(validPairs)) {
        deleted += await this.deleteKeysInBatches({
          executor: exec,
          selectBatchIds: async (batchSize) => {
            const rows = await exec
              .selectFrom(OpenApiTableName)
              .select('_id')
              .where((eb) =>
                eb.or(
                  batch.map((pair) =>
                    eb.and([eb('team_id', '=', pair.teamId), eb('tmb_id', '=', pair.tmbId)])
                  )
                )
              )
              .limit(batchSize)
              .forUpdate()
              .execute();
            return rows.map((row) => row._id);
          }
        });
      }
      return deleted;
    });
  }

  async countByTeamMemberPairs({
    pairs,
    tx,
    useReadReplica
  }: { pairs: readonly OpenApiTeamMemberPair[] } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const validPairs = this.buildValidMemberPairs(pairs);
    if (validPairs.length === 0) {
      return 0;
    }

    let total = 0;
    for (const batch of this.chunkBatch(validPairs)) {
      const row = await executor
        .selectFrom(OpenApiTableName)
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where((eb) =>
          eb.or(
            batch.map((pair) =>
              eb.and([eb('team_id', '=', pair.teamId), eb('tmb_id', '=', pair.tmbId)])
            )
          )
        )
        .executeTakeFirstOrThrow();
      total += Number(row.count);
    }
    return total;
  }
}
