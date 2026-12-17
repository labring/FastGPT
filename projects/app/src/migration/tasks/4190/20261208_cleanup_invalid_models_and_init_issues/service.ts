import { getSharedMongoConnection } from '@fastgpt/dal/db/mongo/runtime';
import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/session';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  isValidEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelDefaultIdsReadSchema } from '@fastgpt/global/core/ai/model/default';
import {
  datasetModelSlotValues,
  deletedEmbeddingModelId,
  type AppModelIssue,
  type DatasetModelSlot
} from '@fastgpt/global/core/ai/model/issue';
import { AppTypeEnum, AppTypeList } from '@fastgpt/global/core/app/constants';
import type { AppResourcesType } from '@fastgpt/global/core/app/type';
import { DatasetTypeEnum, datasetModelSlots } from '@fastgpt/global/core/dataset/constants';
import type { DatasetMongoSchemaType } from '@fastgpt/global/core/dataset/type';
import type { SystemMigrationFailedRecord } from '@fastgpt/global/migration/schema';
import { resolveDefaultModelIds } from '@fastgpt/service/core/ai/model/catalog/handle';
import {
  computeAppModelIssues,
  computeDatasetModelIssues,
  createReferenceModelLookup
} from '@fastgpt/service/core/ai/model/issue';
import { createSystemToolResourceKeyCache } from '@fastgpt/service/core/app/resource/service';
import { getAppResourceModelIds } from '@fastgpt/service/core/app/resource/utils';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { isEqual } from 'lodash-es';
import { Types, type ClientSession } from 'mongoose';
import { modelMigrationError as errorMessage } from './errors';
import {
  getDatasetSlotModelId,
  isUsableAudio,
  isUsableVideo,
  isUsableVlm,
  MigrationRecordError,
  MissingDefaultModelError,
  rewriteVersionModelReferences,
  type CatalogModel,
  type MigrationDefaults,
  type MigrationLookup,
  type VersionModelSource
} from './utils';

export const stages = ['appVersions', 'datasets', 'appIssues'] as const;
export type WriteStage = (typeof stages)[number];

const datasetFilter = { deleteTime: null, type: { $ne: DatasetTypeEnum.folder } };
const appFilter = {
  deleteTime: null,
  type: { $in: [...AppTypeList, AppTypeEnum.workflowTool] },
  publishedVersionId: { $exists: true, $ne: null }
};
// 升级任务读取迁移前的原始字段，保留资源快照缺省、旧字段与损坏数据供回填判断。
const mongo = () => getSharedMongoConnection();
const apps = () => mongo().connection.collection<AppMongoRow>('apps');
const appVersions = () => mongo().connection.collection<VersionMongoRow>('app_versions');
const aiModels = () => mongo().connection.collection<CatalogMongoRow>('ai_models');
const datasets = () => mongo().connection.collection<DatasetMongoRow>('datasets');
const aiModelCatalog = () =>
  mongo().connection.collection<{
    _id: Types.ObjectId;
    scope: ModelScopeEnum;
    catalogRevision?: number;
    defaultModelIds?: unknown;
  }>('ai_default_models');
const runSnapshotMongoTx = <T>(fn: (session: ClientSession) => Promise<T>) =>
  runInTransaction(
    (tx) => {
      const session = unwrapMongoSession(tx);
      if (!session) throw new Error('Missing MongoDB transaction session');
      return fn(session);
    },
    { dialect: 'mongo', readConsistency: 'snapshot', timeoutScope: 'commit' }
  );
const collections = {
  appVersions: { collection: appVersions, filter: {} },
  datasets: { collection: datasets, filter: datasetFilter },
  appIssues: { collection: apps, filter: appFilter }
};
const batchSizes: Record<WriteStage, number> = { appVersions: 200, datasets: 500, appIssues: 500 };
const maxWriteAttempts = 3;
const legacyDatasetModelFields = ['agentModel', 'vlmModel', 'vectorModel'] as const;

type OwnedRow = { _id: string; teamId?: string };
type LegacyDatasetModelField = (typeof legacyDatasetModelFields)[number];
type DatasetRow = Pick<
  DatasetMongoSchemaType,
  | '_id'
  | 'teamId'
  | (typeof datasetModelSlots)[DatasetModelSlot]
  | LegacyDatasetModelField
  | 'modelIssues'
>;
type DatasetMongoRow = Omit<DatasetRow, '_id' | 'teamId'> & {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  deleteTime?: Date | null;
  type: DatasetTypeEnum;
};
type VersionRow = OwnedRow & VersionModelSource & { appId: string; appType?: AppTypeEnum };
type AppMongoRow = {
  _id: Types.ObjectId;
  teamId: Types.ObjectId;
  type: AppTypeEnum;
  deleteTime?: Date | null;
  publishedVersionId?: Types.ObjectId | string | null;
  modelIssues?: AppModelIssue[];
};
type PublishedAppRow = OwnedRow & {
  modelIssues?: AppModelIssue[];
  publishedVersionId: string;
  version?: { appId: string; resources?: AppResourcesType };
};
type CatalogRow = Omit<CatalogModel, 'modelId' | 'config'> &
  OwnedRow & { model: string; config?: CatalogModel['config'] };
type CatalogMongoRow = Omit<CatalogRow, '_id' | 'teamId'> & {
  _id: Types.ObjectId;
  teamId?: Types.ObjectId;
  deleteTime?: Date | null;
  config?: CatalogModel['config'] & Record<string, unknown>;
};
type VersionMongoRow = Omit<VersionRow, '_id' | 'appId' | 'teamId' | 'appType'> & {
  _id: Types.ObjectId;
  appId: Types.ObjectId;
};
type ModelUpdate = {
  $set?: Record<string, unknown>;
  $unset?: Partial<
    Record<LegacyDatasetModelField | 'audioModelId' | 'videoModelId' | 'modelIssues', ''>
  >;
};
type ReadRows<Row> = (ids: string[], session?: ClientSession) => Promise<Row[]>;
type ReadCursor = { endId: string | null; lastId: string | null };
type BatchCatalog = Awaited<ReturnType<typeof readBatchCatalog>>;

/** 固定每段的扫描上界，防止实时写入不断延长后台任务。 */
export const readStageEndId = async (stage: WriteStage) => {
  const { collection, filter } = collections[stage];
  const row = await collection().findOne(filter, { projection: { _id: 1 }, sort: { _id: -1 } });
  return row ? String(row._id) : null;
};

/** 使用 _id 索引稳定分页，后续从这批 ID 读取所需字段。 */
export const readStageIds = async (stage: WriteStage, { endId, lastId }: ReadCursor) => {
  if (!endId) return [];
  const { collection, filter } = collections[stage];
  const rows = await collection()
    .find(
      {
        ...filter,
        _id: {
          $lte: new Types.ObjectId(endId),
          ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {})
        }
      },
      { projection: { _id: 1 } }
    )
    .sort({ _id: 1 })
    .limit(batchSizes[stage])
    .toArray();
  return rows.map(({ _id }) => String(_id));
};

/** 迁移只读取目录的身份、生命周期和槽位能力，系统模型和默认配置使用同一个快照。 */
export const prepareMigration = async (assertActive: () => Promise<void>) => {
  const { defaults } = await runSnapshotMongoTx((session) => readBatchCatalog([], session));

  if (!defaults.datasetImageLLM) {
    const endId = await readStageEndId('datasets');
    let lastId: string | null = null;
    while (true) {
      await assertActive();
      const ids = await readStageIds('datasets', { endId, lastId });
      const last = ids.at(-1);
      if (!last) break;
      await runSnapshotMongoTx(async (session) => {
        const rows = (await readDatasetRows(ids, session)).filter((row) => {
          const { modelId, model } = getDatasetSlotReference(row, 'vlm');
          return modelId || model;
        });
        if (rows.length === 0) return;
        const catalog = await readBatchCatalog(rows, session);
        for (const row of rows) {
          getDatasetSlotUpdate(row, 'vlm', catalog);
        }
      });
      lastId = last;
    }
  }

  await assertActive();
  await ensureDeletedEmbeddingModel();
};

const catalogScopeFilter = (teamIds: string[]) => {
  const system = { scope: ModelScopeEnum.system };
  if (teamIds.length === 0) return system;
  return {
    $or: [
      system,
      { scope: ModelScopeEnum.team, teamId: { $in: teamIds.map((id) => new Types.ObjectId(id)) } }
    ]
  };
};

const readCatalogStates = (teamIds: string[], session: ClientSession) =>
  aiModelCatalog()
    .find(catalogScopeFilter(teamIds), {
      projection: { _id: 1, scope: 1, catalogRevision: 1, defaultModelIds: 1 },
      session
    })
    .sort({ _id: 1 })
    .toArray();

const getRevisions = (catalogs: Awaited<ReturnType<typeof readCatalogStates>>) =>
  catalogs.map(({ _id, catalogRevision }) => [String(_id), catalogRevision ?? 0]);

const readBatchCatalog = async (rows: readonly OwnedRow[], session: ClientSession) => {
  const teamIds = toUniqueEntityIds(rows.map(({ teamId }) => teamId));
  const catalogs = await readCatalogStates(teamIds, session);
  const storedModels = await aiModels()
    .find(
      { ...catalogScopeFilter(teamIds), deleteTime: null },
      { projection: modelProjection, session }
    )
    .sort({ _id: -1 })
    .toArray();
  const modelRows = storedModels.map(
    ({ _id, teamId, ...row }): CatalogRow => ({
      ...row,
      _id: String(_id),
      teamId: teamId?.toString()
    })
  );
  const configuredDefaults = ModelDefaultIdsReadSchema.parse(
    catalogs.find(({ scope }) => scope === ModelScopeEnum.system)?.defaultModelIds ?? {}
  );
  const systemRows = modelRows.filter(({ scope }) => scope === ModelScopeEnum.system);
  const models = systemRows.map(toCatalogModel);
  const system = createReferenceModelLookup(models);
  const resolved = resolveDefaultModelIds({ models, configuredDefaults });
  const requireDefault = (
    slot: keyof Omit<MigrationDefaults, 'ttsVoice' | 'datasetImageLLM'>,
    type: ModelTypeEnum
  ) => {
    const configuredId = configuredDefaults[slot];
    const model = system.find({ modelId: resolved[slot] });
    if (
      model?.type !== type ||
      model.isActive !== true ||
      (configuredId !== undefined && model.modelId !== configuredId)
    ) {
      throw new MissingDefaultModelError(slot);
    }
    return model;
  };

  const llm = requireDefault('llm', ModelTypeEnum.llm);
  const tts = requireDefault('tts', ModelTypeEnum.tts);
  const ttsVoice = Array.isArray(tts.config.voices)
    ? tts.config.voices.find((voice) => typeof voice?.value === 'string' && voice.value.trim())
        ?.value
    : undefined;
  if (!ttsVoice) throw new MissingDefaultModelError('tts');
  const vision = system.find({ modelId: resolved.datasetImageLLM });
  const defaults: MigrationDefaults = {
    llm: llm.modelId,
    tts: tts.modelId,
    ttsVoice,
    rerank: requireDefault('rerank', ModelTypeEnum.rerank).modelId,
    datasetTextLLM: requireDefault('datasetTextLLM', ModelTypeEnum.llm).modelId,
    datasetImageLLM: vision?.isActive === true && isUsableVlm(vision) ? vision.modelId : undefined
  };

  const teamModels = new Map<string, CatalogModel[]>();
  for (const row of modelRows) {
    if (row.scope !== ModelScopeEnum.team || !row.teamId) continue;
    const group = teamModels.get(row.teamId) ?? [];
    group.push(toCatalogModel(row));
    teamModels.set(row.teamId, group);
  }
  const cache = new Map<string, MigrationLookup>();
  // 每批至多持有这批资源所属团队的数据，孤儿版本使用系统目录。
  const lookup = (teamId?: string) => {
    if (!teamId) return system;
    const members = teamModels.get(teamId);
    if (!members) return system;
    const existing = cache.get(teamId);
    if (existing) return existing;
    const merged = createReferenceModelLookup([...models, ...members]);
    cache.set(teamId, merged);
    return merged;
  };

  const systemModelIdsByName = new Map(systemRows.map(({ model, _id }) => [model, _id]));
  return { defaults, systemModelIdsByName, lookup, teamIds, revisions: getRevisions(catalogs) };
};

const ensureDeletedEmbeddingModel = async () => {
  const model = await aiModels().findOneAndUpdate(
    { _id: new Types.ObjectId(deletedEmbeddingModelId) },
    {
      $setOnInsert: {
        model: 'fastgpt-deleted-embedding',
        name: 'Unavailable embedding model',
        provider: 'Other',
        scope: ModelScopeEnum.system,
        type: ModelTypeEnum.embedding,
        isActive: false,
        deleteTime: new Date(),
        config: { defaultToken: 0, maxToken: 0, weight: 0 }
      }
    },
    {
      upsert: true,
      returnDocument: 'after',
      projection: { scope: 1, type: 1, isActive: 1, deleteTime: 1 }
    }
  );
  if (
    model?.scope !== ModelScopeEnum.system ||
    model.type !== ModelTypeEnum.embedding ||
    model.isActive !== false ||
    !model.deleteTime
  ) {
    throw new Error(errorMessage('invalidEmbeddingPlaceholder'));
  }
};

/** 用同一批处理器维护三个目标的 CAS、事务重放和失败归因。 */
export const createBatchWriter =
  ({ assertActive, signal }: { assertActive: () => Promise<void>; signal: AbortSignal }) =>
  (stage: WriteStage, ids: string[]) => {
    if (stage === 'appVersions') {
      // 工具缓存按页共享，避免长期持有全量版本的工具标识。
      const toolModelKeyCache = createSystemToolResourceKeyCache();
      return writeBatch({
        stage,
        ids,
        readRows: readVersionRows,
        assertActive,
        signal,
        propose: async (row, { lookup, defaults }) => {
          const set = await rewriteVersionModelReferences({
            version: row,
            appType: row.appType,
            teamId: row.teamId,
            lookup: lookup(row.teamId),
            defaults,
            toolModelKeyCache
          });
          return Object.keys(set).length ? { $set: set } : undefined;
        }
      });
    }
    if (stage === 'datasets') {
      return writeBatch({
        stage,
        ids,
        readRows: readDatasetRows,
        assertActive,
        signal,
        propose: getDatasetUpdate
      });
    }
    return writeBatch({
      stage,
      ids,
      readRows: readPublishedAppRows,
      assertActive,
      signal,
      propose: (row, { lookup }) => {
        if (!row.version) throw new MigrationRecordError(errorMessage('publishedVersionMissing'));
        return getModelIssuesUpdate(
          row.modelIssues,
          computeAppModelIssues({
            modelIds: getAppResourceModelIds(row.version.resources),
            lookup: lookup(row.teamId)
          })
        );
      }
    });
  };

/** 使用最终库内目录核对当前发布版本和知识库中的模型 ID，已软删除的同作用域记录仍可识别。 */
export const validateBatch = async (
  stage: 'datasets' | 'appIssues',
  ids: string[]
): Promise<SystemMigrationFailedRecord[]> => {
  const targets =
    stage === 'datasets'
      ? (await readDatasetRows(ids)).map((row) => {
          const references = datasetModelSlotValues.map((slot) => ({
            slot,
            ...getDatasetSlotReference(row, slot)
          }));
          return {
            target: 'datasets',
            id: row._id,
            appId: undefined,
            teamId: row.teamId,
            legacySlot: references.find(({ model }) => model)?.slot,
            modelIds: references.flatMap(({ modelId }) => (modelId ? [modelId] : []))
          };
        })
      : (await readPublishedAppRows(ids)).map((row) => ({
          target: row.version ? 'appVersions' : 'appIssues',
          id: row.version ? row.publishedVersionId : row._id,
          appId: row._id,
          teamId: row.teamId,
          legacySlot: undefined,
          modelIds: row.version ? getAppResourceModelIds(row.version.resources) : undefined
        }));

  const modelIds = toUniqueEntityIds(targets.flatMap(({ modelIds }) => modelIds ?? []));
  const owners = new Map(
    modelIds.length > 0
      ? (
          await aiModels()
            .find(
              { _id: { $in: modelIds.map((id) => new Types.ObjectId(id)) } },
              { projection: { _id: 1, scope: 1, teamId: 1 } }
            )
            .toArray()
        ).map((row) => [String(row._id), row])
      : []
  );

  return targets.flatMap(({ target, id, appId, teamId, modelIds, legacySlot }) => {
    const hasUnknownModel = modelIds?.some((id) => {
      const owner = owners.get(normalizeEntityId(id));
      return !(
        owner?.scope === ModelScopeEnum.system ||
        (teamId && owner?.scope === ModelScopeEnum.team && String(owner.teamId) === teamId)
      );
    });
    if (modelIds && !hasUnknownModel && !legacySlot) return [];
    return [
      {
        stageKey: 'validation',
        data: { target, id, ...(appId ? { appId } : {}) },
        reason: {
          message:
            legacySlot === 'embedding'
              ? errorMessage('legacyEmbeddingWithoutModelId')
              : modelIds
                ? errorMessage('unknownModelReference')
                : errorMessage('publishedVersionMissing')
        }
      }
    ];
  });
};

const modelProjection = {
  _id: 1,
  teamId: 1,
  scope: 1,
  model: 1,
  type: 1,
  isActive: 1,
  isUpcomingDeprecation: 1,
  'config.vision': 1,
  'config.audio': 1,
  'config.video': 1,
  'config.voices': 1
} as const;
const toCatalogModel = ({
  _id,
  scope,
  type,
  isActive,
  isUpcomingDeprecation,
  config
}: CatalogRow): CatalogModel => ({
  modelId: _id,
  scope,
  type,
  isActive,
  isUpcomingDeprecation,
  config: config ?? {}
});

const readVersionRows: ReadRows<VersionRow> = async (ids, session) => {
  const versions = await appVersions()
    .find(
      { _id: { $in: ids.map((id) => new Types.ObjectId(id)) } },
      {
        projection: {
          _id: 1,
          appId: 1,
          nodes: 1,
          edges: 1,
          chatConfig: 1,
          resources: 1,
          referenceSnapshots: 1,
          resourceRefs: 1
        },
        session
      }
    )
    .toArray();
  const appIds = toUniqueEntityIds(versions.map(({ appId }) => String(appId)));
  const appRows = await apps()
    .find(
      { _id: { $in: appIds.map((id) => new Types.ObjectId(id)) } },
      { projection: { _id: 1, teamId: 1, type: 1 }, session }
    )
    .toArray();
  const appsById = new Map(appRows.map((app) => [String(app._id), app]));
  return versions.map(({ _id, appId, ...version }) => {
    const app = appsById.get(String(appId));
    return {
      ...version,
      _id: String(_id),
      appId: String(appId),
      teamId: app?.teamId ? String(app.teamId) : undefined,
      appType: app?.type
    };
  });
};

const readDatasetRows: ReadRows<DatasetRow> = async (ids, session) => {
  const rows = await datasets()
    .find(
      { ...datasetFilter, _id: { $in: ids.map((id) => new Types.ObjectId(id)) } },
      {
        projection: {
          _id: 1,
          teamId: 1,
          agentModelId: 1,
          agentModel: 1,
          vlmModelId: 1,
          vlmModel: 1,
          audioModelId: 1,
          videoModelId: 1,
          vectorModelId: 1,
          vectorModel: 1,
          modelIssues: 1
        },
        session
      }
    )
    .toArray();
  return rows.map(({ _id, teamId, ...row }) => ({
    ...row,
    _id: String(_id),
    teamId: String(teamId)
  }));
};

const readPublishedAppRows: ReadRows<PublishedAppRow> = async (ids, session) => {
  const appRows = await apps()
    .find(
      { ...appFilter, _id: { $in: ids.map((id) => new Types.ObjectId(id)) } },
      { projection: { _id: 1, teamId: 1, publishedVersionId: 1, modelIssues: 1 }, session }
    )
    .toArray();
  const published = appRows.map(({ _id, teamId, publishedVersionId, modelIssues }) => ({
    _id: String(_id),
    teamId: teamId ? String(teamId) : undefined,
    publishedVersionId: String(publishedVersionId),
    modelIssues
  }));
  const versionIds = toUniqueEntityIds(
    published.map(({ publishedVersionId }) => publishedVersionId)
  );
  const versions = await appVersions()
    .find(
      { _id: { $in: versionIds.map((id) => new Types.ObjectId(id)) } },
      { projection: { _id: 1, appId: 1, resources: 1 }, session }
    )
    .toArray();
  const byId = new Map(
    versions.map(({ _id, appId, resources }) => [String(_id), { appId: String(appId), resources }])
  );
  return published.map((app) => {
    const version = byId.get(app.publishedVersionId);
    return { ...app, version: version?.appId === app._id ? version : undefined };
  });
};

const datasetDefaults = {
  agent: 'datasetTextLLM',
  vlm: 'datasetImageLLM'
} as const satisfies Record<'agent' | 'vlm', keyof MigrationDefaults>;

const getDatasetSlotReference = (row: DatasetRow, slot: DatasetModelSlot) => {
  const modelId = getDatasetSlotModelId(row[datasetModelSlots[slot]]);
  const { model } = getDatasetModelReference(row, slot);
  return {
    modelId,
    model: !modelId && typeof model === 'string' && model.trim() ? model : undefined
  };
};

const matchesDatasetModelSlot = (model: CatalogModel | undefined, slot: DatasetModelSlot) => {
  if (slot === 'vlm') return isUsableVlm(model);
  if (slot === 'audio') return isUsableAudio(model);
  if (slot === 'video') return isUsableVideo(model);
  return model?.type === (slot === 'embedding' ? ModelTypeEnum.embedding : ModelTypeEnum.llm);
};

const clearOptionalSlotSymbol = Symbol('clearOptionalSlot');

/** 预检与写入共用槽位解析，按旧名称找到的停用模型仍保留原 ID 并标记问题。 */
const getDatasetSlotUpdate = (
  row: DatasetRow,
  slot: DatasetModelSlot,
  { lookup, defaults, systemModelIdsByName }: BatchCatalog
): string | typeof clearOptionalSlotSymbol | undefined => {
  const { modelId, model } = getDatasetSlotReference(row, slot);
  if (!modelId && !model) return;
  if (slot === 'embedding' && modelId && normalizeEntityId(modelId) === deletedEmbeddingModelId)
    return;

  const referencedId = modelId ?? (model ? systemModelIdsByName.get(model) : undefined);
  if (matchesDatasetModelSlot(lookup(row.teamId).find({ modelId: referencedId }), slot)) {
    return modelId ? undefined : referencedId;
  }
  if (slot === 'embedding') return deletedEmbeddingModelId;
  if (slot === 'audio' || slot === 'video') return clearOptionalSlotSymbol;

  const defaultSlot = datasetDefaults[slot];
  const defaultId = defaults[defaultSlot];
  if (!defaultId) throw new MissingDefaultModelError(defaultSlot);
  return defaultId;
};

const getDatasetUpdate = (row: DatasetRow, catalog: BatchCatalog): ModelUpdate | undefined => {
  const next = { ...row };
  const changedSlots: Partial<DatasetRow> = {};
  const clearedSlots: Partial<Record<'audioModelId' | 'videoModelId', ''>> = {};
  for (const slot of datasetModelSlotValues) {
    const target = getDatasetSlotUpdate(row, slot, catalog);
    if (!target) continue;

    const field = datasetModelSlots[slot];
    if (target === clearOptionalSlotSymbol) {
      delete next[field];
      if (field === 'audioModelId' || field === 'videoModelId') {
        clearedSlots[field] = '';
      }
      continue;
    }
    next[field] = target;
    changedSlots[field] = target;
  }
  const update: ModelUpdate =
    getModelIssuesUpdate(
      row.modelIssues,
      computeDatasetModelIssues(next, catalog.lookup(row.teamId))
    ) ?? {};
  if (Object.keys(changedSlots).length > 0) {
    update.$set = { ...changedSlots, ...update.$set };
  }
  if (Object.keys(clearedSlots).length > 0) {
    update.$unset = { ...clearedSlots, ...update.$unset };
  }
  // 所有槽位解析成功后，随 ID 和问题标记一起清理旧字段，保留失败记录的原始输入。
  for (const field of legacyDatasetModelFields) {
    if (Object.hasOwn(row, field)) {
      (update.$unset ??= {})[field] = '';
    }
  }
  return Object.keys(update).length > 0 ? update : undefined;
};

const getModelIssuesUpdate = (
  previous: unknown,
  issues: readonly unknown[]
): ModelUpdate | undefined => {
  if (issues.length === 0)
    return previous === undefined ? undefined : { $unset: { modelIssues: '' } };
  return isEqual(previous, issues) ? undefined : { $set: { modelIssues: issues } };
};

const createFailedRecord = (
  stage: WriteStage,
  id: string,
  message: string,
  appId?: string
): SystemMigrationFailedRecord => ({
  stageKey: stage,
  data: { target: stage, id, ...(appId && { appId }) },
  reason: { message }
});

const writeBatch = async <Row extends OwnedRow>({
  stage,
  ids,
  readRows,
  assertActive,
  signal,
  propose
}: {
  stage: WriteStage;
  ids: string[];
  readRows: ReadRows<Row>;
  assertActive: () => Promise<void>;
  signal: AbortSignal;
  propose: (
    row: Row,
    catalog: BatchCatalog
  ) => ModelUpdate | undefined | Promise<ModelUpdate | undefined>;
}) => {
  const failures: SystemMigrationFailedRecord[] = [];
  const appIdsByVersion = new Map<string, string>();
  let pending = ids;
  for (let attempt = 0; attempt < maxWriteAttempts && pending.length > 0; attempt++) {
    await assertActive();
    const { rows, catalog } = await runSnapshotMongoTx(async (session) => {
      const rows = await readRows(pending, session);
      return { rows, catalog: await readBatchCatalog(rows, session) };
    });
    const changes = new Map<string, { row: Row; update: ModelUpdate }>();
    const batchFailures: SystemMigrationFailedRecord[] = [];
    for (const row of rows) {
      signal.throwIfAborted();
      if ('appId' in row && isValidEntityId(row.appId)) appIdsByVersion.set(row._id, row.appId);
      try {
        const update = await propose(row, catalog);
        if (update) changes.set(row._id, { row, update });
      } catch (error) {
        if (!(error instanceof MigrationRecordError)) throw error;
        batchFailures.push(
          createFailedRecord(stage, row._id, error.message, appIdsByVersion.get(row._id))
        );
      }
    }
    if (changes.size === 0 && batchFailures.length === 0) {
      pending = [];
      break;
    }
    const result = await runSnapshotMongoTx(async (session) => {
      await assertActive();
      // 预检后的目录更新也可能改变有效引用或替换目标，整批用最新目录重新计算。
      const revisions = getRevisions(await readCatalogStates(catalog.teamIds, session));
      if (!isEqual(catalog.revisions, revisions)) return { retry: pending };
      // 在短事务里复查原始投影，借助写冲突检测保护源文档，避免把整份工作流放进 BSON CAS 查询。
      const currentRows = changes.size > 0 ? await readRows([...changes.keys()], session) : [];
      const conflicts: string[] = [];
      const operations = currentRows.flatMap((row) => {
        const change = changes.get(row._id);
        if (!change) return [];
        if (!isEqual(change.row, row)) {
          conflicts.push(row._id);
          return [];
        }
        return [
          { updateOne: { filter: { _id: new Types.ObjectId(row._id) }, update: change.update } }
        ];
      });
      await assertActive();
      if (operations.length) {
        await collections[stage].collection().bulkWrite(operations, { session });
      }
      return { retry: conflicts, failures: batchFailures };
    });
    pending = result.retry;
    if (result.failures) failures.push(...result.failures);
  }
  for (const id of pending) {
    failures.push(
      createFailedRecord(stage, id, errorMessage('concurrentChanges'), appIdsByVersion.get(id))
    );
  }
  return failures;
};
