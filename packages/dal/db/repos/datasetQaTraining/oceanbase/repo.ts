import { sql, type ExpressionBuilder, type InsertObject, type Kysely, type SqlBool } from 'kysely';
import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import {
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlOceanBaseNullableJson,
  sqlOceanBaseNullableUtf8Bin,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit, resolveEntityIdScope } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateDatasetQaTrainingWriteSchema,
  DatasetQaTrainingCountsReadSchema,
  DatasetQaTrainingDomainReadSchema,
  DatasetQaTrainingStatusSchema,
  MAX_DATASET_QA_TRAINING_LIST_LIMIT,
  type CreateDatasetQaTrainingWriteInput,
  type DatasetQaTrainingCounts,
  type DatasetQaTrainingDomainDTO,
  type DatasetQaTrainingRepository,
  type DatasetQaTrainingScope,
  type DatasetQaTrainingStatus
} from '../repo.type';
import {
  DatasetQaTrainingTableName,
  type DatasetQaTrainingDatabase,
  type DatasetQaTrainingSelectableRow
} from './table';

const DATASET_QA_TRAINING_SELECT_COLUMNS = [
  '_id',
  'team_id',
  'tmb_id',
  'dataset_id',
  'collection_id',
  'q',
  'chunk_index',
  'data_metadata',
  'status',
  'error_msg',
  'create_time',
  'update_time'
] as const;

type ResolvedScope = {
  id?: string;
  teamId?: string;
  datasetIds?: string[];
  collectionIds?: string[];
  status?: DatasetQaTrainingStatus;
};

type QaTrainingEb = ExpressionBuilder<DatasetQaTrainingDatabase, typeof DatasetQaTrainingTableName>;

const buildScopeWhere = (scope: ResolvedScope) => (eb: QaTrainingEb) => {
  const conditions = [];
  if (scope.id !== undefined) {
    conditions.push(eb('_id', '=', scope.id));
  }
  if (scope.teamId !== undefined) {
    conditions.push(eb('team_id', '=', scope.teamId));
  }
  if (scope.datasetIds !== undefined) {
    conditions.push(
      scope.datasetIds.length === 1
        ? eb('dataset_id', '=', scope.datasetIds[0]!)
        : eb('dataset_id', 'in', scope.datasetIds)
    );
  }
  if (scope.collectionIds !== undefined) {
    conditions.push(
      scope.collectionIds.length === 1
        ? eb('collection_id', '=', scope.collectionIds[0]!)
        : eb('collection_id', 'in', scope.collectionIds)
    );
  }
  if (scope.status !== undefined) {
    conditions.push(
      eb('status', '=', scope.status),
      sql<SqlBool>`OCTET_LENGTH(${sql.ref('status')}) = ${Buffer.byteLength(scope.status, 'utf8')}`
    );
  }
  return conditions.length > 0 ? eb.and(conditions) : sql<SqlBool>`1 = 1`;
};

const buildEditableStatusWhere = (includeActive: boolean) => (eb: QaTrainingEb) => {
  if (!includeActive) {
    return eb.and([
      eb('status', '=', 'error'),
      sql<SqlBool>`OCTET_LENGTH(${sql.ref('status')}) = 5`
    ]);
  }
  const knownStatuses = DatasetQaTrainingStatusSchema.options;
  return eb.or([
    eb('status', 'is', null),
    ...knownStatuses.map((status) =>
      eb.and([
        eb('status', '=', status),
        sql<SqlBool>`OCTET_LENGTH(${sql.ref('status')}) = ${Buffer.byteLength(status, 'utf8')}`
      ])
    )
  ]);
};

const mapRow = (row: DatasetQaTrainingSelectableRow) => ({
  _id: row._id,
  teamId: row.team_id,
  tmbId: row.tmb_id,
  datasetId: row.dataset_id,
  collectionId: row.collection_id,
  q: row.q,
  chunkIndex: row.chunk_index,
  dataMetadata:
    row.data_metadata === null ? undefined : parseOceanBaseJsonColumn(row.data_metadata),
  status: row.status,
  errorMsg: row.error_msg,
  createTime: row.create_time,
  updateTime: row.update_time
});

/** DatasetQaTraining 仓储的 OceanBase（4.3+ / SeekDB MySQL 兼容模式）Kysely 实现。 */
export class OceanBaseDatasetQaTrainingRepository
  extends OceanBaseRepositoryBase<
    DatasetQaTrainingDatabase,
    typeof DatasetQaTrainingTableName,
    typeof DatasetQaTrainingDomainReadSchema
  >
  implements DatasetQaTrainingRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: DatasetQaTrainingTableName,
      readSchema: DatasetQaTrainingDomainReadSchema,
      runtime
    });
  }

  private resolveScopeFilter(params: {
    id?: string;
    teamId?: string;
    datasetId?: string;
    datasetIds?: readonly string[];
    collectionId?: string;
    collectionIds?: readonly string[];
    status?: DatasetQaTrainingStatus;
  }): ResolvedScope | null {
    const resolved: ResolvedScope = {};
    if (params.id !== undefined) {
      const normalizedId = this.tryNormalizeId(params.id);
      if (normalizedId === null) return null;
      resolved.id = normalizedId;
    }
    if (params.teamId !== undefined) {
      const normalizedTeamId = this.tryNormalizeId(params.teamId);
      if (normalizedTeamId === null) return null;
      resolved.teamId = normalizedTeamId;
    }
    const datasetScope = resolveEntityIdScope({
      singleId: params.datasetId,
      multiIds: params.datasetIds
    });
    if (datasetScope === null) return null;
    if (datasetScope !== undefined) {
      resolved.datasetIds = datasetScope;
    }
    const collectionScope = resolveEntityIdScope({
      singleId: params.collectionId,
      multiIds: params.collectionIds
    });
    if (collectionScope === null) return null;
    if (collectionScope !== undefined) {
      resolved.collectionIds = collectionScope;
    }
    if (params.status !== undefined) {
      resolved.status = params.status;
    }
    return resolved;
  }

  private expandScopeChunks(scope: ResolvedScope): ResolvedScope[] {
    const fixedParams =
      (scope.id !== undefined ? 1 : 0) +
      (scope.teamId !== undefined ? 1 : 0) +
      (scope.status !== undefined ? 2 : 0);
    const paramBudget = Math.max(1, DEFAULT_OCEANBASE_MAX_BIND_PARAMS - fixedParams);

    const dsGroups =
      scope.datasetIds !== undefined
        ? this.chunkBatch(
            scope.datasetIds,
            Math.min(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE, paramBudget)
          )
        : [undefined];

    const expanded: ResolvedScope[] = [];
    for (const dsChunk of dsGroups) {
      const dsCost = dsChunk?.length ?? 0;
      const colBudget = Math.max(
        1,
        Math.min(DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE, paramBudget - dsCost)
      );
      if (scope.collectionIds !== undefined) {
        for (const colChunk of this.chunkBatch(scope.collectionIds, colBudget)) {
          expanded.push({
            ...scope,
            ...(dsChunk !== undefined ? { datasetIds: dsChunk } : {}),
            collectionIds: colChunk
          });
        }
      } else {
        expanded.push({
          ...scope,
          ...(dsChunk !== undefined ? { datasetIds: dsChunk } : {})
        });
      }
    }
    return expanded;
  }

  async findById({
    id,
    scope,
    tx
  }: {
    id: string;
    scope?: Partial<DatasetQaTrainingScope>;
    tx?: DbSession;
  }): Promise<DatasetQaTrainingDomainDTO | null> {
    const executor = this.readDb({ tx });
    const filter = this.resolveScopeFilter({
      id,
      teamId: scope?.teamId,
      datasetId: scope?.datasetId,
      collectionId: scope?.collectionId
    });
    if (filter === null) return null;

    const row = await executor
      .selectFrom(DatasetQaTrainingTableName)
      .select(DATASET_QA_TRAINING_SELECT_COLUMNS)
      .where(buildScopeWhere(filter))
      .limit(1)
      .executeTakeFirst();
    return row !== undefined ? this.parseRow(mapRow(row)) : null;
  }

  async findOneEditable({
    teamId,
    datasetId,
    collectionId,
    taskId,
    includeActive = false,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId: string;
    includeActive?: boolean;
    tx?: DbSession;
  }): Promise<DatasetQaTrainingDomainDTO | null> {
    const executor = this.readDb({ tx });
    const filter = this.resolveScopeFilter({
      id: taskId,
      teamId,
      datasetId,
      collectionId
    });
    if (filter === null) return null;

    const row = await executor
      .selectFrom(DatasetQaTrainingTableName)
      .select(DATASET_QA_TRAINING_SELECT_COLUMNS)
      .where(buildScopeWhere(filter))
      .where(buildEditableStatusWhere(includeActive))
      .limit(1)
      .executeTakeFirst();
    return row !== undefined ? this.parseRow(mapRow(row)) : null;
  }

  async list({
    teamId,
    datasetId,
    collectionId,
    status,
    sort = 'chunkOrder',
    limit,
    tx
  }: {
    teamId?: string;
    datasetId?: string;
    collectionId?: string;
    status?: DatasetQaTrainingStatus;
    sort?: 'chunkOrder' | 'idAsc';
    limit?: number;
    tx?: DbSession;
  }): Promise<DatasetQaTrainingDomainDTO[]> {
    const executor = this.readDb({ tx, useReadReplica: false });
    if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
      return [];
    }
    const filter = this.resolveScopeFilter({ teamId, datasetId, collectionId, status });
    if (filter === null) return [];

    const rows = await executor
      .selectFrom(DatasetQaTrainingTableName)
      .select(DATASET_QA_TRAINING_SELECT_COLUMNS)
      .where(buildScopeWhere(filter))
      .$if(sort === 'idAsc', (qb) => qb.orderBy('_id', 'asc'))
      .$if(sort !== 'idAsc', (qb) => qb.orderBy('chunk_index', 'asc').orderBy('_id', 'asc'))
      .$if(limit !== undefined, (qb) =>
        qb.limit(
          clampQueryLimit(limit!, {
            defaultLimit: 100,
            maxLimit: MAX_DATASET_QA_TRAINING_LIST_LIMIT
          })
        )
      )
      .execute();
    return this.parseList(rows.map(mapRow));
  }

  async exists({
    tx,
    excludedCollectionIds,
    ...scopeParams
  }: Parameters<DatasetQaTrainingRepository['exists']>[0]): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica: false });
    const filter = this.resolveScopeFilter(scopeParams);
    if (filter === null) return false;

    const excludedList =
      excludedCollectionIds && excludedCollectionIds.length > 0
        ? toUniqueEntityIds(excludedCollectionIds)
        : [];
    const excludedSet = new Set(excludedList);

    let effectiveFilter = filter;
    if (excludedSet.size > 0 && effectiveFilter.collectionIds !== undefined) {
      const remaining = effectiveFilter.collectionIds.filter((id) => !excludedSet.has(id));
      if (remaining.length === 0) return false;
      effectiveFilter = { ...effectiveFilter, collectionIds: remaining };
    }

    // collectionIds 已在内存减除 excludedSet；无 collectionIds 且排除集过大时改为有界键集扫描不同 collection_id。
    const canInlineExclude =
      effectiveFilter.collectionIds === undefined &&
      excludedList.length > 0 &&
      excludedList.length <= DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;
    const needsScanExclude =
      effectiveFilter.collectionIds === undefined &&
      excludedList.length > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE;

    for (const chunkScope of this.expandScopeChunks(effectiveFilter)) {
      if (needsScanExclude) {
        let cursor: string | undefined;
        while (true) {
          const page = await executor
            .selectFrom(DatasetQaTrainingTableName)
            .select('collection_id')
            .distinct()
            .where(buildScopeWhere(chunkScope))
            .$if(cursor !== undefined, (qb) => qb.where('collection_id', '>', cursor!))
            .orderBy('collection_id', 'asc')
            .limit(100)
            .execute();
          if (page.length === 0) break;
          if (page.some((row) => !excludedSet.has(row.collection_id))) {
            return true;
          }
          if (page.length < 100) break;
          cursor = page[page.length - 1]!.collection_id;
        }
        continue;
      }

      const found = await executor
        .selectFrom(DatasetQaTrainingTableName)
        .select('_id')
        .where(buildScopeWhere(chunkScope))
        .$if(canInlineExclude, (qb) => qb.where('collection_id', 'not in', excludedList))
        .limit(1)
        .executeTakeFirst();
      if (found !== undefined) {
        return true;
      }
    }
    return false;
  }

  async count({
    teamId,
    datasetId,
    collectionId,
    status,
    tx
  }: {
    teamId?: string;
    datasetId?: string;
    collectionId?: string;
    status?: DatasetQaTrainingStatus;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.readDb({ tx });
    const filter = this.resolveScopeFilter({ teamId, datasetId, collectionId, status });
    if (filter === null) return 0;

    const row = await executor
      .selectFrom(DatasetQaTrainingTableName)
      .select((eb) => eb.fn.countAll<string | number>().as('cnt'))
      .where(buildScopeWhere(filter))
      .executeTakeFirst();
    return Number(row?.cnt ?? 0);
  }

  async countByCollections({
    teamId,
    datasetId,
    collectionIds,
    useReadReplica = false,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionIds: readonly string[];
    useReadReplica?: boolean;
    tx?: DbSession;
  }): Promise<DatasetQaTrainingCounts[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedDatasetId = this.tryNormalizeId(datasetId);
    if (normalizedTeamId === null || normalizedDatasetId === null) {
      return [];
    }
    const uniqueCollectionIds = toUniqueEntityIds(collectionIds);
    if (uniqueCollectionIds.length === 0) {
      return [];
    }

    const merged: DatasetQaTrainingCounts[] = [];
    for (const chunk of this.chunkBatch(uniqueCollectionIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(DatasetQaTrainingTableName)
        .select([
          'collection_id',
          sql<
            string | number
          >`SUM(CASE WHEN ${sql.ref('status')} = 'active' AND OCTET_LENGTH(${sql.ref('status')}) = 6 THEN 1 ELSE 0 END)`.as(
            'active_count'
          ),
          sql<
            string | number
          >`SUM(CASE WHEN ${sql.ref('status')} = 'error' AND OCTET_LENGTH(${sql.ref('status')}) = 5 THEN 1 ELSE 0 END)`.as(
            'final_error_count'
          )
        ])
        .where('team_id', '=', normalizedTeamId)
        .where('dataset_id', '=', normalizedDatasetId)
        .where('collection_id', 'in', chunk)
        .groupBy('collection_id')
        .execute();

      merged.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row.collection_id,
            activeCount: Number(row.active_count ?? 0),
            finalErrorCount: Number(row.final_error_count ?? 0)
          })),
          DatasetQaTrainingCountsReadSchema
        )
      );
    }

    merged.sort((left, right) => compareOceanBaseUtf8(left._id, right._id));
    return merged;
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateDatasetQaTrainingWriteInput[];
    tx?: DbSession;
  }): Promise<DatasetQaTrainingDomainDTO[]> {
    const writeTx = this.prepareWriteTx(tx);
    if (items.length === 0) {
      return [];
    }

    const now = new Date();
    const rows: InsertObject<DatasetQaTrainingDatabase, typeof DatasetQaTrainingTableName>[] = [];
    const dtoInputs: Array<ReturnType<typeof mapRow>> = [];

    for (const item of items) {
      const parsed = CreateDatasetQaTrainingWriteSchema.parse(item);
      const id = this.normalizeId(parsed._id ?? createEntityId());
      const teamId = this.normalizeId(parsed.teamId);
      const tmbId = this.normalizeId(parsed.tmbId);
      const datasetId = this.normalizeId(parsed.datasetId);
      const collectionId = this.normalizeId(parsed.collectionId);
      const q = parsed.q ?? '';
      const chunkIndex = parsed.chunkIndex ?? 0;
      const status = parsed.status ?? 'active';
      const errorMsg = parsed.errorMsg ?? null;
      const serializedMetadata = sqlOceanBaseNullableJson(parsed.dataMetadata);

      rows.push({
        _id: id,
        team_id: teamId,
        tmb_id: tmbId,
        dataset_id: datasetId,
        collection_id: collectionId,
        q: sqlOceanBaseUtf8Bin(q),
        chunk_index: chunkIndex,
        data_metadata: serializedMetadata,
        status,
        error_msg: sqlOceanBaseNullableUtf8Bin(errorMsg),
        create_time: now,
        update_time: now
      });

      dtoInputs.push({
        _id: id,
        teamId,
        tmbId,
        datasetId,
        collectionId,
        q,
        chunkIndex,
        dataMetadata: parsed.dataMetadata,
        status,
        errorMsg,
        createTime: now,
        updateTime: now
      });
    }

    if (rows.length > DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE && tx === undefined) {
      await writeTx.run(async (_exec, activeTx) => {
        await this.insertChunked({ rows, tx: activeTx });
      });
    } else {
      await this.insertChunked({ rows, tx });
    }

    return this.parseList(dtoInputs);
  }

  async markFailed({
    teamId,
    datasetId,
    collectionId,
    id,
    errorMsg,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    id: string;
    errorMsg: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.db(tx);
    const filter = this.resolveScopeFilter({
      id,
      teamId,
      datasetId,
      collectionId,
      status: 'active'
    });
    if (filter === null) return false;

    const res = await executor
      .updateTable(DatasetQaTrainingTableName)
      .set({
        status: 'error',
        error_msg: sqlOceanBaseUtf8Bin(errorMsg),
        update_time: new Date()
      })
      .where(buildScopeWhere(filter))
      .executeTakeFirst();
    return Number(res?.numUpdatedRows ?? 0n) > 0;
  }

  async retryMany({
    teamId,
    datasetId,
    collectionId,
    taskId,
    includeActive = false,
    edit,
    tx
  }: {
    teamId: string;
    datasetId: string;
    collectionId: string;
    taskId?: string;
    includeActive?: boolean;
    edit?: { q?: string; chunkIndex?: number };
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const filter = this.resolveScopeFilter({
      id: taskId,
      teamId,
      datasetId,
      collectionId
    });
    if (filter === null) return 0;

    const res = await executor
      .updateTable(DatasetQaTrainingTableName)
      .set({
        status: 'active',
        error_msg: null,
        update_time: new Date(),
        ...(edit?.q !== undefined ? { q: sqlOceanBaseUtf8Bin(edit.q) } : {}),
        ...(edit?.chunkIndex !== undefined ? { chunk_index: edit.chunkIndex } : {})
      })
      .where(buildScopeWhere(filter))
      .where(buildEditableStatusWhere(includeActive))
      .executeTakeFirst();
    return Number(res?.numUpdatedRows ?? 0n);
  }

  async deleteOne({
    id,
    teamId,
    datasetId,
    collectionId,
    status,
    tx
  }: {
    id: string;
    teamId?: string;
    datasetId?: string;
    collectionId?: string;
    status?: DatasetQaTrainingStatus;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const filter = this.resolveScopeFilter({ id, teamId, datasetId, collectionId, status });
    if (filter === null) return 0;

    const res = await executor
      .deleteFrom(DatasetQaTrainingTableName)
      .where(buildScopeWhere(filter))
      .limit(1)
      .executeTakeFirst();
    return Number(res?.numDeletedRows ?? 0n);
  }

  private async executeScopedDelete(
    executor: Kysely<DatasetQaTrainingDatabase>,
    scope: ResolvedScope,
    batchSize?: number
  ): Promise<number> {
    const chunks = this.expandScopeChunks(scope);
    if (batchSize !== undefined) {
      const safeLimit = clampQueryLimit(batchSize, { defaultLimit: 500, maxLimit: 500 });
      const targetIds: string[] = [];
      for (const chunkScope of chunks) {
        const remaining = safeLimit - targetIds.length;
        if (remaining <= 0) break;
        const rows = await executor
          .selectFrom(DatasetQaTrainingTableName)
          .select('_id')
          .where(buildScopeWhere(chunkScope))
          .orderBy('_id', 'asc')
          .limit(remaining)
          .execute();
        for (const row of rows) {
          targetIds.push(row._id);
        }
      }
      if (targetIds.length === 0) return 0;
      const res = await executor
        .deleteFrom(DatasetQaTrainingTableName)
        .where('_id', 'in', targetIds)
        .executeTakeFirst();
      return Number(res?.numDeletedRows ?? 0n);
    }

    let deletedTotal = 0;
    for (const chunkScope of chunks) {
      const res = await executor
        .deleteFrom(DatasetQaTrainingTableName)
        .where(buildScopeWhere(chunkScope))
        .executeTakeFirst();
      deletedTotal += Number(res?.numDeletedRows ?? 0n);
    }
    return deletedTotal;
  }

  async deleteMany({
    teamId,
    datasetId,
    datasetIds,
    collectionId,
    collectionIds,
    batchSize,
    tx
  }: Parameters<DatasetQaTrainingRepository['deleteMany']>[0]): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const filter = this.resolveScopeFilter({
      teamId,
      datasetId,
      datasetIds,
      collectionId,
      collectionIds
    });
    if (
      filter === null ||
      (filter.teamId === undefined &&
        filter.datasetIds === undefined &&
        filter.collectionIds === undefined)
    ) {
      return 0;
    }

    return writeTx.run((exec) => this.executeScopedDelete(exec, filter, batchSize));
  }
}
