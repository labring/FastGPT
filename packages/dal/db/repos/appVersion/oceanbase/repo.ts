import { sql, type ExpressionBuilder, type Kysely, type RawBuilder } from 'kysely';
import {
  createEntityId,
  EntityIdSchema,
  isValidEntityId,
  toUniqueEntityIds,
  toUniqueNormalizedIds
} from '@fastgpt/global/common/string/entityId';
import { AppResourcesSchema, type AppResource } from '@fastgpt/global/core/app/type';
import {
  chunkOceanBaseByParamBudget,
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  hashOceanBaseUtf8Sha256,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  sqlOceanBaseBinary,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import { clampQueryLimit, clampQueryOffset, dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  AppVersionListItemReadSchema,
  AppVersionListNameReadSchema,
  AppVersionNameReadSchema,
  AppVersionNameWriteSchema,
  AppVersionNodesReadSchema,
  AppVersionReadSchema,
  AppVersionResourceMatcherSchema,
  AppVersionResourcesReadSchema,
  AppVersionWorkflowReadSchema,
  CreateAppVersionWriteSchema,
  CreateDerivedPublishedAppVersionWriteSchema,
  DEFAULT_APP_VERSION_PAGE_LIMIT,
  MAX_APP_VERSION_PAGE_LIMIT,
  UpdateAppVersionNodesAndResourcesWriteSchema,
  UpsertAutoSaveAppVersionWriteSchema,
  type AppVersionDTO,
  type AppVersionListItemDTO,
  type AppVersionListNameDTO,
  type AppVersionNameDTO,
  type AppVersionNodesDTO,
  type AppVersionRepository,
  type AppVersionResourceMatcher,
  type AppVersionResourcesDTO,
  type AppVersionWorkflowDTO,
  type CreateAppVersionWriteInput,
  type CreateDerivedPublishedAppVersionWriteInput,
  type UpdateAppVersionNodesAndResourcesWriteInput,
  type UpsertAutoSaveAppVersionWriteInput
} from '../repo.type';
import {
  APP_VERSION_AUTOSAVE_UNIQUE_KEY,
  AppVersionResourceTableName,
  AppVersionTableName,
  type AppVersionDatabase,
  type AppVersionSelectableRow
} from './table';

const APP_VERSION_SELECT_COLUMNS = [
  '_id',
  'tmb_id',
  'app_id',
  'time',
  'nodes',
  'edges',
  'reference_snapshots',
  'chat_config',
  'is_publish',
  'is_auto_save',
  'version_name',
  'resources',
  'resource_refs'
] as const;

const APP_VERSION_LIST_COLUMNS = [
  '_id',
  'app_id',
  'tmb_id',
  'version_name',
  'time',
  'is_publish'
] as const;

const APP_VERSION_NAME_COLUMNS = ['_id', 'version_name'] as const;
const APP_VERSION_LIST_NAME_COLUMNS = ['_id', 'app_id', 'version_name', 'time'] as const;
const APP_VERSION_RESOURCES_COLUMNS = ['_id', 'resources'] as const;
const APP_VERSION_NODES_COLUMNS = ['_id', 'app_id', 'nodes'] as const;
const APP_VERSION_WORKFLOW_COLUMNS = [
  '_id',
  'app_id',
  'nodes',
  'edges',
  'chat_config',
  'reference_snapshots',
  'resources'
] as const;

const ENTITY_ID_REGEX_SQL = '^[0-9a-fA-F]{24}$';
const MODEL_MATCHER_PARAM_BUDGET = 750;
// app_version_resources 每行 5 列：按单条 INSERT ≤ 1,500 参数控批。
const APP_VERSION_RESOURCE_INSERT_CHUNK_SIZE = 300;
const APP_VERSION_DELETE_BATCH_SIZE = 100;
const APP_VERSION_RESOURCE_DELETE_BATCH_SIZE = 500;

const CHAT_CONFIG_ALLOWED_KEYS = [
  'welcomeText',
  'welcomeConfig',
  'variables',
  'questionGuide',
  'ttsConfig',
  'whisperConfig',
  'scheduledTriggerConfig',
  'chatInputGuide',
  'fileSelectConfig',
  'entryPoints',
  'instruction',
  'autoExecute'
] as const;

/** 对齐 Mongoose `chatConfigType`（`strict: true`）：写入时仅保留 12 个声明键并补齐缺失的 `variables` / `entryPoints` 空数组（读出口仍保持原样）。 */
const normalizeChatConfigForWrite = (
  chatConfig: Record<string, unknown> | undefined
): Record<string, unknown> | undefined => {
  if (chatConfig === undefined) {
    return undefined;
  }
  const normalized: Record<string, unknown> = {};
  for (const key of CHAT_CONFIG_ALLOWED_KEYS) {
    if (Object.hasOwn(chatConfig, key) && chatConfig[key] !== undefined) {
      normalized[key] = chatConfig[key];
    }
  }
  return {
    ...normalized,
    variables: normalized.variables !== undefined ? normalized.variables : [],
    entryPoints: normalized.entryPoints !== undefined ? normalized.entryPoints : []
  };
};

const mapFullRow = (row: Omit<AppVersionSelectableRow, 'auto_save_app_id'>) => ({
  _id: row._id,
  tmbId: row.tmb_id,
  appId: row.app_id,
  time: row.time,
  nodes: parseOceanBaseJsonColumn(row.nodes),
  edges: parseOceanBaseJsonColumn(row.edges),
  referenceSnapshots: parseOceanBaseJsonColumn(row.reference_snapshots),
  chatConfig: parseOceanBaseJsonColumn(row.chat_config),
  isPublish: parseOceanBaseTinyIntBoolean(row.is_publish),
  isAutoSave: parseOceanBaseTinyIntBoolean(row.is_auto_save),
  versionName: row.version_name,
  resources: parseOceanBaseJsonColumn(row.resources),
  resourceRefs: parseOceanBaseJsonColumn(row.resource_refs)
});

const mapWorkflowRow = (row: {
  _id: string;
  app_id: string;
  nodes: unknown;
  edges: unknown;
  chat_config: unknown;
  reference_snapshots: unknown;
  resources: unknown;
}) => ({
  _id: row._id,
  appId: row.app_id,
  nodes: parseOceanBaseJsonColumn(row.nodes),
  edges: parseOceanBaseJsonColumn(row.edges),
  chatConfig: parseOceanBaseJsonColumn(row.chat_config),
  referenceSnapshots: parseOceanBaseJsonColumn(row.reference_snapshots),
  resources: parseOceanBaseJsonColumn(row.resources)
});

const mapResourcesRow = (row: { _id: string; resources: unknown }) => ({
  _id: row._id,
  resources: parseOceanBaseJsonColumn(row.resources)
});

const mapNodesRow = (row: { _id: string; app_id: string; nodes: unknown }) => ({
  _id: row._id,
  appId: row.app_id,
  nodes: parseOceanBaseJsonColumn(row.nodes)
});

const mapListItemRow = (row: {
  _id: string;
  app_id: string;
  tmb_id: string | null;
  version_name: string | null;
  time: Date | null;
  is_publish: number | null;
}) => ({
  _id: row._id,
  appId: row.app_id,
  tmbId: row.tmb_id,
  versionName: row.version_name,
  time: row.time,
  isPublish: parseOceanBaseTinyIntBoolean(row.is_publish)
});

const mapNameRow = (row: { _id: string; version_name: string | null }) => ({
  _id: row._id,
  versionName: row.version_name
});

const mapListNameRow = (row: {
  _id: string;
  app_id: string;
  version_name: string | null;
  time: Date | null;
}) => ({
  _id: row._id,
  appId: row.app_id,
  versionName: row.version_name,
  time: row.time
});

const dedupeIdsCaseInsensitive = (values: readonly string[]): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of dedupeNonEmptyStrings(values)) {
    const lower = raw.toLowerCase();
    if (seen.has(lower)) {
      continue;
    }
    seen.add(lower);
    result.push(lower);
  }
  return result;
};

type CompiledMatcherGroup = {
  type: string;
  ids: string[];
  caseInsensitive: boolean;
};

const splitMatcherGroupsByBudget = (
  matchers: readonly AppVersionResourceMatcher[]
): CompiledMatcherGroup[][] => {
  const entitySegments: CompiledMatcherGroup[] = [];
  const exactSegments: CompiledMatcherGroup[] = [];
  // 单个 matcher 内部按 2 参数/ID（hash + BINARY）切分，避免单分支超参数预算
  const maxIdsPerSegment = Math.max(1, Math.floor((MODEL_MATCHER_PARAM_BUDGET - 1) / 2));
  const pushSegments = (
    target: CompiledMatcherGroup[],
    type: string,
    ids: readonly string[],
    caseInsensitive: boolean
  ) => {
    for (let index = 0; index < ids.length; index += maxIdsPerSegment) {
      target.push({
        type,
        ids: ids.slice(index, index + maxIdsPerSegment),
        caseInsensitive
      });
    }
  };

  for (const rawMatcher of matchers) {
    const matcher = AppVersionResourceMatcherSchema.parse(rawMatcher);
    const uniqueIds = toUniqueNormalizedIds(matcher.ids);
    if (uniqueIds.length === 0) {
      continue;
    }
    // 24-hex 实体 ID 与非实体键分批查询：分别精确命中 fg_avr_type_ridl_ver / fg_avr_type_rid_ver，避免跨列 OR 退化为整类型扫描。
    const entityIds: string[] = [];
    const exactIds: string[] = [];
    for (const id of uniqueIds) {
      if (isValidEntityId(id)) {
        entityIds.push(id);
      } else {
        exactIds.push(id);
      }
    }
    pushSegments(entitySegments, matcher.type, entityIds, true);
    pushSegments(exactSegments, matcher.type, exactIds, false);
  }
  const chunkSegments = (segments: readonly CompiledMatcherGroup[]) =>
    segments.length === 0
      ? []
      : chunkOceanBaseByParamBudget({
          items: segments,
          estimateParams: (segment) => 1 + segment.ids.length * 2,
          maxParams: MODEL_MATCHER_PARAM_BUDGET
        });
  return [...chunkSegments(entitySegments), ...chunkSegments(exactSegments)];
};

/** AppVersion 仓储的 OceanBase（4.3+ / SeekDB，Kysely + mysql2）策略实现。 */
export class OceanBaseAppVersionRepository
  extends OceanBaseRepositoryBase<
    AppVersionDatabase,
    typeof AppVersionTableName,
    typeof AppVersionReadSchema
  >
  implements AppVersionRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AppVersionTableName,
      readSchema: AppVersionReadSchema,
      runtime
    });
  }

  private async replaceResourceIndexRows({
    executor,
    versionId,
    appId,
    resources,
    activeTx
  }: {
    executor: Kysely<AppVersionDatabase>;
    versionId: string;
    appId: string;
    resources: readonly AppResource[];
    activeTx: DbSession;
  }): Promise<void> {
    await executor
      .deleteFrom(AppVersionResourceTableName)
      .where('version_id', '=', versionId)
      .execute();
    if (resources.length === 0) {
      return;
    }
    await this.insertChunked({
      table: AppVersionResourceTableName,
      chunkSize: APP_VERSION_RESOURCE_INSERT_CHUNK_SIZE,
      rows: resources.map((item, seq) => ({
        version_id: versionId,
        app_id: appId,
        seq,
        resource_type: item.type,
        resource_id: sqlOceanBaseUtf8Bin(item.id)
      })),
      tx: activeTx
    });
  }

  private async insertVersionAndResources({
    executor,
    activeTx,
    row,
    resources
  }: {
    executor: Kysely<AppVersionDatabase>;
    activeTx: DbSession;
    row: {
      _id: string;
      tmb_id: string;
      app_id: string;
      time: Date;
      nodes: RawBuilder<string>;
      edges: RawBuilder<string>;
      reference_snapshots: RawBuilder<string> | null;
      chat_config: RawBuilder<string> | null;
      is_publish: number | null;
      is_auto_save: number | null;
      version_name: RawBuilder<string> | null;
      resources: RawBuilder<string> | null;
      resource_refs: RawBuilder<string> | null;
    };
    resources?: readonly AppResource[];
  }): Promise<void> {
    await this.withUniqueConflict(
      () => executor.insertInto(AppVersionTableName).values(row).execute(),
      { table: AppVersionTableName }
    );
    if (resources !== undefined && resources.length > 0) {
      await this.insertChunked({
        table: AppVersionResourceTableName,
        chunkSize: APP_VERSION_RESOURCE_INSERT_CHUNK_SIZE,
        rows: resources.map((item, seq) => ({
          version_id: row._id,
          app_id: row.app_id,
          seq,
          resource_type: item.type,
          resource_id: sqlOceanBaseUtf8Bin(item.id)
        })),
        tx: activeTx
      });
    }
  }

  private async queryModelResourceChunk({
    executor,
    idChunk,
    lowerModelIdChunk
  }: {
    executor: Kysely<AppVersionDatabase>;
    idChunk: readonly string[];
    lowerModelIdChunk?: readonly string[];
  }): Promise<AppVersionResourcesDTO[]> {
    const rows = await executor
      .selectFrom(AppVersionTableName)
      .select(APP_VERSION_RESOURCES_COLUMNS)
      .where('_id', 'in', idChunk)
      .where((eb) =>
        eb.exists((sub) => {
          let existsQuery = sub
            .selectFrom(AppVersionResourceTableName)
            .select(sql<number>`1`.as('matched'))
            .whereRef(
              `${AppVersionResourceTableName}.version_id`,
              '=',
              `${AppVersionTableName}._id`
            )
            .where(`${AppVersionResourceTableName}.resource_type`, '=', 'model');
          if (lowerModelIdChunk !== undefined) {
            const hashes = lowerModelIdChunk.map(hashOceanBaseUtf8Sha256);
            existsQuery = existsQuery
              .where(`${AppVersionResourceTableName}.resource_id_lower_hash`, 'in', hashes)
              .where(
                sql<boolean>`CAST(LOWER(${sql.ref(`${AppVersionResourceTableName}.resource_id`)}) AS BINARY) IN (${sql.join(
                  lowerModelIdChunk.map(sqlOceanBaseBinary)
                )})`
              );
          }
          return existsQuery;
        })
      )
      .execute();

    return this.parseList(rows.map(mapResourcesRow), AppVersionResourcesReadSchema);
  }

  async create({
    data,
    tx
  }: {
    data: CreateAppVersionWriteInput;
    tx?: DbSession;
  }): Promise<AppVersionDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreateAppVersionWriteSchema.parse(data);
    const id = parsed.id ?? createEntityId();
    const time = parsed.time ?? new Date();
    const nodes = parsed.nodes ?? [];
    const edges = parsed.edges ?? [];
    // 对齐 Mongoose `type: Array` 默认值：新建省略时落库与返回均为 `[]`，历史 NULL 行在读出口仍保留 undefined 语义。
    const referenceSnapshots = parsed.referenceSnapshots ?? [];
    const resources = parsed.resources ?? [];
    const chatConfig = normalizeChatConfigForWrite(parsed.chatConfig);

    const row = {
      _id: id,
      tmb_id: parsed.tmbId,
      app_id: parsed.appId,
      time,
      nodes: sqlOceanBaseJson(nodes),
      edges: sqlOceanBaseJson(edges),
      reference_snapshots: sqlOceanBaseJson(referenceSnapshots),
      chat_config: chatConfig !== undefined ? sqlOceanBaseJson(chatConfig) : null,
      is_publish: parsed.isPublish !== undefined ? (parsed.isPublish ? 1 : 0) : null,
      is_auto_save: parsed.isAutoSave === false ? 0 : null,
      version_name:
        parsed.versionName !== undefined ? sqlOceanBaseUtf8Bin(parsed.versionName) : null,
      resources: sqlOceanBaseJson(resources),
      resource_refs: null
    };

    if (resources.length === 0) {
      await this.withUniqueConflict(
        () => writeTx.executor.insertInto(AppVersionTableName).values(row).execute(),
        { table: AppVersionTableName }
      );
    } else {
      await writeTx.run(async (exec, activeTx) => {
        await this.insertVersionAndResources({
          executor: exec,
          activeTx,
          row,
          resources
        });
      });
    }

    return this.parseRow({
      _id: id,
      tmbId: parsed.tmbId,
      appId: parsed.appId,
      time,
      nodes,
      edges,
      referenceSnapshots,
      ...(chatConfig !== undefined ? { chatConfig } : {}),
      ...(parsed.isPublish !== undefined ? { isPublish: parsed.isPublish } : {}),
      ...(parsed.isAutoSave !== undefined ? { isAutoSave: parsed.isAutoSave } : {}),
      ...(parsed.versionName !== undefined ? { versionName: parsed.versionName } : {}),
      resources
    });
  }

  async createDerivedPublishedVersion({
    data,
    tx
  }: {
    data: CreateDerivedPublishedAppVersionWriteInput;
    tx?: DbSession;
  }): Promise<string | null> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = CreateDerivedPublishedAppVersionWriteSchema.parse(data);
    const newId = createEntityId();
    const time = parsed.time ?? new Date();

    return writeTx.run(async (exec, activeTx) => {
      const sourceRow = await exec
        .selectFrom(AppVersionTableName)
        .select(['_id', 'edges', 'reference_snapshots'])
        .where('_id', '=', parsed.sourceVersionId)
        .where('app_id', '=', parsed.appId)
        .limit(1)
        .executeTakeFirst();
      if (sourceRow === undefined) {
        return null;
      }

      const sourceEdges = parseOceanBaseJsonColumn(sourceRow.edges);
      const sourceRefSnapshots = parseOceanBaseJsonColumn(sourceRow.reference_snapshots);
      const chatConfig = normalizeChatConfigForWrite(parsed.chatConfig);

      await this.insertVersionAndResources({
        executor: exec,
        activeTx,
        row: {
          _id: newId,
          tmb_id: parsed.tmbId,
          app_id: parsed.appId,
          time,
          nodes: sqlOceanBaseJson(parsed.nodes),
          edges: sqlOceanBaseJson(Array.isArray(sourceEdges) ? sourceEdges : []),
          reference_snapshots: sqlOceanBaseJson(
            sourceRefSnapshots !== undefined && sourceRefSnapshots !== null
              ? sourceRefSnapshots
              : []
          ),
          chat_config: chatConfig !== undefined ? sqlOceanBaseJson(chatConfig) : null,
          is_publish: 1,
          is_auto_save: null,
          version_name:
            parsed.versionName !== undefined ? sqlOceanBaseUtf8Bin(parsed.versionName) : null,
          resources: sqlOceanBaseJson(parsed.resources),
          resource_refs: null
        },
        resources: parsed.resources
      });

      return this.parseRow(newId, EntityIdSchema);
    });
  }

  async upsertAutoSave({
    data,
    tx
  }: {
    data: UpsertAutoSaveAppVersionWriteInput;
    tx?: DbSession;
  }): Promise<AppVersionWorkflowDTO> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpsertAutoSaveAppVersionWriteSchema.parse(data);
    const time = parsed.time ?? new Date();
    const chatConfig = normalizeChatConfigForWrite(parsed.chatConfig);

    return writeTx.run(async (exec, activeTx) => {
      const updateExisting = async (existingId: string): Promise<AppVersionWorkflowDTO> => {
        const updatePayload: {
          tmb_id: string;
          time: Date;
          nodes: RawBuilder<string>;
          edges: RawBuilder<string>;
          resources: RawBuilder<string>;
          chat_config?: RawBuilder<string>;
          reference_snapshots?: RawBuilder<string>;
          version_name?: RawBuilder<string>;
        } = {
          tmb_id: parsed.tmbId,
          time,
          nodes: sqlOceanBaseJson(parsed.nodes),
          edges: sqlOceanBaseJson(parsed.edges),
          resources: sqlOceanBaseJson(parsed.resources),
          ...(chatConfig !== undefined ? { chat_config: sqlOceanBaseJson(chatConfig) } : {}),
          ...(parsed.referenceSnapshots !== undefined
            ? { reference_snapshots: sqlOceanBaseJson(parsed.referenceSnapshots) }
            : {}),
          ...(parsed.versionName !== undefined
            ? { version_name: sqlOceanBaseUtf8Bin(parsed.versionName) }
            : {})
        };

        await exec
          .updateTable(AppVersionTableName)
          .set(updatePayload)
          .where('_id', '=', existingId)
          .where('app_id', '=', parsed.appId)
          .limit(1)
          .execute();

        await this.replaceResourceIndexRows({
          executor: exec,
          versionId: existingId,
          appId: parsed.appId,
          resources: parsed.resources,
          activeTx
        });

        const updatedRow = await exec
          .selectFrom(AppVersionTableName)
          .select(APP_VERSION_WORKFLOW_COLUMNS)
          .where('_id', '=', existingId)
          .where('app_id', '=', parsed.appId)
          .limit(1)
          .executeTakeFirstOrThrow();

        return this.parseRow(mapWorkflowRow(updatedRow), AppVersionWorkflowReadSchema);
      };

      // 命中 fg_av_autosave_uniq 唯一索引单行加锁，避免扫过应用全部历史版本。
      const existing = await exec
        .selectFrom(AppVersionTableName)
        .select('_id')
        .where('auto_save_app_id', '=', parsed.appId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (existing !== undefined) {
        return updateExisting(existing._id);
      }

      const newId = createEntityId();
      // 与普通 create 及 Mongo Schema default: [] 对齐；已有草稿更新分支在 undefined 时仍保留原快照。
      const initialReferenceSnapshots = parsed.referenceSnapshots ?? [];
      try {
        await this.withUniqueConflict(
          () =>
            exec
              .insertInto(AppVersionTableName)
              .values({
                _id: newId,
                tmb_id: parsed.tmbId,
                app_id: parsed.appId,
                time,
                nodes: sqlOceanBaseJson(parsed.nodes),
                edges: sqlOceanBaseJson(parsed.edges),
                reference_snapshots: sqlOceanBaseJson(initialReferenceSnapshots),
                chat_config: chatConfig !== undefined ? sqlOceanBaseJson(chatConfig) : null,
                is_publish: null,
                is_auto_save: 1,
                version_name:
                  parsed.versionName !== undefined ? sqlOceanBaseUtf8Bin(parsed.versionName) : null,
                resources: sqlOceanBaseJson(parsed.resources),
                resource_refs: null
              })
              .execute(),
          { table: AppVersionTableName }
        );
      } catch (error) {
        // 并发首次自动保存命中 fg_av_autosave_uniq（OceanBase 单语句回滚不中止事务）：重读胜出草稿并覆盖更新。
        if (
          !this.isUniqueConflictOnKey({
            error,
            table: AppVersionTableName,
            keyNames: [APP_VERSION_AUTOSAVE_UNIQUE_KEY]
          })
        ) {
          throw error;
        }
        const winner = await exec
          .selectFrom(AppVersionTableName)
          .select('_id')
          .where('auto_save_app_id', '=', parsed.appId)
          .limit(1)
          .forUpdate()
          .executeTakeFirstOrThrow();
        return updateExisting(winner._id);
      }

      if (parsed.resources.length > 0) {
        await this.insertChunked({
          table: AppVersionResourceTableName,
          chunkSize: APP_VERSION_RESOURCE_INSERT_CHUNK_SIZE,
          rows: parsed.resources.map((item, seq) => ({
            version_id: newId,
            app_id: parsed.appId,
            seq,
            resource_type: item.type,
            resource_id: sqlOceanBaseUtf8Bin(item.id)
          })),
          tx: activeTx
        });
      }

      return this.parseRow(
        {
          _id: newId,
          appId: parsed.appId,
          nodes: parsed.nodes,
          edges: parsed.edges,
          ...(chatConfig !== undefined ? { chatConfig } : {}),
          referenceSnapshots: initialReferenceSnapshots,
          resources: parsed.resources
        },
        AppVersionWorkflowReadSchema
      );
    });
  }

  async findByIdAndAppId({
    id,
    appId,
    tx,
    useReadReplica
  }: {
    id: string;
    appId: string;
  } & DbReadOptions): Promise<AppVersionDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedId === null || normalizedAppId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AppVersionTableName)
      .select(APP_VERSION_SELECT_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('app_id', '=', normalizedAppId)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(row ? mapFullRow(row) : null);
  }

  async findLatestByAppId({
    appId,
    tx,
    useReadReplica
  }: { appId: string } & DbReadOptions): Promise<AppVersionDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AppVersionTableName)
      .select(APP_VERSION_SELECT_COLUMNS)
      .where('app_id', '=', normalizedAppId)
      .orderBy('time', 'desc')
      .orderBy('_id', 'desc')
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(row ? mapFullRow(row) : null);
  }

  async findLatestPublishedByAppId({
    appId,
    tx,
    useReadReplica
  }: { appId: string } & DbReadOptions): Promise<AppVersionDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AppVersionTableName)
      .select(APP_VERSION_SELECT_COLUMNS)
      .where('app_id', '=', normalizedAppId)
      .where('is_publish', '=', 1)
      .orderBy('time', 'desc')
      .orderBy('_id', 'desc')
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(row ? mapFullRow(row) : null);
  }

  async findIdByIdAndAppId({
    id,
    appId,
    tx,
    useReadReplica
  }: {
    id: string;
    appId: string;
  } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedId === null || normalizedAppId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AppVersionTableName)
      .select('_id')
      .where('_id', '=', normalizedId)
      .where('app_id', '=', normalizedAppId)
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) {
      return null;
    }
    return this.parseRow(row._id, EntityIdSchema);
  }

  async findLatestPublishedIdByAppId({
    appId,
    tx,
    useReadReplica
  }: { appId: string } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AppVersionTableName)
      .select('_id')
      .where('app_id', '=', normalizedAppId)
      .where('is_publish', '=', 1)
      .orderBy('time', 'desc')
      .orderBy('_id', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (row === undefined) {
      return null;
    }
    return this.parseRow(row._id, EntityIdSchema);
  }

  async existsPublishedAfterId({
    appId,
    afterId,
    tx,
    useReadReplica
  }: {
    appId: string;
    afterId: string;
  } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    const normalizedAfterId = this.tryNormalizeId(afterId);
    if (normalizedAppId === null || normalizedAfterId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(AppVersionTableName)
      .select('_id')
      .where('app_id', '=', normalizedAppId)
      .where('is_publish', '=', 1)
      .where('_id', '>', normalizedAfterId)
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  async findPageByAppId({
    appId,
    isPublish,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    appId: string;
    isPublish?: boolean;
    offset?: number;
    limit?: number;
  } & DbReadOptions): Promise<{ total: number; list: AppVersionListItemDTO[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_APP_VERSION_PAGE_LIMIT,
      maxLimit: MAX_APP_VERSION_PAGE_LIMIT
    });

    const applyFilter = <TQuery extends ReturnType<typeof buildBase>>(query: TQuery) => {
      let filtered = query
        .where('app_id', '=', normalizedAppId)
        .where('tmb_id', 'is not', null)
        .where(sql<boolean>`${sql.ref('tmb_id')} REGEXP ${ENTITY_ID_REGEX_SQL}`)
        .where(sql<boolean>`${sql.ref('_id')} REGEXP ${ENTITY_ID_REGEX_SQL}`);
      if (isPublish !== undefined) {
        filtered = filtered.where('is_publish', '=', isPublish ? 1 : 0);
      }
      return filtered;
    };
    const buildBase = () => executor.selectFrom(AppVersionTableName);

    const countRow = await applyFilter(buildBase())
      .select((eb) => eb.fn.countAll<string>().as('total'))
      .executeTakeFirstOrThrow();
    const total = Number(countRow.total);
    if (total === 0 || safeOffset >= total) {
      return { total, list: [] };
    }

    const rows = await applyFilter(buildBase())
      .select(APP_VERSION_LIST_COLUMNS)
      .orderBy('time', 'desc')
      .orderBy('_id', 'desc')
      .offset(safeOffset)
      .limit(safeLimit)
      .execute();

    return {
      total,
      list: this.parseList(rows.map(mapListItemRow), AppVersionListItemReadSchema)
    };
  }

  async findNamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<AppVersionNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: AppVersionNameDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppVersionTableName)
        .select(APP_VERSION_NAME_COLUMNS)
        .where('_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseList(rows.map(mapNameRow), AppVersionNameReadSchema)) {
        results.push(parsed);
      }
    }
    return results;
  }

  async findListNamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<AppVersionListNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: AppVersionListNameDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppVersionTableName)
        .select(APP_VERSION_LIST_NAME_COLUMNS)
        .where('_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseList(rows.map(mapListNameRow), AppVersionListNameReadSchema)) {
        results.push(parsed);
      }
    }
    return results;
  }

  async listNonAutoSaveNamesByAppId({
    appId,
    tx,
    useReadReplica
  }: { appId: string } & DbReadOptions): Promise<AppVersionNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(AppVersionTableName)
      .select(APP_VERSION_NAME_COLUMNS)
      .where('app_id', '=', normalizedAppId)
      .where((eb) => eb.or([eb('is_auto_save', 'is', null), eb('is_auto_save', '=', 0)]))
      .orderBy('time', 'desc')
      .orderBy('_id', 'desc')
      .execute();

    return this.parseList(rows.map(mapNameRow), AppVersionNameReadSchema);
  }

  async findNodesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<AppVersionNodesDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: AppVersionNodesDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppVersionTableName)
        .select(APP_VERSION_NODES_COLUMNS)
        .where('_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseList(rows.map(mapNodesRow), AppVersionNodesReadSchema)) {
        results.push(parsed);
      }
    }
    return results;
  }

  async findWorkflowsByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<AppVersionWorkflowDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: AppVersionWorkflowDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom(AppVersionTableName)
        .select(APP_VERSION_WORKFLOW_COLUMNS)
        .where('_id', 'in', chunk)
        .execute();
      for (const parsed of this.parseList(rows.map(mapWorkflowRow), AppVersionWorkflowReadSchema)) {
        results.push(parsed);
      }
    }
    return results;
  }

  async findLatestPublishedWorkflowsByAppIds({
    appIds,
    tx,
    useReadReplica
  }: { appIds: readonly string[] } & DbReadOptions): Promise<AppVersionWorkflowDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueAppIds = toUniqueEntityIds(appIds);
    if (uniqueAppIds.length === 0) {
      return [];
    }

    const results: AppVersionWorkflowDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueAppIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      const rows = await executor
        .selectFrom((eb) =>
          eb
            .selectFrom(AppVersionTableName)
            .select([
              '_id',
              sql<number>`ROW_NUMBER() OVER (PARTITION BY ${sql.ref('app_id')} ORDER BY ${sql.ref('time')} DESC, ${sql.ref('_id')} DESC)`.as(
                'rn'
              )
            ])
            .where('app_id', 'in', chunk)
            .where('is_publish', '=', 1)
            .as('ranked')
        )
        .innerJoin(AppVersionTableName, `${AppVersionTableName}._id`, 'ranked._id')
        .select([
          `${AppVersionTableName}._id`,
          `${AppVersionTableName}.app_id`,
          `${AppVersionTableName}.nodes`,
          `${AppVersionTableName}.edges`,
          `${AppVersionTableName}.chat_config`,
          `${AppVersionTableName}.reference_snapshots`,
          `${AppVersionTableName}.resources`
        ])
        .where('ranked.rn', '=', 1)
        .execute();

      for (const parsed of this.parseList(rows.map(mapWorkflowRow), AppVersionWorkflowReadSchema)) {
        results.push(parsed);
      }
    }
    return results;
  }

  async findWorkflowByIdAndAppId({
    id,
    appId,
    tx,
    useReadReplica
  }: {
    id: string;
    appId: string;
  } & DbReadOptions): Promise<AppVersionWorkflowDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedId === null || normalizedAppId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AppVersionTableName)
      .select(APP_VERSION_WORKFLOW_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('app_id', '=', normalizedAppId)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(row ? mapWorkflowRow(row) : null, AppVersionWorkflowReadSchema);
  }

  async findResourcesByIdAndAppId({
    id,
    appId,
    tx,
    useReadReplica
  }: {
    id: string;
    appId: string;
  } & DbReadOptions): Promise<AppVersionResourcesDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedId === null || normalizedAppId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AppVersionTableName)
      .select(APP_VERSION_RESOURCES_COLUMNS)
      .where('_id', '=', normalizedId)
      .where('app_id', '=', normalizedAppId)
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(row ? mapResourcesRow(row) : null, AppVersionResourcesReadSchema);
  }

  async findModelResourcesByIds({
    ids,
    modelIds,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    modelIds?: readonly string[];
  } & DbReadOptions): Promise<AppVersionResourcesDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    if (modelIds === undefined) {
      const results: AppVersionResourcesDTO[] = [];
      for (const idChunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        const rows = await this.queryModelResourceChunk({ executor, idChunk });
        for (const row of rows) {
          results.push(row);
        }
      }
      return results;
    }

    const lowerModelIds = dedupeIdsCaseInsensitive(modelIds);
    if (lowerModelIds.length === 0) {
      return [];
    }

    const maxModelIdsPerChunk = Math.max(
      1,
      Math.floor((DEFAULT_OCEANBASE_MAX_BIND_PARAMS - DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE - 1) / 2)
    );
    const modelChunks = this.chunkBatch(lowerModelIds, maxModelIdsPerChunk);
    const seenIds = new Set<string>();
    const results: AppVersionResourcesDTO[] = [];

    for (const idChunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      for (const lowerModelIdChunk of modelChunks) {
        const rows = await this.queryModelResourceChunk({
          executor,
          idChunk,
          lowerModelIdChunk
        });
        for (const row of rows) {
          if (!seenIds.has(row._id)) {
            seenIds.add(row._id);
            results.push(row);
          }
        }
      }
    }
    return results;
  }

  iterateModelResourcesByIds({
    ids,
    modelIds,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    modelIds?: readonly string[];
  } & DbReadOptions): AsyncGenerator<AppVersionResourcesDTO> {
    // 同步首行校验运行时与事务方言，确保即使调用方尚未迭代或传入空数组也立即暴露配置/方言错误。
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    const lowerModelIds = modelIds === undefined ? undefined : dedupeIdsCaseInsensitive(modelIds);

    return (async function* (self: OceanBaseAppVersionRepository) {
      if (uniqueIds.length === 0 || (lowerModelIds !== undefined && lowerModelIds.length === 0)) {
        return;
      }

      const maxModelIdsPerChunk = Math.max(
        1,
        Math.floor(
          (DEFAULT_OCEANBASE_MAX_BIND_PARAMS - DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE - 1) / 2
        )
      );
      const modelChunks =
        lowerModelIds === undefined
          ? [undefined]
          : self.chunkBatch(lowerModelIds, maxModelIdsPerChunk);
      const seenIds = new Set<string>();

      for (const idChunk of self.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
        for (const lowerModelIdChunk of modelChunks) {
          const rows = await self.queryModelResourceChunk({
            executor,
            idChunk,
            lowerModelIdChunk
          });
          for (const row of rows) {
            if (!seenIds.has(row._id)) {
              seenIds.add(row._id);
              yield row;
            }
          }
        }
      }
    })(this);
  }

  async findResourcesByIdsAndResourceMatchers({
    ids,
    matchers,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    matchers: readonly AppVersionResourceMatcher[];
  } & DbReadOptions): Promise<AppVersionResourcesDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0 || matchers.length === 0) {
      return [];
    }

    const matcherBatches = splitMatcherGroupsByBudget(matchers);
    if (matcherBatches.length === 0) {
      return [];
    }

    const seenIds = new Set<string>();
    const results: AppVersionResourcesDTO[] = [];

    for (const idChunk of this.chunkBatch(uniqueIds, DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE)) {
      for (const matcherBatch of matcherBatches) {
        const rows = await executor
          .selectFrom(AppVersionTableName)
          .select(APP_VERSION_RESOURCES_COLUMNS)
          .where('_id', 'in', idChunk)
          .where((eb) =>
            eb.exists((sub) =>
              sub
                .selectFrom(AppVersionResourceTableName)
                .select(sql<number>`1`.as('matched'))
                .whereRef(
                  `${AppVersionResourceTableName}.version_id`,
                  '=',
                  `${AppVersionTableName}._id`
                )
                .where((inner) =>
                  inner.or(
                    matcherBatch.map((segment) =>
                      segment.caseInsensitive
                        ? inner.and([
                            inner(
                              `${AppVersionResourceTableName}.resource_type`,
                              '=',
                              segment.type
                            ),
                            inner(
                              `${AppVersionResourceTableName}.resource_id_lower_hash`,
                              'in',
                              segment.ids.map(hashOceanBaseUtf8Sha256)
                            ),
                            sql<boolean>`CAST(LOWER(${sql.ref(`${AppVersionResourceTableName}.resource_id`)}) AS BINARY) IN (${sql.join(
                              segment.ids.map(sqlOceanBaseBinary)
                            )})`
                          ])
                        : inner.and([
                            inner(
                              `${AppVersionResourceTableName}.resource_type`,
                              '=',
                              segment.type
                            ),
                            inner(
                              `${AppVersionResourceTableName}.resource_id_hash`,
                              'in',
                              segment.ids.map(hashOceanBaseUtf8Sha256)
                            ),
                            sql<boolean>`CAST(${sql.ref(`${AppVersionResourceTableName}.resource_id`)} AS BINARY) IN (${sql.join(
                              segment.ids.map(sqlOceanBaseBinary)
                            )})`
                          ])
                    )
                  )
                )
            )
          )
          .execute();

        for (const row of this.parseList(
          rows.map(mapResourcesRow),
          AppVersionResourcesReadSchema
        )) {
          if (!seenIds.has(row._id)) {
            seenIds.add(row._id);
            results.push(row);
          }
        }
      }
    }

    return results;
  }

  async updateVersionNameByIdAndAppId({
    id,
    appId,
    versionName,
    tx
  }: {
    id: string;
    appId: string;
    versionName: string;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validVersionName = AppVersionNameWriteSchema.parse(versionName);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedId === null || normalizedAppId === null) {
      return false;
    }

    const res = await executor
      .updateTable(AppVersionTableName)
      .set({ version_name: sqlOceanBaseUtf8Bin(validVersionName) })
      .where('_id', '=', normalizedId)
      .where('app_id', '=', normalizedAppId)
      .limit(1)
      .executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async updateResourcesByIdAndAppId({
    id,
    appId,
    resources,
    tx
  }: {
    id: string;
    appId: string;
    resources: AppResource[];
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const validResources = AppResourcesSchema.parse(resources);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedId === null || normalizedAppId === null) {
      return false;
    }

    return writeTx.run(async (exec, activeTx) => {
      const locked = await exec
        .selectFrom(AppVersionTableName)
        .select('_id')
        .where('_id', '=', normalizedId)
        .where('app_id', '=', normalizedAppId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) {
        return false;
      }

      await exec
        .updateTable(AppVersionTableName)
        .set({ resources: sqlOceanBaseJson(validResources) })
        .where('_id', '=', normalizedId)
        .where('app_id', '=', normalizedAppId)
        .limit(1)
        .execute();

      await this.replaceResourceIndexRows({
        executor: exec,
        versionId: normalizedId,
        appId: normalizedAppId,
        resources: validResources,
        activeTx
      });
      return true;
    });
  }

  async updateNodesAndResourcesByIdAndAppId({
    id,
    appId,
    data,
    tx
  }: {
    id: string;
    appId: string;
    data: UpdateAppVersionNodesAndResourcesWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateAppVersionNodesAndResourcesWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedId === null || normalizedAppId === null) {
      return false;
    }

    return writeTx.run(async (exec, activeTx) => {
      const locked = await exec
        .selectFrom(AppVersionTableName)
        .select('_id')
        .where('_id', '=', normalizedId)
        .where('app_id', '=', normalizedAppId)
        .limit(1)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) {
        return false;
      }

      await exec
        .updateTable(AppVersionTableName)
        .set({
          nodes: sqlOceanBaseJson(parsed.nodes),
          resources: sqlOceanBaseJson(parsed.resources)
        })
        .where('_id', '=', normalizedId)
        .where('app_id', '=', normalizedAppId)
        .limit(1)
        .execute();

      await this.replaceResourceIndexRows({
        executor: exec,
        versionId: normalizedId,
        appId: normalizedAppId,
        resources: parsed.resources,
        activeTx
      });
      return true;
    });
  }

  async deleteByAppId({ appId, tx }: { appId: string } & DbWriteOptions): Promise<number> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return 0;
    }

    // 调用方显式传入事务时保留单事务原子性，供编排层统一提交或回滚。
    if (tx !== undefined) {
      return writeTx.run(async (exec) => {
        // 先锁主表再删子表，与所有更新路径保持一致锁序防 AB-BA 死锁。
        const lockedVersions = await exec
          .selectFrom(AppVersionTableName)
          .select('_id')
          .where('app_id', '=', normalizedAppId)
          .orderBy('time', 'asc')
          .orderBy('_id', 'asc')
          .forUpdate()
          .execute();
        if (lockedVersions.length === 0) {
          return 0;
        }
        await exec
          .deleteFrom(AppVersionResourceTableName)
          .where('app_id', '=', normalizedAppId)
          .execute();
        const res = await exec
          .deleteFrom(AppVersionTableName)
          .where('app_id', '=', normalizedAppId)
          .executeTakeFirst();
        return Number(res.numDeletedRows ?? 0n);
      });
    }

    const buildResourceKeyFilter = (
      eb: ExpressionBuilder<AppVersionDatabase, typeof AppVersionResourceTableName>,
      rows: ReadonlyArray<{ version_id: string; seq: number }>
    ) => {
      const seqsByVersion = new Map<string, number[]>();
      for (const row of rows) {
        const list = seqsByVersion.get(row.version_id);
        if (list !== undefined) {
          list.push(row.seq);
        } else {
          seqsByVersion.set(row.version_id, [row.seq]);
        }
      }
      const entries = [...seqsByVersion.entries()];
      return eb.or(
        entries.map(([versionId, seqs]) =>
          seqs.length === 1
            ? eb.and([eb('version_id', '=', versionId), eb('seq', '=', seqs[0])])
            : eb.and([eb('version_id', '=', versionId), eb('seq', 'in', seqs)])
        )
      );
    };

    const deleteResourceRowsByKeys = async (
      exec: Kysely<AppVersionDatabase>,
      rows: ReadonlyArray<{ version_id: string; seq: number }>
    ): Promise<number> => {
      if (rows.length === 0) {
        return 0;
      }
      const res = await exec
        .deleteFrom(AppVersionResourceTableName)
        .where((eb) => buildResourceKeyFilter(eb, rows))
        .executeTakeFirst();
      return Number(res.numDeletedRows ?? 0n);
    };

    // 后台清理（无外部 tx）按批提交，限制单笔事务的版本与资源索引行数并支持中断后从剩余数据续跑。
    let totalDeleted = 0;
    let stalledVersionKey: string | null = null;
    while (true) {
      // 1. 按 fg_av_app_time_id 稳定取剩余首批待删版本 ID，避免递增 offset 漏删。
      const versionRows = await writeTx.executor
        .selectFrom(AppVersionTableName)
        .select('_id')
        .where('app_id', '=', normalizedAppId)
        .orderBy('time', 'asc')
        .orderBy('_id', 'asc')
        .limit(APP_VERSION_DELETE_BATCH_SIZE)
        .execute();
      if (versionRows.length === 0) {
        break;
      }
      const versionIds = versionRows.map((row) => row._id);
      const currentVersionKey = versionIds.join(',');

      // 2. 先分片排空本批版本的资源倒排索引，确保单个大快照版本也不会突破单事务 500 行上限。
      let pendingResourceRows: Array<{ version_id: string; seq: number }> = [];
      let stalledResourceKey: string | null = null;
      while (true) {
        const resourceRows = await writeTx.executor
          .selectFrom(AppVersionResourceTableName)
          .select(['version_id', 'seq'])
          .where('version_id', 'in', versionIds)
          .orderBy('version_id', 'asc')
          .orderBy('seq', 'asc')
          .limit(APP_VERSION_RESOURCE_DELETE_BATCH_SIZE + 1)
          .execute();
        if (resourceRows.length <= APP_VERSION_RESOURCE_DELETE_BATCH_SIZE) {
          pendingResourceRows = resourceRows;
          break;
        }
        const resourceChunk = resourceRows.slice(0, APP_VERSION_RESOURCE_DELETE_BATCH_SIZE);
        const currentResourceKey = resourceChunk
          .map((row) => `${row.version_id}:${row.seq}`)
          .join(',');
        const deletedResourceRows = await writeTx.run((exec) =>
          deleteResourceRowsByKeys(exec, resourceChunk)
        );
        if (deletedResourceRows === 0) {
          // 并发任务可能已移除本片索引；重查剩余分片，同一键集连续零进展则抛错交由队列重试。
          if (stalledResourceKey === currentResourceKey) {
            throw new Error(
              `appVersion.deleteByAppId made no progress deleting resources for app ${normalizedAppId}`
            );
          }
          stalledResourceKey = currentResourceKey;
          continue;
        }
        stalledResourceKey = null;
      }

      // 3. 在同一笔有界事务内先锁主表（防与更新路径 AB-BA 死锁），再删除剩余（<= 500 行）资源索引与本批（<= 100 行）版本记录。
      const deletedVersions = await writeTx.run(async (exec) => {
        await exec
          .selectFrom(AppVersionTableName)
          .select('_id')
          .where('_id', 'in', versionIds)
          .where('app_id', '=', normalizedAppId)
          .orderBy('_id', 'asc')
          .forUpdate()
          .execute();
        if (pendingResourceRows.length > 0) {
          await deleteResourceRowsByKeys(exec, pendingResourceRows);
        }
        const res = await exec
          .deleteFrom(AppVersionTableName)
          .where('_id', 'in', versionIds)
          .where('app_id', '=', normalizedAppId)
          .executeTakeFirst();
        return Number(res.numDeletedRows ?? 0n);
      });
      totalDeleted += deletedVersions;
      if (deletedVersions === 0) {
        // 并发任务可能已删走本批版本而后续批仍存在；重查剩余首批，同一键集连续零进展则抛错重试。
        if (stalledVersionKey === currentVersionKey) {
          throw new Error(
            `appVersion.deleteByAppId made no progress deleting versions for app ${normalizedAppId}`
          );
        }
        stalledVersionKey = currentVersionKey;
        continue;
      }
      stalledVersionKey = null;
    }

    // 4. 仅清理确认无同应用父版本的孤儿资源索引（同应用 LEFT JOIN 筛选 + 事务内 NOT EXISTS 守卫，防父表全扫与并发误删存活版本索引）。
    let stalledOrphanKey: string | null = null;
    while (true) {
      const orphanRows = await writeTx.executor
        .selectFrom(`${AppVersionResourceTableName} as r`)
        .leftJoin(`${AppVersionTableName} as v`, (join) =>
          join.onRef('v._id', '=', 'r.version_id').onRef('v.app_id', '=', 'r.app_id')
        )
        .select(['r.version_id', 'r.seq'])
        .where('r.app_id', '=', normalizedAppId)
        .where('v._id', 'is', null)
        .orderBy('r.version_id', 'asc')
        .orderBy('r.seq', 'asc')
        .limit(APP_VERSION_RESOURCE_DELETE_BATCH_SIZE)
        .execute();
      if (orphanRows.length === 0) {
        break;
      }
      const currentOrphanKey = orphanRows.map((row) => `${row.version_id}:${row.seq}`).join(',');
      const deletedOrphans = await writeTx.run(async (exec) => {
        const res = await exec
          .deleteFrom(AppVersionResourceTableName)
          .where('app_id', '=', normalizedAppId)
          .where((eb) =>
            eb.and([
              buildResourceKeyFilter(eb, orphanRows),
              eb.not(
                eb.exists(
                  eb
                    .selectFrom(`${AppVersionTableName} as v`)
                    .select(sql.lit(1).as('one'))
                    .whereRef('v._id', '=', `${AppVersionResourceTableName}.version_id`)
                    .where('v.app_id', '=', normalizedAppId)
                )
              )
            ])
          )
          .executeTakeFirst();
        return Number(res.numDeletedRows ?? 0n);
      });
      if (deletedOrphans === 0) {
        if (stalledOrphanKey === currentOrphanKey) {
          throw new Error(
            `appVersion.deleteByAppId made no progress deleting orphan resources for app ${normalizedAppId}`
          );
        }
        stalledOrphanKey = currentOrphanKey;
        continue;
      }
      stalledOrphanKey = null;
    }

    return totalDeleted;
  }
}
