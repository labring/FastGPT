import {
  sql,
  type InsertObject,
  type RawBuilder,
  type SelectQueryBuilder,
  type UpdateObject
} from 'kysely';
import z from 'zod';
import { createEntityId, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { dedupeNonEmptyStrings, omitUndefinedFields } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession } from '../../../types';
import {
  AIModelConfigPatchSchema,
  AIModelDefaultCheckReadSchema,
  AIModelDeprecationConfigReadSchema,
  AIModelDisplayNameReadSchema,
  AIModelDomainReadSchema,
  AIModelIdentifierReadSchema,
  AIModelIdentityReadSchema,
  AIModelIssueScanReadSchema,
  AIModelScopeFilterSchema,
  AIModelSortOrderReadSchema,
  AIModelStatusSummaryReadSchema,
  AIModelSummaryReadSchema,
  BulkSyncSystemAIModelOperationSchema,
  CreateAIModelWriteSchema,
  DeletedAIModelSummaryReadSchema,
  UpdateAIModelSortOrderItemWriteSchema,
  type AIModelConfigPatch,
  type AIModelDefaultCheckDTO,
  type AIModelDeprecationConfigDTO,
  type AIModelDisplayNameDTO,
  type AIModelDomainDTO,
  type AIModelIdentifierDTO,
  type AIModelIdentityDTO,
  type AIModelIssueScanDTO,
  type AIModelListSortBy,
  type AIModelRepository,
  type AIModelScopeFilter,
  type AIModelSortOrderDTO,
  type AIModelStatusSummaryDTO,
  type AIModelSummaryDTO,
  type BulkSyncSystemAIModelOperation,
  type CreateAIModelWriteInput,
  type DeletedAIModelSummaryDTO,
  type UpdateAIModelSortOrderItemWriteInput
} from '../repo.type';
import { AIModelTableName, type AIModelDatabase, type AIModelOceanBaseRow } from './table';

const AI_MODEL_SYSTEM_NAME_INDEX = 'fg_ai_model_system_name';

const AI_MODEL_FULL_SELECT_COLUMNS = [
  '_id',
  'model',
  'type',
  'provider',
  'name',
  'scope',
  'sort_order',
  'tmb_id',
  'team_id',
  'is_active',
  'is_upcoming_deprecation',
  'request_url',
  'request_auth',
  'test_mode',
  'pricing',
  'config',
  'null_fields'
] as const;

type AIModelFullSelectedRow = Pick<
  AIModelOceanBaseRow,
  (typeof AI_MODEL_FULL_SELECT_COLUMNS)[number]
>;

type NullTrackableField =
  | 'sortOrder'
  | 'tmbId'
  | 'teamId'
  | 'isActive'
  | 'isUpcomingDeprecation'
  | 'requestUrl'
  | 'requestAuth'
  | 'testMode'
  | 'pricing'
  | 'config'
  | 'deleteTime';

type AIModelInsertRow = InsertObject<AIModelDatabase, typeof AIModelTableName>;
type AIModelUpdateRow = UpdateObject<AIModelDatabase, typeof AIModelTableName>;

const isLiteralPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!isPlainRecord(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** 递归剔除普通对象中的 `undefined` 键（保留 `null`、`0`、`false`、`''`、`{}` 与数组），对齐 Mongo 落库形态。 */
const omitUndefinedDeep = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => omitUndefinedDeep(item));
  }
  if (!isLiteralPlainObject(value)) {
    return value;
  }
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      cleaned[key] = omitUndefinedDeep(entry);
    }
  }
  return cleaned;
};

const omitUndefinedRecord = (record: Record<string, unknown>): Record<string, unknown> => {
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (entry !== undefined) {
      cleaned[key] = omitUndefinedDeep(entry);
    }
  }
  return cleaned;
};

/**
 * 兼容 mysql2 已解析对象与驱动/桩返回的 JSON 文本双态，避免双重 `JSON.parse` 误转标量字符串
 * （受 PR OB-4 只读边界约束暂置于单仓储内，后续统一收敛至 OceanBaseRepositoryBase）。
 */
const parseJsonColumn = (value: unknown): unknown => {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return value;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
};

const parseNullFieldsMap = (value: unknown): Record<string, unknown> | undefined => {
  const parsed = parseJsonColumn(value);
  return isPlainRecord(parsed) ? parsed : undefined;
};

const hasExplicitNullFlag = (
  nullFields: Record<string, unknown> | undefined,
  field: NullTrackableField
): boolean => nullFields !== undefined && (nullFields[field] === true || nullFields[field] === 1);

const resolveNullableField = <T>(
  value: T | null,
  nullFields: Record<string, unknown> | undefined,
  field: NullTrackableField
): T | null | undefined => {
  if (value !== null) {
    return value;
  }
  return hasExplicitNullFlag(nullFields, field) ? null : undefined;
};

const mapTinyIntToBoolean = (value: unknown): unknown => {
  if (value === 1) return true;
  if (value === 0) return false;
  return value;
};

const buildNullFieldsUpdateSql = ({
  setNull = [],
  clearNull = []
}: {
  setNull?: readonly NullTrackableField[];
  clearNull?: readonly NullTrackableField[];
}): RawBuilder<string | null> | undefined => {
  const uniqueSet = Array.from(new Set(setNull));
  const uniqueClear = Array.from(new Set(clearNull)).filter((f) => !uniqueSet.includes(f));
  if (uniqueSet.length === 0 && uniqueClear.length === 0) {
    return undefined;
  }

  let expr: RawBuilder<unknown> = sql`${sql.ref('null_fields')}`;
  if (uniqueClear.length > 0) {
    const clearArgs = uniqueClear.map((field) => sql`${`$.${field}`}`);
    expr = sql`JSON_REMOVE(${expr}, ${sql.join(clearArgs)})`;
  }
  if (uniqueSet.length > 0) {
    const setArgs = uniqueSet.flatMap((field) => [sql`${`$.${field}`}`, sql`1`]);
    expr = sql`JSON_SET(COALESCE(${expr}, JSON_OBJECT()), ${sql.join(setArgs)})`;
  }

  return sql<
    string | null
  >`CASE WHEN ${expr} IS NULL OR JSON_LENGTH(${expr}) = 0 THEN NULL ELSE ${expr} END`;
};

const buildConfigPatchUpdate = (
  patch: z.output<typeof AIModelConfigPatchSchema>
): AIModelUpdateRow | null => {
  const cleanedSet = omitUndefinedRecord(patch.set);
  const unsetFields = Array.from(new Set(patch.unset));
  if (Object.keys(cleanedSet).length === 0 && unsetFields.length === 0) {
    return null;
  }

  const update: AIModelUpdateRow = {};
  const clearNull: NullTrackableField[] = [];

  if ('model' in cleanedSet && patch.set.model !== undefined) {
    update.model = patch.set.model;
  }
  if ('provider' in cleanedSet && patch.set.provider !== undefined) {
    update.provider = patch.set.provider;
  }
  if ('name' in cleanedSet && patch.set.name !== undefined) {
    update.name = patch.set.name;
  }
  if ('isActive' in cleanedSet && patch.set.isActive !== undefined) {
    update.is_active = patch.set.isActive ? 1 : 0;
    clearNull.push('isActive');
  }
  if ('isUpcomingDeprecation' in cleanedSet && patch.set.isUpcomingDeprecation !== undefined) {
    update.is_upcoming_deprecation = patch.set.isUpcomingDeprecation ? 1 : 0;
    clearNull.push('isUpcomingDeprecation');
  }
  if ('requestUrl' in cleanedSet && patch.set.requestUrl !== undefined) {
    update.request_url = patch.set.requestUrl;
    clearNull.push('requestUrl');
  }
  if ('requestAuth' in cleanedSet && patch.set.requestAuth !== undefined) {
    update.request_auth = patch.set.requestAuth;
    clearNull.push('requestAuth');
  }
  if ('testMode' in cleanedSet && patch.set.testMode !== undefined) {
    update.test_mode = patch.set.testMode ? 1 : 0;
    clearNull.push('testMode');
  }
  if ('pricing' in cleanedSet && patch.set.pricing !== undefined) {
    update.pricing = JSON.stringify(omitUndefinedDeep(patch.set.pricing));
    clearNull.push('pricing');
  }
  if ('config' in cleanedSet && patch.set.config !== undefined) {
    update.config = JSON.stringify(cleanedSet.config);
    clearNull.push('config');
  }

  for (const field of unsetFields) {
    if (field === 'requestUrl') {
      update.request_url = null;
      clearNull.push('requestUrl');
    } else if (field === 'requestAuth') {
      update.request_auth = null;
      clearNull.push('requestAuth');
    } else if (field === 'testMode') {
      update.test_mode = null;
      clearNull.push('testMode');
    } else if (field === 'pricing') {
      update.pricing = null;
      clearNull.push('pricing');
    }
  }

  const nullFieldsExpr = buildNullFieldsUpdateSql({ clearNull });
  if (nullFieldsExpr !== undefined) {
    update.null_fields = nullFieldsExpr;
  }

  return update;
};

const applyScopeFilter = <O>(
  query: SelectQueryBuilder<AIModelDatabase, typeof AIModelTableName, O>,
  scope: z.output<typeof AIModelScopeFilterSchema>
): SelectQueryBuilder<AIModelDatabase, typeof AIModelTableName, O> => {
  const base = query.where('scope', '=', scope.scope).where('delete_time', 'is', null);
  if (scope.scope === ModelScopeEnum.system) {
    return base;
  }
  const teamScoped = base.where('team_id', '=', scope.teamId);
  return scope.tmbId !== undefined ? teamScoped.where('tmb_id', '=', scope.tmbId) : teamScoped;
};

const buildInsertRowAndNullMap = (
  parsed: z.output<typeof CreateAIModelWriteSchema>,
  id: string
): { row: AIModelInsertRow; nullFieldsMap: Record<string, true> | undefined } => {
  const nullFieldsMap: Record<string, true> = {};
  if (parsed.tmbId === null) {
    nullFieldsMap.tmbId = true;
  }
  if (parsed.teamId === null) {
    nullFieldsMap.teamId = true;
  }
  const hasNullFields = Object.keys(nullFieldsMap).length > 0;

  return {
    row: {
      _id: id,
      model: parsed.model,
      type: parsed.type,
      provider: parsed.provider,
      name: parsed.name,
      scope: parsed.scope,
      sort_order: parsed.sortOrder ?? null,
      tmb_id: parsed.tmbId ?? null,
      team_id: parsed.teamId ?? null,
      is_active: parsed.isActive === undefined ? null : parsed.isActive ? 1 : 0,
      is_upcoming_deprecation:
        parsed.isUpcomingDeprecation === undefined ? null : parsed.isUpcomingDeprecation ? 1 : 0,
      delete_time: null,
      request_url: parsed.requestUrl ?? null,
      request_auth: parsed.requestAuth ?? null,
      test_mode: parsed.testMode === undefined ? null : parsed.testMode ? 1 : 0,
      pricing:
        parsed.pricing !== undefined ? JSON.stringify(omitUndefinedDeep(parsed.pricing)) : null,
      config: JSON.stringify(omitUndefinedRecord(parsed.config)),
      null_fields: hasNullFields ? JSON.stringify(nullFieldsMap) : null
    },
    nullFieldsMap: hasNullFields ? nullFieldsMap : undefined
  };
};

const buildUpsertSystemUpdatePayload = (
  parsed: z.output<typeof CreateAIModelWriteSchema>
): AIModelUpdateRow => {
  const setNull: NullTrackableField[] = [];
  const clearNull: NullTrackableField[] = ['config'];

  const update: AIModelUpdateRow = {
    model: parsed.model,
    type: parsed.type,
    provider: parsed.provider,
    name: parsed.name,
    scope: ModelScopeEnum.system,
    config: JSON.stringify(omitUndefinedRecord(parsed.config))
  };

  if (parsed.sortOrder !== undefined) {
    update.sort_order = parsed.sortOrder;
    clearNull.push('sortOrder');
  }
  if (parsed.tmbId !== undefined) {
    update.tmb_id = parsed.tmbId;
    if (parsed.tmbId === null) {
      setNull.push('tmbId');
    } else {
      clearNull.push('tmbId');
    }
  }
  if (parsed.teamId !== undefined) {
    update.team_id = parsed.teamId;
    if (parsed.teamId === null) {
      setNull.push('teamId');
    } else {
      clearNull.push('teamId');
    }
  }
  if (parsed.isActive !== undefined) {
    update.is_active = parsed.isActive ? 1 : 0;
    clearNull.push('isActive');
  }
  if (parsed.isUpcomingDeprecation !== undefined) {
    update.is_upcoming_deprecation = parsed.isUpcomingDeprecation ? 1 : 0;
    clearNull.push('isUpcomingDeprecation');
  }
  if (parsed.requestUrl !== undefined) {
    update.request_url = parsed.requestUrl;
    clearNull.push('requestUrl');
  }
  if (parsed.requestAuth !== undefined) {
    update.request_auth = parsed.requestAuth;
    clearNull.push('requestAuth');
  }
  if (parsed.testMode !== undefined) {
    update.test_mode = parsed.testMode ? 1 : 0;
    clearNull.push('testMode');
  }
  if (parsed.pricing !== undefined) {
    update.pricing = JSON.stringify(omitUndefinedDeep(parsed.pricing));
    clearNull.push('pricing');
  }

  const nullFieldsExpr = buildNullFieldsUpdateSql({ setNull, clearNull });
  if (nullFieldsExpr !== undefined) {
    update.null_fields = nullFieldsExpr;
  }

  return update;
};

/** AIModel 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseAIModelRepository
  extends OceanBaseRepositoryBase<
    AIModelDatabase,
    typeof AIModelTableName,
    typeof AIModelDomainReadSchema
  >
  implements AIModelRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AIModelTableName,
      readSchema: AIModelDomainReadSchema,
      runtime
    });
  }

  private validUniqueIds(ids: readonly string[]): string[] {
    const unique = new Set<string>();
    for (const rawId of ids) {
      const normalized = this.tryNormalizeId(rawId);
      if (normalized !== null) {
        unique.add(normalized);
      }
    }
    return Array.from(unique);
  }

  private mapDomainRow(row: AIModelFullSelectedRow) {
    const nullFields = parseNullFieldsMap(row.null_fields);
    const parsedPricing = row.pricing === null ? null : parseJsonColumn(row.pricing);
    const parsedConfig = row.config === null ? null : parseJsonColumn(row.config);

    return omitUndefinedFields({
      _id: row._id,
      model: row.model,
      type: row.type,
      provider: row.provider,
      name: row.name,
      scope: row.scope,
      sortOrder: resolveNullableField(row.sort_order, nullFields, 'sortOrder'),
      tmbId: resolveNullableField(row.tmb_id, nullFields, 'tmbId'),
      teamId: resolveNullableField(row.team_id, nullFields, 'teamId'),
      isActive: resolveNullableField(mapTinyIntToBoolean(row.is_active), nullFields, 'isActive'),
      isUpcomingDeprecation: resolveNullableField(
        mapTinyIntToBoolean(row.is_upcoming_deprecation),
        nullFields,
        'isUpcomingDeprecation'
      ),
      requestUrl: resolveNullableField(row.request_url, nullFields, 'requestUrl'),
      requestAuth: resolveNullableField(row.request_auth, nullFields, 'requestAuth'),
      testMode: resolveNullableField(mapTinyIntToBoolean(row.test_mode), nullFields, 'testMode'),
      pricing: resolveNullableField(parsedPricing, nullFields, 'pricing'),
      config: resolveNullableField(parsedConfig, nullFields, 'config')
    });
  }

  async listIssueScanModels(modelIds: readonly string[]): Promise<AIModelIssueScanDTO[]> {
    const executor = this.readDb();
    const ids = this.validUniqueIds(modelIds);
    if (ids.length === 0) {
      return [];
    }

    const result: AIModelIssueScanDTO[] = [];
    for (const chunk of this.chunkBatch(ids)) {
      const rows = await executor
        .selectFrom(AIModelTableName)
        .select([
          '_id',
          'type',
          'is_active',
          'is_upcoming_deprecation',
          'delete_time',
          'scope',
          'team_id',
          'null_fields'
        ])
        .where('_id', 'in', chunk)
        .execute();

      for (const row of rows) {
        const nullFields = parseNullFieldsMap(row.null_fields);
        result.push(
          this.parseRow(
            omitUndefinedFields({
              _id: row._id,
              type: row.type,
              teamId: resolveNullableField(row.team_id, nullFields, 'teamId'),
              isActive: resolveNullableField(
                mapTinyIntToBoolean(row.is_active),
                nullFields,
                'isActive'
              ),
              isUpcomingDeprecation: resolveNullableField(
                mapTinyIntToBoolean(row.is_upcoming_deprecation),
                nullFields,
                'isUpcomingDeprecation'
              ),
              scope: row.scope,
              deleteTime: resolveNullableField(row.delete_time, nullFields, 'deleteTime')
            }),
            AIModelIssueScanReadSchema
          )
        );
      }
    }
    return result;
  }

  async listDeletedSummaries({
    teamId,
    modelIds,
    tx
  }: Parameters<AIModelRepository['listDeletedSummaries']>[0]): Promise<
    DeletedAIModelSummaryDTO[]
  > {
    const executor = this.readDb({ tx });
    const team = this.normalizeId(EntityIdStringSchema.parse(teamId));

    const mapDeletedRow = (row: {
      _id: string;
      name: string;
      type: string;
      scope: string | null;
      provider: string;
      delete_time: Date | null;
    }) =>
      this.parseRow(
        {
          _id: row._id,
          name: row.name,
          type: row.type,
          scope: row.scope,
          provider: row.provider,
          deleteTime: row.delete_time
        },
        DeletedAIModelSummaryReadSchema
      );

    if (modelIds === undefined) {
      const rows = await executor
        .selectFrom(AIModelTableName)
        .select(['_id', 'name', 'type', 'scope', 'provider', 'delete_time'])
        .where('delete_time', 'is not', null)
        .where((eb) =>
          eb.or([
            eb('scope', '=', ModelScopeEnum.system),
            eb.and([eb('scope', '=', ModelScopeEnum.team), eb('team_id', '=', team)])
          ])
        )
        .execute();
      return rows.map(mapDeletedRow);
    }

    const ids = this.validUniqueIds(modelIds);
    if (ids.length === 0) {
      return [];
    }

    const result: DeletedAIModelSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(ids)) {
      const rows = await executor
        .selectFrom(AIModelTableName)
        .select(['_id', 'name', 'type', 'scope', 'provider', 'delete_time'])
        .where('_id', 'in', chunk)
        .where('delete_time', 'is not', null)
        .where((eb) =>
          eb.or([
            eb('scope', '=', ModelScopeEnum.system),
            eb.and([eb('scope', '=', ModelScopeEnum.team), eb('team_id', '=', team)])
          ])
        )
        .execute();
      for (const row of rows) {
        result.push(mapDeletedRow(row));
      }
    }
    return result;
  }

  async listByScope({
    scope,
    sortBy = 'none',
    tx
  }: {
    scope: AIModelScopeFilter;
    sortBy?: AIModelListSortBy;
    tx?: DbSession;
  }): Promise<AIModelDomainDTO[]> {
    const executor = this.readDb({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);

    const rows = await applyScopeFilter(
      executor.selectFrom(AIModelTableName).select(AI_MODEL_FULL_SELECT_COLUMNS),
      parsedScope
    )
      .$if(sortBy === 'idDesc', (qb) => qb.orderBy('_id', 'desc'))
      .execute();
    return rows.map((row) => this.parseRow(this.mapDomainRow(row)));
  }

  async listSystemModelsForDefaultCheck({ tx }: { tx?: DbSession } = {}): Promise<
    AIModelDefaultCheckDTO[]
  > {
    const executor = this.readDb({ tx });
    const rows = await executor
      .selectFrom(AIModelTableName)
      .select(['_id', 'name', 'model', 'type', 'is_active', 'config'])
      .where('scope', '=', ModelScopeEnum.system)
      .where('delete_time', 'is', null)
      .execute();

    return rows.map((row) => {
      const rawConfig = parseJsonColumn(row.config);
      const vision = isPlainRecord(rawConfig) ? rawConfig.vision : undefined;
      return this.parseRow(
        {
          _id: row._id,
          name: row.name,
          model: row.model,
          type: row.type,
          isActive: mapTinyIntToBoolean(row.is_active),
          config: isPlainRecord(rawConfig) ? { vision } : rawConfig
        },
        AIModelDefaultCheckReadSchema
      );
    });
  }

  async listSystemModelIdentities({ tx }: { tx?: DbSession } = {}): Promise<AIModelIdentityDTO[]> {
    const executor = this.readDb({ tx });
    const rows = await executor
      .selectFrom(AIModelTableName)
      .select(['_id', 'model', 'type', 'is_active', 'is_upcoming_deprecation', 'null_fields'])
      .where('scope', '=', ModelScopeEnum.system)
      .where('delete_time', 'is', null)
      .execute();

    return rows.map((row) => {
      const nullFields = parseNullFieldsMap(row.null_fields);
      return this.parseRow(
        omitUndefinedFields({
          _id: row._id,
          model: row.model,
          type: row.type,
          isActive: resolveNullableField(
            mapTinyIntToBoolean(row.is_active),
            nullFields,
            'isActive'
          ),
          isUpcomingDeprecation: resolveNullableField(
            mapTinyIntToBoolean(row.is_upcoming_deprecation),
            nullFields,
            'isUpcomingDeprecation'
          )
        }),
        AIModelIdentityReadSchema
      );
    });
  }

  async listSortOrdersInScope({
    scope,
    tx
  }: {
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }): Promise<AIModelSortOrderDTO[]> {
    const executor = this.readDb({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const rows = await applyScopeFilter(
      executor.selectFrom(AIModelTableName).select(['_id', 'sort_order']),
      parsedScope
    )
      .orderBy('_id', 'desc')
      .execute();

    return rows.map((row) =>
      this.parseRow({ _id: row._id, sortOrder: row.sort_order }, AIModelSortOrderReadSchema)
    );
  }

  async listSummariesByIdsInScope({
    modelIds,
    scope,
    tx
  }: {
    modelIds: readonly string[];
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }): Promise<AIModelSummaryDTO[]> {
    const executor = this.readDb({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const ids = this.validUniqueIds(modelIds);
    if (ids.length === 0) {
      return [];
    }

    const result: AIModelSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(ids)) {
      const rows = await applyScopeFilter(
        executor
          .selectFrom(AIModelTableName)
          .select(['_id', 'name', 'model', 'provider'])
          .where('_id', 'in', chunk),
        parsedScope
      ).execute();
      for (const row of rows) {
        result.push(this.parseRow(row, AIModelSummaryReadSchema));
      }
    }
    return result;
  }

  async listStatusSummariesByIdsInScope({
    modelIds,
    scope,
    tx
  }: {
    modelIds: readonly string[];
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }): Promise<AIModelStatusSummaryDTO[]> {
    const executor = this.readDb({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const ids = this.validUniqueIds(modelIds);
    if (ids.length === 0) {
      return [];
    }

    const result: AIModelStatusSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(ids)) {
      const rows = await applyScopeFilter(
        executor
          .selectFrom(AIModelTableName)
          .select(['_id', 'name', 'model', 'provider', 'is_active', 'is_upcoming_deprecation'])
          .where('_id', 'in', chunk),
        parsedScope
      ).execute();
      for (const row of rows) {
        result.push(
          this.parseRow(
            {
              _id: row._id,
              name: row.name,
              model: row.model,
              provider: row.provider,
              isActive: mapTinyIntToBoolean(row.is_active),
              isUpcomingDeprecation: mapTinyIntToBoolean(row.is_upcoming_deprecation)
            },
            AIModelStatusSummaryReadSchema
          )
        );
      }
    }
    return result;
  }

  async listSummariesByModelNamesInScope({
    models,
    scope,
    tx
  }: {
    models: readonly string[];
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }): Promise<AIModelSummaryDTO[]> {
    const executor = this.readDb({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const uniqueModels = dedupeNonEmptyStrings(models);
    if (uniqueModels.length === 0) {
      return [];
    }

    const result: AIModelSummaryDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueModels)) {
      const rows = await applyScopeFilter(
        executor
          .selectFrom(AIModelTableName)
          .select(['_id', 'name', 'model', 'provider'])
          .where('model', 'in', chunk),
        parsedScope
      ).execute();
      for (const row of rows) {
        result.push(this.parseRow(row, AIModelSummaryReadSchema));
      }
    }
    return result;
  }

  async listModelIdentifiersByIds({
    modelIds,
    tx,
    useReadReplica
  }: { modelIds: readonly string[] } & DbReadOptions): Promise<AIModelIdentifierDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const ids = this.validUniqueIds(modelIds);
    if (ids.length === 0) {
      return [];
    }

    const result: AIModelIdentifierDTO[] = [];
    for (const chunk of this.chunkBatch(ids)) {
      const rows = await executor
        .selectFrom(AIModelTableName)
        .select(['_id', 'model'])
        .where('_id', 'in', chunk)
        .execute();
      result.push(...this.parseList(rows, AIModelIdentifierReadSchema));
    }
    return result;
  }

  async listDisplayNamesByIds({
    modelIds,
    tx,
    useReadReplica
  }: { modelIds: readonly string[] } & DbReadOptions): Promise<AIModelDisplayNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const ids = this.validUniqueIds(modelIds);
    if (ids.length === 0) {
      return [];
    }

    const result: AIModelDisplayNameDTO[] = [];
    for (const chunk of this.chunkBatch(ids)) {
      const rows = await executor
        .selectFrom(AIModelTableName)
        .select(['_id', 'name'])
        .where('_id', 'in', chunk)
        .execute();
      result.push(...this.parseList(rows, AIModelDisplayNameReadSchema));
    }
    return result;
  }

  async listSystemDeprecationConfigsByIds({
    modelIds,
    tx
  }: {
    modelIds: readonly string[];
    tx?: DbSession;
  }): Promise<AIModelDeprecationConfigDTO[]> {
    const executor = this.readDb({ tx });
    const ids = this.validUniqueIds(modelIds);
    if (ids.length === 0) {
      return [];
    }

    const result: AIModelDeprecationConfigDTO[] = [];
    for (const chunk of this.chunkBatch(ids)) {
      const rows = await executor
        .selectFrom(AIModelTableName)
        .select(['_id', 'name', 'scope', 'is_upcoming_deprecation'])
        .where('_id', 'in', chunk)
        .where('scope', '=', ModelScopeEnum.system)
        .where('delete_time', 'is', null)
        .execute();
      for (const row of rows) {
        result.push(
          this.parseRow(
            {
              _id: row._id,
              name: row.name,
              scope: row.scope,
              isUpcomingDeprecation: mapTinyIntToBoolean(row.is_upcoming_deprecation)
            },
            AIModelDeprecationConfigReadSchema
          )
        );
      }
    }
    return result;
  }

  async findByIdInScope({
    modelId,
    scope,
    tx
  }: {
    modelId: string;
    scope: AIModelScopeFilter;
    tx?: DbSession;
  }): Promise<AIModelDomainDTO | null> {
    const executor = this.readDb({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const id = this.tryNormalizeId(modelId);
    if (id === null) {
      return null;
    }

    const row = await applyScopeFilter(
      executor
        .selectFrom(AIModelTableName)
        .select(AI_MODEL_FULL_SELECT_COLUMNS)
        .where('_id', '=', id),
      parsedScope
    )
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row ? this.mapDomainRow(row) : null);
  }

  async existsByModelNameInScope({
    scope,
    model,
    excludeModelId,
    tx
  }: {
    scope: AIModelScopeFilter;
    model: string;
    excludeModelId?: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.readDb({ tx });
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const excludeId = excludeModelId !== undefined ? this.tryNormalizeId(excludeModelId) : null;

    const row = await applyScopeFilter(
      executor.selectFrom(AIModelTableName).select(['_id']).where('model', '=', model),
      parsedScope
    )
      .$if(excludeId !== null, (qb) => qb.where('_id', '!=', excludeId ?? ''))
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  private buildCreatedDto(
    parsed: z.output<typeof CreateAIModelWriteSchema>,
    id: string
  ): AIModelDomainDTO {
    return this.parseRow(
      omitUndefinedFields({
        _id: id,
        model: parsed.model,
        type: parsed.type,
        provider: parsed.provider,
        name: parsed.name,
        scope: parsed.scope,
        sortOrder: parsed.sortOrder,
        tmbId: parsed.tmbId,
        teamId: parsed.teamId,
        isActive: parsed.isActive,
        isUpcomingDeprecation: parsed.isUpcomingDeprecation,
        requestUrl: parsed.requestUrl,
        requestAuth: parsed.requestAuth,
        testMode: parsed.testMode,
        pricing: parsed.pricing !== undefined ? omitUndefinedDeep(parsed.pricing) : undefined,
        config: omitUndefinedRecord(parsed.config)
      })
    );
  }

  async create({
    data,
    tx
  }: {
    data: CreateAIModelWriteInput;
    tx?: DbSession;
  }): Promise<AIModelDomainDTO> {
    const _executor = this.db(tx);
    const parsed = CreateAIModelWriteSchema.parse(data);
    const id = this.normalizeId(parsed._id ?? createEntityId());
    const { row } = buildInsertRowAndNullMap(parsed, id);

    await this.insertChunked({
      rows: [row],
      tx
    });

    return this.buildCreatedDto(parsed, id);
  }

  async createMany({
    items,
    tx
  }: {
    items: readonly CreateAIModelWriteInput[];
    tx?: DbSession;
  }): Promise<AIModelDomainDTO[]> {
    const _executor = this.db(tx);
    if (items.length === 0) {
      return [];
    }

    const prepared = items.map((item) => {
      const parsed = CreateAIModelWriteSchema.parse(item);
      const id = this.normalizeId(parsed._id ?? createEntityId());
      const { row } = buildInsertRowAndNullMap(parsed, id);
      return { parsed, id, row };
    });

    await this.insertChunked({
      rows: prepared.map((entry) => entry.row),
      tx
    });

    return prepared.map((entry) => this.buildCreatedDto(entry.parsed, entry.id));
  }

  async updateConfigInScope({
    modelId,
    scope,
    patch,
    tx
  }: {
    modelId: string;
    scope: AIModelScopeFilter;
    patch: AIModelConfigPatch;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    const executor = this.db(tx);
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const parsedPatch = AIModelConfigPatchSchema.parse(patch);
    const id = this.tryNormalizeId(modelId);
    if (id === null) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const updatePayload = buildConfigPatchUpdate(parsedPatch);
    if (updatePayload === null) {
      let existsQuery = executor
        .selectFrom(AIModelTableName)
        .select(['_id'])
        .where('_id', '=', id)
        .where('scope', '=', parsedScope.scope)
        .where('delete_time', 'is', null);
      if (parsedScope.scope === ModelScopeEnum.team) {
        existsQuery = existsQuery.where('team_id', '=', parsedScope.teamId);
        if (parsedScope.tmbId !== undefined) {
          existsQuery = existsQuery.where('tmb_id', '=', parsedScope.tmbId);
        }
      }
      const exists = await existsQuery.limit(1).executeTakeFirst();
      return { matchedCount: exists !== undefined ? 1 : 0, modifiedCount: 0 };
    }

    let updateQuery = executor
      .updateTable(AIModelTableName)
      .set(updatePayload)
      .where('_id', '=', id)
      .where('scope', '=', parsedScope.scope)
      .where('delete_time', 'is', null);

    if (parsedScope.scope === ModelScopeEnum.team) {
      updateQuery = updateQuery.where('team_id', '=', parsedScope.teamId);
      if (parsedScope.tmbId !== undefined) {
        updateQuery = updateQuery.where('tmb_id', '=', parsedScope.tmbId);
      }
    }

    const res = await this.withUniqueConflict(() => updateQuery.executeTakeFirst());
    return {
      matchedCount: Number(res?.numUpdatedRows ?? 0n),
      modifiedCount: Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n)
    };
  }

  async updateActiveStatusByIdsInScope({
    modelIds,
    scope,
    isActive,
    tx
  }: {
    modelIds: readonly string[];
    scope: AIModelScopeFilter;
    isActive: boolean;
    tx?: DbSession;
  }): Promise<{ matchedCount: number; modifiedCount: number }> {
    const executor = this.db(tx);
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const ids = this.validUniqueIds(modelIds);
    if (ids.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const clearNullExpr = buildNullFieldsUpdateSql({ clearNull: ['isActive'] });
    let matchedCount = 0;
    let modifiedCount = 0;

    for (const chunk of this.chunkBatch(ids)) {
      let query = executor
        .updateTable(AIModelTableName)
        .set({
          is_active: isActive ? 1 : 0,
          ...(clearNullExpr !== undefined ? { null_fields: clearNullExpr } : {})
        })
        .where('_id', 'in', chunk)
        .where('scope', '=', parsedScope.scope)
        .where('delete_time', 'is', null);

      if (parsedScope.scope === ModelScopeEnum.team) {
        query = query.where('team_id', '=', parsedScope.teamId);
        if (parsedScope.tmbId !== undefined) {
          query = query.where('tmb_id', '=', parsedScope.tmbId);
        }
      }

      const res = await query.executeTakeFirst();
      matchedCount += Number(res?.numUpdatedRows ?? 0n);
      modifiedCount += Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n);
    }

    return { matchedCount, modifiedCount };
  }

  async bulkUpdateSortOrdersInScope({
    scope,
    items,
    tx
  }: {
    scope: AIModelScopeFilter;
    items: readonly UpdateAIModelSortOrderItemWriteInput[];
    tx?: DbSession;
  }): Promise<void> {
    const executor = this.db(tx);
    const parsedScope = AIModelScopeFilterSchema.parse(scope);
    const parsedItems = z.array(UpdateAIModelSortOrderItemWriteSchema).parse(items);
    if (parsedItems.length === 0) {
      return;
    }

    const clearNullExpr = buildNullFieldsUpdateSql({ clearNull: ['sortOrder'] });

    for (const chunk of this.chunkBatch(parsedItems)) {
      // 同分片内重复 modelId 以最后一次写入为准，等价 Mongo ordered bulkWrite 顺序覆盖语义。
      const latestByModelId = new Map<string, number>();
      for (const item of chunk) {
        latestByModelId.set(this.normalizeId(item.modelId), item.sortOrder);
      }
      const entries = Array.from(latestByModelId.entries());
      const whenClauses = entries.map(([id, sortOrder]) => sql`WHEN ${id} THEN ${sortOrder}`);
      const sortOrderCase = sql<number>`CASE ${sql.ref('_id')} ${sql.join(whenClauses, sql` `)} ELSE ${sql.ref('sort_order')} END`;

      let query = executor
        .updateTable(AIModelTableName)
        .set({
          sort_order: sortOrderCase,
          ...(clearNullExpr !== undefined ? { null_fields: clearNullExpr } : {})
        })
        .where(
          '_id',
          'in',
          entries.map(([id]) => id)
        )
        .where('scope', '=', parsedScope.scope)
        .where('delete_time', 'is', null);

      if (parsedScope.scope === ModelScopeEnum.team) {
        query = query.where('team_id', '=', parsedScope.teamId);
        if (parsedScope.tmbId !== undefined) {
          query = query.where('tmb_id', '=', parsedScope.tmbId);
        }
      }

      await query.execute();
    }
  }

  async bulkSyncSystemModels({
    operations,
    tx
  }: {
    operations: readonly BulkSyncSystemAIModelOperation[];
    tx?: DbSession;
  }): Promise<void> {
    const executor = this.db(tx);
    const parsedOps = z.array(BulkSyncSystemAIModelOperationSchema).parse(operations);
    if (parsedOps.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(parsedOps)) {
      for (const operation of chunk) {
        if (operation.kind === 'updateExisting') {
          const updatePayload = buildConfigPatchUpdate(operation.patch);
          if (updatePayload === null) {
            continue;
          }
          const targetId = this.normalizeId(operation.modelId);
          await this.withUniqueConflict(() =>
            executor
              .updateTable(AIModelTableName)
              .set(updatePayload)
              .where('_id', '=', targetId)
              .where('scope', '=', ModelScopeEnum.system)
              .where('delete_time', 'is', null)
              .execute()
          );
          continue;
        }

        const parsedData = CreateAIModelWriteSchema.parse({
          ...operation.data,
          scope: ModelScopeEnum.system
        });
        const updatePayload = buildUpsertSystemUpdatePayload(parsedData);

        if (parsedData._id === undefined) {
          // 未显式指定 `_id` 时使用新生成的唯一 ID，使 `ON DUPLICATE KEY UPDATE` 仅会命中系统模型名唯一索引。
          const insertId = createEntityId();
          const { row } = buildInsertRowAndNullMap(parsedData, insertId);
          await this.upsertRow({
            values: row,
            update: updatePayload,
            tx
          });
          continue;
        }

        // 显式携带 `_id` 时先按 `{ scope: 'system', model, deleteTime: null }` 匹配更新，
        // 避免误通过 `PRIMARY KEY (_id)` 覆盖非系统或已软删除记录；新建分支保留主键冲突报错。
        const explicitId = this.normalizeId(parsedData._id);
        const existing = await executor
          .selectFrom(AIModelTableName)
          .select(['_id'])
          .where('scope', '=', ModelScopeEnum.system)
          .where('delete_time', 'is', null)
          .where('model', '=', parsedData.model)
          .limit(1)
          .executeTakeFirst();

        if (existing !== undefined) {
          await this.withUniqueConflict(() =>
            executor
              .updateTable(AIModelTableName)
              .set(updatePayload)
              .where('_id', '=', existing._id)
              .execute()
          );
          continue;
        }

        const { row } = buildInsertRowAndNullMap(parsedData, explicitId);
        try {
          await this.withUniqueConflict(() =>
            executor.insertInto(AIModelTableName).values(row).execute()
          );
        } catch (error) {
          // 并发下其他事务刚插入同名活跃系统模型时，仅在命中系统模型名唯一索引时回退更新目标行，避免掩盖主键冲突。
          if (
            !this.isUniqueConflictOnKey({
              error,
              table: AIModelTableName,
              keyNames: [AI_MODEL_SYSTEM_NAME_INDEX]
            })
          ) {
            throw error;
          }
          const concurrentExisting = await executor
            .selectFrom(AIModelTableName)
            .select(['_id'])
            .where('scope', '=', ModelScopeEnum.system)
            .where('delete_time', 'is', null)
            .where('model', '=', parsedData.model)
            .limit(1)
            .executeTakeFirst();
          if (concurrentExisting === undefined) {
            throw error;
          }
          await this.withUniqueConflict(() =>
            executor
              .updateTable(AIModelTableName)
              .set(updatePayload)
              .where('_id', '=', concurrentExisting._id)
              .execute()
          );
        }
      }
    }
  }

  async softDeleteByIds({
    modelIds,
    tx
  }: {
    modelIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const ids = this.validUniqueIds(modelIds);
    if (ids.length === 0) {
      return 0;
    }

    const deleteTime = new Date();
    const clearNullExpr = buildNullFieldsUpdateSql({
      clearNull: ['deleteTime', 'isActive', 'isUpcomingDeprecation']
    });
    let deleted = 0;

    for (const chunk of this.chunkBatch(ids)) {
      const res = await executor
        .updateTable(AIModelTableName)
        .set({
          delete_time: deleteTime,
          is_active: 0,
          is_upcoming_deprecation: 0,
          ...(clearNullExpr !== undefined ? { null_fields: clearNullExpr } : {})
        })
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .executeTakeFirst();
      deleted += Number(res?.numChangedRows ?? res?.numUpdatedRows ?? 0n);
    }
    return deleted;
  }
}
