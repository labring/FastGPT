import { sql, type Expression, type ExpressionBuilder, type SqlBool } from 'kysely';
import {
  createEntityId,
  EntityIdSchema,
  isValidEntityId,
  toUniqueEntityIds,
  type EntityId
} from '@fastgpt/global/common/string/entityId';
import { escapeOceanBaseLikePattern, OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CompleteEvaluationWriteSchema,
  CreateEvaluationWriteSchema,
  DEFAULT_EVALUATION_BATCH_LIMIT,
  DEFAULT_EVALUATION_PAGE_LIMIT,
  EvaluationAuthReadSchema,
  EvaluationIdReadSchema,
  EvaluationListItemReadSchema,
  EvaluationReadSchema,
  MAX_EVALUATION_BATCH_LIMIT,
  MAX_EVALUATION_PAGE_LIMIT,
  SetEvaluationErrorWriteSchema,
  type CompleteEvaluationWriteInput,
  type CreateEvaluationWriteInput,
  type EvaluationAuthDTO,
  type EvaluationDTO,
  type EvaluationListItemDTO,
  type EvaluationRepository,
  type SetEvaluationErrorWriteInput
} from '../repo.type';
import { EvaluationTableName, type EvaluationDatabase, type EvaluationOceanBaseRow } from './table';

const EVALUATION_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'tmb_id',
  'app_id',
  'usage_id',
  'eval_model_id',
  'eval_model',
  'name',
  'create_time',
  'finish_time',
  'score',
  'error_message',
  'dispatch_pending',
  'dispatch_digest'
] as const;

const EVALUATION_AUTH_COLUMNS = ['_id', 'tmb_id', 'app_id', 'name'] as const;

const EVALUATION_LIST_COLUMNS = [
  '_id',
  'tmb_id',
  'app_id',
  'name',
  'create_time',
  'finish_time',
  'eval_model_id',
  'eval_model',
  'error_message',
  'score'
] as const;

const mapTinyIntToNullableBool = (value: unknown): boolean | null | unknown => {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return value;
  }
  if (value === 1) return true;
  if (value === 0) return false;
  return value;
};

/** Evaluation 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseEvaluationRepository
  extends OceanBaseRepositoryBase<
    EvaluationDatabase,
    typeof EvaluationTableName,
    typeof EvaluationReadSchema
  >
  implements EvaluationRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: EvaluationTableName,
      readSchema: EvaluationReadSchema,
      runtime
    });
  }

  private mapRow(row: EvaluationOceanBaseRow) {
    return {
      _id: row._id,
      teamId: row.team_id,
      tmbId: row.tmb_id,
      appId: row.app_id,
      usageId: row.usage_id,
      evalModelId: row.eval_model_id,
      evalModel: row.eval_model,
      name: row.name,
      createTime: row.create_time,
      finishTime: row.finish_time,
      score: row.score,
      errorMessage: row.error_message,
      dispatchPending: mapTinyIntToNullableBool(row.dispatch_pending),
      dispatchDigest: row.dispatch_digest
    };
  }

  private mapAuthRow(row: Pick<EvaluationOceanBaseRow, (typeof EVALUATION_AUTH_COLUMNS)[number]>) {
    return {
      _id: row._id,
      tmbId: row.tmb_id,
      appId: row.app_id,
      name: row.name
    };
  }

  private mapListRow(row: Pick<EvaluationOceanBaseRow, (typeof EVALUATION_LIST_COLUMNS)[number]>) {
    return {
      _id: row._id,
      tmbId: row.tmb_id,
      appId: row.app_id,
      name: row.name,
      createTime: row.create_time,
      finishTime: row.finish_time,
      evalModelId: row.eval_model_id,
      evalModel: row.eval_model,
      errorMessage: row.error_message,
      score: row.score
    };
  }

  async create({
    tx,
    ...input
  }: CreateEvaluationWriteInput & { tx?: DbSession }): Promise<EvaluationDTO> {
    const executor = this.db(tx);
    const parsed = CreateEvaluationWriteSchema.parse(input);
    const id = this.normalizeId(parsed._id ?? createEntityId());
    const teamId = this.normalizeId(parsed.teamId);
    const tmbId = this.normalizeId(parsed.tmbId);
    const appId = this.normalizeId(parsed.appId);
    const usageId = this.normalizeId(parsed.usageId);
    const createTime = parsed.createTime ?? new Date();
    const dispatchPending = parsed.dispatchPending === true ? true : undefined;

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(EvaluationTableName)
          .values({
            _id: id,
            team_id: teamId,
            tmb_id: tmbId,
            app_id: appId,
            usage_id: usageId,
            eval_model_id: parsed.evalModelId ?? null,
            eval_model: parsed.evalModel ?? null,
            name: parsed.name,
            create_time: createTime,
            finish_time: null,
            score: null,
            error_message: null,
            dispatch_pending: dispatchPending ? 1 : null,
            dispatch_digest: parsed.dispatchDigest ?? null
          })
          .execute(),
      { table: EvaluationTableName }
    );

    return this.parseRow({
      _id: id,
      teamId,
      tmbId,
      appId,
      usageId,
      evalModelId: parsed.evalModelId,
      evalModel: parsed.evalModel,
      name: parsed.name,
      createTime,
      dispatchPending,
      dispatchDigest: parsed.dispatchDigest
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
  }): Promise<EvaluationDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(EvaluationTableName)
      .select([...EVALUATION_SELECT_COLUMNS])
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findAuthByIdAndTeamId({
    id,
    teamId,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<EvaluationAuthDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedId === null || normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(EvaluationTableName)
      .select([...EVALUATION_AUTH_COLUMNS])
      .where('_id', '=', normalizedId)
      .where('team_id', '=', normalizedTeamId)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? this.mapAuthRow(row) : undefined,
      EvaluationAuthReadSchema
    );
  }

  async findPage({
    teamId,
    tmbId,
    searchKey,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId?: string;
    searchKey?: string;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: EvaluationListItemDTO[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return { total: 0, list: [] };
    }

    let normalizedTmbId: string | undefined;
    if (tmbId !== undefined) {
      const parsedTmb = this.tryNormalizeId(tmbId);
      if (parsedTmb === null) {
        return { total: 0, list: [] };
      }
      normalizedTmbId = parsedTmb;
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_EVALUATION_PAGE_LIMIT,
      maxLimit: MAX_EVALUATION_PAGE_LIMIT
    });
    const likePatternBytes =
      searchKey !== undefined && searchKey.length > 0
        ? Buffer.from(`%${escapeOceanBaseLikePattern(searchKey.toLowerCase())}%`, 'utf8')
        : undefined;

    const buildFilter = (
      eb: ExpressionBuilder<EvaluationDatabase, typeof EvaluationTableName>
    ): Expression<SqlBool> => {
      const conditions: Expression<SqlBool>[] = [eb('team_id', '=', normalizedTeamId)];
      if (normalizedTmbId !== undefined) {
        conditions.push(eb('tmb_id', '=', normalizedTmbId));
      }
      if (likePatternBytes !== undefined) {
        // Buffer + CONVERT(? USING utf8mb4) 避免 mysql2 文本协议在 NO_BACKSLASH_ESCAPES 下翻倍反斜杠。
        conditions.push(
          sql<SqlBool>`LOWER(name) LIKE CONVERT(${likePatternBytes} USING utf8mb4) COLLATE utf8mb4_bin ESCAPE '!'`
        );
      }
      return eb.and(conditions);
    };

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        executor
          .selectFrom(EvaluationTableName)
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .where(buildFilter)
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        executor
          .selectFrom(EvaluationTableName)
          .select([...EVALUATION_LIST_COLUMNS])
          .where(buildFilter)
          .orderBy('create_time', 'desc')
          .orderBy('_id', 'desc')
          .limit(safeLimit)
          .offset(safeOffset)
          .execute()
    });

    return {
      total: Number(countRow.count),
      list: this.parseList(
        rows.map((row) => this.mapListRow(row)),
        EvaluationListItemReadSchema
      )
    };
  }

  async hasRunningByTeamId({
    teamId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(EvaluationTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId)
      .where('finish_time', 'is', null)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async findPendingDispatchByTeamId({
    teamId,
    tx
  }: {
    teamId: string;
    tx?: DbSession;
  }): Promise<EvaluationDTO | null> {
    const executor = this.readDb({ tx });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(EvaluationTableName)
      .select([...EVALUATION_SELECT_COLUMNS])
      .where('team_id', '=', normalizedTeamId)
      .where('dispatch_pending', '=', 1)
      .where('finish_time', 'is', null)
      .orderBy('_id', 'desc')
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async markDispatched({ id, tx }: { id: string; tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(EvaluationTableName)
      .set({
        dispatch_pending: null,
        dispatch_digest: null
      })
      .where('_id', '=', normalizedId)
      .where('dispatch_pending', '=', 1)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async findPausedIdsByTeamId({
    teamId,
    errorMessage,
    limit,
    tx
  }: {
    teamId: string;
    errorMessage: string;
    limit?: number;
    tx?: DbSession;
  }): Promise<EntityId[]> {
    const executor = this.readDb({ tx });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null || errorMessage.length === 0) {
      return [];
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_EVALUATION_BATCH_LIMIT,
      maxLimit: MAX_EVALUATION_BATCH_LIMIT
    });
    const rows = await executor
      .selectFrom(EvaluationTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId)
      .where('error_message', '=', errorMessage)
      .where('finish_time', 'is', null)
      .orderBy('_id', 'asc')
      .limit(safeLimit)
      .execute();

    return this.parseList(rows, EvaluationIdReadSchema).map((row) => row._id);
  }

  async findIdsByTeamAndAppIds({
    teamId,
    appIds,
    tx
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }): Promise<EntityId[]> {
    const executor = this.readDb({ tx });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const uniqueAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || uniqueAppIds.length === 0) {
      return [];
    }

    const matchedIds: EntityId[] = [];
    for (const chunk of this.chunkBatch(uniqueAppIds)) {
      const rows = await executor
        .selectFrom(EvaluationTableName)
        .select('_id')
        .where('team_id', '=', normalizedTeamId)
        .where('app_id', 'in', chunk)
        .execute();
      matchedIds.push(...this.parseList(rows, EvaluationIdReadSchema).map((row) => row._id));
    }

    return toUniqueEntityIds(matchedIds);
  }

  async findIdsBatchByTeamId({
    teamId,
    afterId,
    limit,
    tx
  }: {
    teamId: string;
    afterId?: string;
    limit?: number;
    tx?: DbSession;
  }): Promise<{ ids: EntityId[]; nextCursor?: EntityId }> {
    const executor = this.readDb({ tx });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return { ids: [] };
    }
    if (afterId !== undefined && !isValidEntityId(afterId)) {
      throw new RangeError(`Invalid keyset cursor id: ${afterId}`);
    }

    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_EVALUATION_BATCH_LIMIT,
      maxLimit: MAX_EVALUATION_BATCH_LIMIT
    });
    const normalizedAfterId = afterId !== undefined ? this.normalizeId(afterId) : undefined;

    let query = executor
      .selectFrom(EvaluationTableName)
      .select('_id')
      .where('team_id', '=', normalizedTeamId);
    if (normalizedAfterId !== undefined) {
      query = query.where('_id', '>', normalizedAfterId);
    }

    const rows = await query
      .orderBy('_id', 'asc')
      .limit(safeLimit + 1)
      .execute();

    const hasMore = rows.length > safeLimit;
    const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
    const ids = this.parseList(pageRows, EvaluationIdReadSchema).map((row) => row._id);
    const lastRawRow = hasMore ? pageRows[pageRows.length - 1] : undefined;
    const nextCursor = lastRawRow !== undefined ? EntityIdSchema.parse(lastRawRow._id) : undefined;

    return nextCursor !== undefined ? { ids, nextCursor } : { ids };
  }

  async setErrorMessage({
    tx,
    ...input
  }: SetEvaluationErrorWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = SetEvaluationErrorWriteSchema.parse(input);

    const res = await executor
      .updateTable(EvaluationTableName)
      .set({ error_message: parsed.errorMessage })
      .where('_id', '=', this.normalizeId(parsed.id))
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async clearErrorMessage({
    id,
    expectedErrorMessage,
    tx
  }: Parameters<EvaluationRepository['clearErrorMessage']>[0]): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    let query = executor
      .updateTable(EvaluationTableName)
      .set({ error_message: null })
      .where('_id', '=', normalizedId);

    if (expectedErrorMessage !== undefined) {
      query = query.where('error_message', '=', expectedErrorMessage);
    }

    const res = await query.executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async complete({
    tx,
    ...input
  }: CompleteEvaluationWriteInput & { tx?: DbSession }): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = CompleteEvaluationWriteSchema.parse(input);

    const res = await executor
      .updateTable(EvaluationTableName)
      .set({
        finish_time: parsed.finishTime ?? new Date(),
        score: parsed.score,
        dispatch_pending: null,
        dispatch_digest: null
      })
      .where('_id', '=', this.normalizeId(parsed.id))
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async deleteById({ id, tx }: { id: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(EvaluationTableName)
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }

  async deleteByTeamId({ teamId, tx }: { teamId: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const res = await executor
      .deleteFrom(EvaluationTableName)
      .where('team_id', '=', normalizedTeamId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n);
  }
}
