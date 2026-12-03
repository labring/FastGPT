import type { FilterQuery, Types } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { buildEqOrInFilter, MongoRepositoryBase } from '../../../mongo/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AgentSkillsVersionListItemReadSchema,
  AgentSkillsVersionNameWriteSchema,
  AgentSkillsVersionReadSchema,
  AgentSkillsVersionStorageReadSchema,
  CreateAgentSkillsVersionWriteSchema,
  DEFAULT_AGENT_SKILLS_VERSION_PAGE_LIMIT,
  MAX_AGENT_SKILLS_VERSION_PAGE_LIMIT,
  type AgentSkillsVersionDTO,
  type AgentSkillsVersionListItemDTO,
  type AgentSkillsVersionRepository,
  type AgentSkillsVersionStorageDTO,
  type CreateAgentSkillsVersionWriteInput
} from '../repo.type';
import { agentSkillsVersionMongoCollection, type AgentSkillsVersionMongoDoc } from './schema';

const AGENT_SKILLS_VERSION_PROJECTION = {
  _id: 1,
  skillId: 1,
  tmbId: 1,
  versionName: 1,
  storageKey: 1,
  runtimeSkills: 1,
  importSource: 1,
  createdAt: 1
} as const;

const AGENT_SKILLS_VERSION_LIST_PROJECTION = {
  _id: 1,
  skillId: 1,
  tmbId: 1,
  versionName: 1,
  createdAt: 1
} as const;

const AGENT_SKILLS_VERSION_STORAGE_PROJECTION = {
  _id: 1,
  skillId: 1,
  storageKey: 1
} as const;

/** AgentSkillsVersion 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoAgentSkillsVersionRepository
  extends MongoRepositoryBase<AgentSkillsVersionMongoDoc, typeof AgentSkillsVersionReadSchema>
  implements AgentSkillsVersionRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: agentSkillsVersionMongoCollection,
      readSchema: AgentSkillsVersionReadSchema,
      runtime
    });
  }

  async create({
    data,
    tx
  }: {
    data: CreateAgentSkillsVersionWriteInput;
    tx?: DbSession;
  }): Promise<AgentSkillsVersionDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateAgentSkillsVersionWriteSchema.parse(data);

    const doc: Omit<AgentSkillsVersionMongoDoc, '_id'> & { _id: Types.ObjectId } = {
      _id: this.oid(parsed.id ?? createEntityId()),
      skillId: this.oid(parsed.skillId),
      tmbId: this.oid(parsed.tmbId),
      versionName: parsed.versionName ?? '',
      storageKey: parsed.storageKey,
      runtimeSkills: parsed.runtimeSkills ?? [],
      ...(parsed.importSource !== undefined ? { importSource: parsed.importSource } : {}),
      createdAt: parsed.createdAt ?? new Date()
    };

    return this.createOne({ doc, txOpts });
  }

  async findByIdAndSkillId({
    id,
    skillId,
    tx,
    useReadReplica
  }: {
    id: string;
    skillId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AgentSkillsVersionDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const skillOid = this.tryOid(skillId);
    if (idOid === null || skillOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, skillId: skillOid }, AGENT_SKILLS_VERSION_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc);
  }

  async findStorageByIds({
    ids,
    tx,
    useReadReplica
  }: {
    ids: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AgentSkillsVersionStorageDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOids = this.validUniqueOids(ids);
    if (idOids.length === 0) {
      return [];
    }

    const items: AgentSkillsVersionStorageDTO[] = [];
    for (const chunk of this.chunkBatch(idOids)) {
      const docs = await this.model
        .find({ _id: buildEqOrInFilter(chunk) }, AGENT_SKILLS_VERSION_STORAGE_PROJECTION, readOpts)
        .lean();
      items.push(...this.parseList(docs, AgentSkillsVersionStorageReadSchema));
    }
    return items;
  }

  async findPageBySkillId({
    skillId,
    currentVersionId,
    isCurrent,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    skillId: string;
    currentVersionId?: string;
    isCurrent?: boolean;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: AgentSkillsVersionListItemDTO[] }> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const skillOid = this.tryOid(skillId);
    if (skillOid === null) {
      return { total: 0, list: [] };
    }

    const filter: FilterQuery<AgentSkillsVersionMongoDoc> = { skillId: skillOid };
    if (isCurrent === true) {
      const currentOid = currentVersionId !== undefined ? this.tryOid(currentVersionId) : null;
      if (currentOid === null) {
        return { total: 0, list: [] };
      }
      filter._id = currentOid;
    } else if (isCurrent === false && currentVersionId !== undefined) {
      const currentOid = this.tryOid(currentVersionId);
      if (currentOid !== null) {
        filter._id = { $ne: currentOid };
      }
    }

    return this.findOffsetPage({
      filter,
      projection: AGENT_SKILLS_VERSION_LIST_PROJECTION,
      sort: { createdAt: -1, _id: -1 },
      offset,
      limit,
      defaultLimit: DEFAULT_AGENT_SKILLS_VERSION_PAGE_LIMIT,
      maxLimit: MAX_AGENT_SKILLS_VERSION_PAGE_LIMIT,
      readSchema: AgentSkillsVersionListItemReadSchema,
      tx,
      readOpts
    });
  }

  async listBySkillId({
    skillId,
    sort = 'desc',
    tx,
    useReadReplica
  }: {
    skillId: string;
    sort?: 'asc' | 'desc';
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AgentSkillsVersionDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const skillOid = this.tryOid(skillId);
    if (skillOid === null) {
      return [];
    }

    const sortOrder = sort === 'asc' ? 1 : -1;
    const docs = await this.model
      .find({ skillId: skillOid }, AGENT_SKILLS_VERSION_PROJECTION, {
        ...readOpts,
        sort: { createdAt: sortOrder, _id: sortOrder }
      })
      .lean();
    return this.parseList(docs);
  }

  async updateVersionNameByIdAndSkillId({
    id,
    skillId,
    versionName,
    tx
  }: {
    id: string;
    skillId: string;
    versionName: string;
    tx?: DbSession;
  }): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validVersionName = AgentSkillsVersionNameWriteSchema.parse(versionName);
    const idOid = this.tryOid(id);
    const skillOid = this.tryOid(skillId);
    if (idOid === null || skillOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid, skillId: skillOid },
      { $set: { versionName: validVersionName } },
      txOpts
    );
    return res.matchedCount > 0;
  }

  async deleteBySkillIds({
    skillIds,
    tx
  }: {
    skillIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const skillOids = this.validUniqueOids(skillIds);
    if (skillOids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: skillOids,
      txOpts,
      buildFilter: (skillIdFilter) => ({ skillId: skillIdFilter })
    });
  }
}
