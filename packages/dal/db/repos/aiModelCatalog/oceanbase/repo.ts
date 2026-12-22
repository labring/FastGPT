import { sql } from 'kysely';
import type z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import type { ModelDefaultIds } from '@fastgpt/global/core/ai/model/default';
import {
  DbConfigurationError,
  DbTransactionConflictError,
  isDbUniqueConflictError
} from '../../../errors';
import {
  decodeOceanBaseThreeStateJson,
  OceanBaseRepositoryBase,
  sqlOceanBaseJson
} from '../../../oceanbase/base';
import { omitUndefinedFields } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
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
  AIModelCatalogPendingScanTableName,
  AIModelCatalogTableName,
  type AIModelCatalogDatabase,
  type AIModelCatalogOceanBaseRow
} from './table';

const AI_MODEL_CATALOG_SCOPE_KEY_INDEX = 'fg_ai_model_cat_scope_key';
const PENDING_SCAN_SCOPE_PAGE_SIZE = 100;
/** 单次确认的修订号批次上限，保证单条 DELETE 参数有界且目录行锁按短事务释放。 */
const PENDING_SCAN_ACK_CHUNK_SIZE = 400;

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
    > & { default_model_ids_json_type: unknown }
  ) {
    return {
      _id: row._id,
      scope: row.scope,
      teamId: row.team_id,
      defaultModelIds: decodeOceanBaseThreeStateJson(
        row.default_model_ids,
        row.default_model_ids_json_type
      ),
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
    const writeTx = this.prepareWriteTx(tx);
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const scopeKey = buildScopeKey(parsedScope);

    return writeTx.run(async (txExecutor, activeTx) => {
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
                default_model_ids: sqlOceanBaseJson({}),
                catalog_revision: 1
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

    // 锁定目录父行串行化同一作用域的修订号追加与确认，确保批次按事务顺序落子表。
    const lockedRows = await this.selectForUpdate<Pick<AIModelCatalogOceanBaseRow, '_id'>>({
      tx,
      skipLocked: false,
      buildQuery: (db) =>
        db.selectFrom(AIModelCatalogTableName).select(['_id']).where('scope_key', '=', scopeKey)
    });

    const locked = lockedRows[0];
    if (locked === undefined) {
      return;
    }

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(AIModelCatalogPendingScanTableName)
          .values({
            catalog_id: locked._id,
            revision: parsedBatch.revision,
            changes: sqlOceanBaseJson(parsedBatch.changes),
            created_at_ms: parsedBatch.createdAt ?? null,
            due_at_ms: parsedBatch.dueAt ?? null
          })
          .execute(),
      { table: AIModelCatalogPendingScanTableName }
    );
  }

  async listPendingIssueScans(scope: AIModelCatalogScope): Promise<PendingModelIssueScan[]> {
    const executor = this.readDb();
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const catalog = await executor
      .selectFrom(AIModelCatalogTableName)
      .select(['_id'])
      .where('scope_key', '=', buildScopeKey(parsedScope))
      .limit(1)
      .executeTakeFirst();

    if (catalog === undefined) {
      return [];
    }

    const rows = await executor
      .selectFrom(AIModelCatalogPendingScanTableName)
      .select([
        'revision',
        'changes',
        'created_at_ms',
        'due_at_ms',
        sql<unknown>`JSON_TYPE(changes)`.as('changes_json_type')
      ])
      .where('catalog_id', '=', catalog._id)
      .orderBy('revision', 'asc')
      .execute();

    return rows.map((row) =>
      PendingModelIssueScanSchema.parse({
        revision: row.revision,
        ...(row.created_at_ms !== null ? { createdAt: row.created_at_ms } : {}),
        ...(row.due_at_ms !== null ? { dueAt: row.due_at_ms } : {}),
        changes: decodeOceanBaseThreeStateJson(row.changes, row.changes_json_type)
      })
    );
  }

  async acknowledgeIssueScans({
    scope,
    revisions
  }: Parameters<AIModelCatalogRepository['acknowledgeIssueScans']>[0]): Promise<void> {
    const writeTx = this.prepareWriteTx();
    const parsedScope = AIModelCatalogScopeSchema.parse(scope);
    const acknowledged = Array.from(new Set(revisions));
    if (acknowledged.length === 0) {
      return;
    }
    const scopeKey = buildScopeKey(parsedScope);

    for (const chunk of this.chunkBatch(acknowledged, PENDING_SCAN_ACK_CHUNK_SIZE)) {
      const lockedCatalog = await writeTx.run(async (txExecutor, activeTx) => {
        const lockedRows = await this.selectForUpdate<Pick<AIModelCatalogOceanBaseRow, '_id'>>({
          tx: activeTx,
          skipLocked: false,
          buildQuery: (db) =>
            db.selectFrom(AIModelCatalogTableName).select(['_id']).where('scope_key', '=', scopeKey)
        });

        const locked = lockedRows[0];
        if (locked === undefined) {
          return false;
        }

        await txExecutor
          .deleteFrom(AIModelCatalogPendingScanTableName)
          .where('catalog_id', '=', locked._id)
          .where('revision', 'in', chunk)
          .executeTakeFirst();
        return true;
      });
      if (!lockedCatalog) {
        return;
      }
    }
  }

  async *iterateScopesWithPendingIssueScans(): AsyncGenerator<AIModelCatalogScope> {
    const executor = this.readDb();
    let lastId = '';

    while (true) {
      const rows = await executor
        .selectFrom(AIModelCatalogTableName)
        .select(['_id', 'scope', 'team_id'])
        .where('scope', 'in', [ModelScopeEnum.system, ModelScopeEnum.team])
        .where('_id', '>', lastId)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom(AIModelCatalogPendingScanTableName)
              .select('catalog_id')
              .whereRef('catalog_id', '=', `${AIModelCatalogTableName}._id`)
          )
        )
        .orderBy('_id', 'asc')
        .limit(PENDING_SCAN_SCOPE_PAGE_SIZE)
        .execute();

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

      const nextLastId = rows[rows.length - 1]!._id;
      if (rows.length < PENDING_SCAN_SCOPE_PAGE_SIZE || nextLastId === lastId) {
        break;
      }
      lastId = nextLastId;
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
      .select([
        '_id',
        'scope',
        'team_id',
        'default_model_ids',
        'catalog_revision',
        sql<unknown>`JSON_TYPE(default_model_ids)`.as('default_model_ids_json_type')
      ])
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
      .select([
        '_id',
        'default_model_ids',
        sql<unknown>`JSON_TYPE(default_model_ids)`.as('default_model_ids_json_type')
      ])
      .where('scope_key', '=', ModelScopeEnum.system)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return {};
    }

    return this.parseRow(
      {
        _id: row._id,
        defaultModelIds: decodeOceanBaseThreeStateJson(
          row.default_model_ids,
          row.default_model_ids_json_type
        )
      },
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
    const parsedDefaults = omitUndefinedFields(
      UpsertSystemDefaultModelIdsWriteSchema.parse(defaultModelIds)
    );

    await this.upsertRow({
      values: {
        _id: createEntityId(),
        scope: ModelScopeEnum.system,
        team_id: null,
        default_model_ids: sqlOceanBaseJson(parsedDefaults),
        catalog_revision: 0
      },
      update: {
        default_model_ids: sqlOceanBaseJson(parsedDefaults)
      },
      tx
    });
  }
}
