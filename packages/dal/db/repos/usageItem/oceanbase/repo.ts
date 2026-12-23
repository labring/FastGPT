import { sql, type InsertObject, type Kysely, type RawBuilder, type SqlBool } from 'kysely';
import type z from 'zod';
import {
  createEntityId,
  isValidEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { getUsedCacheTokens } from '@fastgpt/global/support/wallet/usage/tools';
import {
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  OceanBaseRepositoryBase,
  sqlBinaryEq,
  sqlOceanBaseBinary,
  sqlOceanBaseNullableUtf8Bin,
  sqlOceanBaseUtf8Bin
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

/** 明细领域视图显式投影列。 */
const USAGE_ITEM_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'usage_id',
  'name',
  'amount',
  'item_type',
  'time',
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cache_read_tokens',
  'cache_creation_tokens',
  'chars_length',
  'duration',
  'pages',
  'count',
  'model_id',
  'related_object_type',
  'related_object_id',
  'multiple_models',
  'model'
] as const;

type UsageItemSelectedRow = Pick<UsageItemOceanBaseRow, (typeof USAGE_ITEM_SELECT_COLUMNS)[number]>;

/** 与 Mongo `usageItem/mongo/schema.ts` 的 `USAGE_ITEM_TTL_SECONDS` 保持 360 天等价。 */
const USAGE_ITEM_TTL_SECONDS = 360 * 24 * 60 * 60;

/** 保留无时间历史明细语义（Mongo TTL 不回收缺失或 `null` 时间字段的文档）。 */
const notExpiredUsageItemPredicate = (): RawBuilder<SqlBool> =>
  sql<SqlBool>`(${sql.ref('time')} IS NULL OR ${sql.ref('time')} > DATE_SUB(UTC_TIMESTAMP(3), INTERVAL ${sql.raw(String(USAGE_ITEM_TTL_SECONDS))} SECOND))`;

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
    _id: parsed.summaryId ?? createEntityId(),
    team_id: parsed.teamId,
    usage_id: parsed.usageId,
    name: sqlOceanBaseUtf8Bin(parsed.upsertName!),
    amount: parsed.amountDelta,
    item_type: parsed.itemType,
    time: parsed.occurredAt ?? sql<Date>`UTC_TIMESTAMP(3)`,
    input_tokens: parsed.inputTokensDelta ?? null,
    output_tokens: parsed.outputTokensDelta ?? null,
    related_object_type: parsed.relatedObjectType ?? null,
    related_object_id: sqlOceanBaseNullableUtf8Bin(parsed.relatedObjectId),
    multiple_models: parsed.multipleModels ? 1 : null,
    total_tokens: parsed.totalTokensDelta ?? null,
    cache_read_tokens: usedCacheReadTokens ?? null,
    cache_creation_tokens: usedCacheCreationTokens ?? null,
    chars_length: parsed.charsLengthDelta ?? null,
    duration: parsed.durationDelta ?? null,
    pages: parsed.pagesDelta ?? null,
    count: parsed.countDelta ?? null,
    model_id: sqlOceanBaseNullableUtf8Bin(parsed.modelId ?? parsed.summaryModelId ?? null),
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

  private mapRow(row: UsageItemSelectedRow) {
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
      relatedObjectType: row.related_object_type,
      relatedObjectId: row.related_object_id,
      multipleModels: row.multiple_models ? true : undefined,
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

    // 首次不同模型即进入多模型状态。判定同时兼容 SQL 使用原值或从左到右求值。
    const mixed = parsed.multipleModels
      ? sql`1`
      : parsed.summaryModelId !== undefined
        ? sql`(multiple_models = 1 OR (model_id IS NOT NULL AND CAST(model_id AS BINARY) <> ${sqlOceanBaseBinary(parsed.summaryModelId)}))`
        : undefined;
    let updateQuery = executor
      .updateTable(UsageItemTableName)
      .set({
        ...(mixed
          ? {
              multiple_models: sql<number | null>`CASE WHEN ${mixed} THEN 1 ELSE NULL END`,
              model: sql<string | null>`CASE WHEN ${mixed} THEN NULL ELSE model END`,
              model_id: sql<
                string | null
              >`CASE WHEN ${mixed} THEN NULL ELSE ${sqlOceanBaseNullableUtf8Bin(parsed.summaryModelId)} END`
            }
          : {}),
        amount: sql`COALESCE(${sql.ref('amount')}, 0) + ${parsed.amountDelta}`,
        ...(parsed.upsertName !== undefined
          ? {
              // 对齐 Mongo `$ifNull`：仅在旧行 name/time 为 NULL 时补齐，不覆盖已有值（含空串 name）。
              name: sql`COALESCE(${sql.ref('name')}, ${sqlOceanBaseUtf8Bin(parsed.upsertName)})`,
              time:
                parsed.occurredAt !== undefined
                  ? sql`COALESCE(${sql.ref('time')}, ${parsed.occurredAt})`
                  : sql`COALESCE(${sql.ref('time')}, UTC_TIMESTAMP(3))`
            }
          : {}),
        ...(parsed.totalTokensDelta !== undefined
          ? { total_tokens: sql`COALESCE(total_tokens,0) + ${parsed.totalTokensDelta}` }
          : {}),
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
        ...(parsed.charsLengthDelta !== undefined
          ? {
              chars_length: sql`COALESCE(${sql.ref('chars_length')}, 0) + ${parsed.charsLengthDelta}`
            }
          : {}),
        ...(parsed.durationDelta !== undefined
          ? { duration: sql`COALESCE(${sql.ref('duration')}, 0) + ${parsed.durationDelta}` }
          : {}),
        ...(parsed.pagesDelta !== undefined
          ? { pages: sql`COALESCE(${sql.ref('pages')}, 0) + ${parsed.pagesDelta}` }
          : {}),
        ...(parsed.countDelta !== undefined
          ? { count: sql`COALESCE(${sql.ref('count')}, 0) + ${parsed.countDelta}` }
          : {})
      })
      .where('team_id', '=', parsed.teamId)
      .where('usage_id', '=', parsed.usageId)
      .where('item_type', '=', parsed.itemType)
      .where(notExpiredUsageItemPredicate());

    if (parsed.summaryId) updateQuery = updateQuery.where('_id', '=', parsed.summaryId);
    if (parsed.relatedObjectType && parsed.relatedObjectId)
      updateQuery = updateQuery
        .where('related_object_type', '=', parsed.relatedObjectType)
        .where(sqlBinaryEq('related_object_id', parsed.relatedObjectId));
    if (parsed.modelId !== undefined) {
      const targetModelId = parsed.modelId;
      // 24-hex ID 保留大小写不敏感匹配，同时用原始字节比较阻止 utf8mb4_bin 的 PAD SPACE 忽略尾空格。
      updateQuery = hasEntityModelId
        ? updateQuery.where(
            sql<SqlBool>`CAST(LOWER(${sql.ref('model_id')}) AS BINARY) = ${sqlOceanBaseBinary(targetModelId)}`
          )
        : updateQuery.where(sqlBinaryEq('model_id', targetModelId));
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

  async createMany({
    items,
    tx
  }: { items: readonly CreateUsageItemWriteInput[] } & DbWriteOptions): Promise<number> {
    // 由 insertChunked 首行绑定唯一执行器后再惰性校验构行，确保外方言 tx 优先拒绝且仅解析会话一次。
    return this.insertChunked({
      tx,
      rows: () => {
        if (items.length === 0) {
          return [];
        }
        const now = new Date();
        return items.map((item) => {
          const parsed = CreateUsageItemWriteSchema.parse(item);
          const cacheReadTokens = getUsedCacheTokens(parsed.cacheReadTokens);
          const cacheCreationTokens = getUsedCacheTokens(parsed.cacheCreationTokens);

          return {
            _id: parsed._id ?? createEntityId(),
            team_id: parsed.teamId ?? null,
            related_object_type: parsed.relatedObjectType ?? null,
            related_object_id: sqlOceanBaseNullableUtf8Bin(parsed.relatedObjectId),
            multiple_models: parsed.multipleModels ? 1 : null,
            usage_id: parsed.usageId,
            name: sqlOceanBaseUtf8Bin(parsed.name),
            amount: parsed.amount ?? null,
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
            model_id: sqlOceanBaseNullableUtf8Bin(parsed.modelId ?? null),
            model: sqlOceanBaseNullableUtf8Bin(parsed.model ?? null)
          };
        });
      }
    });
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

    const allRows: UsageItemSelectedRow[] = [];
    for (const chunk of this.chunkBatch(uniqueUsageIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(UsageItemTableName)
        .select(USAGE_ITEM_SELECT_COLUMNS)
        .where('team_id', '=', normalizedTeamId)
        .where('usage_id', 'in', chunk)
        .where(notExpiredUsageItemPredicate())
        .orderBy('_id', 'asc')
        .execute();
      allRows.push(...rows);
    }

    allRows.sort((a, b) => compareOceanBaseUtf8(a._id, b._id));
    return this.parseList(allRows.map((row) => this.mapRow(row)));
  }

  async listTrainingKeysByUsageIds({
    teamId,
    usageIds,
    tx,
    useReadReplica
  }: Parameters<UsageItemRepository['listTrainingKeysByUsageIds']>[0]): Promise<
    UsageItemTrainingKeyDTO[]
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

    const rows: Array<{ usage_id: string; item_type: number | null; model_id: string | null }> = [];
    for (const chunk of this.chunkBatch(uniqueUsageIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const chunkRows = await executor
        .selectFrom(UsageItemTableName)
        .select(['usage_id', 'item_type', 'model_id'])
        .where('team_id', '=', normalizedTeamId)
        .where('usage_id', 'in', chunk)
        .where(notExpiredUsageItemPredicate())
        .execute();
      rows.push(...chunkRows);
    }

    return this.parseList(
      rows.map((row) => ({
        usageId: row.usage_id,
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

    if (hasScopeOverlap || parsedItems.length <= 20 || parsedItems.some((item) => item.summaryId)) {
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
        .where(notExpiredUsageItemPredicate())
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
      count += await this.insertChunked({ rows: toInsertRows, tx });
    }

    return count;
  }
}
