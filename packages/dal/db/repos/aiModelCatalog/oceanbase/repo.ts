import type { Kysely } from 'kysely';
import type z from 'zod';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import type { ModelDefaultIds } from '@fastgpt/global/core/ai/model/default';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { getConfiguredDbRuntime, type DbRuntime } from '../../../runtime';
import { runInTransaction } from '../../../transaction';
import type { DbReadOptions, DbSession } from '../../../types';
import {
  AIModelCatalogDefaultsReadSchema,
  AIModelCatalogDomainReadSchema,
  AIModelCatalogRevisionReadSchema,
  AIModelCatalogScopeSchema,
  PendingModelIssueScanSchema,
  UpsertSystemDefaultModelIdsWriteSchema,
  type AIModelCatalogDomainDTO,
  type AIModelCatalogRepository,
  type AIModelCatalogScope,
  type PendingModelIssueScan,
  type UpsertSystemDefaultModelIdsWriteInput
} from '../repo.type';
import {
  AIModelCatalogTableName,
  type AIModelCatalogDatabase,
  type AIModelCatalogOceanBaseRow
} from './table';

const AI_MODEL_CATALOG_SCOPE_KEY_INDEX = 'fg_ai_model_cat_scope_key';

/** 兼容 mysql2 已解析对象与驱动/桩返回的 JSON 文本双态，避免双重 `JSON.parse` 误转标量字符串。 */
const parseJsonColumn = (value: unknown): unknown => {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  if (
    !trimmed.startsWith('{') &&
    !trimmed.startsWith('[') &&
    trimmed !== 'null' &&
    trimmed !== 'true' &&
    trimmed !== 'false'
  ) {
    return value;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
};

/** 剔除默认槽位中值为 `undefined` 的键，与 Mongo 存储形态保持一致。 */
const sanitizeDefaultModelIds = (defaults: ModelDefaultIds): ModelDefaultIds =>
  Object.fromEntries(
    Object.entries(defaults).filter(([, value]) => value !== undefined)
  ) as ModelDefaultIds;

const buildScopeKey = (scope: z.output<typeof AIModelCatalogScopeSchema>): string =>
  scope.scope === ModelScopeEnum.system ? 'system' : `team:${scope.teamId}`;

/** AIModelCatalog 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseAIModelCatalogRepository
  extends OceanBaseRepositoryBase<
    AIModelCatalogDatabase,
    typeof AIModelCatalogTableName,
    typeof AIModelCatalogDomainReadSchema
  >
  implements AIModelCatalogRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AIModelCatalogTableName,
      readSchema: AIModelCatalogDomainReadSchema,
      runtime
    });
  }

  private mapRow(
    row: Pick<
      AIModelCatalogOceanBaseRow,
      '_id' | 'scope' | 'team_id' | 'default_model_ids' | 'catalog_revision'
    >
  ) {
    return {
      _id: row._id,
      scope: row.scope,
      teamId: row.team_id,
      defaultModelIds: parseJsonColumn(row.default_model_ids),
      catalogRevision: row.catalog_revision
    };
  }

  async incrementRevision({
    scope,
    tx
  }: {
    scope: AIModelCatalogScope;
    tx?: DbSession;
  }): Promise<number> {
    const initialExecutor = this.db(tx);
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const scopeKey = buildScopeKey(parsedScope);

    const executeIncrement = async (
      activeTx: DbSession,
      boundExecutor?: Kysely<AIModelCatalogDatabase>
    ): Promise<number> => {
      const txExecutor = boundExecutor ?? this.db(activeTx);
      const lockedRows = await this.selectForUpdate<
        Pick<AIModelCatalogOceanBaseRow, '_id' | 'catalog_revision'>
      >({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(AIModelCatalogTableName)
            .select(['_id', 'catalog_revision'])
            .where('scope_key', '=', scopeKey)
      });

      const existing = lockedRows[0];
      if (existing !== undefined) {
        const currentRevision = this.parseRow(
          {
            _id: existing._id,
            catalogRevision: existing.catalog_revision
          },
          AIModelCatalogRevisionReadSchema
        ).catalogRevision;
        const nextRevision = currentRevision + 1;

        await txExecutor
          .updateTable(AIModelCatalogTableName)
          .set({ catalog_revision: nextRevision })
          .where('_id', '=', existing._id)
          .execute();

        return nextRevision;
      }

      try {
        await this.withUniqueConflict(
          () =>
            txExecutor
              .insertInto(AIModelCatalogTableName)
              .values({
                _id: createEntityId(),
                scope: parsedScope.scope,
                team_id: parsedScope.scope === ModelScopeEnum.team ? parsedScope.teamId : null,
                default_model_ids: JSON.stringify({}),
                catalog_revision: 1,
                pending_issue_scans: null
              })
              .execute(),
          { table: AIModelCatalogTableName }
        );
        return 1;
      } catch (error) {
        // 并发首次初始化同一 scope 触发唯一约束竞争时转抛可重试事务冲突，交由 runInTransaction 重开事务加锁递增
        if (
          isDbUniqueConflictError(error) &&
          this.isUniqueConflictOnKey({
            error,
            table: AIModelCatalogTableName,
            keyNames: [AI_MODEL_CATALOG_SCOPE_KEY_INDEX]
          })
        ) {
          throw new DbTransactionConflictError(
            error,
            `${this.tableName} concurrent catalogRevision initialization conflict`
          );
        }
        throw error;
      }
    };

    if (tx !== undefined) {
      return executeIncrement(tx, initialExecutor);
    }

    if (getConfiguredDbRuntime('oceanbase') !== this.runtime) {
      throw new DbConfigurationError(
        `Cannot open implicit OceanBase transaction for "${this.tableName}" when repository is bound to a non-active DbRuntime`
      );
    }
    return runInTransaction((activeTx) => executeIncrement(activeTx), {
      dialect: 'oceanbase',
      datasource: this.datasource
    });
  }

  async appendPendingIssueScan({
    scope,
    batch,
    tx
  }: Parameters<AIModelCatalogRepository['appendPendingIssueScan']>[0]): Promise<void> {
    const executor = this.db(tx);
    if (tx === undefined) {
      throw new DbConfigurationError(
        'AIModelCatalogRepository.appendPendingIssueScan requires an active transaction'
      );
    }

    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const parsedBatch = PendingModelIssueScanSchema.parse(batch);
    const scopeKey = buildScopeKey(parsedScope);

    const lockedRows = await this.selectForUpdate<
      Pick<AIModelCatalogOceanBaseRow, '_id' | 'pending_issue_scans'>
    >({
      tx,
      skipLocked: false,
      buildQuery: (db) =>
        db
          .selectFrom(AIModelCatalogTableName)
          .select(['_id', 'pending_issue_scans'])
          .where('scope_key', '=', scopeKey)
    });

    const locked = lockedRows[0];
    if (locked === undefined) {
      return;
    }

    const rawScans = parseJsonColumn(locked.pending_issue_scans);
    const nextScans = Array.isArray(rawScans) ? [...rawScans, parsedBatch] : [parsedBatch];

    await executor
      .updateTable(AIModelCatalogTableName)
      .set({ pending_issue_scans: JSON.stringify(nextScans) })
      .where('_id', '=', locked._id)
      .execute();
  }

  async listPendingIssueScans(scope: AIModelCatalogScope): Promise<PendingModelIssueScan[]> {
    const executor = this.readDb();
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const row = await executor
      .selectFrom(AIModelCatalogTableName)
      .select(['pending_issue_scans'])
      .where('scope_key', '=', buildScopeKey(parsedScope))
      .limit(1)
      .executeTakeFirst();

    const rawScans = parseJsonColumn(row?.pending_issue_scans);
    const scans = Array.isArray(rawScans) ? rawScans : [];
    return scans.map((batch) => PendingModelIssueScanSchema.parse(batch));
  }

  async acknowledgeIssueScans({
    scope,
    revisions
  }: Parameters<AIModelCatalogRepository['acknowledgeIssueScans']>[0]): Promise<void> {
    const _executor = this.db();
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    if (revisions.length === 0) {
      return;
    }
    const scopeKey = buildScopeKey(parsedScope);
    const acknowledged = new Set(revisions);

    if (getConfiguredDbRuntime('oceanbase') !== this.runtime) {
      throw new DbConfigurationError(
        `Cannot open implicit OceanBase transaction for "${this.tableName}" when repository is bound to a non-active DbRuntime`
      );
    }

    await runInTransaction(
      async (activeTx) => {
        const txExecutor = this.db(activeTx);
        const lockedRows = await this.selectForUpdate<
          Pick<AIModelCatalogOceanBaseRow, '_id' | 'pending_issue_scans'>
        >({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (db) =>
            db
              .selectFrom(AIModelCatalogTableName)
              .select(['_id', 'pending_issue_scans'])
              .where('scope_key', '=', scopeKey)
        });

        const locked = lockedRows[0];
        if (locked === undefined) {
          return;
        }
        const rawScans = parseJsonColumn(locked.pending_issue_scans);
        if (!Array.isArray(rawScans) || rawScans.length === 0) {
          return;
        }

        const remaining = rawScans.filter((batch) =>
          isPlainRecord(batch) && typeof batch.revision === 'number'
            ? !acknowledged.has(batch.revision)
            : true
        );
        if (remaining.length === rawScans.length) {
          return;
        }

        await txExecutor
          .updateTable(AIModelCatalogTableName)
          .set({
            pending_issue_scans: remaining.length > 0 ? JSON.stringify(remaining) : null
          })
          .where('_id', '=', locked._id)
          .execute();
      },
      {
        dialect: 'oceanbase',
        datasource: this.datasource
      }
    );
  }

  async *iterateScopesWithPendingIssueScans(): AsyncGenerator<AIModelCatalogScope> {
    const executor = this.readDb();
    let lastId: string | undefined;

    while (true) {
      let query = executor
        .selectFrom(AIModelCatalogTableName)
        .select(['_id', 'scope', 'team_id'])
        .where('has_pending_scans', '=', 1)
        .where('scope', 'in', [ModelScopeEnum.system, ModelScopeEnum.team]);

      if (lastId !== undefined) {
        query = query.where('_id', '>', lastId);
      }

      const rows = await query.orderBy('_id', 'asc').limit(100).execute();
      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        if (row.scope === ModelScopeEnum.system) {
          yield { scope: ModelScopeEnum.system };
        } else if (row.team_id !== null) {
          yield { scope: ModelScopeEnum.team, teamId: this.normalizeId(row.team_id) };
        }
      }

      lastId = rows[rows.length - 1]._id;
      if (rows.length < 100) {
        break;
      }
    }
  }

  async readRevision({
    scope,
    tx
  }: {
    scope: AIModelCatalogScope;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.readDb({ tx });
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const row = await executor
      .selectFrom(AIModelCatalogTableName)
      .select(['_id', 'catalog_revision'])
      .where('scope_key', '=', buildScopeKey(parsedScope))
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return 0;
    }

    return this.parseRow(
      { _id: row._id, catalogRevision: row.catalog_revision },
      AIModelCatalogRevisionReadSchema
    ).catalogRevision;
  }

  async findByScope({
    scope,
    tx
  }: {
    scope: AIModelCatalogScope;
    tx?: DbSession;
  }): Promise<AIModelCatalogDomainDTO | null> {
    const executor = this.readDb({ tx });
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const row = await executor
      .selectFrom(AIModelCatalogTableName)
      .select(['_id', 'scope', 'team_id', 'default_model_ids', 'catalog_revision'])
      .where('scope_key', '=', buildScopeKey(parsedScope))
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapRow(row) : undefined);
  }

  async findSystemDefaultModelIds({
    tx,
    useReadReplica
  }: DbReadOptions = {}): Promise<ModelDefaultIds> {
    const executor = this.readDb({ tx, useReadReplica });
    const row = await executor
      .selectFrom(AIModelCatalogTableName)
      .select(['_id', 'default_model_ids'])
      .where('scope_key', '=', ModelScopeEnum.system)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return {};
    }

    return this.parseRow(
      { _id: row._id, defaultModelIds: parseJsonColumn(row.default_model_ids) },
      AIModelCatalogDefaultsReadSchema
    ).defaultModelIds;
  }

  async upsertSystemDefaultModelIds({
    defaultModelIds,
    tx
  }: {
    defaultModelIds: UpsertSystemDefaultModelIdsWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    const _executor = this.db(tx);
    const parsedDefaults = sanitizeDefaultModelIds(
      UpsertSystemDefaultModelIdsWriteSchema.parse(defaultModelIds)
    );
    const serializedDefaults = JSON.stringify(parsedDefaults);

    await this.upsertRow({
      values: {
        _id: createEntityId(),
        scope: ModelScopeEnum.system,
        team_id: null,
        default_model_ids: serializedDefaults,
        catalog_revision: 0,
        pending_issue_scans: null
      },
      update: {
        default_model_ids: serializedDefaults
      },
      tx
    });
  }
}
