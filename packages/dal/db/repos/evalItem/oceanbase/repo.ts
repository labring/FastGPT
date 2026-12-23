import { randomUUID } from 'node:crypto';
import { sql, type ExpressionBuilder, type Selectable } from 'kysely';
import z from 'zod';
import {
  createEntityId,
  EntityIdSchema,
  isValidEntityId,
  toUniqueEntityIds,
  type EntityId
} from '@fastgpt/global/common/string/entityId';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import { DbRecordCorruptedError } from '../../../errors';
import { OceanBaseRepositoryBase, parseOceanBaseJsonColumn } from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CompleteEvalItemWriteSchema,
  CreateEvalItemWriteSchema,
  DEFAULT_EVAL_ITEM_CLAIM_LEASE_MS,
  DEFAULT_EVAL_ITEM_EXPORT_BATCH_LIMIT,
  DEFAULT_EVAL_ITEM_PAGE_LIMIT,
  DEFAULT_EVAL_ITEM_RETRY,
  EvalItemCompletedAverageReadSchema,
  EvalItemExportReadSchema,
  EvalItemListItemReadSchema,
  EvalItemReadSchema,
  EvalItemStatsReadSchema,
  FailEvalItemPermanentlyWriteSchema,
  MAX_EVAL_ITEM_EXPORT_BATCH_LIMIT,
  MAX_EVAL_ITEM_PAGE_LIMIT,
  RecordEvalItemRetryErrorWriteSchema,
  RenewEvalItemLeaseWriteSchema,
  ResetEvalItemForRetryWriteSchema,
  SaveEvalItemResponseWriteSchema,
  type ClaimEvalItemResult,
  type CompleteEvalItemWriteInput,
  type CreateEvalItemWriteInput,
  type EvalItemDTO,
  type EvalItemExportBatchResult,
  type EvalItemListItemDTO,
  type EvalItemRepository,
  type EvalItemStatsDTO,
  type FailEvalItemPermanentlyWriteInput,
  type RecordEvalItemRetryErrorWriteInput,
  type RenewEvalItemLeaseWriteInput,
  type ResetEvalItemForRetryWriteInput,
  type SaveEvalItemResponseWriteInput
} from '../repo.type';
import { EvalItemTableName, type EvalItemDatabase, type EvalItemOceanBaseRow } from './table';

const EvalItemEvalIdRowSchema = z.object({
  evalId: EntityIdSchema
});

const EVAL_ITEM_SELECT_COLUMNS = [
  '_id',
  'eval_id',
  'question',
  'expected_response',
  'history',
  'claim_model_id',
  'global_variables',
  'response',
  'response_time',
  'status',
  'retry',
  'finish_time',
  'accuracy',
  'relevance',
  'semantic_accuracy',
  'score',
  'error_message'
] as const;

const EVAL_ITEM_LIST_COLUMNS = [
  '_id',
  'eval_id',
  'retry',
  'question',
  'expected_response',
  'response',
  'global_variables',
  'status',
  'error_message',
  'accuracy',
  'relevance',
  'semantic_accuracy',
  'score'
] as const;

const EVAL_ITEM_EXPORT_COLUMNS = [
  '_id',
  'question',
  'expected_response',
  'global_variables',
  'response',
  'status',
  'score',
  'error_message'
] as const;

/**
 * 将正整数毫秒租期拆分为整秒与余数微秒。
 * SeekDB 对 `INTERVAL ? MICROSECOND` 按有符号 INT32（约 35.8 分钟）检查，
 * 直接传微秒会在 `leaseMs >= 2_147_484` 时触发 errno 1690 溢出。
 */
const buildLeaseExpirySql = (leaseMs: number) => {
  const leaseSeconds = Math.floor(leaseMs / 1000);
  const remMicros = (leaseMs % 1000) * 1000;
  return sql<Date>`DATE_ADD(DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ${leaseSeconds} SECOND), INTERVAL ${remMicros} MICROSECOND)`;
};

/** EvalItem 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseEvalItemRepository
  extends OceanBaseRepositoryBase<
    EvalItemDatabase,
    typeof EvalItemTableName,
    typeof EvalItemReadSchema
  >
  implements EvalItemRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: EvalItemTableName,
      readSchema: EvalItemReadSchema,
      runtime
    });
  }

  private mapRow(
    row: Omit<EvalItemOceanBaseRow, 'claim_expired_at' | 'claim_token' | 'sort_priority'>
  ) {
    return {
      _id: row._id,
      evalId: row.eval_id,
      question: row.question,
      expectedResponse: row.expected_response,
      history: row.history,
      claimModelId: row.claim_model_id,
      globalVariables: parseOceanBaseJsonColumn(row.global_variables),
      response: row.response,
      responseTime: row.response_time,
      status: row.status,
      retry: row.retry,
      finishTime: row.finish_time,
      accuracy: row.accuracy,
      relevance: row.relevance,
      semanticAccuracy: row.semantic_accuracy,
      score: row.score,
      errorMessage: row.error_message
    };
  }

  private mapListRow(row: Pick<EvalItemOceanBaseRow, (typeof EVAL_ITEM_LIST_COLUMNS)[number]>) {
    return {
      _id: row._id,
      evalId: row.eval_id,
      retry: row.retry,
      question: row.question,
      expectedResponse: row.expected_response,
      response: row.response,
      globalVariables: parseOceanBaseJsonColumn(row.global_variables),
      status: row.status,
      errorMessage: row.error_message,
      accuracy: row.accuracy,
      relevance: row.relevance,
      semanticAccuracy: row.semantic_accuracy,
      score: row.score
    };
  }

  private mapExportRow(row: Pick<EvalItemOceanBaseRow, (typeof EVAL_ITEM_EXPORT_COLUMNS)[number]>) {
    return {
      _id: row._id,
      question: row.question,
      expectedResponse: row.expected_response,
      globalVariables: parseOceanBaseJsonColumn(row.global_variables),
      response: row.response,
      status: row.status,
      score: row.score,
      errorMessage: row.error_message
    };
  }

  private buildActiveClaimWhere(
    eb: ExpressionBuilder<EvalItemDatabase, typeof EvalItemTableName>,
    { id, claimToken }: { id: string; claimToken: string }
  ) {
    return eb.and([
      eb('_id', '=', id),
      eb('status', '=', EvaluationStatusEnum.evaluating),
      eb('claim_token', '=', claimToken),
      eb('claim_expired_at', 'is not', null),
      eb('claim_expired_at', '>', sql<Date>`UTC_TIMESTAMP(3)`)
    ]);
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateEvalItemWriteInput[];
    tx?: DbSession;
  }): Promise<number> {
    // 通过惰性 rows 工厂确保 insertChunked 先执行 DbRuntime.assertOpen 与 tx 方言/数据源校验，
    // 再解析 items，保留非法输入叠加外方言 tx 时的 DbConfigurationError 优先级且免除空批占位调用。
    return this.insertChunked({
      tx,
      rows: () =>
        items.map((item) => {
          const parsed = CreateEvalItemWriteSchema.parse(item);
          return {
            _id: this.normalizeId(parsed._id ?? createEntityId()),
            eval_id: this.normalizeId(parsed.evalId),
            question: parsed.question,
            expected_response: parsed.expectedResponse,
            history: parsed.history ?? null,
            global_variables:
              parsed.globalVariables !== undefined ? JSON.stringify(parsed.globalVariables) : null,
            response: parsed.response ?? null,
            response_time: parsed.responseTime ?? null,
            status: parsed.status ?? EvaluationStatusEnum.queuing,
            retry: parsed.retry ?? DEFAULT_EVAL_ITEM_RETRY,
            finish_time: parsed.finishTime ?? null,
            accuracy: parsed.accuracy ?? null,
            relevance: parsed.relevance ?? null,
            semantic_accuracy: parsed.semanticAccuracy ?? null,
            score: parsed.score ?? null,
            error_message: parsed.errorMessage ?? null,
            claim_expired_at: null,
            claim_model_id: null,
            claim_token: null
          };
        })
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
  }): Promise<EvalItemDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(EvalItemTableName)
      .select([...EVAL_ITEM_SELECT_COLUMNS])
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findEvalIdById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EntityId | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(EvalItemTableName)
      .select('eval_id')
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();

    const parsed = this.parseNullable(
      row !== undefined ? { evalId: row.eval_id } : undefined,
      EvalItemEvalIdRowSchema
    );
    return parsed?.evalId ?? null;
  }

  async findPageByEvalId({
    evalId,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    evalId: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: EvalItemListItemDTO[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedEvalId = this.tryNormalizeId(evalId);
    if (normalizedEvalId === null) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_EVAL_ITEM_PAGE_LIMIT,
      maxLimit: MAX_EVAL_ITEM_PAGE_LIMIT
    });

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        executor
          .selectFrom(EvalItemTableName)
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .where('eval_id', '=', normalizedEvalId)
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        executor
          .selectFrom(EvalItemTableName)
          .select([...EVAL_ITEM_LIST_COLUMNS])
          .where('eval_id', '=', normalizedEvalId)
          .orderBy('sort_priority', 'asc')
          .orderBy('_id', 'asc')
          .limit(safeLimit)
          .offset(safeOffset)
          .execute()
    });

    return {
      total: Number(countRow.count),
      list: this.parseList(
        rows.map((row) => this.mapListRow(row)),
        EvalItemListItemReadSchema
      )
    };
  }

  async findExportBatchByEvalId({
    evalId,
    cursor,
    limit,
    tx,
    useReadReplica
  }: {
    evalId: string;
    cursor?: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EvalItemExportBatchResult> {
    const executor = this.readDb({ tx, useReadReplica });
    if (cursor !== undefined && !isValidEntityId(cursor)) {
      throw new RangeError(`Invalid export cursor id: ${cursor}`);
    }
    const normalizedEvalId = this.tryNormalizeId(evalId);
    if (normalizedEvalId === null) {
      return { items: [] };
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_EVAL_ITEM_EXPORT_BATCH_LIMIT,
      maxLimit: MAX_EVAL_ITEM_EXPORT_BATCH_LIMIT
    });
    const normalizedCursor = cursor !== undefined ? this.normalizeId(cursor) : undefined;

    let query = executor
      .selectFrom(EvalItemTableName)
      .select([...EVAL_ITEM_EXPORT_COLUMNS])
      .where('eval_id', '=', normalizedEvalId);
    if (normalizedCursor !== undefined) {
      query = query.where('_id', '>', normalizedCursor);
    }

    const rows = await query
      .orderBy('_id', 'asc')
      .limit(safeLimit + 1)
      .execute();

    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    const items = this.parseList(
      pageRows.map((row) => this.mapExportRow(row)),
      EvalItemExportReadSchema
    );
    const lastRawRow = hasMore ? pageRows[pageRows.length - 1] : undefined;
    const nextCursor = lastRawRow !== undefined ? EntityIdSchema.parse(lastRawRow._id) : undefined;

    return nextCursor !== undefined ? { items, nextCursor } : { items };
  }

  async getStatsByEvalIds({
    evalIds,
    tx,
    useReadReplica
  }: {
    evalIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EvalItemStatsDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueEvalIds = toUniqueEntityIds(evalIds);
    if (uniqueEvalIds.length === 0) {
      return [];
    }

    const stats: EvalItemStatsDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueEvalIds)) {
      const rows = await executor
        .selectFrom(EvalItemTableName)
        .select((eb) => [
          'eval_id',
          eb.fn.countAll<string>().as('total_count'),
          sql<
            string | number
          >`SUM(CASE WHEN status = ${EvaluationStatusEnum.completed} THEN 1 ELSE 0 END)`.as(
            'completed_count'
          ),
          sql<string | number>`SUM(CASE WHEN error_message IS NOT NULL THEN 1 ELSE 0 END)`.as(
            'error_count'
          ),
          sql<string | number | null>`AVG(score)`.as('avg_score')
        ])
        .where('eval_id', 'in', chunk)
        .groupBy('eval_id')
        .execute();

      stats.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row.eval_id,
            totalCount: Number(row.total_count),
            completedCount: Number(row.completed_count ?? 0),
            errorCount: Number(row.error_count ?? 0),
            avgScore:
              row.avg_score !== null && row.avg_score !== undefined
                ? Number(row.avg_score)
                : undefined
          })),
          EvalItemStatsReadSchema
        )
      );
    }

    return stats;
  }

  async getCompletedAverageScore({
    evalId,
    tx,
    useReadReplica
  }: {
    evalId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedEvalId = this.tryNormalizeId(evalId);
    if (normalizedEvalId === null) {
      return 0;
    }

    const row = await executor
      .selectFrom(EvalItemTableName)
      .select(sql<string | number | null>`AVG(score)`.as('avg_score'))
      .where('eval_id', '=', normalizedEvalId)
      .where('status', '=', EvaluationStatusEnum.completed)
      .where('error_message', 'is', null)
      .where('score', 'is not', null)
      .executeTakeFirst();

    if (row?.avg_score === undefined || row.avg_score === null) {
      return 0;
    }

    return this.parseRow({ avgScore: Number(row.avg_score) }, EvalItemCompletedAverageReadSchema)
      .avgScore;
  }

  async claimNextRunnableItem({
    evalId,
    leaseMs = DEFAULT_EVAL_ITEM_CLAIM_LEASE_MS,
    tx
  }: {
    evalId: string;
    leaseMs?: number;
    tx?: DbSession;
  }): Promise<ClaimEvalItemResult> {
    const executor = this.db(tx);
    if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
      throw new RangeError(`leaseMs must be a positive integer, got ${leaseMs}`);
    }
    const normalizedEvalId = this.tryNormalizeId(evalId);
    if (normalizedEvalId === null) {
      return { status: 'empty' };
    }

    const claimToken = randomUUID();

    // 候选窗 + 主键 FOR UPDATE SKIP LOCKED：规避 OceanBase 将 LIMIT 1 下推扫描算子误返空集的缺陷。
    const claimedOrGrace = await this.claimOneWithSkipLocked<
      string,
      Pick<Selectable<EvalItemOceanBaseRow>, '_id' | 'status' | 'claim_expired_at'>,
      | { status: 'claimed'; item: EvalItemDTO; claimToken: string }
      | { status: 'corrupted'; itemId: EntityId; claimToken: string; errorMessage: string }
      | { status: 'grace' }
    >({
      tx,
      listCandidates: async ({ db, limit, cursor }) => {
        let query = db
          .selectFrom(EvalItemTableName)
          .select('_id')
          .where('eval_id', '=', normalizedEvalId)
          .where('retry', '>', 0)
          .where((eb) =>
            eb.or([
              eb('status', '=', EvaluationStatusEnum.queuing),
              eb.and([
                eb('status', '=', EvaluationStatusEnum.evaluating),
                eb.or([
                  eb('claim_expired_at', 'is', null),
                  eb('claim_expired_at', '<=', sql<Date>`UTC_TIMESTAMP(3)`)
                ])
              ])
            ])
          );
        if (cursor !== undefined) {
          query = query.where('_id', '>', cursor);
        }
        const rows = await query.orderBy('_id', 'asc').limit(limit).execute();
        return rows.map((row) => row._id);
      },
      lockCandidate: (db, candidateId) =>
        db
          .selectFrom(EvalItemTableName)
          .select(['_id', 'status', 'claim_expired_at'])
          .where('_id', '=', candidateId)
          .where('eval_id', '=', normalizedEvalId)
          .where('retry', '>', 0)
          .where((eb) =>
            eb.or([
              eb('status', '=', EvaluationStatusEnum.queuing),
              eb.and([
                eb('status', '=', EvaluationStatusEnum.evaluating),
                eb.or([
                  eb('claim_expired_at', 'is', null),
                  eb('claim_expired_at', '<=', sql<Date>`UTC_TIMESTAMP(3)`)
                ])
              ])
            ])
          ),
      onClaimed: async (lockedRow, activeTx) => {
        const txDb = this.db(activeTx);
        // 无期限的 evaluating 可能仍在旧 Worker 上执行。首次遇到时原子设置一次宽限期且不签发凭据。
        const needsGrace =
          lockedRow.status === EvaluationStatusEnum.evaluating &&
          lockedRow.claim_expired_at === null;
        if (needsGrace) {
          await txDb
            .updateTable(EvalItemTableName)
            .set({
              claim_expired_at: buildLeaseExpirySql(leaseMs),
              claim_model_id: null,
              claim_token: null
            })
            .where('_id', '=', lockedRow._id)
            .execute();
          return { status: 'grace' };
        }

        await txDb
          .updateTable(EvalItemTableName)
          .set({
            status: EvaluationStatusEnum.evaluating,
            claim_expired_at: buildLeaseExpirySql(leaseMs),
            claim_model_id: null,
            claim_token: claimToken
          })
          .where('_id', '=', lockedRow._id)
          .execute();

        const updatedRow = await txDb
          .selectFrom(EvalItemTableName)
          .select([...EVAL_ITEM_SELECT_COLUMNS])
          .where('_id', '=', lockedRow._id)
          .executeTakeFirstOrThrow();

        try {
          const item = this.parseRow(this.mapRow(updatedRow));
          return { status: 'claimed', item, claimToken };
        } catch (error) {
          if (error instanceof DbRecordCorruptedError) {
            const parsedId = EntityIdSchema.safeParse(updatedRow._id);
            if (parsedId.success) {
              return {
                status: 'corrupted',
                itemId: parsedId.data,
                claimToken,
                errorMessage: error.message
              };
            }
          }
          throw error;
        }
      }
    });

    if (
      claimedOrGrace !== null &&
      (claimedOrGrace.status === 'claimed' || claimedOrGrace.status === 'corrupted')
    ) {
      return claimedOrGrace;
    }

    const pendingLease = await executor
      .selectFrom(EvalItemTableName)
      .select(
        sql<string | number | null>`MIN(
          CASE
            WHEN status = ${EvaluationStatusEnum.evaluating} AND claim_expired_at IS NOT NULL
              THEN GREATEST(0, TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(3), claim_expired_at) / 1000.0)
            ELSE 0
          END
        )`.as('min_remaining_ms')
      )
      .where('eval_id', '=', normalizedEvalId)
      .where('retry', '>', 0)
      .where('status', 'in', [EvaluationStatusEnum.queuing, EvaluationStatusEnum.evaluating])
      .executeTakeFirst();

    if (pendingLease?.min_remaining_ms === undefined || pendingLease.min_remaining_ms === null) {
      return { status: 'empty' };
    }

    return {
      status: 'leased',
      retryAfterMs: Math.max(1000, Math.ceil(Number(pendingLease.min_remaining_ms)) + 1000)
    };
  }

  async renewItemLease({
    tx,
    ...input
  }: RenewEvalItemLeaseWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = RenewEvalItemLeaseWriteSchema.parse(input);

    const res = await executor
      .updateTable(EvalItemTableName)
      .set({
        claim_expired_at: buildLeaseExpirySql(parsed.leaseMs),
        ...(parsed.claimModelId
          ? { claim_model_id: sql<string>`COALESCE(claim_model_id, ${parsed.claimModelId})` }
          : {})
      })
      .where((eb) =>
        this.buildActiveClaimWhere(eb, {
          id: this.normalizeId(parsed.id),
          claimToken: parsed.claimToken
        })
      )
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async saveItemResponse({
    tx,
    ...input
  }: SaveEvalItemResponseWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = SaveEvalItemResponseWriteSchema.parse(input);

    const res = await executor
      .updateTable(EvalItemTableName)
      .set({
        response: parsed.response,
        response_time: parsed.responseTime ?? new Date()
      })
      .where((eb) =>
        this.buildActiveClaimWhere(eb, {
          id: this.normalizeId(parsed.id),
          claimToken: parsed.claimToken
        })
      )
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async completeItem({
    tx,
    ...input
  }: CompleteEvalItemWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = CompleteEvalItemWriteSchema.parse(input);

    const res = await executor
      .updateTable(EvalItemTableName)
      .set({
        status: EvaluationStatusEnum.completed,
        score: parsed.score,
        finish_time: parsed.finishTime ?? new Date(),
        ...(parsed.accuracy !== undefined ? { accuracy: parsed.accuracy } : {}),
        ...(parsed.relevance !== undefined ? { relevance: parsed.relevance } : {}),
        ...(parsed.semanticAccuracy !== undefined
          ? { semantic_accuracy: parsed.semanticAccuracy }
          : {}),
        error_message: null,
        claim_expired_at: null,
        claim_model_id: null,
        claim_token: null
      })
      .where((eb) =>
        this.buildActiveClaimWhere(eb, {
          id: this.normalizeId(parsed.id),
          claimToken: parsed.claimToken
        })
      )
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async recordItemRetryError({
    tx,
    ...input
  }: RecordEvalItemRetryErrorWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = RecordEvalItemRetryErrorWriteSchema.parse(input);

    const res = await executor
      .updateTable(EvalItemTableName)
      .set({
        retry: sql<number>`GREATEST(0, COALESCE(retry, 0) - 1)`,
        error_message: parsed.errorMessage,
        claim_expired_at: sql<Date>`UTC_TIMESTAMP(3)`,
        claim_model_id: null,
        claim_token: null
      })
      .where((eb) =>
        this.buildActiveClaimWhere(eb, {
          id: this.normalizeId(parsed.id),
          claimToken: parsed.claimToken
        })
      )
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async failItemPermanently({
    tx,
    ...input
  }: FailEvalItemPermanentlyWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = FailEvalItemPermanentlyWriteSchema.parse(input);

    const res = await executor
      .updateTable(EvalItemTableName)
      .set({
        error_message: parsed.errorMessage,
        retry: 0,
        status: EvaluationStatusEnum.completed,
        finish_time: parsed.finishTime ?? new Date(),
        claim_expired_at: null,
        claim_model_id: null,
        claim_token: null
      })
      .where((eb) =>
        this.buildActiveClaimWhere(eb, {
          id: this.normalizeId(parsed.id),
          claimToken: parsed.claimToken
        })
      )
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async resetForRetry({
    tx,
    ...input
  }: ResetEvalItemForRetryWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = ResetEvalItemForRetryWriteSchema.parse(input);

    const res = await executor
      .updateTable(EvalItemTableName)
      .set({
        status: EvaluationStatusEnum.queuing,
        retry: parsed.retry ?? DEFAULT_EVAL_ITEM_RETRY,
        ...(parsed.question !== undefined ? { question: parsed.question } : {}),
        ...(parsed.expectedResponse !== undefined
          ? { expected_response: parsed.expectedResponse }
          : {}),
        ...(parsed.globalVariables !== undefined
          ? { global_variables: JSON.stringify(parsed.globalVariables) }
          : {}),
        error_message: null,
        response: null,
        response_time: null,
        finish_time: null,
        accuracy: null,
        relevance: null,
        semantic_accuracy: null,
        score: null,
        claim_expired_at: null,
        claim_model_id: null,
        claim_token: null
      })
      .where('_id', '=', this.normalizeId(parsed.id))
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async deleteByIdAndEvalId({
    id,
    evalId,
    tx
  }: {
    id: string;
    evalId: string;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedEvalId = this.tryNormalizeId(evalId);
    if (normalizedId === null || normalizedEvalId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(EvalItemTableName)
      .where('_id', '=', normalizedId)
      .where('eval_id', '=', normalizedEvalId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }

  async deleteByEvalIds({
    evalIds,
    tx
  }: {
    evalIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const uniqueEvalIds = toUniqueEntityIds(evalIds);
    if (uniqueEvalIds.length === 0) {
      return 0;
    }

    let totalDeleted = 0;
    for (const chunk of this.chunkBatch(uniqueEvalIds)) {
      const res = await executor
        .deleteFrom(EvalItemTableName)
        .where('eval_id', 'in', chunk)
        .executeTakeFirst();
      totalDeleted += Number(res.numDeletedRows ?? 0n);
    }

    return totalDeleted;
  }
}
