import { Types, type AnyBulkWriteOperation, type FilterQuery } from 'mongoose';
import type z from 'zod';
import {
  EntityIdStringSchema,
  isValidEntityId,
  normalizeEntityId
} from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { DatasetModelIssueSchema } from '@fastgpt/global/core/ai/model/issue';
import {
  datasetModelSlots,
  DatasetTypeEnum,
  datasetSyncIntervalMs
} from '@fastgpt/global/core/dataset/constants';
import { DatasetCollectionTrainingPausedStatusSchema } from '@fastgpt/global/core/dataset/type';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildModelIssueUpdatePipeline, modelIssuesUpdate } from '../../../mongo/modelIssueUpdate';
import {
  buildEqOrInFilter,
  markedDeletionRoots,
  DEFAULT_MONGO_INSERT_CHUNK_SIZE,
  MAX_MONGO_INSERT_CHUNK_SIZE
} from '../../../mongo/query';
import {
  clampQueryOffset,
  omitUndefinedFields,
  PersistedDateSchema,
  resolveEntityIdScope
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  CreateDatasetWriteSchema,
  DatasetAccessibleCardReadSchema,
  DatasetAdminListItemReadSchema,
  DatasetApiServerReadSchema,
  DatasetAuditDisplayReadSchema,
  DatasetCollectionPermissionFlagReadSchema,
  DatasetCollectionPermissionMetaReadSchema,
  DatasetCollectionPermissionStateReadSchema,
  DatasetDeleteNodeReadSchema,
  DatasetDeleteStateReadSchema,
  DatasetDetailRefReadSchema,
  DatasetEmbeddingSwitchReadSchema,
  DatasetFolderHierarchyNodeReadSchema,
  DatasetFolderPathNodeReadSchema,
  DatasetIdParentReadSchema,
  DatasetSyncScheduleReadSchema,
  DatasetIdReadSchema,
  DatasetIndexModelRefReadSchema,
  DatasetListItemReadSchema,
  DatasetModelIssueCandidateReadSchema,
  DatasetModelIssueListWriteSchema,
  DatasetNameReadSchema,
  DatasetParentLinkReadSchema,
  DatasetRebuildTaskSchema,
  DatasetRebuildRowSchema,
  DatasetTrainingGateReadSchema,
  DatasetTrainingPauseRowReadSchema,
  CollectionPermissionTaskRowSchema,
  CollectionPermissionTaskSchema,
  DatasetPermissionLockReadSchema,
  DatasetPermissionSyncContextReadSchema,
  DatasetPermissionSyncTargetReadSchema,
  DatasetPermissionUpdateLockReadSchema,
  DatasetReadSchema,
  DatasetSearchTargetReadSchema,
  DatasetSummaryReadSchema,
  DatasetSyncScopeReadSchema,
  DatasetTransferItemReadSchema,
  DatasetTreeNodeReadSchema,
  DatasetTypeApiServerReadSchema,
  DatasetVectorDataRowReadSchema,
  DatasetVectorIndexFieldSchema,
  DatasetVectorIndexStateWriteSchema,
  UpdateDatasetConfigWriteSchema,
  type CreateDatasetWriteInput,
  type DatasetAccessibleCardDTO,
  type DatasetAccessScope,
  type DatasetAdminListItemDTO,
  type DatasetApiServerDTO,
  type DatasetAuditDisplayDTO,
  type DatasetCollectionPermissionFlagDTO,
  type DatasetCollectionPermissionMetaDTO,
  type DatasetCollectionPermissionStateDTO,
  type DatasetDetailRefDTO,
  type DatasetDTO,
  type DatasetEmbeddingSwitchDTO,
  type DatasetFolderHierarchyNodeDTO,
  type DatasetFolderPathNodeDTO,
  type DatasetIdParentDTO,
  type DatasetIndexModelRefDTO,
  type DatasetListItemDTO,
  type DatasetListParentScope,
  type DatasetListSort,
  type DatasetModelIssueCandidateDTO,
  type DatasetModelIssueScanRowDTO,
  type DatasetModelReferenceSlotRowDTO,
  type DatasetModelReplacementRowDTO,
  type DatasetModelSlotExpectedState,
  type DatasetNameDTO,
  type DatasetParentLinkDTO,
  type DatasetPermissionLockDTO,
  type DatasetPermissionSyncContextDTO,
  type DatasetPermissionSyncTargetDTO,
  type DatasetPermissionUpdateLockDTO,
  type DatasetRepository,
  type DatasetSearchTargetDTO,
  type DatasetSubtreeNodeView,
  type DatasetSubtreeNodeViewMap,
  type DatasetSummaryDTO,
  type DatasetSyncScopeDTO,
  type DatasetTransferItemDTO,
  type DatasetTrainingGateDTO,
  type DatasetTrainingPause,
  type DatasetTreeNodeDTO,
  type DatasetTypeApiServerDTO,
  type DatasetVectorDataRowDTO,
  type DatasetVectorIndexField,
  type DatasetVectorIndexState,
  type UpdateDatasetConfigWriteInput
} from '../repo.type';
import { datasetMongoCollection, type DatasetMongoDoc } from './schema';

const ID_PROJECTION = { _id: 1 } as const;
const ID_PARENT_PROJECTION = { _id: 1, parentId: 1 } as const;
const NAME_PROJECTION = { _id: 1, name: 1 } as const;
const TRAINING_GATE_PROJECTION = { deleteTime: 1, trainingPause: 1 } as const;
const TEAM_TRAINING_PAUSE_PROJECTION = { _id: 1, trainingPause: 1 } as const;
const SUMMARY_PROJECTION = { _id: 1, name: 1, intro: 1 } as const;
const DETAIL_REF_PROJECTION = {
  _id: 1,
  avatar: 1,
  name: 1,
  vectorModelId: 1,
  vectorModel: 1
} as const;
const ACCESSIBLE_CARD_PROJECTION = {
  _id: 1,
  name: 1,
  intro: 1,
  avatar: 1,
  vectorModelId: 1,
  vectorModel: 1
} as const;
const AUDIT_DISPLAY_PROJECTION = {
  _id: 1,
  name: 1,
  avatar: 1,
  type: 1,
  deleteTime: 1
} as const;
const PARENT_LINK_PROJECTION = { _id: 1, parentId: 1, type: 1 } as const;
const FOLDER_PATH_NODE_PROJECTION = {
  _id: 1,
  parentId: 1,
  name: 1
} as const;
const FOLDER_HIERARCHY_NODE_PROJECTION = {
  _id: 1,
  parentId: 1,
  type: 1,
  ancestorIds: 1
} as const;
const TREE_NODE_PROJECTION = { _id: 1, parentId: 1, inheritPermission: 1 } as const;
const DELETE_STATE_PROJECTION = { _id: 1, deleteTime: 1 } as const;
const DELETE_NODE_PROJECTION = { _id: 1, teamId: 1, avatar: 1 } as const;
const TRANSFER_ITEM_PROJECTION = { _id: 1, name: 1, type: 1, deleteTime: 1 } as const;
const LIST_ITEM_PROJECTION = {
  _id: 1,
  parentId: 1,
  teamId: 1,
  tmbId: 1,
  avatar: 1,
  name: 1,
  intro: 1,
  type: 1,
  vectorModelId: 1,
  agentModelId: 1,
  vlmModelId: 1,
  vectorModel: 1,
  agentModel: 1,
  vlmModel: 1,
  inheritPermission: 1,
  createTime: 1,
  updateTime: 1,
  apiDatasetServer: 1
} as const;
const ADMIN_LIST_ITEM_PROJECTION = {
  _id: 1,
  name: 1,
  intro: 1,
  teamId: 1,
  tmbId: 1
} as const;
const PERMISSION_LOCK_PROJECTION = {
  'collectionPermissionTask.enable': 1,
  _id: 0,
  apiDatasetServer: 1
} as const;
const PERMISSION_SYNC_CONTEXT_PROJECTION = {
  _id: 0,
  tmbId: 1,
  collectionPermissionEnabled: 1,
  apiDatasetServer: 1
} as const;
const COLLECTION_PERMISSION_FLAG_PROJECTION = {
  'collectionPermissionTask.enable': 1,
  _id: 1,
  collectionPermissionEnabled: 1
} as const;
const API_SERVER_PROJECTION = {
  'collectionPermissionTask.enable': 1,
  _id: 1,
  apiDatasetServer: 1
} as const;
const PERMISSION_SYNC_TARGET_PROJECTION = {
  _id: 1,
  teamId: 1,
  apiDatasetServer: 1
} as const;
const COLLECTION_PERMISSION_META_PROJECTION = {
  'collectionPermissionTask.enable': 1,
  _id: 1,
  collectionPermissionEnabled: 1,
  'apiDatasetServer.permissionSync': 1
} as const;
const TYPE_API_SERVER_PROJECTION = {
  _id: 1,
  type: 1,
  'apiDatasetServer.permissionSync': 1
} as const;
const PERMISSION_UPDATE_LOCK_PROJECTION = {
  'collectionPermissionTask.enable': 1,
  chunkSettings: 1,
  _id: 1,
  type: 1,
  agentModelId: 1,
  vlmModelId: 1,
  vectorModelId: 1,
  collectionPermissionEnabled: 1,
  apiDatasetServer: 1
} as const;
const COLLECTION_PERMISSION_STATE_PROJECTION = {
  _id: 1,
  parentId: 1,
  type: 1,
  inheritPermission: 1,
  'apiDatasetServer.permissionSync': 1
} as const;
const SYNC_SCOPE_PROJECTION = { _id: 1, syncAll: 1 } as const;
const SEARCH_TARGET_PROJECTION = {
  _id: 1,
  teamId: 1,
  name: 1,
  type: 1,
  vectorModelId: 1,
  vectorModel: 1,
  vlmModelId: 1,
  vlmModel: 1
} as const;
const INDEX_MODEL_REF_PROJECTION = { _id: 1, vectorModelId: 1, vectorModel: 1 } as const;
const EMBEDDING_SWITCH_PROJECTION_WITH_LEGACY = {
  _id: 1,
  name: 1,
  avatar: 1,
  type: 1,
  agentModelId: 1,
  vectorModelId: 1,
  vectorModel: 1,
  vlmModelId: 1,
  vlmModel: 1
} as const;
const EMBEDDING_SWITCH_PROJECTION_BATCH = {
  _id: 1,
  name: 1,
  avatar: 1,
  type: 1,
  agentModelId: 1,
  vectorModelId: 1,
  vlmModelId: 1
} as const;
const VECTOR_DATA_PROJECTION = { _id: 1, vectorData: 1 } as const;
const MODEL_REFERENCE_PROJECTION = {
  _id: 1,
  agentModelId: 1,
  vlmModelId: 1,
  vectorModelId: 1
} as const;
const MODEL_REPLACEMENT_PROJECTION = {
  ...MODEL_REFERENCE_PROJECTION,
  name: 1,
  avatar: 1,
  type: 1
} as const;

const modelIdVariants = (modelIds: readonly string[]) => [
  ...modelIds,
  ...modelIds.filter(isValidEntityId).map((id) => new Types.ObjectId(id))
];

const buildDatasetModelReferenceFilter = (modelIds: readonly string[]) => {
  const ids = modelIdVariants(modelIds);
  return { $or: Object.values(datasetModelSlots).map((field) => ({ [field]: { $in: ids } })) };
};
const MONGO_ENTITY_ID_KEYS = new Set(['_id', 'parentId', 'userId', 'teamId', 'tmbId']);
const DATASET_TYPE_VALUES = new Set<string>(Object.values(DatasetTypeEnum));

const isBsonObjectId = (value: unknown): value is { toHexString: () => string } =>
  value instanceof Types.ObjectId ||
  (typeof value === 'object' &&
    value !== null &&
    '_bsontype' in value &&
    value._bsontype === 'ObjectId' &&
    'toHexString' in value &&
    typeof value.toHexString === 'function');

/**
 * 复刻旧 `getMongoModel` `convertObjectIds` find 后置钩子的顶层 BSON ObjectId 字符串化行为：
 * 统一在仓储读出口将历史存为 BSON `ObjectId` 的非实体 ID 顶层字段（如 `vectorModelId`/`agentModelId`/
 * `vlmModelId`/`avatar` 等）归一为十六进制字符串，单处维护兼容规则且对干净文档零浅拷贝开销。
 */
const normalizeLegacyTopLevelObjectIds = (doc: unknown): unknown => {
  if (!isPlainRecord(doc)) {
    return doc;
  }

  let patched: Record<string, unknown> | undefined;
  for (const [key, raw] of Object.entries(doc)) {
    if (!MONGO_ENTITY_ID_KEYS.has(key) && isBsonObjectId(raw)) {
      patched ??= { ...doc };
      patched[key] = raw.toHexString();
    }
  }
  return patched ?? doc;
};

/** 提取原始 BSON 模型槽位的归一化字符串与精确 CAS 预期态。 */
const extractModelSlotState = (
  raw: unknown
): { value?: string; cas: DatasetModelSlotExpectedState } => {
  if (raw === undefined) {
    return { cas: { kind: 'missing' } };
  }
  if (raw === null) {
    return { cas: { kind: 'null' } };
  }
  if (raw instanceof Types.ObjectId) {
    const hex = raw.toHexString();
    return { value: hex, cas: { kind: 'entityId', value: hex } };
  }
  if (typeof raw === 'string') {
    return { value: raw, cas: { kind: 'string', value: raw } };
  }
  return { cas: { kind: 'missing' } };
};

/** 将数据库无关 CAS 预期态映射回 MongoDB 原生精确匹配条件（区分缺失/null/大小写串/ObjectId）。 */
const toMongoCasMatch = (state: DatasetModelSlotExpectedState): unknown => {
  switch (state.kind) {
    case 'missing':
      return { $exists: false };
    case 'null':
      return { $type: 'null' };
    case 'string':
      return state.value;
    case 'entityId':
      return new Types.ObjectId(state.value);
  }
};

/** 将 `apiDatasetServerPatch` 按叶路径展平为 Mongo 点路径 `$set`（与 `buildDatasetConfigUpdatePatch` 保持 1:1）。 */
const flattenDottedUpdatePatch = (
  patch: unknown,
  prefix: string,
  target: Record<string, unknown>
): void => {
  if (!isPlainRecord(patch)) {
    return;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === null) {
      continue;
    }
    const path = `${prefix}.${key}`;
    if (isPlainRecord(value)) {
      flattenDottedUpdatePatch(value, path, target);
      continue;
    }
    target[path] = value;
  }
};

const toMongoListSort = (sort?: DatasetListSort): Record<string, 1 | -1> => {
  if (sort === 'createTimeAsc') return { _id: 1 };
  if (sort === 'createTimeDesc') return { _id: -1 };
  return { updateTime: -1, _id: -1 };
};

const toModelReferenceSlotRow = (
  raw: Record<string, unknown>
): DatasetModelReferenceSlotRowDTO | null => {
  const idRaw = raw._id;
  const idStr = idRaw instanceof Types.ObjectId ? idRaw.toHexString() : String(idRaw ?? '');
  if (!isValidEntityId(idStr)) {
    return null;
  }
  const vectorSlot = extractModelSlotState(raw.vectorModelId);
  const agentSlot = extractModelSlotState(raw.agentModelId);
  const vlmSlot = extractModelSlotState(raw.vlmModelId);

  return {
    _id: normalizeEntityId(idStr),
    ...(vectorSlot.value !== undefined ? { vectorModelId: vectorSlot.value } : {}),
    ...(agentSlot.value !== undefined ? { agentModelId: agentSlot.value } : {}),
    ...(vlmSlot.value !== undefined ? { vlmModelId: vlmSlot.value } : {}),
    vectorModelIdCas: vectorSlot.cas,
    agentModelIdCas: agentSlot.cas,
    vlmModelIdCas: vlmSlot.cas
  };
};

const toModelReplacementRow = (
  raw: Record<string, unknown>
): DatasetModelReplacementRowDTO | null => {
  const base = toModelReferenceSlotRow(raw);
  if (!base) {
    return null;
  }
  const typeStr =
    typeof raw.type === 'string' && DATASET_TYPE_VALUES.has(raw.type)
      ? (raw.type as DatasetTypeEnum)
      : undefined;

  return {
    ...base,
    ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
    ...(typeof raw.avatar === 'string' ? { avatar: raw.avatar } : {}),
    ...(typeStr !== undefined ? { type: typeStr } : {})
  };
};

/** `datasets` 的 MongoDB 完整领域仓储实现（Phase 1A Mongo 先行收口）。 */
export class MongoDatasetRepository
  extends MongoRepositoryBase<DatasetMongoDoc, typeof DatasetReadSchema>
  implements DatasetRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: datasetMongoCollection,
      readSchema: DatasetReadSchema,
      runtime
    });
  }

  async *iterateRebuildTasks(staleAfterMs: number) {
    const opts = this.readOpts({ forcePrimary: true });
    const before = new Date((await this.getServerTime()).getTime() - staleAfterMs);
    const cursor = this.model
      .find(
        { deleteTime: null, 'rebuildTask.updatedAt': { $lte: before } },
        { _id: 1, teamId: 1, rebuildTask: 1 },
        opts
      )
      .lean()
      .cursor({ batchSize: 50 });
    yield* this.iterateRows(cursor, DatasetRebuildRowSchema);
  }

  async findRebuildTask({
    teamId,
    datasetId,
    tx
  }: Parameters<DatasetRepository['findRebuildTask']>[0]) {
    const opts = this.readOpts({ tx, forcePrimary: true });
    const row = await this.model
      .findOne(
        { _id: this.oid(datasetId), teamId: this.oid(teamId), deleteTime: null },
        { _id: 1, teamId: 1, rebuildTask: 1 },
        opts
      )
      .lean();
    return row?.rebuildTask === undefined
      ? undefined
      : this.parseRow(row, DatasetRebuildRowSchema).rebuildTask;
  }

  /** 与重建登记写同一库，阻止请求在旧配置上生成向量后跨过整个准备窗口。 */
  async lockForIndexWrite({
    teamId,
    datasetId,
    vectorModelId,
    tx
  }: Parameters<DatasetRepository['lockForIndexWrite']>[0]) {
    const opts = this.txOpts(tx);
    // 原生写保留历史 BSON ObjectId，只有实体 ID 忽略大小写。
    const res = await this.model.collection.updateOne(
      {
        _id: this.oid(datasetId),
        teamId: this.oid(teamId),
        deleteTime: null,
        rebuildTask: { $exists: false },
        ...(vectorModelId && {
          vectorModelId: { $in: [null, ...modelIdVariants([vectorModelId])] }
        })
      },
      { $inc: { collectionPermissionVersion: 1 } },
      {
        ...opts,
        ...(isValidEntityId(vectorModelId) && { collation: { locale: 'en', strength: 2 } })
      }
    );
    return res.matchedCount === 1;
  }

  async findTrainingGate({
    teamId,
    datasetId,
    tx
  }: Parameters<DatasetRepository['findTrainingGate']>[0]): Promise<DatasetTrainingGateDTO | null> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return null;
    }

    const row = await this.model
      .findOne({ _id: datasetOid, teamId: teamOid }, TRAINING_GATE_PROJECTION, readOpts)
      .lean();
    const parsed = this.parseNullable(row, DatasetTrainingGateReadSchema);
    if (!parsed) return null;
    return {
      active: parsed.deleteTime === undefined,
      ...(parsed.trainingPause !== undefined ? { trainingPause: parsed.trainingPause } : {})
    };
  }

  /** 数据集文档级写锁：与删除/暂停决定写同一文档串行化，阻止旧 Worker 跨过决定提交。 */
  async lockForTrainingCommit({
    teamId,
    datasetId,
    allowPaused = false,
    tx
  }: Parameters<DatasetRepository['lockForTrainingCommit']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return false;
    }

    const res = await this.model.collection.updateOne(
      {
        _id: datasetOid,
        teamId: teamOid,
        deleteTime: null,
        ...(allowPaused ? {} : { trainingPause: null })
      },
      { $inc: { collectionPermissionVersion: 1 } },
      txOpts
    );
    return res.matchedCount === 1;
  }

  async setTeamTrainingPause({
    teamId,
    status,
    pausedAt,
    tx
  }: Parameters<DatasetRepository['setTeamTrainingPause']>[0]): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }
    const validStatus = DatasetCollectionTrainingPausedStatusSchema.parse(status);
    const validPausedAt = PersistedDateSchema.parse(pausedAt);
    const res = await this.model.updateMany(
      { teamId: teamOid, deleteTime: null },
      { $set: { trainingPause: { status: validStatus, pausedAt: validPausedAt } } },
      txOpts
    );
    return res.matchedCount ?? 0;
  }

  async clearTrainingPause({
    teamId,
    datasetId,
    statuses,
    pausedAt,
    tx
  }: Parameters<DatasetRepository['clearTrainingPause']>[0]): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }
    const filter: FilterQuery<DatasetMongoDoc> = { teamId: teamOid };
    if (datasetId !== undefined) {
      const datasetOid = this.tryOid(datasetId);
      if (datasetOid === null) {
        return 0;
      }
      filter._id = datasetOid;
    }
    if (statuses !== undefined) {
      if (statuses.length === 0) {
        return 0;
      }
      filter['trainingPause.status'] = {
        $in: statuses.map((status) => DatasetCollectionTrainingPausedStatusSchema.parse(status))
      };
    }
    if (pausedAt !== undefined) {
      filter['trainingPause.pausedAt'] = PersistedDateSchema.parse(pausedAt);
    }
    const res = await this.model.updateMany(filter, { $unset: { trainingPause: '' } }, txOpts);
    return res.modifiedCount ?? 0;
  }

  async findTeamTrainingPause({
    teamId,
    tx
  }: Parameters<DatasetRepository['findTeamTrainingPause']>[0]): Promise<
    DatasetTrainingPause | undefined
  > {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return undefined;
    }
    const row = await this.model
      .findOne(
        {
          teamId: teamOid,
          'trainingPause.status': { $in: DatasetCollectionTrainingPausedStatusSchema.options }
        },
        TEAM_TRAINING_PAUSE_PROJECTION,
        readOpts
      )
      .sort({ 'trainingPause.status': 1, 'trainingPause.pausedAt': 1, _id: 1 })
      .lean();
    return row ? this.parseRow(row, DatasetTrainingPauseRowReadSchema).trainingPause : undefined;
  }

  async *iterateTrainingPauseTeamIds() {
    const cursor = this.model
      .aggregate([
        {
          $match: {
            'trainingPause.status': { $in: DatasetCollectionTrainingPausedStatusSchema.options }
          }
        },
        { $group: { _id: '$teamId' } },
        { $sort: { _id: 1 } }
      ])
      .read('primary')
      .cursor({ batchSize: 100 });
    for await (const row of this.iterateRows(cursor, DatasetReadSchema.pick({ _id: true }))) {
      yield row._id;
    }
  }

  /** 进度和分块在同一事务。使用服务端时间，旧执行者不能推进新的任务。 */
  async advanceRebuildTask({
    teamId,
    datasetId,
    expected,
    next,
    tx
  }: Parameters<DatasetRepository['advanceRebuildTask']>[0]) {
    const opts = this.txOpts(tx);
    if (!expected && !next) return false;
    const result = await this.model.updateOne(
      {
        _id: this.oid(datasetId),
        teamId: this.oid(teamId),
        deleteTime: null,
        ...(expected
          ? { 'rebuildTask.runId': expected.runId, 'rebuildTask.step': expected.step }
          : { rebuildTask: { $exists: false } })
      },
      next
        ? [
            {
              $set: {
                rebuildTask: {
                  $mergeObjects: [
                    // 管道中的 undefined 会被写成 null。整篇就绪时必须彻底移除 dataId。
                    { $literal: omitUndefinedFields(DatasetRebuildTaskSchema.parse(next)) },
                    { updatedAt: '$$NOW' }
                  ]
                }
              }
            }
          ]
        : { $unset: { rebuildTask: 1 } },
      opts
    );
    return result.matchedCount === 1;
  }

  async *iteratePermissionTasks(staleAfterMs: number) {
    const opts = this.readOpts({ forcePrimary: true });
    const before = new Date((await this.getServerTime()).getTime() - staleAfterMs);
    const cursor = this.model
      .find(
        { deleteTime: null, 'collectionPermissionTask.updatedAt': { $exists: true, $lte: before } },
        { _id: 1, teamId: 1, collectionPermissionTask: 1 },
        opts
      )
      .lean()
      .cursor({ batchSize: 50 });
    yield* this.iterateRows(cursor, CollectionPermissionTaskRowSchema);
  }

  async advancePermissionTask({
    teamId,
    datasetId,
    expected,
    next,
    tx
  }: Parameters<DatasetRepository['advancePermissionTask']>[0]) {
    const opts = this.txOpts(tx);
    const _id = this.tryOid(datasetId);
    const team = this.tryOid(teamId);
    if (!_id || !team || (!expected && !next)) return false;
    const task = next && CollectionPermissionTaskSchema.parse(next);
    const result = await this.model.updateOne(
      {
        _id,
        teamId: team,
        deleteTime: null,
        ...(expected
          ? {
              'collectionPermissionTask.enable': expected.enable,
              'collectionPermissionTask.progress.runId': expected.progress.runId,
              'collectionPermissionTask.progress.step': expected.progress.step
            }
          : { collectionPermissionTask: { $exists: false } })
      },
      task
        ? {
            $set: {
              collectionPermissionEnabled: false,
              'collectionPermissionTask.enable': task.enable,
              'collectionPermissionTask.progress': omitUndefinedFields(task.progress)
            },
            $currentDate: { 'collectionPermissionTask.updatedAt': true }
          }
        : {
            $set: { collectionPermissionEnabled: expected?.enable },
            $unset: { collectionPermissionTask: 1 }
          },
      opts
    );
    return result.matchedCount === 1;
  }

  async *iterateDeletionRoots() {
    const cursor = this.model
      .aggregate(markedDeletionRoots(this.collection.name))
      .read('primary')
      .cursor({ batchSize: 100 });
    const schema = DatasetReadSchema.pick({ _id: true, teamId: true });
    for await (const row of this.iterateRows(cursor, schema)) {
      if (row.teamId) yield { _id: row._id, teamId: row.teamId };
    }
  }

  protected override readOpts({
    tx,
    useReadReplica,
    forcePrimary
  }: {
    tx?: DbSession;
    useReadReplica?: boolean;
    forcePrimary?: boolean;
  } = {}) {
    return super.readOpts({
      tx,
      useReadReplica,
      forcePrimary: forcePrimary ?? useReadReplica === false
    });
  }

  protected override parseRow(row: unknown, customSchema?: undefined): DatasetDTO;
  protected override parseRow<TSchema extends z.ZodTypeAny>(
    row: unknown,
    customSchema: TSchema
  ): z.output<TSchema>;
  protected override parseRow<TSchema extends z.ZodTypeAny>(
    row: unknown,
    customSchema: TSchema | undefined
  ): DatasetDTO | z.output<TSchema>;
  protected override parseRow<TSchema extends z.ZodTypeAny>(
    row: unknown,
    customSchema?: TSchema
  ): DatasetDTO | z.output<TSchema> {
    return super.parseRow(normalizeLegacyTopLevelObjectIds(row), customSchema);
  }

  protected override parseList(rows: readonly unknown[], customSchema?: undefined): DatasetDTO[];
  protected override parseList<TSchema extends z.ZodTypeAny>(
    rows: readonly unknown[],
    customSchema: TSchema
  ): z.output<TSchema>[];
  protected override parseList<TSchema extends z.ZodTypeAny>(
    rows: readonly unknown[],
    customSchema: TSchema | undefined
  ): Array<DatasetDTO | z.output<TSchema>>;
  protected override parseList<TSchema extends z.ZodTypeAny>(
    rows: readonly unknown[],
    customSchema?: TSchema
  ): Array<DatasetDTO | z.output<TSchema>> {
    return super.parseList(rows.map(normalizeLegacyTopLevelObjectIds), customSchema);
  }

  private getSubtreeNodeViewConfig(view: DatasetSubtreeNodeView) {
    switch (view) {
      case 'id':
        return {
          projection: ID_PROJECTION,
          readSchema: DatasetIdReadSchema
        };
      case 'deleteState':
        return {
          projection: DELETE_STATE_PROJECTION,
          readSchema: DatasetDeleteStateReadSchema
        };
      case 'deleteCleanup':
        return {
          projection: DELETE_NODE_PROJECTION,
          readSchema: DatasetDeleteNodeReadSchema
        };
    }
  }

  /**
   * 构造列表与归并路径共用的活跃知识库查询条件；任意过滤维度退化为空集时返回 `null` 短路。
   */
  private buildActiveListFilter({
    teamId,
    access,
    parentScope,
    types,
    creatorTmbIds,
    searchKey
  }: {
    teamId: string;
    access: DatasetAccessScope;
    parentScope: DatasetListParentScope;
    types?: readonly DatasetTypeEnum[];
    creatorTmbIds?: readonly string[];
    searchKey?: string;
  }): FilterQuery<DatasetMongoDoc> | null {
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return null;
    }

    const andClauses: FilterQuery<DatasetMongoDoc>[] = [{ teamId: teamOid, deleteTime: null }];

    if (access.kind === 'ids') {
      const accessOids = this.validUniqueOids(access.datasetIds);
      if (accessOids.length === 0) {
        return null;
      }
      andClauses.push({ _id: buildEqOrInFilter(accessOids) });
    } else if (access.kind === 'teamOwnerWithoutApiDataset') {
      const ownerTmbOid = this.tryOid(access.ownerTmbId);
      const accessOids = this.validUniqueOids(access.datasetIds);
      andClauses.push({
        $or: [
          { apiDatasetServer: null },
          ...(ownerTmbOid !== null ? [{ tmbId: ownerTmbOid }] : []),
          ...(accessOids.length > 0 ? [{ _id: buildEqOrInFilter(accessOids) }] : [])
        ]
      });
    }

    if (types !== undefined) {
      if (types.length === 0) {
        return null;
      }
      andClauses.push({ type: types.length === 1 ? types[0] : { $in: [...types] } });
    }

    if (creatorTmbIds !== undefined) {
      const creatorOids = this.validUniqueOids(creatorTmbIds);
      if (creatorOids.length === 0) {
        return null;
      }
      andClauses.push({ tmbId: buildEqOrInFilter(creatorOids) });
    }

    if (parentScope.kind === 'exact') {
      if (parentScope.parentId === null) {
        andClauses.push({ parentId: null });
      } else {
        const parentOid = this.tryOid(parentScope.parentId);
        if (parentOid === null) {
          return null;
        }
        andClauses.push({ parentId: parentOid });
      }
    } else if (parentScope.kind === 'inFolders') {
      const folderOids = this.validUniqueOids(parentScope.folderIds);
      if (parentScope.includeRoot) {
        andClauses.push(
          folderOids.length > 0
            ? { $or: [{ parentId: null }, { parentId: buildEqOrInFilter(folderOids) }] }
            : { parentId: null }
        );
      } else {
        if (folderOids.length === 0) {
          return null;
        }
        andClauses.push({ parentId: buildEqOrInFilter(folderOids) });
      }
    } else if (parentScope.kind === 'ids') {
      const scopeOids = this.validUniqueOids(parentScope.datasetIds);
      if (scopeOids.length === 0) {
        return null;
      }
      andClauses.push({ _id: buildEqOrInFilter(scopeOids) });
    }

    if (searchKey) {
      const pattern = new RegExp(replaceRegChars(searchKey), 'i');
      andClauses.push({
        $or: [{ name: { $regex: pattern } }, { intro: { $regex: pattern } }]
      });
    }

    return andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
  }

  async findById({
    id,
    teamId,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId?: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<DatasetDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(id);
    if (datasetOid === null) {
      return null;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: datasetOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {}),
          ...(activeOnly ? { deleteTime: null } : {})
        },
        undefined,
        readOpts
      )
      .lean();
    return this.parseNullable(doc);
  }

  async existsActive({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne({ _id: datasetOid, teamId: teamOid, deleteTime: null }, ID_PROJECTION, readOpts)
      .lean();
    return doc !== null;
  }

  async findNameById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<DatasetNameDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(id);
    if (datasetOid === null) {
      return null;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: datasetOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {})
        },
        NAME_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, DatasetNameReadSchema);
  }

  async listNamesByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<DatasetNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return [];
    }
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: NAME_PROJECTION,
      readSchema: DatasetNameReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        ...(teamOid !== undefined ? { teamId: teamOid } : {})
      })
    });
  }

  async listSummariesByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<DatasetSummaryDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return [];
    }
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: SUMMARY_PROJECTION,
      readSchema: DatasetSummaryReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        ...(teamOid !== undefined ? { teamId: teamOid } : {})
      })
    });
  }

  async findActiveDetailRefById({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId?: string } & DbReadOptions): Promise<DatasetDetailRefDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(id);
    if (datasetOid === null) {
      return null;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: datasetOid,
          deleteTime: null,
          ...(teamOid !== undefined ? { teamId: teamOid } : {})
        },
        DETAIL_REF_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, DatasetDetailRefReadSchema);
  }

  async findActiveSearchTargetById({
    datasetId,
    teamId,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId: string;
  } & DbReadOptions): Promise<DatasetSearchTargetDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: datasetOid,
          teamId: teamOid,
          deleteTime: null
        },
        SEARCH_TARGET_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, DatasetSearchTargetReadSchema);
  }

  async listActiveByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: { ids: readonly string[]; teamId?: string } & DbReadOptions): Promise<DatasetDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return [];
    }
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        deleteTime: null,
        ...(teamOid !== undefined ? { teamId: teamOid } : {})
      })
    });
  }

  async findActiveIdsByTeamAndIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: DatasetIdReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: teamOid,
        deleteTime: null
      })
    });
    return rows.map((row) => row._id);
  }

  async listActiveAccessibleCardsByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<
    DatasetAccessibleCardDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    const rawDocs: Array<{ updateTime?: Date | null; doc: unknown }> = [];
    for (const chunk of this.chunkBatch(oids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const docs = await this.model
        .find(
          {
            _id: buildEqOrInFilter(chunk),
            teamId: teamOid,
            type: { $ne: DatasetTypeEnum.folder },
            deleteTime: null
          },
          { ...ACCESSIBLE_CARD_PROJECTION, updateTime: 1 },
          {
            ...readOpts,
            sort: { updateTime: -1 }
          }
        )
        .lean();
      for (const doc of docs) {
        rawDocs.push({ updateTime: doc.updateTime, doc });
      }
    }
    if (oids.length > MAX_MONGO_INSERT_CHUNK_SIZE) {
      rawDocs.sort((a, b) => (b.updateTime?.getTime() ?? 0) - (a.updateTime?.getTime() ?? 0));
    }
    return this.parseList(
      rawDocs.map((item) => item.doc),
      DatasetAccessibleCardReadSchema
    );
  }

  async listAuditDisplaysByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<
    DatasetAuditDisplayDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    // 严格校验 teamId：审计补查依赖 Promise.allSettled 拒绝分支保留原始快照，非法 teamId 绝不能静默返回 [] 导致误标 deleted: true。
    const validTeamId = EntityIdStringSchema.parse(teamId);
    const teamOid = this.oid(validTeamId);
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: AUDIT_DISPLAY_PROJECTION,
      readSchema: DatasetAuditDisplayReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter
      })
    });
  }

  async listIdsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model.find({ teamId: teamOid }, ID_PROJECTION, readOpts).lean();
    return this.parseList(docs, DatasetIdReadSchema).map((row) => row._id);
  }

  async listIdParentsByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<DatasetIdParentDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model.find({ teamId: teamOid }, ID_PARENT_PROJECTION, readOpts).lean();
    // 团队删库根节点枚举必须逐行 Fail-Fast，防止静默丢行遗漏整棵子树清理。
    return docs.map((doc) => this.parseRow(doc, DatasetIdParentReadSchema));
  }

  async findParentLinkById({
    id,
    teamId,
    activeOnly = false,
    folderOnly = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    activeOnly?: boolean;
    folderOnly?: boolean;
  } & DbReadOptions): Promise<DatasetParentLinkDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: datasetOid,
          teamId: teamOid,
          ...(activeOnly ? { deleteTime: null } : {}),
          ...(folderOnly ? { type: DatasetTypeEnum.folder } : {})
        },
        PARENT_LINK_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, DatasetParentLinkReadSchema);
  }

  async findFolderPathNodeById({
    id,
    teamId,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<DatasetFolderPathNodeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: datasetOid,
          teamId: teamOid,
          type: DatasetTypeEnum.folder,
          ...(activeOnly ? { deleteTime: null } : {})
        },
        FOLDER_PATH_NODE_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, DatasetFolderPathNodeReadSchema);
  }

  async listParentLinksByParent({
    teamId,
    parentId,
    parentIds,
    activeOnly = false,
    folderOnly = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    parentId?: string | null;
    parentIds?: readonly string[];
    activeOnly?: boolean;
    folderOnly?: boolean;
  } & DbReadOptions): Promise<DatasetParentLinkDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const baseFilter: FilterQuery<DatasetMongoDoc> = {
      teamId: teamOid,
      ...(activeOnly ? { deleteTime: null } : {}),
      ...(folderOnly ? { type: DatasetTypeEnum.folder } : {})
    };

    if (parentId !== undefined && parentIds !== undefined) {
      if (parentId === null) {
        return [];
      }
      const intersection = resolveEntityIdScope({ singleId: parentId, multiIds: parentIds });
      if (intersection === null || intersection === undefined || intersection.length === 0) {
        return [];
      }
      const docs = await this.model
        .find(
          { ...baseFilter, parentId: new Types.ObjectId(intersection[0]) },
          PARENT_LINK_PROJECTION,
          readOpts
        )
        .lean();
      return this.parseList(docs, DatasetParentLinkReadSchema);
    }

    if (parentIds !== undefined) {
      const parentOids = this.validUniqueOids(parentIds);
      if (parentOids.length === 0) {
        return [];
      }
      return this.findManyByInChunks({
        values: parentOids,
        chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
        projection: PARENT_LINK_PROJECTION,
        readSchema: DatasetParentLinkReadSchema,
        readOpts,
        buildFilter: (parentFilter) => ({
          ...baseFilter,
          parentId: parentFilter
        })
      });
    }

    if (parentId !== undefined) {
      if (parentId === null) {
        baseFilter.parentId = null;
      } else {
        const parentOid = this.tryOid(parentId);
        if (parentOid === null) {
          return [];
        }
        baseFilter.parentId = parentOid;
      }
    }

    const docs = await this.model.find(baseFilter, PARENT_LINK_PROJECTION, readOpts).lean();
    return this.parseList(docs, DatasetParentLinkReadSchema);
  }

  async listFolderHierarchyNodes({
    teamId,
    ids,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    ids?: readonly string[];
    activeOnly?: boolean;
  } & DbReadOptions): Promise<DatasetFolderHierarchyNodeDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const baseFilter: FilterQuery<DatasetMongoDoc> = {
      teamId: teamOid,
      type: DatasetTypeEnum.folder,
      ...(activeOnly ? { deleteTime: null } : {})
    };

    if (ids !== undefined) {
      const oids = this.validUniqueOids(ids);
      if (oids.length === 0) {
        return [];
      }
      return this.findManyByInChunks({
        values: oids,
        chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
        projection: FOLDER_HIERARCHY_NODE_PROJECTION,
        readSchema: DatasetFolderHierarchyNodeReadSchema,
        readOpts,
        buildFilter: (idFilter) => ({
          ...baseFilter,
          _id: idFilter
        })
      });
    }

    const docs = await this.model
      .find(baseFilter, FOLDER_HIERARCHY_NODE_PROJECTION, readOpts)
      .lean();
    return this.parseList(docs, DatasetFolderHierarchyNodeReadSchema);
  }

  async listActiveDescendantFolderIdsByAncestor({
    teamId,
    ancestorId,
    tx,
    useReadReplica
  }: { teamId: string; ancestorId: string } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const ancestorOid = this.tryOid(ancestorId);
    if (teamOid === null || ancestorOid === null) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          deleteTime: null,
          type: DatasetTypeEnum.folder,
          ancestorIds: ancestorOid
        },
        ID_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, DatasetIdReadSchema).map((row) => row._id);
  }

  async hasActiveChildInFolders({
    teamId,
    folderIds,
    datasetIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    folderIds: readonly string[];
    datasetIds: readonly string[];
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return false;
    }
    const folderOids = this.validUniqueOids(folderIds);
    const datasetOids = this.validUniqueOids(datasetIds);
    if (folderOids.length === 0 || datasetOids.length === 0) {
      return false;
    }

    for (const folderChunk of this.chunkBatch(folderOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const parentFilter = buildEqOrInFilter(folderChunk);
      for (const datasetChunk of this.chunkBatch(datasetOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
        const hit = await this.model
          .findOne(
            {
              teamId: teamOid,
              deleteTime: null,
              parentId: parentFilter,
              _id: buildEqOrInFilter(datasetChunk)
            },
            ID_PROJECTION,
            readOpts
          )
          .lean();
        if (hit !== null) {
          return true;
        }
      }
    }
    return false;
  }

  async listDirectTreeChildren({
    teamId,
    parentIds,
    tx,
    useReadReplica
  }: { teamId: string; parentIds: readonly string[] } & DbReadOptions): Promise<
    DatasetTreeNodeDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }
    const parentOids = this.validUniqueOids(parentIds);
    if (parentOids.length === 0) {
      return [];
    }

    // 权限树级联展开禁止 Warn & Skip 静默丢行，避免遗漏子目录权限同步。
    return this.findManyByInChunks({
      values: parentOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: TREE_NODE_PROJECTION,
      readSchema: DatasetTreeNodeReadSchema,
      onRowError: 'strict',
      readOpts,
      buildFilter: (parentFilter) => ({
        teamId: teamOid,
        parentId: parentFilter
      })
    });
  }

  async listByParent({
    teamId,
    parentId,
    tx,
    useReadReplica
  }: { teamId: string; parentId: string } & DbReadOptions): Promise<DatasetDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const parentOid = this.tryOid(parentId);
    if (teamOid === null || parentOid === null) {
      return [];
    }

    const docs = await this.model
      .find({ teamId: teamOid, parentId: parentOid }, undefined, readOpts)
      .lean();
    return this.parseList(docs);
  }

  async findSubtreeNodeById<TView extends DatasetSubtreeNodeView>({
    id,
    view,
    tx,
    useReadReplica
  }: { id: string; view: TView } & DbReadOptions): Promise<
    DatasetSubtreeNodeViewMap[TView] | null
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(id);
    if (datasetOid === null) {
      return null;
    }

    const { projection, readSchema } = this.getSubtreeNodeViewConfig(view);
    const doc = await this.model.findById(datasetOid, projection, readOpts).lean();
    return this.parseNullable(doc, readSchema) as DatasetSubtreeNodeViewMap[TView] | null;
  }

  async listSubtreeNodesByParent<TView extends DatasetSubtreeNodeView>({
    teamId,
    parentId,
    view,
    tx,
    useReadReplica
  }: { teamId: string; parentId: string; view: TView } & DbReadOptions): Promise<
    DatasetSubtreeNodeViewMap[TView][]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const parentOid = this.tryOid(parentId);
    if (teamOid === null || parentOid === null) {
      return [];
    }

    const { projection, readSchema } = this.getSubtreeNodeViewConfig(view);
    const docs = await this.model
      .find({ teamId: teamOid, parentId: parentOid }, projection, readOpts)
      .lean();
    // 子树遍历禁止 Warn & Skip 静默丢行（会漏掉整棵后代分支导致删除/清理留下孤儿）；
    // 逐行 Fail-Fast 确保必需字段无法解析时显式失败并保留任务重试机会。
    return docs.map((doc) => this.parseRow(doc, readSchema)) as DatasetSubtreeNodeViewMap[TView][];
  }

  async listActiveForList({
    teamId,
    access,
    parentScope,
    types,
    creatorTmbIds,
    searchKey,
    sort,
    tx,
    useReadReplica
  }: {
    teamId: string;
    access: DatasetAccessScope;
    parentScope: DatasetListParentScope;
    types?: readonly DatasetTypeEnum[];
    creatorTmbIds?: readonly string[];
    searchKey?: string;
    sort?: DatasetListSort;
  } & DbReadOptions): Promise<DatasetListItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter = this.buildActiveListFilter({
      teamId,
      access,
      parentScope,
      types,
      creatorTmbIds,
      searchKey
    });
    if (filter === null) {
      return [];
    }

    const docs = await this.model
      .find(filter, LIST_ITEM_PROJECTION, {
        ...readOpts,
        sort: toMongoListSort(sort)
      })
      .lean();
    return this.parseList(docs, DatasetListItemReadSchema);
  }

  async listActiveVisibleLinks({
    teamId,
    access,
    parentScope,
    types,
    creatorTmbIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    access: DatasetAccessScope;
    parentScope: DatasetListParentScope;
    types?: readonly DatasetTypeEnum[];
    creatorTmbIds?: readonly string[];
  } & DbReadOptions): Promise<DatasetParentLinkDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter = this.buildActiveListFilter({
      teamId,
      access,
      parentScope,
      types,
      creatorTmbIds
    });
    if (filter === null) {
      return [];
    }

    const docs = await this.model.find(filter, PARENT_LINK_PROJECTION, readOpts).lean();
    return this.parseList(docs, DatasetParentLinkReadSchema);
  }

  async listActiveListItemsByIds({
    teamId,
    ids,
    tx,
    useReadReplica
  }: { teamId: string; ids: readonly string[] } & DbReadOptions): Promise<DatasetListItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: LIST_ITEM_PROJECTION,
      readSchema: DatasetListItemReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: teamOid,
        deleteTime: null
      })
    });
  }

  async findActivePageForList({
    teamId,
    access,
    parentScope,
    types,
    creatorTmbIds,
    searchKey,
    sort,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId: string;
    access: DatasetAccessScope;
    parentScope: DatasetListParentScope;
    types?: readonly DatasetTypeEnum[];
    creatorTmbIds?: readonly string[];
    searchKey?: string;
    sort?: DatasetListSort;
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<{ total: number; list: DatasetListItemDTO[] }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter = this.buildActiveListFilter({
      teamId,
      access,
      parentScope,
      types,
      creatorTmbIds,
      searchKey
    });
    if (filter === null) {
      return { total: 0, list: [] };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = Number.isFinite(limit) ? Math.trunc(limit) : 0;
    // 拦截非正 limit，防止 MongoDB `limit(0)` 退化为全表无界扫描。
    if (safeLimit <= 0) {
      const total = await this.model.countDocuments(filter, readOpts);
      return { total, list: [] };
    }

    const [docs, total] = await this.runMongoReadPair({
      readOpts,
      runFirst: () =>
        this.model
          .find(filter, LIST_ITEM_PROJECTION, {
            ...readOpts,
            sort: toMongoListSort(sort),
            skip: safeOffset,
            limit: safeLimit
          })
          .lean(),
      runSecond: () => this.model.countDocuments(filter, readOpts)
    });

    return {
      total,
      list: this.parseList(docs, DatasetListItemReadSchema)
    };
  }

  async findAdminPage({
    teamId,
    datasetId,
    datasetName,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId?: string;
    datasetId?: string;
    datasetName?: string;
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<{ total: number; list: DatasetAdminListItemDTO[] }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const filter: FilterQuery<DatasetMongoDoc> = {};
    if (datasetId !== undefined) {
      const datasetOid = this.tryOid(datasetId);
      if (datasetOid === null) {
        return { total: 0, list: [] };
      }
      filter._id = datasetOid;
    }
    if (teamId !== undefined) {
      const teamOid = this.tryOid(teamId);
      if (teamOid === null) {
        return { total: 0, list: [] };
      }
      filter.teamId = teamOid;
    }
    if (datasetName) {
      filter.name = new RegExp(replaceRegChars(datasetName), 'i');
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = Number.isFinite(limit) ? Math.trunc(limit) : 0;
    if (safeLimit <= 0) {
      const total = await this.model.countDocuments(filter, readOpts);
      return { total, list: [] };
    }

    const [docs, total] = await this.runMongoReadPair({
      readOpts,
      runFirst: () =>
        this.model
          .find(filter, ADMIN_LIST_ITEM_PROJECTION, {
            ...readOpts,
            sort: { _id: -1 },
            skip: safeOffset,
            limit: safeLimit
          })
          .lean(),
      runSecond: () => this.model.countDocuments(filter, readOpts)
    });

    return {
      total,
      list: this.parseList(docs, DatasetAdminListItemReadSchema)
    };
  }

  async count({
    teamId,
    teamIds,
    type,
    excludeFolder = false,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    teamId?: string;
    teamIds?: readonly string[];
    type?: DatasetTypeEnum;
    excludeFolder?: boolean;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (excludeFolder && type === DatasetTypeEnum.folder) {
      return 0;
    }

    const baseFilter: FilterQuery<DatasetMongoDoc> = {
      ...(type !== undefined
        ? { type }
        : excludeFolder
          ? { type: { $ne: DatasetTypeEnum.folder } }
          : {}),
      ...(activeOnly ? { deleteTime: null } : {})
    };

    const scopedTeamIds = resolveEntityIdScope({ singleId: teamId, multiIds: teamIds });
    if (scopedTeamIds === null) {
      return 0;
    }
    if (scopedTeamIds !== undefined) {
      const teamOids = scopedTeamIds.map((id) => new Types.ObjectId(id));
      let total = 0;
      for (const chunk of this.chunkBatch(teamOids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
        total += await this.model.countDocuments(
          { ...baseFilter, teamId: buildEqOrInFilter(chunk) },
          readOpts
        );
      }
      return total;
    }

    return this.model.countDocuments(baseFilter, readOpts);
  }

  async findPermissionSyncContext({
    datasetId,
    teamId,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId: string;
  } & DbReadOptions): Promise<DatasetPermissionSyncContextDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: datasetOid, teamId: teamOid }, PERMISSION_SYNC_CONTEXT_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, DatasetPermissionSyncContextReadSchema);
  }

  async bumpCollectionPermissionVersion({
    datasetId,
    teamId,
    tx
  }: {
    datasetId: string;
    teamId: string;
  } & DbWriteOptions): Promise<DatasetPermissionLockDTO | null> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOneAndUpdate(
        { _id: datasetOid, teamId: teamOid },
        { $inc: { collectionPermissionVersion: 1 } },
        {
          ...txOpts,
          returnDocument: 'after',
          projection: PERMISSION_LOCK_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(doc, DatasetPermissionLockReadSchema);
  }

  async lockCollectionPermissionFlag({
    datasetId,
    teamId,
    tx
  }: {
    datasetId: string;
    teamId: string;
  } & DbWriteOptions) {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOneAndUpdate(
        { _id: datasetOid, teamId: teamOid },
        { $inc: { collectionPermissionVersion: 1 } },
        {
          ...txOpts,
          returnDocument: 'after',
          projection: { ...COLLECTION_PERMISSION_FLAG_PROJECTION, 'rebuildTask.runId': 1 }
        }
      )
      .lean();
    return doc
      ? {
          ...this.parseRow(doc, DatasetCollectionPermissionFlagReadSchema),
          ...(doc.rebuildTask && { rebuilding: true })
        }
      : null;
  }

  async findCollectionPermissionFlag({
    datasetId,
    teamId,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId: string;
  } & DbReadOptions): Promise<DatasetCollectionPermissionFlagDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        { _id: datasetOid, teamId: teamOid },
        COLLECTION_PERMISSION_FLAG_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, DatasetCollectionPermissionFlagReadSchema);
  }

  async listCollectionPermissionFlagsByIds({
    datasetIds,
    teamId,
    tx,
    useReadReplica
  }: { datasetIds: readonly string[]; teamId?: string } & DbReadOptions): Promise<
    DatasetCollectionPermissionFlagDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return [];
    }
    const oids = this.validUniqueOids(datasetIds);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: COLLECTION_PERMISSION_FLAG_PROJECTION,
      readSchema: DatasetCollectionPermissionFlagReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        ...(teamOid !== undefined ? { teamId: teamOid } : {})
      })
    });
  }

  async findApiServerById({
    datasetId,
    teamId,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId?: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<DatasetApiServerDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(datasetId);
    if (datasetOid === null) {
      return null;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: datasetOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {}),
          ...(activeOnly ? { deleteTime: null } : {})
        },
        API_SERVER_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, DatasetApiServerReadSchema);
  }

  async findPermissionSyncTarget({
    datasetId,
    activeOnly = false,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    activeOnly?: boolean;
  } & DbReadOptions): Promise<DatasetPermissionSyncTargetDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(datasetId);
    if (datasetOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: datasetOid,
          ...(activeOnly ? { deleteTime: null } : {})
        },
        PERMISSION_SYNC_TARGET_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, DatasetPermissionSyncTargetReadSchema);
  }

  async findCollectionPermissionMeta({
    datasetId,
    teamId,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId: string;
  } & DbReadOptions): Promise<DatasetCollectionPermissionMetaDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        { _id: datasetOid, teamId: teamOid },
        COLLECTION_PERMISSION_META_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, DatasetCollectionPermissionMetaReadSchema);
  }

  async lockCollectionPermissionMeta({
    datasetId,
    teamId,
    tx
  }: {
    datasetId: string;
    teamId: string;
  } & DbWriteOptions): Promise<DatasetCollectionPermissionMetaDTO | null> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOneAndUpdate(
        { _id: datasetOid, teamId: teamOid },
        { $inc: { collectionPermissionVersion: 1 } },
        {
          ...txOpts,
          returnDocument: 'after',
          projection: COLLECTION_PERMISSION_META_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(doc, DatasetCollectionPermissionMetaReadSchema);
  }

  async findTypeAndApiServer({
    datasetId,
    teamId,
    tx,
    useReadReplica
  }: {
    datasetId: string;
    teamId: string;
  } & DbReadOptions): Promise<DatasetTypeApiServerDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: datasetOid, teamId: teamOid }, TYPE_API_SERVER_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, DatasetTypeApiServerReadSchema);
  }

  async lockPermissionUpdateState({
    datasetId,
    teamId,
    tx
  }: {
    datasetId: string;
    teamId: string;
  } & DbWriteOptions): Promise<DatasetPermissionUpdateLockDTO | null> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOneAndUpdate(
        { _id: datasetOid, teamId: teamOid, deleteTime: null },
        { $inc: { collectionPermissionVersion: 1 } },
        {
          ...txOpts,
          returnDocument: 'after',
          projection: PERMISSION_UPDATE_LOCK_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(doc, DatasetPermissionUpdateLockReadSchema);
  }

  async listCollectionPermissionStatesByParents({
    teamId,
    parentIds,
    tx,
    useReadReplica
  }: { teamId: string; parentIds: readonly string[] } & DbReadOptions): Promise<
    DatasetCollectionPermissionStateDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }
    const parentOids = this.validUniqueOids(parentIds);
    if (parentOids.length === 0) {
      return [];
    }

    // 跨树集合 ACL 传播按层展开禁止 Warn & Skip，避免静默跳过子节点及其整棵子树。
    return this.findManyByInChunks({
      values: parentOids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: COLLECTION_PERMISSION_STATE_PROJECTION,
      readSchema: DatasetCollectionPermissionStateReadSchema,
      onRowError: 'strict',
      readOpts,
      buildFilter: (parentFilter) => ({
        teamId: teamOid,
        parentId: parentFilter
      })
    });
  }

  async *iterateAutoSyncSchedules(ids?: readonly string[]) {
    const cursor = this.model
      .find(
        {
          autoSync: true,
          deleteTime: null,
          ...(ids && { _id: { $in: ids.filter(isValidEntityId).map((id) => this.oid(id)) } })
        },
        { _id: 1, nextSyncAt: 1 },
        this.readOpts({ forcePrimary: true })
      )
      .lean()
      .cursor({ batchSize: 100 });
    yield* this.iterateRows(cursor, DatasetSyncScheduleReadSchema);
  }

  async advanceAutoSync({
    datasetId,
    expected,
    next,
    tx
  }: {
    datasetId: string;
    expected: Date | null;
    next: Date;
  } & DbWriteOptions) {
    const txOpts = this.txOpts(tx);
    const res = await this.model.updateOne(
      {
        _id: this.oid(EntityIdStringSchema.parse(datasetId)),
        autoSync: true,
        deleteTime: null,
        nextSyncAt: PersistedDateSchema.nullable().parse(expected)
      },
      { $set: { nextSyncAt: PersistedDateSchema.parse(next) } },
      txOpts
    );
    return res.matchedCount === 1;
  }

  async bumpSyncScopeVersion({
    datasetId,
    teamId,
    tx
  }: { datasetId: string; teamId: string } & DbWriteOptions): Promise<DatasetSyncScopeDTO | null> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOneAndUpdate(
        { _id: datasetOid, teamId: teamOid },
        { $inc: { syncScopeVersion: 1 } },
        {
          ...txOpts,
          returnDocument: 'after',
          projection: SYNC_SCOPE_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(doc, DatasetSyncScopeReadSchema);
  }

  async listActiveIndexModelRefsByIds({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<
    DatasetIndexModelRefDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }
    const oids = this.validUniqueOids(datasetIds);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: INDEX_MODEL_REF_PROJECTION,
      readSchema: DatasetIndexModelRefReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: teamOid,
        deleteTime: null
      })
    });
  }

  async findActiveForEmbeddingSwitch({
    teamId,
    datasetId,
    excludeFolder = false,
    includeLegacyModelNames = true,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
    excludeFolder?: boolean;
    includeLegacyModelNames?: boolean;
  } & DbReadOptions): Promise<DatasetEmbeddingSwitchDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          _id: datasetOid,
          teamId: teamOid,
          deleteTime: null,
          ...(excludeFolder ? { type: { $ne: DatasetTypeEnum.folder } } : {})
        },
        includeLegacyModelNames
          ? EMBEDDING_SWITCH_PROJECTION_WITH_LEGACY
          : EMBEDDING_SWITCH_PROJECTION_BATCH,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, DatasetEmbeddingSwitchReadSchema);
  }

  async updateEmbeddingModel({
    teamId,
    datasetId,
    excludeFolder = false,
    vectorModelId,
    disableImageIndex = false,
    modelIssues,
    tx
  }: Parameters<DatasetRepository['updateEmbeddingModel']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: datasetOid,
        teamId: teamOid,
        deleteTime: null,
        ...(excludeFolder ? { type: { $ne: DatasetTypeEnum.folder } } : {})
      },
      modelIssuesUpdate(
        {
          vectorModelId,
          ...(disableImageIndex ? { 'chunkSettings.imageIndex': false } : {})
        },
        DatasetModelIssueListWriteSchema.optional().parse(modelIssues)
      ),
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  iterateModelReferences({
    teamId,
    modelIds,
    sortById,
    tx,
    useReadReplica
  }: {
    teamId: string;
    modelIds?: readonly string[];
    sortById?: boolean;
  } & DbReadOptions): AsyncGenerator<DatasetModelReferenceSlotRowDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const collection = this.model.collection;

    return (async function* () {
      if (teamOid === null) {
        return;
      }
      // 原生游标保留 CAS 比较所需的原始 BSON 类型；en strength:2 排序规则兼容历史大写实体 ID 字符串。
      const cursor = collection.find<Record<string, unknown>>(
        {
          teamId: teamOid,
          deleteTime: null,
          type: { $ne: DatasetTypeEnum.folder },
          ...(modelIds !== undefined ? buildDatasetModelReferenceFilter(modelIds) : {})
        },
        {
          projection: MODEL_REFERENCE_PROJECTION,
          ...(readOpts.session !== undefined ? { session: readOpts.session } : {}),
          ...(readOpts.readPreference !== undefined
            ? { readPreference: readOpts.readPreference }
            : {}),
          ...(sortById ? { sort: { _id: 1 } } : {}),
          ...(modelIds !== undefined ? { collation: { locale: 'en', strength: 2 } } : {})
        }
      );
      try {
        for await (const raw of cursor) {
          const parsed = toModelReferenceSlotRow(raw);
          if (parsed !== null) {
            yield parsed;
          }
        }
      } finally {
        await cursor.close();
      }
    })();
  }

  iterateModelReplacementRows({
    teamId,
    modelIds,
    tx,
    useReadReplica
  }: Parameters<
    DatasetRepository['iterateModelReplacementRows']
  >[0]): AsyncGenerator<DatasetModelReplacementRowDTO> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const collection = this.model.collection;

    return (async function* () {
      if (teamOid === null) {
        return;
      }
      const cursor = collection.find<Record<string, unknown>>(
        {
          teamId: teamOid,
          deleteTime: null,
          type: { $ne: DatasetTypeEnum.folder },
          ...(modelIds !== undefined ? buildDatasetModelReferenceFilter(modelIds) : {})
        },
        {
          projection: MODEL_REPLACEMENT_PROJECTION,
          ...(readOpts.session !== undefined ? { session: readOpts.session } : {}),
          ...(readOpts.readPreference !== undefined
            ? { readPreference: readOpts.readPreference }
            : {}),
          ...(modelIds !== undefined ? { collation: { locale: 'en', strength: 2 } } : {})
        }
      );
      try {
        for await (const raw of cursor) {
          const parsed = toModelReplacementRow(raw);
          if (parsed !== null) {
            yield parsed;
          }
        }
      } finally {
        await cursor.close();
      }
    })();
  }

  async findModelReplacementRow({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
  } & DbReadOptions): Promise<DatasetModelReplacementRowDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return null;
    }

    const raw = await this.model.collection.findOne<Record<string, unknown>>(
      {
        _id: datasetOid,
        teamId: teamOid,
        deleteTime: null,
        type: { $ne: DatasetTypeEnum.folder }
      },
      {
        projection: MODEL_REPLACEMENT_PROJECTION,
        ...(readOpts.session !== undefined ? { session: readOpts.session } : {}),
        ...(readOpts.readPreference !== undefined
          ? { readPreference: readOpts.readPreference }
          : {})
      }
    );
    if (raw === null) {
      return null;
    }
    return toModelReplacementRow(raw);
  }

  async updateLanguageModelReferences({
    teamId,
    datasetId,
    expected,
    next,
    modelIssues,
    tx
  }: Parameters<DatasetRepository['updateLanguageModelReferences']>[0]): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return false;
    }

    const updateSet: Record<string, string> = {};
    if (next.agentModelId !== undefined) {
      updateSet.agentModelId = next.agentModelId;
    }
    if (next.vlmModelId !== undefined) {
      updateSet.vlmModelId = next.vlmModelId;
    }
    if (Object.keys(updateSet).length === 0) {
      return false;
    }

    const { modifiedCount } = await this.model.collection.updateOne(
      {
        _id: datasetOid,
        teamId: teamOid,
        deleteTime: null,
        type: { $ne: DatasetTypeEnum.folder },
        agentModelId: toMongoCasMatch(expected.agentModelId),
        vlmModelId: toMongoCasMatch(expected.vlmModelId),
        ...(expected.vectorModelId && { vectorModelId: toMongoCasMatch(expected.vectorModelId) })
      },
      modelIssuesUpdate(updateSet, DatasetModelIssueListWriteSchema.optional().parse(modelIssues)),
      txOpts
    );
    return modifiedCount === 1;
  }

  async listModelIssueCandidates({
    teamId,
    tx,
    useReadReplica
  }: Parameters<DatasetRepository['listModelIssueCandidates']>[0]): Promise<
    DatasetModelIssueCandidateDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const docs = await this.model
      .find(
        {
          teamId: this.oid(teamId),
          deleteTime: null,
          type: { $ne: DatasetTypeEnum.folder },
          'modelIssues.0': { $exists: true }
        },
        {
          _id: 1,
          tmbId: 1,
          name: 1,
          avatar: 1,
          type: 1,
          parentId: 1,
          inheritPermission: 1,
          updateTime: 1,
          apiDatasetServer: 1,
          modelIssues: 1
        },
        readOpts
      )
      .sort({ updateTime: -1, _id: -1 })
      .lean();
    return this.parseList(docs, DatasetModelIssueCandidateReadSchema);
  }

  async findModelIssueScanPage({
    teamId,
    afterDatasetId,
    modelIds,
    existingOnly,
    limit
  }: Parameters<DatasetRepository['findModelIssueScanPage']>[0]): Promise<
    DatasetModelIssueScanRowDTO[]
  > {
    const readOpts = this.readOpts({});
    const rows = await this.model.collection
      .find<Record<string, unknown>>(
        {
          // 在分页前排除无法按原始 BSON 归属写回的记录，避免解析后页长缩短导致漏扫。
          _id: { $type: 'objectId', ...(afterDatasetId ? { $gt: this.oid(afterDatasetId) } : {}) },
          teamId: {
            $type: 'objectId',
            $not: { $type: 'array' },
            ...(teamId !== undefined ? { $eq: this.oid(teamId) } : {})
          },
          deleteTime: null,
          type: { $ne: DatasetTypeEnum.folder },
          ...(existingOnly
            ? { 'modelIssues.0': { $exists: true }, 'modelIssues.modelId': { $in: modelIds } }
            : buildDatasetModelReferenceFilter(modelIds))
        },
        {
          projection: { ...MODEL_REFERENCE_PROJECTION, teamId: 1, modelIssues: 1 },
          readPreference: readOpts.readPreference,
          ...(!existingOnly ? { collation: { locale: 'en', strength: 2 } } : {})
        }
      )
      .sort({ _id: 1 })
      .limit(limit)
      .toArray();
    return rows.flatMap((raw) => {
      const slots = toModelReferenceSlotRow(raw);
      if (!slots || !isValidEntityId(String(raw.teamId))) return [];
      return [
        {
          ...slots,
          teamId: String(raw.teamId),
          modelIssues: DatasetModelIssueSchema.array().nullish().parse(raw.modelIssues) ?? undefined
        }
      ];
    });
  }

  async updateModelIssuesIfCurrent({
    expected,
    handledModelIds,
    issues,
    existingOnly
  }: Parameters<DatasetRepository['updateModelIssuesIfCurrent']>[0]): Promise<void> {
    const txOpts = this.txOpts(undefined);
    await this.model.collection.updateOne(
      {
        _id: this.oid(expected._id),
        teamId: this.oid(expected.teamId),
        deleteTime: null,
        agentModelId: toMongoCasMatch(expected.agentModelIdCas),
        vlmModelId: toMongoCasMatch(expected.vlmModelIdCas),
        vectorModelId: toMongoCasMatch(expected.vectorModelIdCas)
      },
      buildModelIssueUpdatePipeline({
        handledModelIds,
        issues: DatasetModelIssueListWriteSchema.parse(issues),
        existingOnly
      }),
      txOpts
    );
  }

  async findActiveVectorData({
    teamId,
    datasetId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    datasetId: string;
  } & DbReadOptions): Promise<DatasetVectorDataRowDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        { _id: datasetOid, teamId: teamOid, deleteTime: null },
        VECTOR_DATA_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, DatasetVectorDataRowReadSchema);
  }

  async listActiveVectorDataByIds({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<
    DatasetVectorDataRowDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }
    const oids = this.validUniqueOids(datasetIds);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: VECTOR_DATA_PROJECTION,
      readSchema: DatasetVectorDataRowReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter,
        deleteTime: null
      })
    });
  }

  async updateVectorIndexState({
    teamId,
    datasetId,
    field,
    state,
    expectedCheckedAt,
    checkedAt,
    tx
  }: {
    teamId: string;
    datasetId: string;
    field: DatasetVectorIndexField;
    state: DatasetVectorIndexState;
    expectedCheckedAt?: Date;
    checkedAt?: Date;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsedField = DatasetVectorIndexFieldSchema.parse(field);
    const parsedState = DatasetVectorIndexStateWriteSchema.parse(state);
    const parsedCheckedAt =
      checkedAt !== undefined ? PersistedDateSchema.parse(checkedAt) : new Date();
    const parsedExpectedCheckedAt =
      expectedCheckedAt !== undefined ? PersistedDateSchema.parse(expectedCheckedAt) : undefined;
    const teamOid = this.tryOid(teamId);
    const datasetOid = this.tryOid(datasetId);
    if (teamOid === null || datasetOid === null) {
      return false;
    }

    const filter: FilterQuery<DatasetMongoDoc> = {
      _id: datasetOid,
      teamId: teamOid,
      deleteTime: null,
      ...(parsedState === 'pending'
        ? {
            [`vectorData.${parsedField}`]: {
              $nin: ['ready', 'building', 'removing', 'pending']
            },
            [`vectorData.${parsedField}CheckedAt`]: parsedExpectedCheckedAt ?? null
          }
        : {})
    };
    const res = await this.model.updateOne(
      filter,
      {
        $set: {
          [`vectorData.${parsedField}`]: parsedState,
          [`vectorData.${parsedField}CheckedAt`]: parsedCheckedAt
        }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async create({
    data,
    tx
  }: { data: CreateDatasetWriteInput } & DbWriteOptions): Promise<DatasetDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateDatasetWriteSchema.parse(data);

    const doc: Record<string, unknown> = {
      ...(parsed._id !== undefined ? { _id: this.oid(parsed._id) } : {}),
      parentId: parsed.parentId ? this.oid(parsed.parentId) : null,
      // 仅显式提供 ancestorIds 时写入（文件夹专用），确保非文件夹不进入 ancestorIds 部分索引。
      ...(parsed.ancestorIds !== undefined
        ? { ancestorIds: parsed.ancestorIds.map((id) => this.oid(id)) }
        : {}),
      teamId: this.oid(parsed.teamId),
      tmbId: this.oid(parsed.tmbId),
      ...(parsed.type !== undefined ? { type: parsed.type } : {}),
      name: parsed.name,
      ...(parsed.avatar !== undefined ? { avatar: parsed.avatar } : {}),
      ...(parsed.intro !== undefined ? { intro: parsed.intro } : {}),
      ...(parsed.vectorModelId !== undefined ? { vectorModelId: parsed.vectorModelId } : {}),
      ...(parsed.agentModelId !== undefined ? { agentModelId: parsed.agentModelId } : {}),
      ...(parsed.vlmModelId !== undefined ? { vlmModelId: parsed.vlmModelId } : {}),
      ...(parsed.modelIssues?.length ? { modelIssues: parsed.modelIssues } : {}),
      ...(parsed.vectorModel !== undefined ? { vectorModel: parsed.vectorModel } : {}),
      ...(parsed.agentModel !== undefined ? { agentModel: parsed.agentModel } : {}),
      ...(parsed.vlmModel !== undefined ? { vlmModel: parsed.vlmModel } : {}),
      ...(parsed.websiteConfig !== undefined ? { websiteConfig: parsed.websiteConfig } : {}),
      ...(parsed.chunkSettings !== undefined ? { chunkSettings: parsed.chunkSettings } : {}),
      ...(parsed.sangforFileParseConfig !== undefined
        ? { sangforFileParseConfig: parsed.sangforFileParseConfig }
        : {}),
      ...(parsed.apiDatasetServer !== undefined
        ? { apiDatasetServer: parsed.apiDatasetServer }
        : {}),
      ...(parsed.inheritPermission !== undefined
        ? { inheritPermission: parsed.inheritPermission }
        : {}),
      ...(parsed.collectionPermissionEnabled !== undefined
        ? { collectionPermissionEnabled: parsed.collectionPermissionEnabled }
        : {}),
      ...(parsed.autoSync !== undefined ? { autoSync: parsed.autoSync } : {}),
      ...(parsed.autoSync && { nextSyncAt: new Date(Date.now() + datasetSyncIntervalMs) }),
      ...(parsed.syncAll !== undefined ? { syncAll: parsed.syncAll } : {}),
      ...(parsed.externalReadUrl !== undefined ? { externalReadUrl: parsed.externalReadUrl } : {}),
      ...(parsed.createTime !== undefined ? { createTime: parsed.createTime } : {}),
      ...(parsed.updateTime !== undefined ? { updateTime: parsed.updateTime } : {}),
      ...(parsed.deleteTime !== undefined ? { deleteTime: parsed.deleteTime } : {})
    };

    return this.createOne({
      doc,
      txOpts
    });
  }

  async consumeWebsiteRebuild({
    datasetId,
    teamId,
    updateTime,
    tx
  }: Parameters<DatasetRepository['consumeWebsiteRebuild']>[0]) {
    const txOpts = this.txOpts(tx);
    const result = await this.model.updateOne(
      {
        _id: this.oid(datasetId),
        teamId: this.oid(teamId),
        type: DatasetTypeEnum.websiteDataset,
        deleteTime: null,
        websiteRebuildPending: true,
        updateTime
      },
      { $unset: { websiteRebuildPending: 1 } },
      txOpts
    );
    return result.modifiedCount === 1;
  }

  async updateConfigById({
    id,
    data,
    tx
  }: {
    id: string;
    data: UpdateDatasetConfigWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateDatasetConfigWriteSchema.parse(data);
    const datasetOid = this.tryOid(id);
    if (datasetOid === null) {
      return false;
    }

    const setFields: Record<string, unknown> = {
      updateTime: parsed.updateTime ?? new Date()
    };
    if (parsed.name !== undefined) setFields.name = parsed.name;
    if (parsed.avatar !== undefined) setFields.avatar = parsed.avatar;
    if (parsed.intro !== undefined) setFields.intro = parsed.intro;
    if (parsed.agentModelId !== undefined) setFields.agentModelId = parsed.agentModelId;
    if (!parsed.clearVlmModel && parsed.vlmModelId !== undefined) {
      setFields.vlmModelId = parsed.vlmModelId;
    }
    if (parsed.websiteConfig !== undefined) setFields.websiteConfig = parsed.websiteConfig;
    if (parsed.chunkSettings !== undefined) setFields.chunkSettings = parsed.chunkSettings;
    if (parsed.websiteRebuildPending) setFields.websiteRebuildPending = true;
    if (parsed.externalReadUrl !== undefined) setFields.externalReadUrl = parsed.externalReadUrl;
    if (parsed.autoSync !== undefined) {
      setFields.autoSync = parsed.autoSync;
      setFields.nextSyncAt = parsed.autoSync ? new Date(Date.now() + datasetSyncIntervalMs) : null;
    }
    if (parsed.syncAll !== undefined) setFields.syncAll = parsed.syncAll;
    if (parsed.sangforFileParseConfig !== undefined) {
      setFields.sangforFileParseConfig = parsed.sangforFileParseConfig;
    }
    if (parsed.apiDatasetServerPatch !== undefined) {
      flattenDottedUpdatePatch(parsed.apiDatasetServerPatch, 'apiDatasetServer', setFields);
    }

    const modelUpdate = modelIssuesUpdate(setFields, parsed.modelIssues);
    const updateDoc = parsed.clearVlmModel
      ? { ...modelUpdate, $unset: { ...modelUpdate.$unset, vlmModelId: '', vlmModel: '' } }
      : modelUpdate;

    const res = await this.model.updateOne({ _id: datasetOid }, updateDoc, {
      ...txOpts,
      ignoreUndefined: true
    });
    return (res.matchedCount ?? 0) > 0;
  }

  async moveById({
    id,
    parentId,
    ancestorIds,
    inheritPermission,
    updateTime,
    tx
  }: {
    id: string;
    parentId: string | null;
    ancestorIds?: readonly string[];
    inheritPermission?: boolean;
    updateTime?: Date;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(id);
    if (datasetOid === null) {
      return false;
    }
    const parentOid = parentId !== null ? this.oid(EntityIdStringSchema.parse(parentId)) : null;
    const ancestorOids =
      ancestorIds !== undefined
        ? ancestorIds.map((ancestorId) => this.oid(EntityIdStringSchema.parse(ancestorId)))
        : undefined;
    const nextUpdateTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : new Date();

    const res = await this.model.updateOne(
      { _id: datasetOid },
      {
        $set: {
          parentId: parentOid,
          ...(ancestorOids !== undefined ? { ancestorIds: ancestorOids } : {}),
          ...(inheritPermission !== undefined ? { inheritPermission } : {}),
          updateTime: nextUpdateTime
        }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async bulkUpdateFolderAncestorIds({
    teamId,
    updates,
    tx
  }: {
    teamId: string;
    updates: readonly { id: string; ancestorIds: readonly string[] }[];
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null || updates.length === 0) {
      return;
    }

    const operations: AnyBulkWriteOperation<DatasetMongoDoc>[] = [];
    for (const item of updates) {
      const folderOid = this.tryOid(item.id);
      if (folderOid === null) {
        continue;
      }
      const ancestorOids = item.ancestorIds.map((ancestorId) =>
        this.oid(EntityIdStringSchema.parse(ancestorId))
      );
      operations.push({
        updateOne: {
          filter: {
            _id: folderOid,
            teamId: teamOid,
            type: DatasetTypeEnum.folder
          },
          update: { $set: { ancestorIds: ancestorOids } }
        }
      });
    }
    if (operations.length === 0) {
      return;
    }

    for (const chunk of this.chunkBatch(operations, DEFAULT_MONGO_INSERT_CHUNK_SIZE)) {
      await this.model.bulkWrite(chunk, txOpts);
    }
  }

  async setInheritPermission({
    id,
    teamId,
    inheritPermission,
    tx
  }: {
    id: string;
    teamId?: string;
    inheritPermission: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(id);
    if (datasetOid === null) {
      return false;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: datasetOid,
        ...(teamOid !== undefined ? { teamId: teamOid } : {})
      },
      { $set: { inheritPermission } },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async setCollectionPermissionEnabled({
    datasetId,
    enabled,
    tx
  }: { datasetId: string; enabled: boolean } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    if (datasetOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: datasetOid, collectionPermissionTask: { $exists: false } },
      { $set: { collectionPermissionEnabled: enabled } },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async updateSyncScope({
    teamId,
    datasetId,
    syncAll,
    tx
  }: {
    teamId: string;
    datasetId: string;
    syncAll?: boolean;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    const teamOid = this.tryOid(teamId);
    if (datasetOid === null || teamOid === null) {
      return;
    }

    await this.model.updateOne(
      { _id: datasetOid, teamId: teamOid },
      {
        ...(syncAll !== undefined ? { $set: { syncAll } } : {}),
        $inc: { syncScopeVersion: 1 }
      },
      txOpts
    );
  }

  async setAutoSync({
    datasetId,
    autoSync,
    tx
  }: { datasetId: string; autoSync: boolean } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(datasetId);
    if (datasetOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: datasetOid },
      {
        $set: {
          autoSync,
          nextSyncAt: autoSync ? new Date(Date.now() + datasetSyncIntervalMs) : null
        }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) > 0;
  }

  async listTransferItemsByOwner({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; tmbId: string } & DbReadOptions): Promise<DatasetTransferItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return [];
    }

    const docs = await this.model
      .find({ teamId: teamOid, tmbId: tmbOid }, TRANSFER_ITEM_PROJECTION, readOpts)
      .lean();
    // 成员离职资产交接必须逐行 Fail-Fast，避免静默漏转归属知识库。
    return docs.map((doc) => this.parseRow(doc, DatasetTransferItemReadSchema));
  }

  async transferOwnerById({
    id,
    teamId,
    fromTmbId,
    newOwnerTmbId,
    inheritPermission,
    tx
  }: {
    id: string;
    teamId?: string;
    fromTmbId?: string;
    newOwnerTmbId: string;
    inheritPermission?: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const datasetOid = this.tryOid(id);
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const fromOid = fromTmbId !== undefined ? this.tryOid(fromTmbId) : undefined;
    if (datasetOid === null || teamOid === null || fromOid === null) {
      return false;
    }
    const nextOwnerOid = this.oid(EntityIdStringSchema.parse(newOwnerTmbId));

    const res = await this.model.updateOne(
      {
        _id: datasetOid,
        ...(teamOid !== undefined ? { teamId: teamOid } : {}),
        ...(fromOid !== undefined ? { tmbId: fromOid } : {})
      },
      {
        $set: {
          tmbId: nextOwnerOid,
          ...(inheritPermission !== undefined ? { inheritPermission } : {})
        }
      },
      txOpts
    );
    return (res.matchedCount ?? 0) === 1;
  }

  async transferOwnerByIds({
    teamId,
    datasetIds,
    fromTmbId,
    toTmbId,
    tx
  }: {
    teamId: string;
    datasetIds: readonly string[];
    fromTmbId: string;
    toTmbId: string;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const fromOid = this.tryOid(fromTmbId);
    if (teamOid === null || fromOid === null) {
      return 0;
    }
    const toOid = this.oid(EntityIdStringSchema.parse(toTmbId));
    const oids = this.validUniqueOids(datasetIds);
    if (oids.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(oids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const res = await this.model.updateMany(
        {
          teamId: teamOid,
          _id: buildEqOrInFilter(chunk),
          tmbId: fromOid
        },
        { $set: { tmbId: toOid } },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }

  async markDeleted({
    teamId,
    datasetIds,
    deleteTime,
    tx
  }: {
    teamId: string;
    datasetIds?: readonly string[];
    deleteTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }
    const deletedAt = deleteTime !== undefined ? PersistedDateSchema.parse(deleteTime) : new Date();

    if (datasetIds === undefined) {
      const res = await this.model.updateMany(
        { teamId: teamOid },
        { $set: { deleteTime: deletedAt } },
        txOpts
      );
      return res.modifiedCount ?? 0;
    }

    const oids = this.validUniqueOids(datasetIds);
    if (oids.length === 0) {
      return 0;
    }
    let modified = 0;
    for (const chunk of this.chunkBatch(oids, MAX_MONGO_INSERT_CHUNK_SIZE)) {
      const res = await this.model.updateMany(
        {
          teamId: teamOid,
          _id: buildEqOrInFilter(chunk)
        },
        { $set: { deleteTime: deletedAt } },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }

  async listDeletedIdsByIds({
    teamId,
    datasetIds,
    tx,
    useReadReplica
  }: { teamId: string; datasetIds: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }
    const oids = this.validUniqueOids(datasetIds);
    if (oids.length === 0) {
      return [];
    }

    const rows = await this.findManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      projection: ID_PROJECTION,
      readSchema: DatasetIdReadSchema,
      readOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: teamOid,
        deleteTime: { $ne: null }
      })
    });
    return rows.map((row) => row._id);
  }

  async deleteByIds({
    teamId,
    datasetIds,
    tx
  }: { teamId: string; datasetIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }
    const oids = this.validUniqueOids(datasetIds);
    if (oids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: oids,
      chunkSize: MAX_MONGO_INSERT_CHUNK_SIZE,
      txOpts,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        _id: idFilter
      })
    });
  }
}
