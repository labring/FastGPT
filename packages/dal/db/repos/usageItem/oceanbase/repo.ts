import { sql, type InsertObject, type Kysely, type SqlBool } from 'kysely';
import type z from 'zod';
import {
  createEntityId,
  isValidEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase
} from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateUsageItemWriteSchema,
  IncrementUsageItemWriteSchema,
  UsageItemDomainReadSchema,
  UsageItemTrainingKeyReadSchema,
  type CreateUsageItemWriteInput,
  type IncrementUsageItemWriteInput,
  type UsageItemDomainDTO,
  type UsageItemRepository,
  type UsageItemTrainingKeyDTO
} from '../repo.type';
import { UsageItemTableName, type UsageItemDatabase, type UsageItemOceanBaseRow } from './table';

type ParsedIncrementUsageItem = z.output<typeof IncrementUsageItemWriteSchema>;

const toNullableNumber = (value: string | number | null): number | null =>
  value === null ? null : Number(value);

const matchesExistingModelId = (
  storedModelId: string | null,
  targetModelId: string | undefined
): boolean => {
  if (targetModelId === undefined) {
    return true;
  }
  if (storedModelId === null) {
    return false;
  }
  return isValidEntityId(targetModelId)
    ? storedModelId.toLowerCase() === targetModelId
    : storedModelId === targetModelId;
};

const buildInsertRowFromIncrement = (
  parsed: ParsedIncrementUsageItem
): InsertObject<UsageItemDatabase, typeof UsageItemTableName> => {
  const usedCacheReadTokens = getUsedCacheTokens(parsed.cacheReadTokensDelta);
  const usedCacheCreationTokens = getUsedCacheTokens(parsed.cacheCreationTokensDelta);
  return {
    _id: createEntityId(),
    team_id: parsed.teamId,
    usage_id: parsed.usageId,
    name: parsed.upsertName!,
    amount: parsed.amountDelta,
    item_type: parsed.itemType,
    time: parsed.occurredAt ?? sql<Date>`UTC_TIMESTAMP(3)`,
    input_tokens: parsed.inputTokensDelta ?? null,
    output_tokens: parsed.outputTokensDelta ?? null,
    total_tokens: null,
    cache_read_tokens: usedCacheReadTokens ?? null,
    cache_creation_tokens: usedCacheCreationTokens ?? null,
    chars_length: parsed.charsLengthDelta ? parsed.charsLengthDelta : null,
    duration: parsed.durationDelta ? parsed.durationDelta : null,
    pages: parsed.pagesDelta ? parsed.pagesDelta : null,
    count: parsed.countDelta ? parsed.countDelta : null,
    model_id: parsed.modelId ?? null,
    model: null
  };
};

/** UsageItem 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseUsageItemRepository
  extends OceanBaseRepositoryBase<
    UsageItemDatabase,
    typeof UsageItemTableName,
    typeof UsageItemDomainReadSchema
  >
  implements UsageItemRepository
{
  constructor({ runtime }: { runtime?: DbRuntime } = {}) {
    super({
      tableName: UsageItemTableName,
      readSchema: UsageItemDomainReadSchema,
      runtime
    });
  }

  private mapRow(row: UsageItemOceanBaseRow) {
    return {
      _id: row._id,
      teamId: row.team_id,
      usageId: row.usage_id,
      name: row.name,
      amount: row.amount,
      itemType: row.item_type,
      time: row.time,
      inputTokens: toNullableNumber(row.input_tokens),
      outputTokens: toNullableNumber(row.output_tokens),
      totalTokens: toNullableNumber(row.total_tokens),
      cacheReadTokens: toNullableNumber(row.cache_read_tokens),
      cacheCreationTokens: toNullableNumber(row.cache_creation_tokens),
      charsLength: toNullableNumber(row.chars_length),
      duration: row.duration,
      pages: toNullableNumber(row.pages),
      count: toNullableNumber(row.count),
      modelId: row.model_id,
      model: row.model
    };
  }

  private async executeIncrementOrUpsert(
    executor: Kysely<UsageItemDatabase>,
    parsed: ParsedIncrementUsageItem
  ): Promise<number> {
    const usedCacheReadTokens = getUsedCacheTokens(parsed.cacheReadTokensDelta);
    const usedCacheCreationTokens = getUsedCacheTokens(parsed.cacheCreationTokensDelta);
    const hasEntityModelId = parsed.modelId !== undefined && isValidEntityId(parsed.modelId);

    let updateQuery = executor
      .updateTable(UsageItemTableName)
      .set({
        amount: sql`COALESCE(${sql.ref('amount')}, 0) + ${parsed.amountDelta}`,
        ...(parsed.inputTokensDelta !== undefined
          ? {
              input_tokens: sql`COALESCE(${sql.ref('input_tokens')}, 0) + ${parsed.inputTokensDelta}`
            }
          : {}),
        ...(parsed.outputTokensDelta !== undefined
          ? {
              output_tokens: sql`COALESCE(${sql.ref('output_tokens')}, 0) + ${parsed.outputTokensDelta}`
            }
          : {}),
        ...(usedCacheReadTokens !== undefined
          ? {
              cache_read_tokens: sql`COALESCE(${sql.ref('cache_read_tokens')}, 0) + ${usedCacheReadTokens}`
            }
          : {}),
        ...(usedCacheCreationTokens !== undefined
          ? {
              cache_creation_tokens: sql`COALESCE(${sql.ref('cache_creation_tokens')}, 0) + ${usedCacheCreationTokens}`
            }
          : {}),
        ...(parsed.charsLengthDelta
          ? {
              chars_length: sql`COALESCE(${sql.ref('chars_length')}, 0) + ${parsed.charsLengthDelta}`
            }
          : {}),
        ...(parsed.durationDelta
          ? { duration: sql`COALESCE(${sql.ref('duration')}, 0) + ${parsed.durationDelta}` }
          : {}),
        ...(parsed.pagesDelta
          ? { pages: sql`COALESCE(${sql.ref('pages')}, 0) + ${parsed.pagesDelta}` }
          : {}),
        ...(parsed.countDelta
          ? { count: sql`COALESCE(${sql.ref('count')}, 0) + ${parsed.countDelta}` }
          : {})
      })
      .where('team_id', '=', parsed.teamId)
      .where('usage_id', '=', parsed.usageId)
      .where('item_type', '=', parsed.itemType);

    if (parsed.modelId !== undefined) {
      const targetModelId = parsed.modelId;
      updateQuery = hasEntityModelId
        ? updateQuery.where(sql<SqlBool>`LOWER(${sql.ref('model_id')}) = ${targetModelId}`)
        : updateQuery.where('model_id', '=', targetModelId);
    }

    const updateRes = await updateQuery.limit(1).executeTakeFirst();
    if (Number(updateRes?.numUpdatedRows ?? 0n) > 0) {
      return 1;
    }

    if (parsed.upsertName === undefined) {
      return 0;
    }

    const row = buildInsertRowFromIncrement(parsed);

    await this.withUniqueConflict(() =>
      executor.insertInto(UsageItemTableName).values(row).executeTakeFirst()
    );
    return 1;
  }

  private async insertItemChunks(
    executor: Kysely<UsageItemDatabase>,
    rows: readonly InsertObject<UsageItemDatabase, typeof UsageItemTableName>[]
  ): Promise<number> {
    let totalInserted = 0;
    for (const chunk of this.chunkBatch(rows, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const result = await this.withUniqueConflict(
        () => executor.insertInto(UsageItemTableName).values(chunk).executeTakeFirst(),
        { table: UsageItemTableName }
      );
      totalInserted += Number(result?.numInsertedOrUpdatedRows ?? 0n);
    }
    return totalInserted;
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateUsageItemWriteInput[] } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return 0;
    }

    const now = new Date();
    const rows: InsertObject<UsageItemDatabase, typeof UsageItemTableName>[] = items.map((item) => {
      const parsed = CreateUsageItemWriteSchema.parse(item);
      const cacheReadTokens = getUsedCacheTokens(parsed.cacheReadTokens);
      const cacheCreationTokens = getUsedCacheTokens(parsed.cacheCreationTokens);

      return {
        _id: parsed._id ?? createEntityId(),
        team_id: parsed.teamId,
        usage_id: parsed.usageId,
        name: parsed.name,
        amount: parsed.amount,
        item_type: parsed.itemType ?? null,
        time: parsed.time ?? now,
        input_tokens: parsed.inputTokens ?? null,
        output_tokens: parsed.outputTokens ?? null,
        total_tokens: parsed.totalTokens ?? null,
        cache_read_tokens: cacheReadTokens ?? null,
        cache_creation_tokens: cacheCreationTokens ?? null,
        chars_length: parsed.charsLength ?? null,
        duration: parsed.duration ?? null,
        pages: parsed.pages ?? null,
        count: parsed.count ?? null,
        model_id: parsed.modelId ?? null,
        model: parsed.model ?? null
      };
    });

    return this.insertItemChunks(executor, rows);
  }

  async listByUsageIds({
    teamId,
    usageIds,
    tx,
    useReadReplica
  }: { teamId: string; usageIds: readonly string[] } & DbReadOptions): Promise<
    UsageItemDomainDTO[]
  > {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return [];
    }
    const uniqueUsageIds = toUniqueEntityIds(usageIds);
    if (uniqueUsageIds.length === 0) {
      return [];
    }

    const allRows: UsageItemOceanBaseRow[] = [];
    for (const chunk of this.chunkBatch(uniqueUsageIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(UsageItemTableName)
        .selectAll()
        .where('team_id', '=', normalizedTeamId)
        .where('usage_id', 'in', chunk)
        .orderBy('_id', 'asc')
        .execute();
      allRows.push(...rows);
    }

    allRows.sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
    return this.parseList(allRows.map((row) => this.mapRow(row)));
  }

  async listTrainingKeysByUsageId({
    teamId,
    usageId,
    tx,
    useReadReplica
  }: { teamId: string; usageId: string } & DbReadOptions): Promise<UsageItemTrainingKeyDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedUsageId = this.tryNormalizeId(usageId);
    if (normalizedTeamId === null || normalizedUsageId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(UsageItemTableName)
      .select(['item_type', 'model_id'])
      .where('team_id', '=', normalizedTeamId)
      .where('usage_id', '=', normalizedUsageId)
      .execute();

    return this.parseList(
      rows.map((row) => ({
        itemType: row.item_type,
        modelId: row.model_id
      })),
      UsageItemTrainingKeyReadSchema
    );
  }

  async incrementOne({
    data,
    tx
  }: { data: IncrementUsageItemWriteInput } & DbWriteOptions): Promise<void> {
    const executor = this.db(tx);
    const parsed = IncrementUsageItemWriteSchema.parse(data);
    await this.executeIncrementOrUpsert(executor, parsed);
  }

  async bulkIncrement({
    items,
    tx
  }: { items: readonly IncrementUsageItemWriteInput[] } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return 0;
    }

    const parsedItems = items.map((item) => IncrementUsageItemWriteSchema.parse(item));

    // 检查是否存在同 (teamId, usageId, itemType) 键重叠，存在重叠或小批量直接按顺序语义处理。
    let hasScopeOverlap = false;
    const seenScopes = new Set<string>();
    for (const parsed of parsedItems) {
      const scopeKey = `${parsed.teamId}:${parsed.usageId}:${parsed.itemType}`;
      if (seenScopes.has(scopeKey)) {
        hasScopeOverlap = true;
        break;
      }
      seenScopes.add(scopeKey);
    }

    if (hasScopeOverlap || parsedItems.length <= 20) {
      let count = 0;
      for (const parsed of parsedItems) {
        count += await this.executeIncrementOrUpsert(executor, parsed);
      }
      return count;
    }

    // 互不重叠的大批量场景：先分片预检存量候选行，新行一次性 insertChunked 合批写入，命中行增量 UPDATE，避免逐条双往返 RTT。
    const uniqueUsageIds = Array.from(new Set(parsedItems.map((item) => item.usageId)));
    const existingByScope = new Map<string, Array<{ model_id: string | null }>>();
    for (const chunk of this.chunkBatch(uniqueUsageIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const existingRows = await executor
        .selectFrom(UsageItemTableName)
        .select(['team_id', 'usage_id', 'item_type', 'model_id'])
        .where('usage_id', 'in', chunk)
        .execute();
      for (const row of existingRows) {
        if (row.item_type === null) {
          continue;
        }
        const scopeKey = `${row.team_id}:${row.usage_id}:${row.item_type}`;
        const list = existingByScope.get(scopeKey);
        if (list !== undefined) {
          list.push({ model_id: row.model_id });
        } else {
          existingByScope.set(scopeKey, [{ model_id: row.model_id }]);
        }
      }
    }

    const toUpdateItems: ParsedIncrementUsageItem[] = [];
    const toInsertRows: InsertObject<UsageItemDatabase, typeof UsageItemTableName>[] = [];

    for (const parsed of parsedItems) {
      const scopeKey = `${parsed.teamId}:${parsed.usageId}:${parsed.itemType}`;
      const candidates = existingByScope.get(scopeKey) ?? [];
      const matched = candidates.some((candidate) =>
        matchesExistingModelId(candidate.model_id, parsed.modelId)
      );
      if (matched) {
        toUpdateItems.push(parsed);
      } else if (parsed.upsertName !== undefined) {
        toInsertRows.push(buildInsertRowFromIncrement(parsed));
      }
    }

    let count = 0;
    for (const item of toUpdateItems) {
      count += await this.executeIncrementOrUpsert(executor, item);
    }

    if (toInsertRows.length > 0) {
      count += await this.insertItemChunks(executor, toInsertRows);
    }

    return count;
  }
}
