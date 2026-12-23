import { sql } from 'kysely';
import { EntityIdStringSchema, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import { OceanBaseRepositoryBase, sqlOceanBaseBinary } from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import { EvaluationReadSchema } from '../../evaluation/repo.type';
import type { EvaluationRecoveryCandidate, EvaluationRecoveryRepository } from '../repo.type';

const EVALS_TABLE = 'evals' as const;
const EVAL_ITEMS_TABLE = 'eval_items' as const;
const APPS_TABLE = 'apps' as const;

const RECOVERY_BATCH_SIZE = 100;
const PENDING_EVAL_ITEM_STATUSES = [
  EvaluationStatusEnum.queuing,
  EvaluationStatusEnum.evaluating
] as const;

const EvaluationRecoveryRowSchema = EvaluationReadSchema.pick({
  _id: true,
  teamId: true,
  errorMessage: true
});

type EvaluationRecoveryEvalRow = {
  _id: string;
  team_id: string;
  app_id: string;
  finish_time: Date | null;
  error_message: string | null;
};

type EvaluationRecoveryEvalItemRow = {
  eval_id: string;
  status: number | null;
  retry: number | null;
};

type EvaluationRecoveryAppRow = {
  _id: string;
  team_id: string;
  delete_time: Date | null;
};

type EvaluationRecoveryDatabase = {
  evals: EvaluationRecoveryEvalRow;
  eval_items: EvaluationRecoveryEvalItemRow;
  apps: EvaluationRecoveryAppRow;
};

/** 评测补建跨表只读 OceanBase（Kysely + mysql2）仓储实现（关联 `evals`、`eval_items` 与 `apps`）。 */
export class OceanBaseEvaluationRecoveryRepository
  extends OceanBaseRepositoryBase<
    EvaluationRecoveryDatabase,
    typeof EVALS_TABLE,
    typeof EvaluationRecoveryRowSchema
  >
  implements EvaluationRecoveryRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: EVALS_TABLE,
      readSchema: EvaluationRecoveryRowSchema,
      runtime
    });
  }

  async *iterateRunnableIds(): AsyncGenerator<string> {
    for await (const row of this.iterateRecoveryCandidates()) {
      yield row._id;
    }
  }

  /**
   * 按 `(team_id, _id)` 键集分批流式扫描候选评测：
   * - 与 Mongo 实现对齐，`apps` 仅接受同团队未软删记录，`eval_items` 仅接受仍具重试次数的排队/评测中项；
   * - `teamId` 缺省时走无筛选 `fg_evals_team_id` 覆盖索引倒扫（`is_index_back=false`）+ 主键回表，
   *   保持同团队记录连续且避免 SeekDB CBO 退化为 `TOP-N SORT + TABLE FULL SCAN`；
   * - `error_message` 使用 `OCTET_LENGTH` 与 `CAST(... AS BINARY)` 规避 `PAD SPACE` 与 `NO_BACKSLASH_ESCAPES`。
   */
  async *iterateRecoveryCandidates(params?: {
    pausedError: string;
    teamId?: string;
  }): AsyncGenerator<EvaluationRecoveryCandidate> {
    const executor = this.readDb({ useReadReplica: false });
    const normalizedTeamId =
      params?.teamId !== undefined
        ? normalizeEntityId(EntityIdStringSchema.parse(params.teamId))
        : undefined;

    let cursorTeamId: string | undefined;
    let cursorId: string | undefined;

    while (true) {
      let evalRows: EvaluationRecoveryEvalRow[];
      let hasMore: boolean;

      if (normalizedTeamId !== undefined) {
        let query = executor
          .selectFrom(EVALS_TABLE)
          .select(['_id', 'team_id', 'app_id', 'finish_time', 'error_message'])
          .where('team_id', '=', normalizedTeamId);
        if (cursorId !== undefined) {
          query = query.where('_id', '>', cursorId);
        }
        evalRows = await query
          .where(
            sql<boolean>`CAST(${sql.ref('error_message')} AS BINARY) = ${sqlOceanBaseBinary(params!.pausedError)}`
          )
          .orderBy('_id', 'asc')
          .limit(RECOVERY_BATCH_SIZE)
          .execute();
        if (evalRows.length === 0) {
          break;
        }
        const lastRawRow = evalRows[evalRows.length - 1]!;
        cursorTeamId = lastRawRow.team_id;
        cursorId = lastRawRow._id;
        hasMore = evalRows.length === RECOVERY_BATCH_SIZE;
      } else {
        let indexQuery = executor.selectFrom(EVALS_TABLE).select(['_id', 'team_id']);
        if (cursorTeamId !== undefined && cursorId !== undefined) {
          const lastTeamId = cursorTeamId;
          const lastId = cursorId;
          indexQuery = indexQuery
            .where('team_id', '<=', lastTeamId)
            .where((eb) =>
              eb.or([
                eb('team_id', '<', lastTeamId),
                eb.and([eb('team_id', '=', lastTeamId), eb('_id', '<', lastId)])
              ])
            );
        }
        const indexRows = await indexQuery
          .orderBy('team_id', 'desc')
          .orderBy('_id', 'desc')
          .limit(RECOVERY_BATCH_SIZE)
          .execute();
        if (indexRows.length === 0) {
          break;
        }
        const lastIndexRow = indexRows[indexRows.length - 1]!;
        cursorTeamId = lastIndexRow.team_id;
        cursorId = lastIndexRow._id;
        hasMore = indexRows.length === RECOVERY_BATCH_SIZE;

        let hydrateQuery = executor
          .selectFrom(EVALS_TABLE)
          .select(['_id', 'team_id', 'app_id', 'finish_time', 'error_message'])
          .where(
            '_id',
            'in',
            indexRows.map((row) => row._id)
          );
        if (params !== undefined) {
          hydrateQuery = hydrateQuery.where(
            sql<boolean>`(${sql.ref('error_message')} IS NULL OR OCTET_LENGTH(${sql.ref('error_message')}) = 0 OR CAST(${sql.ref('error_message')} AS BINARY) = ${sqlOceanBaseBinary(params.pausedError)})`
          );
        } else {
          hydrateQuery = hydrateQuery.where(
            sql<boolean>`(${sql.ref('error_message')} IS NULL OR OCTET_LENGTH(${sql.ref('error_message')}) = 0)`
          );
        }
        const hydratedRows = await hydrateQuery.execute();
        const hydratedById = new Map(hydratedRows.map((row) => [row._id, row]));
        evalRows = indexRows.flatMap((idx) => {
          const row = hydratedById.get(idx._id);
          return row !== undefined ? [row] : [];
        });
      }

      const uniqueAppIds = Array.from(
        new Set(evalRows.map((row) => row.app_id).filter((id) => id.length > 0))
      );
      if (uniqueAppIds.length > 0) {
        const activeApps = await executor
          .selectFrom(APPS_TABLE)
          .select(['_id', 'team_id'])
          .where('_id', 'in', uniqueAppIds)
          .where('delete_time', 'is', null)
          .execute();
        const appTeamById = new Map(activeApps.map((app) => [app._id, app.team_id]));

        const liveEvalRows = evalRows.filter((row) => appTeamById.get(row.app_id) === row.team_id);
        const finishedEvalIds = liveEvalRows
          .filter((row) => row.finish_time !== null)
          .map((row) => row._id);

        const pendingEvalIds = new Set<string>();
        if (finishedEvalIds.length > 0) {
          const pendingItems = await executor
            .selectFrom(EVAL_ITEMS_TABLE)
            .select(['eval_id'])
            .distinct()
            .where('eval_id', 'in', finishedEvalIds)
            .where('status', 'in', [...PENDING_EVAL_ITEM_STATUSES])
            .where('retry', '>', 0)
            .execute();
          for (const item of pendingItems) {
            pendingEvalIds.add(item.eval_id);
          }
        }

        const matchedRows = liveEvalRows.filter(
          (row) => row.finish_time === null || pendingEvalIds.has(row._id)
        );
        if (matchedRows.length > 0) {
          yield* this.parseList(
            matchedRows.map((row) => ({
              _id: row._id,
              teamId: row.team_id,
              errorMessage: row.error_message
            })),
            EvaluationRecoveryRowSchema
          );
        }
      }

      if (!hasMore) {
        break;
      }
    }
  }
}
