import { defaultSubtreeMaxDepth } from '@fastgpt/global/common/parentFolder/subtree';
import { buildEqOrInFilter, markedDeletionRoots } from '../../../mongo/query';
import type { FilterQuery, Types } from 'mongoose';
import z from 'zod';
import {
  createEntityId,
  EntityIdSchema,
  EntityIdStringSchema,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { AppListSortEnum } from '@fastgpt/global/core/app/constants';
import { MongoRepositoryBase } from '../../../mongo/base';
import { PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  assertValidAgentSkillDeleteBatchSize,
  assertValidAgentSkillSubtreeMaxDepth,
  collectOrderedSubtreeNodes,
  DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE,
  DEFAULT_AGENT_SKILL_DELETE_BATCH_SIZE,
  normalizeAgentSkillPageLimit,
  normalizeAgentSkillPageOffset
} from '../../_shared/agentSkill';
import { APP_LIST_SORT_MONGO_MAP } from '../../_shared/appListSort';
import {
  AgentSkillAvatarSnapshotReadSchema,
  AgentSkillFolderListItemReadSchema,
  AgentSkillFolderPathNodeReadSchema,
  AgentSkillListItemReadSchema,
  AgentSkillNameStatusReadSchema,
  AgentSkillNodeReadSchema,
  AgentSkillReadSchema,
  AgentSkillScopeReadSchema,
  AgentSkillSummaryReadSchema,
  AgentSkillTransferItemReadSchema,
  AgentSkillTreeLinkReadSchema,
  BindAgentSkillCurrentVersionWriteSchema,
  CreateAgentSkillWriteSchema,
  UpdateAgentSkillMetadataWriteSchema,
  type AgentSkillAvatarSnapshotDTO,
  type AgentSkillDTO,
  type AgentSkillField,
  type AgentSkillFolderListItemDTO,
  type AgentSkillFolderPathNodeDTO,
  type AgentSkillListItemDTO,
  type AgentSkillNameStatusDTO,
  type AgentSkillNodeDTO,
  type AgentSkillRepository,
  type AgentSkillScopeDTO,
  type AgentSkillSummaryDTO,
  type AgentSkillTransferItemDTO,
  type AgentSkillTreeLinkDTO,
  type BindAgentSkillCurrentVersionWriteInput,
  type CreateAgentSkillWriteInput,
  type ListActiveAgentSkillsQuery,
  type UpdateAgentSkillMetadataWriteInput
} from '../repo.type';
import { agentSkillMongoCollection, type AgentSkillMongoDoc } from './schema';

const AgentSkillIdReadSchema = z.object({
  _id: EntityIdSchema
});

const AGENT_SKILL_FULL_PROJECTION = {
  _id: 1,
  parentId: 1,
  type: 1,
  inheritPermission: 1,
  source: 1,
  name: 1,
  description: 1,
  avatar: 1,
  teamId: 1,
  tmbId: 1,
  category: 1,
  createTime: 1,
  updateTime: 1,
  deleteTime: 1,
  currentVersionId: 1,
  currentRuntimeSkills: 1,
  creationStatus: 1,
  creationError: 1
} as const;

const AGENT_SKILL_LIST_PROJECTION = {
  _id: 1,
  parentId: 1,
  type: 1,
  inheritPermission: 1,
  source: 1,
  name: 1,
  description: 1,
  avatar: 1,
  teamId: 1,
  tmbId: 1,
  category: 1,
  createTime: 1,
  updateTime: 1,
  deleteTime: 1,
  currentVersionId: 1,
  creationStatus: 1,
  creationError: 1
} as const;

const AGENT_SKILL_NODE_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1,
  parentId: 1,
  type: 1,
  source: 1,
  name: 1,
  avatar: 1,
  inheritPermission: 1,
  deleteTime: 1
} as const;

const AGENT_SKILL_TREE_LINK_PROJECTION = {
  _id: 1,
  parentId: 1,
  type: 1,
  inheritPermission: 1
} as const;

const AGENT_SKILL_FOLDER_LIST_PROJECTION = {
  _id: 1,
  parentId: 1,
  name: 1,
  avatar: 1
} as const;

const AGENT_SKILL_FOLDER_PATH_NODE_PROJECTION = {
  _id: 1,
  parentId: 1,
  name: 1
} as const;

const AGENT_SKILL_SUMMARY_PROJECTION = {
  _id: 1,
  name: 1,
  avatar: 1,
  type: 1,
  deleteTime: 1
} as const;

const AGENT_SKILL_TRANSFER_ITEM_PROJECTION = {
  _id: 1,
  name: 1,
  type: 1,
  deleteTime: 1
} as const;

const AGENT_SKILL_NAME_STATUS_PROJECTION = {
  _id: 1,
  name: 1,
  deleteTime: 1
} as const;

const AGENT_SKILL_TEAM_SCOPE_PROJECTION = {
  _id: 1,
  teamId: 1
} as const;

const AGENT_SKILL_PARENT_SNAPSHOT_PROJECTION = {
  _id: 1,
  parentId: 1
} as const;

const AgentSkillTeamDeletionRootReadSchema = AgentSkillReadSchema.pick({
  _id: true,
  teamId: true,
  parentId: true
});

const AGENT_SKILL_PENDING_CREATION_PROJECTION = {
  _id: 1,
  teamId: 1,
  tmbId: 1
} as const;

const AGENT_SKILL_AVATAR_PROJECTION = {
  _id: 1,
  avatar: 1
} as const;

const AGENT_SKILL_ID_PROJECTION = {
  _id: 1
} as const;

/** AgentSkill 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoAgentSkillRepository
  extends MongoRepositoryBase<AgentSkillMongoDoc, typeof AgentSkillReadSchema>
  implements AgentSkillRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: agentSkillMongoCollection,
      readSchema: AgentSkillReadSchema,
      runtime
    });
  }

  async *iterateDeletionRoots(params?: { teamId?: string }) {
    const hasTeamScope = params?.teamId !== undefined;
    const teamOid = params?.teamId !== undefined ? this.tryOid(params.teamId) : undefined;
    if (teamOid === null) {
      return;
    }

    const scope: Record<string, unknown> = hasTeamScope
      ? { teamId: teamOid }
      : { source: AgentSkillSourceEnum.personal };
    const cursor = this.model
      .aggregate(markedDeletionRoots(this.collection.name, scope))
      .read('primary')
      .cursor({ batchSize: 100 });
    // 按团队扫描时开启严格逐行校验（覆盖 parentId），防止损坏树边被静默吞掉或遗漏整棵子树清理；
    // 全库恢复扫表沿用容错 skip，避免单条历史脏数据阻塞其他团队清理队列。
    if (hasTeamScope) {
      for await (const row of this.iterateRows(
        cursor,
        AgentSkillTeamDeletionRootReadSchema,
        'strict'
      )) {
        if (row.teamId) yield { _id: row._id, teamId: row.teamId };
      }
      return;
    }

    const schema = AgentSkillReadSchema.pick({ _id: true, teamId: true });
    for await (const row of this.iterateRows(cursor, schema)) {
      if (row.teamId) yield { _id: row._id, teamId: row.teamId };
    }
  }

  async create({
    data,
    tx
  }: {
    data: CreateAgentSkillWriteInput;
  } & DbWriteOptions): Promise<AgentSkillDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateAgentSkillWriteSchema.parse(data);
    const now = new Date();

    const doc: Omit<AgentSkillMongoDoc, '_id'> & { _id: Types.ObjectId } = {
      _id: this.oid(parsed.id ?? createEntityId()),
      parentId: parsed.parentId ? this.oid(parsed.parentId) : null,
      type: parsed.type ?? AgentSkillTypeEnum.skill,
      inheritPermission: parsed.inheritPermission ?? true,
      source: parsed.source,
      name: parsed.name,
      description: parsed.description ?? '',
      ...(parsed.avatar !== undefined ? { avatar: parsed.avatar } : {}),
      ...(parsed.teamId !== undefined ? { teamId: this.oid(parsed.teamId) } : {}),
      ...(parsed.tmbId !== undefined ? { tmbId: this.oid(parsed.tmbId) } : {}),
      category: parsed.category ?? [],
      createTime: parsed.createTime ?? now,
      updateTime: parsed.updateTime ?? now,
      deleteTime: null,
      ...(parsed.currentVersionId !== undefined
        ? { currentVersionId: this.oid(parsed.currentVersionId) }
        : {}),
      currentRuntimeSkills: parsed.currentRuntimeSkills ?? [],
      creationStatus: parsed.creationStatus ?? AgentSkillCreationStatusEnum.ready,
      ...(parsed.creationError !== undefined ? { creationError: parsed.creationError } : {})
    };

    return this.createOne({ doc, txOpts });
  }

  /** 统一构造 `teamId` 与 `allowSystem` 作用域过滤条件；显式传入非法 `teamId` 时始终返回 `null` 触发空短路。 */
  private resolveTeamOrSystemScopeFilter({
    teamId,
    allowSystem = false
  }: {
    teamId?: string;
    allowSystem?: boolean;
  }): FilterQuery<AgentSkillMongoDoc> | null {
    if (teamId === undefined) {
      return {};
    }
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return null;
    }
    return allowSystem
      ? { $or: [{ teamId: teamOid }, { source: AgentSkillSourceEnum.system }] }
      : { teamId: teamOid };
  }

  async findActiveById({
    id,
    teamId,
    allowSystem = false,
    includeRuntimeSkills = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId?: string;
    allowSystem?: boolean;
    includeRuntimeSkills?: boolean;
  } & DbReadOptions): Promise<AgentSkillListItemDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const scopeFilter = this.resolveTeamOrSystemScopeFilter({ teamId, allowSystem });
    if (scopeFilter === null) {
      return null;
    }

    const filter: FilterQuery<AgentSkillMongoDoc> = {
      ...scopeFilter,
      _id: idOid,
      deleteTime: null
    };

    const projection = includeRuntimeSkills
      ? AGENT_SKILL_FULL_PROJECTION
      : AGENT_SKILL_LIST_PROJECTION;
    const doc = await this.model.findOne(filter, projection, readOpts).lean();
    return includeRuntimeSkills
      ? this.parseNullable(doc, AgentSkillReadSchema)
      : this.parseNullable(doc, AgentSkillListItemReadSchema);
  }

  async findActiveTeamScopeById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
  } & DbReadOptions): Promise<AgentSkillScopeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, deleteTime: null }, AGENT_SKILL_TEAM_SCOPE_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, AgentSkillScopeReadSchema);
  }

  async findNodeById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
  } & DbReadOptions): Promise<AgentSkillNodeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, deleteTime: null }, AGENT_SKILL_NODE_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, AgentSkillNodeReadSchema);
  }

  async findFolderPathNodeById({
    id,
    teamId,
    type,
    source,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId: string;
    type?: AgentSkillTypeEnum;
    source?: AgentSkillSourceEnum;
  } & DbReadOptions): Promise<AgentSkillFolderPathNodeDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return null;
    }

    const filter: FilterQuery<AgentSkillMongoDoc> = {
      _id: idOid,
      teamId: teamOid,
      deleteTime: null
    };
    if (type !== undefined) {
      filter.type = type;
    }
    if (source !== undefined) {
      filter.source = source;
    }

    const doc = await this.model
      .findOne(filter, AGENT_SKILL_FOLDER_PATH_NODE_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, AgentSkillFolderPathNodeReadSchema);
  }

  async findTreeLinkById({
    id,
    teamId,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    id: string;
    teamId?: string;
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<AgentSkillTreeLinkDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const filter: FilterQuery<AgentSkillMongoDoc> = {
      _id: idOid,
      ...(includeDeleted ? {} : { deleteTime: null })
    };

    if (teamId !== undefined) {
      const teamOid = this.tryOid(teamId);
      if (teamOid === null) {
        return null;
      }
      filter.teamId = teamOid;
    }

    const doc = await this.model.findOne(filter, AGENT_SKILL_TREE_LINK_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, AgentSkillTreeLinkReadSchema);
  }

  async findSummariesByIds({
    ids,
    teamId,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    teamId?: string;
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<AgentSkillSummaryDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return [];
    }

    const teamScopeFilter = this.resolveTeamOrSystemScopeFilter({ teamId });
    if (teamScopeFilter === null) {
      return [];
    }

    const scopeFilter: FilterQuery<AgentSkillMongoDoc> = {
      ...teamScopeFilter,
      ...(includeDeleted ? {} : { deleteTime: null })
    };

    // 审计回表按「查无即标已删」解释缺失项：必须走 Fail-Fast 严防静默丢行，非关键展示字段已在 Schema 内做容错归一化。
    return this.findManyStrictByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({ ...scopeFilter, _id: idFilter }),
      projection: AGENT_SKILL_SUMMARY_PROJECTION,
      readSchema: AgentSkillSummaryReadSchema,
      readOpts
    });
  }

  async findNameStatusesByIds({
    ids,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<AgentSkillNameStatusDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return [];
    }

    const scopeFilter: FilterQuery<AgentSkillMongoDoc> = includeDeleted ? {} : { deleteTime: null };

    // 运维名称与存活状态回表按「缺失即 sourceDeleted: true」解释：走 Fail-Fast 保护 `_id`/`deleteTime`，`name` 在 Schema 内容错归一化。
    return this.findManyStrictByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({ ...scopeFilter, _id: idFilter }),
      projection: AGENT_SKILL_NAME_STATUS_PROJECTION,
      readSchema: AgentSkillNameStatusReadSchema,
      readOpts
    });
  }

  async findActiveIdsByIds({
    ids,
    teamId,
    allowSystem = false,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    teamId?: string;
    allowSystem?: boolean;
  } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return [];
    }

    const teamScopeFilter = this.resolveTeamOrSystemScopeFilter({ teamId, allowSystem });
    if (teamScopeFilter === null) {
      return [];
    }

    const scopeFilter: FilterQuery<AgentSkillMongoDoc> = {
      ...teamScopeFilter,
      deleteTime: null
    };

    const rows = await this.findManyStrictByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({ ...scopeFilter, _id: idFilter }),
      projection: AGENT_SKILL_ID_PROJECTION,
      readSchema: AgentSkillIdReadSchema,
      readOpts
    });

    return rows.map((row) => row._id);
  }

  /**
   * 权威分片 `$in` 查询：逐行执行 Fail-Fast `parseRow`，杜绝目录树遍历、权限级联与删除安全校验静默丢行。
   */
  private async findManyStrictByInChunks<TValue, TSchema extends z.ZodTypeAny>({
    values,
    buildFilter,
    projection,
    readSchema,
    readOpts
  }: {
    values: readonly TValue[];
    buildFilter: (valueFilter: TValue | { $in: TValue[] }) => FilterQuery<AgentSkillMongoDoc>;
    projection: Record<string, 1>;
    readSchema: TSchema;
    readOpts: ReturnType<MongoAgentSkillRepository['readOpts']>;
  }): Promise<z.output<TSchema>[]> {
    const parsedRows: z.output<TSchema>[] = [];
    for (const chunk of this.chunkBatch(values)) {
      const docs = await this.model
        .find(buildFilter(buildEqOrInFilter(chunk)), projection, readOpts)
        .lean();
      for (const doc of docs) {
        parsedRows.push(this.parseRow(doc, readSchema));
      }
    }
    return parsedRows;
  }

  async findDeletedIdsByIds({
    ids,
    teamId,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    teamId?: string;
  } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return [];
    }

    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return [];
    }

    const rows = await this.findManyStrictByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        ...(teamOid !== undefined ? { teamId: teamOid } : {}),
        deleteTime: { $ne: null }
      }),
      projection: AGENT_SKILL_ID_PROJECTION,
      readSchema: AgentSkillIdReadSchema,
      readOpts
    });

    return rows.map((row) => row._id);
  }

  async findChildrenLinksByParentIds({
    teamId,
    parentIds,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    parentIds: readonly string[];
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<AgentSkillTreeLinkDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const parentOids = this.validUniqueOids(parentIds);
    if (teamOid === null || parentOids.length === 0) {
      return [];
    }

    const parsedRows: AgentSkillTreeLinkDTO[] = [];
    for (const chunk of this.chunkBatch(parentOids)) {
      let lastScannedId: unknown;
      for (;;) {
        const docs = await this.model
          .find(
            {
              teamId: teamOid,
              parentId: buildEqOrInFilter(chunk),
              ...(includeDeleted ? {} : { deleteTime: null }),
              ...(lastScannedId !== undefined ? { _id: { $gt: lastScannedId } } : {})
            },
            AGENT_SKILL_TREE_LINK_PROJECTION,
            readOpts
          )
          .sort({ _id: 1 })
          .limit(DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE)
          .lean();

        for (const doc of docs) {
          parsedRows.push(this.parseRow(doc, AgentSkillTreeLinkReadSchema));
        }

        if (docs.length < DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE) {
          break;
        }
        const tail = docs[docs.length - 1];
        if (tail === undefined || tail._id === undefined || tail._id === null) {
          break;
        }
        lastScannedId = tail._id;
      }
    }

    return parsedRows;
  }

  /** 按显式字段集构建子树 Mongo 投影与对应窄 Zod Schema（始终包含 `_id` 用于环路守卫与递归展开）。 */
  private resolveSubtreeProjection(fields?: readonly AgentSkillField[]): {
    projection: Record<string, 1>;
    readSchema: z.ZodType<Partial<AgentSkillDTO> & { _id: string }>;
  } {
    if (!fields || fields.length === 0) {
      return {
        projection: AGENT_SKILL_FULL_PROJECTION,
        readSchema: AgentSkillReadSchema
      };
    }

    const projection: Record<string, 1> = { _id: 1 };
    const pickMask: { _id: true } & { [K in AgentSkillField]?: true } = { _id: true };
    for (const field of fields) {
      if (Object.hasOwn(AgentSkillReadSchema.shape, field)) {
        projection[field] = 1;
        pickMask[field] = true;
      }
    }

    return {
      projection,
      readSchema: AgentSkillReadSchema.pick(pickMask)
    };
  }

  /**
   * 按层批查并按统一顺序返回指定节点及其全部后代（直接子节点按 `_id` 升序，防环、事务串行），
   * 并按调用方实际投影收窄解析边界；`maxDepth` 默认 `defaultSubtreeMaxDepth`（20），超限抛错不返回残缺结果。
   */
  findSubtree<TField extends AgentSkillField>(
    params: {
      teamId: string;
      skillId: string;
      fields: readonly [TField, ...TField[]];
      includeDeleted?: boolean;
      maxDepth?: number | null;
    } & DbReadOptions
  ): Promise<Array<Pick<AgentSkillDTO, '_id' | TField>>>;
  findSubtree(
    params: {
      teamId: string;
      skillId: string;
      fields?: undefined;
      includeDeleted?: boolean;
      maxDepth?: number | null;
    } & DbReadOptions
  ): Promise<AgentSkillDTO[]>;
  findSubtree(
    params: {
      teamId: string;
      skillId: string;
      fields?: readonly AgentSkillField[];
      includeDeleted?: boolean;
      maxDepth?: number | null;
    } & DbReadOptions
  ): Promise<Array<Partial<AgentSkillDTO> & { _id: string }>>;
  async findSubtree({
    teamId,
    skillId,
    fields,
    includeDeleted = false,
    maxDepth = defaultSubtreeMaxDepth,
    tx,
    useReadReplica
  }: {
    teamId: string;
    skillId: string;
    fields?: readonly AgentSkillField[];
    includeDeleted?: boolean;
    maxDepth?: number | null;
  } & DbReadOptions): Promise<Array<Partial<AgentSkillDTO> & { _id: string }>> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    assertValidAgentSkillSubtreeMaxDepth(maxDepth);
    const teamOid = this.tryOid(teamId);
    const rootOid = this.tryOid(skillId);
    if (teamOid === null || rootOid === null) {
      return [];
    }

    const { projection, readSchema } = this.resolveSubtreeProjection(fields);
    const childProjection =
      projection.parentId === 1 ? projection : { ...projection, parentId: 1 as const };
    const deleteFilter: FilterQuery<AgentSkillMongoDoc> = includeDeleted
      ? {}
      : { deleteTime: null };

    const rootDoc = await this.model
      .findOne({ _id: rootOid, teamId: teamOid, ...deleteFilter }, projection, readOpts)
      .lean();
    if (rootDoc === null) {
      return [];
    }

    const root = this.parseRow(rootDoc, readSchema);
    const visited = new Set<string>([root._id]);
    const childrenByParent = new Map<string, Array<Partial<AgentSkillDTO> & { _id: string }>>();

    // 与 OceanBase 对齐：按层分批 $in 并按子节点 _id 升序限量游标续读，防宽目录无界拉取且防环超限 Fail-Fast。
    let frontier: Types.ObjectId[] = [rootOid];
    let depth = 0;
    while (frontier.length > 0) {
      depth += 1;
      const nextFrontier: Types.ObjectId[] = [];
      for (const chunk of this.chunkBatch(frontier)) {
        let lastScannedId: unknown;
        for (;;) {
          const childDocs = await this.model
            .find(
              {
                teamId: teamOid,
                parentId: buildEqOrInFilter(chunk),
                ...deleteFilter,
                ...(lastScannedId !== undefined ? { _id: { $gt: lastScannedId } } : {})
              },
              childProjection,
              readOpts
            )
            .sort({ _id: 1 })
            .limit(DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE)
            .lean();

          for (const doc of childDocs) {
            const rawParentId = doc.parentId;
            const parentId =
              rawParentId !== undefined && rawParentId !== null ? String(rawParentId) : null;
            const rawId =
              doc._id !== undefined && doc._id !== null ? String(doc._id).toLowerCase() : undefined;
            if (parentId === null || (rawId !== undefined && visited.has(rawId))) {
              continue;
            }
            if (maxDepth !== null && depth > maxDepth) {
              throw new Error(`Agent skill subtree exceeded maximum depth (${maxDepth})`);
            }
            const parsed = this.parseRow(doc, readSchema);
            if (visited.has(parsed._id)) {
              continue;
            }
            visited.add(parsed._id);
            const siblings = childrenByParent.get(parentId);
            if (siblings !== undefined) {
              siblings.push(parsed);
            } else {
              childrenByParent.set(parentId, [parsed]);
            }
            nextFrontier.push(this.oid(parsed._id));
          }

          if (childDocs.length < DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE) {
            break;
          }
          const tail = childDocs[childDocs.length - 1];
          if (tail === undefined || tail._id === undefined || tail._id === null) {
            break;
          }
          lastScannedId = tail._id;
        }
      }
      frontier = nextFrontier;
    }

    return collectOrderedSubtreeNodes({ root, childrenByParent });
  }

  async listActivePersonalFolders({
    teamId,
    tx,
    useReadReplica
  }: {
    teamId: string;
  } & DbReadOptions): Promise<AgentSkillFolderListItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          teamId: teamOid,
          source: AgentSkillSourceEnum.personal,
          type: AgentSkillTypeEnum.folder,
          deleteTime: null
        },
        AGENT_SKILL_FOLDER_LIST_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, AgentSkillFolderListItemReadSchema);
  }

  async listTeamTransferItems({
    teamId,
    tmbId,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    tmbId?: string;
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<AgentSkillTransferItemDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const filter: FilterQuery<AgentSkillMongoDoc> = {
      teamId: teamOid,
      ...(includeDeleted ? {} : { deleteTime: null })
    };

    if (tmbId !== undefined) {
      const tmbOid = this.tryOid(tmbId);
      if (tmbOid === null) {
        return [];
      }
      filter.tmbId = tmbOid;
    }

    const docs = await this.model
      .find(filter, AGENT_SKILL_TRANSFER_ITEM_PROJECTION, readOpts)
      .lean();
    return docs.map((doc) => this.parseRow(doc, AgentSkillTransferItemReadSchema));
  }

  async listTeamIds({
    teamId,
    includeDeleted = false,
    tx,
    useReadReplica
  }: {
    teamId: string;
    includeDeleted?: boolean;
  } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return [];
    }

    const filter: FilterQuery<AgentSkillMongoDoc> = {
      teamId: teamOid,
      ...(includeDeleted ? {} : { deleteTime: null })
    };

    const docs = await this.model.find(filter, AGENT_SKILL_ID_PROJECTION, readOpts).lean();
    return docs.map((doc) => this.parseRow(doc, AgentSkillIdReadSchema)._id);
  }

  async countByTeam({
    teamId,
    tx,
    useReadReplica
  }: { teamId: string } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.model.countDocuments({ teamId: teamOid }, readOpts);
  }

  async *iteratePendingCreationSkills(
    params: DbReadOptions = {}
  ): AsyncGenerator<AgentSkillScopeDTO> {
    const readOpts = this.readOpts({ ...params, forcePrimary: true });
    // 仅扫描本版本可处理的个人 skill 待创建记录（兼容历史缺省/null type），避免捞出未来版本的未知来源或未知类型记录。
    const cursor = this.model
      .find(
        {
          source: AgentSkillSourceEnum.personal,
          type: { $in: [AgentSkillTypeEnum.skill, null] },
          creationStatus: AgentSkillCreationStatusEnum.creating,
          currentVersionId: null,
          deleteTime: null
        },
        AGENT_SKILL_PENDING_CREATION_PROJECTION,
        readOpts
      )
      .lean()
      .cursor({ batchSize: 100 });
    yield* this.iterateRows(cursor, AgentSkillScopeReadSchema);
  }

  async existsActivePersonalSkillInFolders({
    teamId,
    skillIds,
    parentIds,
    tx,
    useReadReplica
  }: {
    teamId: string;
    skillIds: readonly string[];
    parentIds: readonly string[];
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const skillOids = this.validUniqueOids(skillIds);
    const parentOids = this.validUniqueOids(parentIds);
    if (teamOid === null || skillOids.length === 0 || parentOids.length === 0) {
      return false;
    }

    for (const parentChunk of this.chunkBatch(parentOids)) {
      const parentFilter = buildEqOrInFilter(parentChunk);
      for (const skillChunk of this.chunkBatch(skillOids)) {
        const hit = await this.model
          .findOne(
            {
              teamId: teamOid,
              source: AgentSkillSourceEnum.personal,
              deleteTime: null,
              _id: buildEqOrInFilter(skillChunk),
              parentId: parentFilter
            },
            AGENT_SKILL_ID_PROJECTION,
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

  async listActive({
    teamId,
    allowSystem = false,
    source,
    ids,
    allowedIds,
    category,
    type,
    tmbIds,
    creationStatus,
    searchKey,
    parentScope,
    sort,
    offset,
    limit,
    paged = false,
    includeTotal = true,
    includeRuntimeSkills = false,
    tx,
    useReadReplica
  }: ListActiveAgentSkillsQuery): Promise<{ list: AgentSkillListItemDTO[]; total: number }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const clauses: FilterQuery<AgentSkillMongoDoc>[] = [{ deleteTime: null }];

    if (source !== undefined) {
      if (Array.isArray(source)) {
        const uniqueSources = Array.from(new Set(source));
        if (uniqueSources.length === 0) {
          return { list: [], total: 0 };
        }
        clauses.push({ source: buildEqOrInFilter(uniqueSources) });
      } else {
        clauses.push({ source });
      }
    }

    const teamScopeFilter = this.resolveTeamOrSystemScopeFilter({ teamId, allowSystem });
    if (teamScopeFilter === null) {
      return { list: [], total: 0 };
    }
    if (Object.keys(teamScopeFilter).length > 0) {
      clauses.push(teamScopeFilter);
    }

    if (ids !== undefined || allowedIds !== undefined) {
      const validIds = ids !== undefined ? toUniqueEntityIds(ids) : undefined;
      const validAllowedIds = allowedIds !== undefined ? toUniqueEntityIds(allowedIds) : undefined;

      if (
        (validIds !== undefined && validIds.length === 0) ||
        (validAllowedIds !== undefined && validAllowedIds.length === 0)
      ) {
        return { list: [], total: 0 };
      }

      const effectiveIds = (() => {
        if (validIds !== undefined && validAllowedIds !== undefined) {
          const allowedSet = new Set(validAllowedIds);
          return validIds.filter((id) => allowedSet.has(id));
        }
        return validIds ?? validAllowedIds ?? [];
      })();

      if (effectiveIds.length === 0) {
        return { list: [], total: 0 };
      }

      clauses.push({
        _id: buildEqOrInFilter(effectiveIds.map((id) => this.oid(id)))
      });
    }

    if (category !== undefined) {
      clauses.push({ category });
    }

    if (type !== undefined) {
      clauses.push({ type });
    }

    if (tmbIds !== undefined) {
      const tmbOids = this.validUniqueOids(tmbIds);
      if (tmbOids.length === 0) {
        return { list: [], total: 0 };
      }
      clauses.push({ tmbId: buildEqOrInFilter(tmbOids) });
    }

    if (creationStatus !== undefined) {
      clauses.push({ creationStatus });
    }

    if (parentScope !== undefined) {
      if (parentScope.mode === 'exact') {
        if (parentScope.parentId === null) {
          clauses.push({ parentId: null });
        } else {
          const parentOid = this.tryOid(parentScope.parentId);
          if (parentOid === null) {
            return { list: [], total: 0 };
          }
          clauses.push({ parentId: parentOid });
        }
      } else {
        const parentOids = this.validUniqueOids(parentScope.parentIds);
        if (parentScope.includeRoot === true) {
          clauses.push(
            parentOids.length === 0
              ? { parentId: null }
              : { parentId: { $in: [null, ...parentOids] } }
          );
        } else {
          if (parentOids.length === 0) {
            return { list: [], total: 0 };
          }
          clauses.push({ parentId: buildEqOrInFilter(parentOids) });
        }
      }
    }

    if (searchKey !== undefined && searchKey.length > 0) {
      const escaped = replaceRegChars(searchKey);
      clauses.push({
        $or: [
          { name: { $regex: escaped, $options: 'i' } },
          { description: { $regex: escaped, $options: 'i' } }
        ]
      });
    }

    const filter: FilterQuery<AgentSkillMongoDoc> =
      clauses.length === 1 ? clauses[0] : { $and: clauses };
    const projection = includeRuntimeSkills
      ? AGENT_SKILL_FULL_PROJECTION
      : AGENT_SKILL_LIST_PROJECTION;
    const sortSpec: Record<string, 1 | -1> = {
      ...(APP_LIST_SORT_MONGO_MAP[sort ?? AppListSortEnum.updateTimeDesc] ?? {}),
      _id: -1
    };

    if (paged) {
      const safeOffset = normalizeAgentSkillPageOffset(offset);
      const safeLimit = normalizeAgentSkillPageLimit(limit);

      const runFind = () =>
        this.model
          .find(filter, projection, {
            ...readOpts,
            sort: sortSpec,
            skip: safeOffset,
            ...(safeLimit !== undefined ? { limit: safeLimit } : {})
          })
          .lean();

      if (!includeTotal) {
        const docs = await runFind();
        const list = this.parseList(docs, AgentSkillListItemReadSchema);
        return { list, total: list.length };
      }

      const [total, docs] = await this.runMongoReadPair({
        readOpts,
        runFirst: () => this.model.countDocuments(filter, readOpts),
        runSecond: runFind
      });
      return {
        list: this.parseList(docs, AgentSkillListItemReadSchema),
        total
      };
    }

    const docs = await this.model
      .find(filter, projection, {
        ...readOpts,
        sort: sortSpec
      })
      .lean();
    const list = this.parseList(docs, AgentSkillListItemReadSchema);
    return { list, total: list.length };
  }

  async updateMetadataById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId?: string;
    data: UpdateAgentSkillMetadataWriteInput;
  } & DbWriteOptions): Promise<AgentSkillAvatarSnapshotDTO | null> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateAgentSkillMetadataWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    // 仅写入显式传入的字段，严禁将未传字段补默认值覆写存量记录。
    const patch: Partial<AgentSkillMongoDoc> = {
      updateTime: parsed.updateTime ?? new Date()
    };
    if (parsed.name !== undefined) {
      patch.name = parsed.name;
    }
    if (parsed.description !== undefined) {
      patch.description = parsed.description;
    }
    if (parsed.category !== undefined) {
      patch.category = parsed.category;
    }
    if (parsed.avatar !== undefined) {
      patch.avatar = parsed.avatar;
    }

    // 返回更新前窄快照（returnDocument: 'before'），使调用方依据实际替换前的旧头像安排 S3 延迟回收。
    const doc = await this.model
      .findOneAndUpdate(
        {
          _id: idOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {}),
          deleteTime: null
        },
        { $set: patch },
        {
          ...txOpts,
          returnDocument: 'before',
          projection: AGENT_SKILL_AVATAR_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(doc, AgentSkillAvatarSnapshotReadSchema);
  }

  async bindCurrentVersion({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId?: string;
    data: BindAgentSkillCurrentVersionWriteInput;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = BindAgentSkillCurrentVersionWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return false;
    }

    const setPayload: Partial<AgentSkillMongoDoc> = {
      currentVersionId: this.oid(parsed.currentVersionId),
      currentRuntimeSkills: parsed.runtimeSkills,
      updateTime: parsed.updateTime ?? new Date(),
      ...(parsed.markReady === true ? { creationStatus: AgentSkillCreationStatusEnum.ready } : {})
    };

    const update =
      parsed.markReady === true
        ? {
            $set: setPayload,
            $unset: {
              creationError: '',
              creationPayload: ''
            }
          }
        : {
            $set: setPayload
          };

    // 原子校验个人 skill 身份与受支持的创建状态；异步初始创建（onlyInitialCreation）仅允许 creating/failed 且未绑定版本的记录。
    const res = await this.model.updateOne(
      {
        _id: idOid,
        ...(teamOid !== undefined ? { teamId: teamOid } : {}),
        deleteTime: null,
        source: AgentSkillSourceEnum.personal,
        type: { $in: [AgentSkillTypeEnum.skill, null] },
        ...(parsed.onlyInitialCreation === true
          ? {
              creationStatus: {
                $in: [AgentSkillCreationStatusEnum.creating, AgentSkillCreationStatusEnum.failed]
              },
              currentVersionId: null
            }
          : {
              creationStatus: {
                $in: [
                  AgentSkillCreationStatusEnum.ready,
                  AgentSkillCreationStatusEnum.creating,
                  AgentSkillCreationStatusEnum.failed,
                  null
                ]
              }
            })
      },
      update,
      txOpts
    );
    return res.matchedCount > 0;
  }

  async markCreationFailed({
    id,
    teamId,
    error,
    updateTime,
    tx
  }: {
    id: string;
    teamId?: string;
    error: string;
    updateTime?: Date;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const resolvedUpdateTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : new Date();
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return false;
    }

    // 仅允许仍处于 creating 且尚未绑定版本的本版本个人 skill 原子落失败态，防止覆盖已提交的 ready 或未来版本记录。
    const res = await this.model.updateOne(
      {
        _id: idOid,
        ...(teamOid !== undefined ? { teamId: teamOid } : {}),
        deleteTime: null,
        source: AgentSkillSourceEnum.personal,
        type: { $in: [AgentSkillTypeEnum.skill, null] },
        creationStatus: AgentSkillCreationStatusEnum.creating,
        currentVersionId: null
      },
      {
        $set: {
          creationStatus: AgentSkillCreationStatusEnum.failed,
          creationError: error,
          updateTime: resolvedUpdateTime
        },
        $unset: {
          creationPayload: ''
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async moveById({
    id,
    teamId,
    parentId,
    inheritPermission,
    expectedParentId,
    expectedInheritPermission,
    updateTime,
    tx
  }: {
    id: string;
    teamId?: string;
    parentId: string | null;
    inheritPermission?: boolean;
    expectedParentId?: string | null;
    expectedInheritPermission?: boolean;
    updateTime?: Date;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const resolvedUpdateTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : new Date();
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return false;
    }

    const expectedParentOid =
      expectedParentId === undefined
        ? undefined
        : expectedParentId === null
          ? null
          : this.tryOid(expectedParentId);
    if (expectedParentOid === null && expectedParentId !== null) {
      return false;
    }

    const parentOid = parentId !== null ? this.oid(EntityIdStringSchema.parse(parentId)) : null;
    const filter: FilterQuery<AgentSkillMongoDoc> = {
      _id: idOid,
      ...(teamOid !== undefined ? { teamId: teamOid } : {}),
      ...(expectedParentOid !== undefined ? { parentId: expectedParentOid } : {}),
      ...(expectedInheritPermission !== undefined
        ? {
            // 与 nullishToDefault(z.boolean(), true) 读语义对称：缺失或 null 视为 true。
            inheritPermission: expectedInheritPermission ? { $in: [true, null] } : false
          }
        : {})
    };
    const res = await this.model.updateOne(
      filter,
      {
        $set: {
          parentId: parentOid,
          ...(inheritPermission !== undefined ? { inheritPermission } : {}),
          updateTime: resolvedUpdateTime
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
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
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      {
        _id: idOid,
        ...(teamOid !== undefined ? { teamId: teamOid } : {})
      },
      { $set: { inheritPermission } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async touchUpdateTimeById({
    id,
    teamId,
    updateTime,
    tx
  }: {
    id: string;
    teamId?: string;
    updateTime?: Date;
  } & DbWriteOptions): Promise<AgentSkillScopeDTO | null> {
    const txOpts = this.txOpts(tx);
    const resolvedUpdateTime =
      updateTime !== undefined ? PersistedDateSchema.parse(updateTime) : new Date();
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOneAndUpdate(
        {
          _id: idOid,
          ...(teamOid !== undefined ? { teamId: teamOid } : {})
        },
        { $set: { updateTime: resolvedUpdateTime } },
        {
          ...txOpts,
          returnDocument: 'before',
          projection: AGENT_SKILL_PARENT_SNAPSHOT_PROJECTION
        }
      )
      .lean();
    return this.parseNullable(doc, AgentSkillScopeReadSchema);
  }

  async updateOwnerAndInheritPermission({
    id,
    teamId,
    fromTmbId,
    tmbId,
    inheritPermission,
    tx
  }: {
    id: string;
    teamId?: string;
    fromTmbId?: string | null;
    tmbId: string;
    inheritPermission: boolean;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }
    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    const fromOid = typeof fromTmbId === 'string' ? this.tryOid(fromTmbId) : undefined;
    if (teamOid === null || fromOid === null) {
      return false;
    }
    const tmbOid = this.oid(EntityIdStringSchema.parse(tmbId));

    const filter: FilterQuery<AgentSkillMongoDoc> = {
      _id: idOid,
      ...(teamOid !== undefined ? { teamId: teamOid } : {})
    };
    if (fromTmbId === null) {
      // 显式匹配无负责人的历史团队技能，防止已被并发指定新负责人后遭过期空值覆盖。
      filter.$or = [{ tmbId: { $exists: false } }, { tmbId: null }];
    } else if (fromOid !== undefined) {
      filter.tmbId = fromOid;
    }

    const res = await this.model.updateOne(
      filter,
      {
        $set: {
          tmbId: tmbOid,
          inheritPermission
        }
      },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async reassignOwnerByIds({
    teamId,
    ids,
    fromTmbId,
    toTmbId,
    tx
  }: {
    teamId: string;
    ids: readonly string[];
    fromTmbId: string;
    toTmbId: string;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const fromTmbOid = this.tryOid(fromTmbId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || fromTmbOid === null || idOids.length === 0) {
      return 0;
    }
    const toTmbOid = this.oid(EntityIdStringSchema.parse(toTmbId));

    let modified = 0;
    for (const chunk of this.chunkBatch(idOids)) {
      const res = await this.model.updateMany(
        {
          teamId: teamOid,
          _id: buildEqOrInFilter(chunk),
          tmbId: fromTmbOid
        },
        { $set: { tmbId: toTmbOid } },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }

  async markDeletedByIds({
    ids,
    teamId,
    deleteTime,
    tx
  }: {
    ids: readonly string[];
    teamId?: string;
    deleteTime?: Date;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const resolvedDeleteTime =
      deleteTime !== undefined ? PersistedDateSchema.parse(deleteTime) : new Date();
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return 0;
    }

    const teamOid = teamId !== undefined ? this.tryOid(teamId) : undefined;
    if (teamOid === null) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(idOids)) {
      const res = await this.model.updateMany(
        {
          _id: buildEqOrInFilter(chunk),
          ...(teamOid !== undefined ? { teamId: teamOid } : {}),
          deleteTime: null
        },
        { $set: { deleteTime: resolvedDeleteTime } },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }

  async markDeletedByTeam({
    teamId,
    deleteTime,
    batchSize = DEFAULT_AGENT_SKILL_DELETE_BATCH_SIZE,
    tx
  }: {
    teamId: string;
    deleteTime?: Date;
    batchSize?: number;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    assertValidAgentSkillDeleteBatchSize(batchSize);
    const resolvedDeleteTime =
      deleteTime !== undefined ? PersistedDateSchema.parse(deleteTime) : new Date();
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    let modified = 0;
    for (;;) {
      const docs = await this.model
        .find({ teamId: teamOid, deleteTime: null }, AGENT_SKILL_ID_PROJECTION, {
          ...txOpts,
          limit: batchSize
        })
        .lean();
      if (docs.length === 0) {
        break;
      }

      const ids = docs.map((doc) => this.parseRow(doc, AgentSkillIdReadSchema)._id);
      const res = await this.model.updateMany(
        {
          _id: buildEqOrInFilter(this.validUniqueOids(ids)),
          teamId: teamOid,
          deleteTime: null
        },
        { $set: { deleteTime: resolvedDeleteTime } },
        txOpts
      );
      const batchModified = res.modifiedCount ?? 0;
      modified += batchModified;

      if (docs.length < batchSize) {
        break;
      }
      if (batchModified === 0 && (res.matchedCount ?? 0) > 0) {
        break;
      }
    }

    return modified;
  }

  async deleteByIds({
    ids,
    teamId,
    tx
  }: {
    ids: readonly string[];
    teamId: string;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || idOids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: idOids,
      txOpts,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        teamId: teamOid
      })
    });
  }
}
