import type { FilterQuery, Types } from 'mongoose';
import {
  createEntityId,
  EntityIdSchema,
  isValidEntityId,
  normalizeEntityId,
  toUniqueNormalizedIds
} from '@fastgpt/global/common/string/entityId';
import {
  AppResourcesSchema,
  type AppResource,
  type AppResourceType
} from '@fastgpt/global/core/app/type';
import { MongoRepositoryBase } from '../../../mongo/base';
import type { MongoReadOpts } from '../../../mongo/session';
import { buildEqOrInFilter } from '../../../mongo/query';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession } from '../../../types';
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
import { appVersionMongoCollection, type AppVersionMongoDoc } from './schema';

const APP_VERSION_PROJECTION = {
  _id: 1,
  tmbId: 1,
  appId: 1,
  time: 1,
  nodes: 1,
  edges: 1,
  referenceSnapshots: 1,
  chatConfig: 1,
  isPublish: 1,
  isAutoSave: 1,
  versionName: 1,
  resources: 1,
  resourceRefs: 1
} as const;

const APP_VERSION_LIST_PROJECTION = {
  _id: 1,
  appId: 1,
  tmbId: 1,
  versionName: 1,
  time: 1,
  isPublish: 1
} as const;

const APP_VERSION_NAME_PROJECTION = {
  _id: 1,
  versionName: 1
} as const;

const APP_VERSION_RESOURCES_PROJECTION = {
  _id: 1,
  resources: 1
} as const;

const APP_VERSION_NODES_PROJECTION = {
  _id: 1,
  appId: 1,
  nodes: 1
} as const;

const APP_VERSION_WORKFLOW_PROJECTION = {
  _id: 1,
  appId: 1,
  nodes: 1,
  edges: 1,
  chatConfig: 1,
  referenceSnapshots: 1,
  resources: 1
} as const;

const MODEL_RESOURCE_COLLATION = { locale: 'en', strength: 2 } as const;

type ModelResourceFilter = {
  filter: FilterQuery<AppVersionMongoDoc>;
  caseInsensitive: boolean;
};

const buildModelResourceFilter = (modelIds?: readonly string[]): ModelResourceFilter | null => {
  if (modelIds === undefined) {
    return {
      filter: { resources: { $elemMatch: { type: 'model' } } },
      caseInsensitive: false
    };
  }
  const uniqueIds = dedupeNonEmptyStrings(modelIds);
  if (uniqueIds.length === 0) {
    return null;
  }
  return {
    filter: {
      resources: {
        $elemMatch: {
          type: 'model',
          id: buildEqOrInFilter(uniqueIds)
        }
      }
    },
    // 候选查询覆盖历史大写实体 ID，调用方仍按规范化 ID 精确匹配。
    caseInsensitive: true
  };
};

/** AppVersion 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoAppVersionRepository
  extends MongoRepositoryBase<AppVersionMongoDoc, typeof AppVersionReadSchema>
  implements AppVersionRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: appVersionMongoCollection,
      readSchema: AppVersionReadSchema,
      runtime
    });
  }

  protected override readOpts({
    tx,
    useReadReplica,
    forcePrimary = useReadReplica === false
  }: {
    tx?: DbSession;
    useReadReplica?: boolean;
    forcePrimary?: boolean;
  } = {}): MongoReadOpts {
    return super.readOpts({
      tx,
      useReadReplica,
      forcePrimary
    });
  }

  async create({
    data,
    tx
  }: {
    data: CreateAppVersionWriteInput;
    tx?: DbSession;
  }): Promise<AppVersionDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateAppVersionWriteSchema.parse(data);

    const doc: Record<string, unknown> = {
      _id: this.oid(parsed.id ?? createEntityId()),
      tmbId: parsed.tmbId,
      appId: this.oid(parsed.appId),
      ...(parsed.time !== undefined ? { time: parsed.time } : {}),
      ...(parsed.nodes !== undefined ? { nodes: parsed.nodes } : {}),
      ...(parsed.edges !== undefined ? { edges: parsed.edges } : {}),
      ...(parsed.chatConfig !== undefined ? { chatConfig: parsed.chatConfig } : {}),
      ...(parsed.referenceSnapshots !== undefined
        ? { referenceSnapshots: parsed.referenceSnapshots }
        : {}),
      ...(parsed.isPublish !== undefined ? { isPublish: parsed.isPublish } : {}),
      ...(parsed.isAutoSave !== undefined ? { isAutoSave: parsed.isAutoSave } : {}),
      ...(parsed.versionName !== undefined ? { versionName: parsed.versionName } : {}),
      ...(parsed.resources !== undefined ? { resources: parsed.resources } : {})
    };

    return this.createOne({ doc, txOpts });
  }

  async createDerivedPublishedVersion({
    data,
    tx
  }: {
    data: CreateDerivedPublishedAppVersionWriteInput;
    tx?: DbSession;
  }): Promise<string | null> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateDerivedPublishedAppVersionWriteSchema.parse(data);
    const sourceOid = this.oid(parsed.sourceVersionId);
    const appOid = this.oid(parsed.appId);

    const sourceDoc = await this.model
      .findOne(
        { _id: sourceOid, appId: appOid },
        { _id: 1, edges: 1, referenceSnapshots: 1 },
        txOpts
      )
      .lean();
    if (sourceDoc === null) {
      return null;
    }

    const doc: Record<string, unknown> = {
      _id: this.oid(createEntityId()),
      tmbId: parsed.tmbId,
      appId: appOid,
      isPublish: true,
      time: parsed.time ?? new Date(),
      nodes: parsed.nodes,
      edges: Array.isArray(sourceDoc.edges) ? sourceDoc.edges : [],
      ...(parsed.chatConfig !== undefined ? { chatConfig: parsed.chatConfig } : {}),
      ...(sourceDoc.referenceSnapshots !== undefined
        ? { referenceSnapshots: sourceDoc.referenceSnapshots }
        : {}),
      ...(parsed.versionName !== undefined ? { versionName: parsed.versionName } : {}),
      resources: parsed.resources
    };

    const [created] = await this.withUniqueConflict(() => this.model.create([doc], txOpts));
    return this.parseRow(created._id, EntityIdSchema);
  }

  async upsertAutoSave({
    data,
    tx
  }: {
    data: UpsertAutoSaveAppVersionWriteInput;
    tx?: DbSession;
  }): Promise<AppVersionWorkflowDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertAutoSaveAppVersionWriteSchema.parse(data);
    const appOid = this.oid(parsed.appId);

    const setFields: Record<string, unknown> = {
      tmbId: parsed.tmbId,
      appId: appOid,
      isAutoSave: true,
      nodes: parsed.nodes,
      edges: parsed.edges,
      time: parsed.time ?? new Date(),
      resources: parsed.resources,
      ...(parsed.chatConfig !== undefined ? { chatConfig: parsed.chatConfig } : {}),
      ...(parsed.referenceSnapshots !== undefined
        ? { referenceSnapshots: parsed.referenceSnapshots }
        : {}),
      ...(parsed.versionName !== undefined ? { versionName: parsed.versionName } : {})
    };

    const doc = await this.model
      .findOneAndUpdate(
        { appId: appOid, isAutoSave: true },
        { $set: setFields },
        {
          ...txOpts,
          upsert: true,
          returnDocument: 'after',
          projection: APP_VERSION_WORKFLOW_PROJECTION
        }
      )
      .lean();

    return this.parseRow(doc, AppVersionWorkflowReadSchema);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const appOid = this.tryOid(appId);
    if (idOid === null || appOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, appId: appOid }, APP_VERSION_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc);
  }

  async findLatestByAppId({
    appId,
    tx,
    useReadReplica
  }: { appId: string } & DbReadOptions): Promise<AppVersionDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ appId: appOid }, APP_VERSION_PROJECTION, {
        ...readOpts,
        sort: { time: -1, _id: -1 }
      })
      .lean();
    return this.parseNullable(doc);
  }

  async findLatestPublishedByAppId({
    appId,
    tx,
    useReadReplica
  }: { appId: string } & DbReadOptions): Promise<AppVersionDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ appId: appOid, isPublish: true }, APP_VERSION_PROJECTION, {
        ...readOpts,
        sort: { time: -1, _id: -1 }
      })
      .lean();
    return this.parseNullable(doc);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const appOid = this.tryOid(appId);
    if (idOid === null || appOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, appId: appOid }, { _id: 1 }, readOpts)
      .lean();
    if (doc === null) {
      return null;
    }
    return this.parseRow(doc._id, EntityIdSchema);
  }

  async findLatestPublishedIdByAppId({
    appId,
    tx,
    useReadReplica
  }: { appId: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        { appId: appOid, isPublish: true },
        { _id: 1 },
        {
          ...readOpts,
          sort: { time: -1, _id: -1 }
        }
      )
      .lean();
    if (doc === null) {
      return null;
    }
    return this.parseRow(doc._id, EntityIdSchema);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOid = this.tryOid(appId);
    const afterOid = this.tryOid(afterId);
    if (appOid === null || afterOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne({ appId: appOid, isPublish: true, _id: { $gt: afterOid } }, { _id: 1 }, readOpts)
      .lean();
    return doc !== null;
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return { total: 0, list: [] };
    }

    const filter: FilterQuery<AppVersionMongoDoc> = {
      appId: appOid,
      // 与 AppVersionListItemReadSchema 对齐，在 count / skip / limit 之前排除不可展示的行。
      // 详情与恢复仍可读取无作者的历史版本。
      $expr: {
        $and: [
          {
            $ne: [
              { $convert: { input: '$_id', to: 'objectId', onError: null, onNull: null } },
              null
            ]
          },
          {
            $ne: [
              { $convert: { input: '$tmbId', to: 'objectId', onError: null, onNull: null } },
              null
            ]
          },
          { $in: [{ $type: '$time' }, ['date', 'missing', 'null']] },
          { $in: [{ $type: '$versionName' }, ['string', 'missing', 'null']] },
          { $in: [{ $type: '$isPublish' }, ['bool', 'missing', 'null']] }
        ]
      },
      ...(isPublish !== undefined ? { isPublish } : {})
    };

    return this.findOffsetPage({
      filter,
      projection: APP_VERSION_LIST_PROJECTION,
      // 保持与存量索引 `{ appId: 1, time: -1 }` 1:1 对齐，避免引入内存 SORT。
      sort: { time: -1 },
      offset,
      limit,
      defaultLimit: DEFAULT_APP_VERSION_PAGE_LIMIT,
      maxLimit: MAX_APP_VERSION_PAGE_LIMIT,
      readSchema: AppVersionListItemReadSchema,
      readOpts
    });
  }

  async findNamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<AppVersionNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: APP_VERSION_NAME_PROJECTION,
      readSchema: AppVersionNameReadSchema,
      readOpts
    });
  }

  findListNamesByIds({
    ids,
    tx,
    useReadReplica
  }: Parameters<AppVersionRepository['findListNamesByIds']>[0]): Promise<AppVersionListNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    return this.findManyByInChunks({
      values: this.validUniqueOids(ids),
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: { _id: 1, appId: 1, versionName: 1, time: 1 },
      readSchema: AppVersionListNameReadSchema,
      readOpts
    });
  }

  async listNonAutoSaveNamesByAppId({
    appId,
    tx,
    useReadReplica
  }: { appId: string } & DbReadOptions): Promise<AppVersionNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          appId: appOid,
          isAutoSave: { $in: [false, null] }
        },
        APP_VERSION_NAME_PROJECTION,
        {
          ...readOpts,
          sort: { time: -1, _id: -1 }
        }
      )
      .lean();
    return this.parseList(docs, AppVersionNameReadSchema);
  }

  async findNodesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<AppVersionNodesDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: APP_VERSION_NODES_PROJECTION,
      readSchema: AppVersionNodesReadSchema,
      readOpts
    });
  }

  async findWorkflowsByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<AppVersionWorkflowDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: APP_VERSION_WORKFLOW_PROJECTION,
      readSchema: AppVersionWorkflowReadSchema,
      readOpts
    });
  }

  async findLatestPublishedWorkflowsByAppIds({
    appIds,
    tx,
    useReadReplica
  }: { appIds: readonly string[] } & DbReadOptions): Promise<AppVersionWorkflowDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOids = this.validUniqueOids(appIds);
    if (appOids.length === 0) {
      return [];
    }

    const results: AppVersionWorkflowDTO[] = [];
    for (const chunk of this.chunkBatch(appOids)) {
      const rows = await this.model.aggregate<unknown>(
        [
          {
            $match: {
              appId: buildEqOrInFilter(chunk),
              isPublish: true
            }
          },
          { $sort: { time: -1, _id: -1 } },
          {
            $group: {
              _id: '$appId',
              doc: { $first: '$$ROOT' }
            }
          },
          { $replaceRoot: { newRoot: '$doc' } },
          { $project: APP_VERSION_WORKFLOW_PROJECTION }
        ],
        readOpts
      );
      for (const parsed of this.parseList(rows, AppVersionWorkflowReadSchema)) {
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const appOid = this.tryOid(appId);
    if (idOid === null || appOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, appId: appOid }, APP_VERSION_WORKFLOW_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, AppVersionWorkflowReadSchema);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const appOid = this.tryOid(appId);
    if (idOid === null || appOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, appId: appOid }, APP_VERSION_RESOURCES_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, AppVersionResourcesReadSchema);
  }

  /** 构造模型资源快照单分片查询，统一复用过滤、投影与大小写不敏感 collation。 */
  private buildModelResourceChunkQuery({
    chunk,
    modelFilter,
    readOpts
  }: {
    chunk: readonly Types.ObjectId[];
    modelFilter: ModelResourceFilter;
    readOpts: ReturnType<MongoAppVersionRepository['readOpts']>;
  }) {
    const query = this.model.find(
      { _id: buildEqOrInFilter(chunk), ...modelFilter.filter },
      APP_VERSION_RESOURCES_PROJECTION,
      readOpts
    );
    if (modelFilter.caseInsensitive) {
      query.collation(MODEL_RESOURCE_COLLATION);
    }
    return query;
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    const modelFilter = buildModelResourceFilter(modelIds);
    if (idOids.length === 0 || modelFilter === null) {
      return [];
    }

    const parsedRows: AppVersionResourcesDTO[] = [];
    for (const chunk of this.chunkBatch(idOids)) {
      const docs = await this.buildModelResourceChunkQuery({
        chunk,
        modelFilter,
        readOpts
      }).lean();
      for (const row of this.parseList(docs, AppVersionResourcesReadSchema)) {
        parsedRows.push(row);
      }
    }

    return parsedRows;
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    const modelFilter = buildModelResourceFilter(modelIds);

    // 事务内不跨 yield 挂起服务端游标（避免 Mongo ClientSession / OB 单连接事务内交错操作报错），改为按分片顺序 await 后逐条产出。
    if (tx !== undefined) {
      return (async function* (self: MongoAppVersionRepository) {
        if (idOids.length === 0 || modelFilter === null) {
          return;
        }

        for (const chunk of self.chunkBatch(idOids)) {
          const docs = await self
            .buildModelResourceChunkQuery({
              chunk,
              modelFilter,
              readOpts
            })
            .lean();
          for (const row of self.parseList(docs, AppVersionResourcesReadSchema)) {
            yield row;
          }
        }
      })(this);
    }

    // 非事务分支显式构造无 tx 的只读选项，既避免游标绑定事务，也让静态规则可确认该路径不含事务会话。
    const nonTxReadOpts = this.readOpts({ useReadReplica });
    return (async function* (self: MongoAppVersionRepository) {
      if (idOids.length === 0 || modelFilter === null) {
        return;
      }

      for (const chunk of self.chunkBatch(idOids)) {
        const cursor = self
          .buildModelResourceChunkQuery({
            chunk,
            modelFilter,
            readOpts: nonTxReadOpts
          })
          .lean()
          .cursor();
        try {
          for await (const rawDoc of cursor) {
            const [parsed] = self.parseList([rawDoc], AppVersionResourcesReadSchema);
            if (parsed !== undefined) {
              yield parsed;
            }
          }
        } finally {
          await cursor.close();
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0 || matchers.length === 0) {
      return [];
    }

    const matcherFilters: FilterQuery<AppVersionMongoDoc>[] = [];
    const targetIdsByType = new Map<AppResourceType, Set<string>>();
    let hasEntityId = false;

    for (const rawMatcher of matchers) {
      const matcher = AppVersionResourceMatcherSchema.parse(rawMatcher);
      const uniqueIds = toUniqueNormalizedIds(matcher.ids);
      if (uniqueIds.length === 0) {
        continue;
      }
      if (uniqueIds.some((id) => isValidEntityId(id))) {
        hasEntityId = true;
      }
      const typeTargets = targetIdsByType.get(matcher.type) ?? new Set<string>();
      uniqueIds.forEach((id) => typeTargets.add(id));
      targetIdsByType.set(matcher.type, typeTargets);
      matcherFilters.push({
        resources: {
          $elemMatch: {
            type: matcher.type,
            id: buildEqOrInFilter(uniqueIds)
          }
        }
      });
    }

    if (matcherFilters.length === 0) {
      return [];
    }

    const parsedRows: AppVersionResourcesDTO[] = [];
    for (const chunk of this.chunkBatch(idOids)) {
      const filter: FilterQuery<AppVersionMongoDoc> =
        matcherFilters.length === 1
          ? { _id: buildEqOrInFilter(chunk), ...matcherFilters[0] }
          : { _id: buildEqOrInFilter(chunk), $or: matcherFilters };
      const query = this.model.find(filter, APP_VERSION_RESOURCES_PROJECTION, readOpts);
      if (hasEntityId) {
        // 含 24-hex 实体 ID 时按不区分大小写候选检索，兼容存量未归一的大写/混写快照；非实体键在回读后精确过滤。
        query.collation(MODEL_RESOURCE_COLLATION);
      }
      const docs = await query.lean();
      for (const row of this.parseList(docs, AppVersionResourcesReadSchema)) {
        if (
          !hasEntityId ||
          (row.resources ?? []).some((resource) =>
            targetIdsByType.get(resource.type)?.has(normalizeEntityId(resource.id))
          )
        ) {
          parsedRows.push(row);
        }
      }
    }

    return parsedRows;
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
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validVersionName = AppVersionNameWriteSchema.parse(versionName);
    const idOid = this.tryOid(id);
    const appOid = this.tryOid(appId);
    if (idOid === null || appOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid, appId: appOid },
      { $set: { versionName: validVersionName } },
      txOpts
    );
    return res.matchedCount > 0;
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
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validResources = AppResourcesSchema.parse(resources);
    const idOid = this.tryOid(id);
    const appOid = this.tryOid(appId);
    if (idOid === null || appOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid, appId: appOid },
      { $set: { resources: validResources } },
      txOpts
    );
    return res.matchedCount > 0;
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
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateAppVersionNodesAndResourcesWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    const appOid = this.tryOid(appId);
    if (idOid === null || appOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid, appId: appOid },
      { $set: { nodes: parsed.nodes, resources: parsed.resources } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async deleteByAppId({ appId, tx }: { appId: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return 0;
    }

    return this.deleteManyCount({ appId: appOid }, txOpts);
  }
}
