import type { FilterQuery, UpdateWithAggregationPipeline } from 'mongoose';
import z from 'zod';
import { EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import {
  WechatConnectionErrorSchema,
  type WechatConnectionErrorType
} from '@fastgpt/global/support/outLink/type';
import { DbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter, normalizeMongoNumericFields } from '../../../mongo/query';
import type { MongoTxOpts } from '../../../mongo/session';
import { dedupeNonEmptyStrings, PersistedDateSchema } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  ConfirmWechatBindingWriteSchema,
  CreateOutLinkWriteSchema,
  OUT_LINK_DEFAULT_MAX_USAGE_POINTS,
  OUT_LINK_DEFAULT_QPM,
  OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT,
  OutLinkActiveWechatReadSchema,
  OutLinkNameReadSchema,
  OutLinkOwnerTransferCandidateReadSchema,
  OutLinkPlaygroundConfigReadSchema,
  OutLinkPublicShareMetaReadSchema,
  OutLinkPublishSourceRefReadSchema,
  OutLinkReadSchema,
  OutLinkShareIdReadSchema,
  OutLinkShareNameReadSchema,
  OutLinkTypeCountReadSchema,
  OutLinkWechatBindingSchema,
  UpdateMcpOutLinkWriteSchema,
  UpdateOutLinkWriteSchema,
  UpsertPlaygroundOutLinkWriteSchema,
  type ConfirmWechatBindingResult,
  type ConfirmWechatBindingWriteInput,
  type CreateOutLinkWriteInput,
  type OutLinkActiveWechatDTO,
  type OutLinkDTO,
  type OutLinkLimitWriteInput,
  type OutLinkNameDTO,
  type OutLinkOwnerTransferCandidateDTO,
  type OutLinkPlaygroundConfigDTO,
  type OutLinkPublicShareMetaDTO,
  type OutLinkPublishSourceRefDTO,
  type OutLinkRepository,
  type OutLinkShareIdDTO,
  type OutLinkShareNameDTO,
  type OutLinkTypeCountDTO,
  type OutLinkWechatBindingInput,
  type UpdateMcpOutLinkWriteInput,
  type UpdateOutLinkWriteInput,
  type UpsertPlaygroundOutLinkWriteInput
} from '../repo.type';
import { outLinkMongoCollection, type OutLinkMongoDoc } from './schema';

const OUT_LINK_PROJECTION = {
  _id: 1,
  shareId: 1,
  teamId: 1,
  tmbId: 1,
  appId: 1,
  type: 1,
  name: 1,
  usagePoints: 1,
  lastTime: 1,
  showRunningStatus: 1,
  showSkillReferences: 1,
  showCite: 1,
  showFullText: 1,
  canDownloadSource: 1,
  showWholeResponse: 1,
  isShowBrand: 1,
  allowAnonymous: 1,
  limit: 1,
  app: 1,
  immediateResponse: 1,
  defaultResponse: 1,
  responseDetail: 1,
  showNodeStatus: 1,
  showRawSource: 1
} as const;

const OUT_LINK_PUBLIC_SHARE_META_PROJECTION = {
  _id: 1,
  appId: 1,
  canDownloadSource: 1,
  showCite: 1,
  showFullText: 1,
  showRunningStatus: 1,
  showSkillReferences: 1
} as const;

const OUT_LINK_PLAYGROUND_CONFIG_PROJECTION = {
  _id: 1,
  showRunningStatus: 1,
  showSkillReferences: 1,
  showCite: 1,
  showFullText: 1,
  canDownloadSource: 1,
  showWholeResponse: 1
} as const;

const OUT_LINK_ACTIVE_WECHAT_PROJECTION = {
  _id: 1,
  shareId: 1,
  'app.status': 1,
  'app.token': 1,
  'app.baseUrl': 1,
  'app.loginTime': 1,
  'app.bindingId': 1,
  'app.syncBuf': 1
} as const;

const ACTIVE_WECHAT_CHANNEL_FILTER = {
  type: PublishChannelEnum.wechat,
  'app.status': 'online',
  // 排除空串及数组脏值（MongoDB `$type: 'string'` 默认会匹配含字符串元素的数组）。
  'app.token': { $type: 'string', $ne: '', $not: { $type: 'array' } }
} as const;

const OutLinkHookUrlReadSchema = z.object({
  limit: optionalNullToUndefined(
    z.object({
      hookUrl: optionalNullToUndefined(z.string())
    })
  )
});

const NonEmptyStringWriteSchema = z.string().min(1);

/** 兼容历史 Decimal128 / Int32 / Long 数值存储，归一顶层 `usagePoints` 与 `limit` 数值字段。 */
const normalizeRawOutLink = (raw: unknown): unknown => {
  const normalizedTop = normalizeMongoNumericFields(raw, ['usagePoints']);
  if (!isPlainRecord(normalizedTop) || !isPlainRecord(normalizedTop.limit)) {
    return normalizedTop;
  }
  const normalizedLimit = normalizeMongoNumericFields(normalizedTop.limit, [
    'QPM',
    'maxUsagePoints'
  ]);
  if (normalizedLimit === normalizedTop.limit) {
    return normalizedTop;
  }
  return {
    ...normalizedTop,
    limit: normalizedLimit
  };
};

const buildLimitWritePayload = (limit: OutLinkLimitWriteInput) => ({
  ...(limit.expiredTime !== undefined ? { expiredTime: limit.expiredTime } : {}),
  QPM: limit.QPM ?? OUT_LINK_DEFAULT_QPM,
  maxUsagePoints: limit.maxUsagePoints ?? OUT_LINK_DEFAULT_MAX_USAGE_POINTS,
  ...(limit.hookUrl !== undefined ? { hookUrl: limit.hookUrl } : {})
});

const buildWechatBindingFilter = ({
  shareId,
  binding
}: {
  shareId: string;
  binding: z.output<typeof OutLinkWechatBindingSchema>;
}) => ({
  shareId,
  type: PublishChannelEnum.wechat,
  'app.status': 'online',
  'app.baseUrl': binding.baseUrl ?? null,
  'app.token': binding.token,
  'app.loginTime': binding.loginTime ?? null
});

/** 发布渠道（`outlinks`）领域仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoOutLinkRepository
  extends MongoRepositoryBase<OutLinkMongoDoc, typeof OutLinkReadSchema>
  implements OutLinkRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: outLinkMongoCollection,
      readSchema: OutLinkReadSchema,
      runtime
    });
  }

  private rethrowMappedUniqueConflict(error: unknown): never {
    if (this.isUniqueConflictOnFields({ error, fields: ['app.botId'], strict: true })) {
      throw new DbUniqueConflictError({
        table: this.tableName,
        constraint: OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT,
        cause: error instanceof DbUniqueConflictError ? error.cause : error
      });
    }
    throw error;
  }

  async findByIdInTeam({
    id,
    teamId,
    tx,
    useReadReplica
  }: { id: string; teamId: string } & DbReadOptions): Promise<OutLinkDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid, teamId: teamOid }, OUT_LINK_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc === null ? null : normalizeRawOutLink(doc));
  }

  async findByShareIdAndType({
    shareId,
    type,
    tx,
    useReadReplica
  }: { shareId: string; type: PublishChannelEnum } & DbReadOptions): Promise<OutLinkDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (shareId.length === 0) {
      return null;
    }

    const doc = await this.model.findOne({ shareId, type }, OUT_LINK_PROJECTION, readOpts).lean();
    return this.parseNullable(doc === null ? null : normalizeRawOutLink(doc));
  }

  async listNamesByShareIdsAndType({
    shareIds,
    type,
    tx,
    useReadReplica
  }: {
    shareIds: readonly string[];
    type: PublishChannelEnum;
  } & DbReadOptions): Promise<OutLinkShareNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueShareIds = dedupeNonEmptyStrings(shareIds);
    if (uniqueShareIds.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: uniqueShareIds,
      buildFilter: (shareIdFilter) => ({ shareId: shareIdFilter, type }),
      projection: { _id: 0, shareId: 1, name: 1 },
      readSchema: OutLinkShareNameReadSchema,
      readOpts
    });
  }

  async findPublicShareMetaByShareId({
    shareId,
    tx,
    useReadReplica
  }: { shareId: string } & DbReadOptions): Promise<OutLinkPublicShareMetaDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (shareId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        { shareId, type: PublishChannelEnum.share },
        OUT_LINK_PUBLIC_SHARE_META_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, OutLinkPublicShareMetaReadSchema);
  }

  async findHookUrlByShareId({
    shareId,
    tx,
    useReadReplica
  }: { shareId: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (shareId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne({ shareId }, { _id: 1, 'limit.hookUrl': 1 }, readOpts)
      .lean();
    const parsed = this.parseNullable(doc, OutLinkHookUrlReadSchema);
    return parsed?.limit?.hookUrl ?? null;
  }

  async findPlaygroundConfig({
    appId,
    tx,
    useReadReplica
  }: {
    appId: string;
  } & DbReadOptions): Promise<OutLinkPlaygroundConfigDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          appId: appOid,
          type: PublishChannelEnum.playground
        },
        OUT_LINK_PLAYGROUND_CONFIG_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, OutLinkPlaygroundConfigReadSchema);
  }

  async listByAppAndType({
    appId,
    type,
    tx,
    useReadReplica
  }: {
    appId: string;
    type: PublishChannelEnum;
  } & DbReadOptions): Promise<OutLinkDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const appOid = this.tryOid(appId);
    if (appOid === null) {
      return [];
    }

    const docs = await this.model
      .find(
        {
          appId: appOid,
          type
        },
        OUT_LINK_PROJECTION,
        {
          ...readOpts,
          sort: { _id: -1 }
        }
      )
      .lean();
    return this.parseList(docs.map((doc) => normalizeRawOutLink(doc)));
  }

  /** 配额与渠道列表同口径，跨团队读主库，避免从库延迟导致重复占用最后一个名额。 */
  async countByAppAndType({
    appId,
    type,
    tx
  }: { appId: string; type: PublishChannelEnum } & DbWriteOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    return this.model.countDocuments({ appId: this.oid(appId), type }, readOpts);
  }

  async countByTeamAppAndTypes({
    teamId,
    appId,
    types,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
    types: readonly PublishChannelEnum[];
  } & DbReadOptions): Promise<OutLinkTypeCountDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    const uniqueTypes = Array.from(new Set(types));
    if (teamOid === null || appOid === null || uniqueTypes.length === 0) {
      return [];
    }

    const rows = await this.model.aggregate<{ type: unknown; count: number }>(
      [
        {
          $match: {
            teamId: teamOid,
            appId: appOid,
            type: buildEqOrInFilter(uniqueTypes)
          }
        },
        {
          $group: {
            _id: '$type',
            count: { $sum: 1 }
          }
        },
        {
          $project: {
            _id: 0,
            type: '$_id',
            count: 1
          }
        }
      ],
      readOpts
    );
    return this.parseList(rows, OutLinkTypeCountReadSchema);
  }

  async countByTeamAndApps({
    teamId,
    appIds,
    tx,
    useReadReplica
  }: { teamId: string; appIds: readonly string[] } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOids = this.validUniqueOids(appIds);
    if (teamOid === null || appOids.length === 0) {
      return 0;
    }

    let total = 0;
    for (const chunk of this.chunkBatch(appOids)) {
      total += await this.model.countDocuments(
        { teamId: teamOid, appId: buildEqOrInFilter(chunk) },
        readOpts
      );
    }
    return total;
  }

  async findNamesByTeamAppAndIds({
    teamId,
    appId,
    ids,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
    ids: readonly string[];
  } & DbReadOptions): Promise<OutLinkNameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const appOid = this.tryOid(appId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || appOid === null || idOids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: idOids,
      buildFilter: (idFilter) => ({
        teamId: teamOid,
        appId: appOid,
        _id: idFilter
      }),
      projection: { _id: 1, name: 1, type: 1 },
      readSchema: OutLinkNameReadSchema,
      readOpts
    });
  }

  async findPublishSourceRefsByShareIds({
    shareIds,
    tx,
    useReadReplica
  }: { shareIds: readonly string[] } & DbReadOptions): Promise<OutLinkPublishSourceRefDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueShareIds = dedupeNonEmptyStrings(shareIds);
    if (uniqueShareIds.length === 0) {
      return [];
    }

    // 迁移核验外链归属属于权威读取：逐行 Fail-Fast 解析，避免因静默跳行把跨团队冲突误判为外链已删除。
    const parsedRows: OutLinkPublishSourceRefDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueShareIds)) {
      const docs = await this.model
        .find(
          { shareId: buildEqOrInFilter(chunk) },
          { _id: 1, shareId: 1, teamId: 1, appId: 1, type: 1 },
          readOpts
        )
        .lean();
      for (const doc of docs) {
        parsedRows.push(this.parseRow(doc, OutLinkPublishSourceRefReadSchema));
      }
    }
    return parsedRows;
  }

  async findOwnerTransferCandidates({
    teamId,
    tmbId,
    tx,
    useReadReplica
  }: { teamId: string; tmbId: string } & DbReadOptions): Promise<
    OutLinkOwnerTransferCandidateDTO[]
  > {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const teamOid = this.tryOid(teamId);
    const tmbOid = this.tryOid(tmbId);
    if (teamOid === null || tmbOid === null) {
      return [];
    }

    // 成员离职交接属于权威读取：仅投影 _id 与 appId 并逐行 Fail-Fast，防止遗留孤儿外链。
    const docs = await this.model
      .find({ teamId: teamOid, tmbId: tmbOid }, { _id: 1, appId: 1 }, readOpts)
      .lean();
    return docs.map((doc) => this.parseRow(doc, OutLinkOwnerTransferCandidateReadSchema));
  }

  async create({
    data,
    tx
  }: { data: CreateOutLinkWriteInput } & DbWriteOptions): Promise<OutLinkDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateOutLinkWriteSchema.parse(data);

    const doc: Record<string, unknown> = {
      ...(parsed._id !== undefined ? { _id: this.oid(parsed._id) } : {}),
      shareId: parsed.shareId,
      teamId: this.oid(parsed.teamId),
      tmbId: this.oid(parsed.tmbId),
      appId: this.oid(parsed.appId),
      type: parsed.type,
      name: parsed.name,
      usagePoints: parsed.usagePoints,
      ...(parsed.lastTime !== undefined ? { lastTime: parsed.lastTime } : {}),
      showRunningStatus: parsed.showRunningStatus,
      showSkillReferences: parsed.showSkillReferences,
      showCite: parsed.showCite,
      showFullText: parsed.showFullText,
      canDownloadSource: parsed.canDownloadSource,
      showWholeResponse: parsed.showWholeResponse,
      ...(parsed.isShowBrand !== undefined ? { isShowBrand: parsed.isShowBrand } : {}),
      ...(parsed.allowAnonymous !== undefined ? { allowAnonymous: parsed.allowAnonymous } : {}),
      ...(parsed.limit !== undefined ? { limit: buildLimitWritePayload(parsed.limit) } : {}),
      ...(parsed.app !== undefined ? { app: parsed.app } : {}),
      ...(parsed.immediateResponse !== undefined
        ? { immediateResponse: parsed.immediateResponse }
        : {}),
      ...(parsed.defaultResponse !== undefined ? { defaultResponse: parsed.defaultResponse } : {})
    };

    try {
      return await this.createOne({
        doc,
        txOpts,
        transformRaw: normalizeRawOutLink
      });
    } catch (error) {
      this.rethrowMappedUniqueConflict(error);
    }
  }

  async updateById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    data: UpdateOutLinkWriteInput;
  } & DbWriteOptions): Promise<OutLinkShareIdDTO | null> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateOutLinkWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return null;
    }

    const { limit, ...fields } = parsed;
    const filter = { _id: idOid, teamId: teamOid };
    return this.updateAndReadShareId({ filter, fields, limit, txOpts });
  }

  async updateMcpById({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    data: UpdateMcpOutLinkWriteInput;
  } & DbWriteOptions): Promise<OutLinkShareIdDTO | null> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateMcpOutLinkWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) return null;

    const filter = { _id: idOid, teamId: teamOid, type: PublishChannelEnum.mcp };
    const fields = {
      name: parsed.name,
      'app.toolName': parsed.app?.toolName,
      'app.description': parsed.app?.description,
      'app.authProxy': parsed.app?.authProxy
    };
    return this.updateAndReadShareId({ filter, fields, limit: parsed.limit, txOpts });
  }

  private async updateAndReadShareId({
    filter,
    fields,
    limit,
    txOpts
  }: {
    filter: FilterQuery<OutLinkMongoDoc>;
    fields: Record<string, unknown>;
    limit: UpdateOutLinkWriteInput['limit'];
    txOpts: MongoTxOpts;
  }): Promise<OutLinkShareIdDTO | null> {
    // 聚合更新按路径写入，兼容历史 limit 为 null 的记录。外部输入按字面量保存。
    const $set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) $set[key] = { $literal: value };
    }
    for (const [key, value] of Object.entries(limit ?? {})) {
      if (value !== undefined && value !== null) $set[`limit.${key}`] = { $literal: value };
    }
    const update: UpdateWithAggregationPipeline = [];
    if (Object.keys($set).length) update.push({ $set });
    if (limit?.expiredTime === null) update.push({ $unset: 'limit.expiredTime' });
    if (!update.length) {
      const current = await this.model.findOne(filter, { shareId: 1 }, txOpts).lean();
      return this.parseNullable(current, OutLinkShareIdReadSchema);
    }

    try {
      const updated = await this.withUniqueConflict(() =>
        this.model
          .findOneAndUpdate(filter, update, {
            ...txOpts,
            projection: { _id: 1, shareId: 1 },
            returnDocument: 'after'
          })
          .lean()
      );
      return this.parseNullable(updated, OutLinkShareIdReadSchema);
    } catch (error) {
      this.rethrowMappedUniqueConflict(error);
    }
  }

  async upsertPlaygroundConfig({
    data,
    tx
  }: { data: UpsertPlaygroundOutLinkWriteInput } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertPlaygroundOutLinkWriteSchema.parse(data);
    const teamOid = this.oid(parsed.teamId);
    const tmbOid = this.oid(parsed.tmbId);
    const appOid = this.oid(parsed.appId);

    await this.model.updateOne(
      {
        appId: appOid,
        type: PublishChannelEnum.playground
      },
      {
        $setOnInsert: {
          shareId: `playground-${parsed.appId}`,
          teamId: teamOid,
          tmbId: tmbOid,
          name: 'Playground Chat',
          usagePoints: 0
        },
        $set: {
          appId: appOid,
          type: PublishChannelEnum.playground,
          showRunningStatus: parsed.showRunningStatus,
          showSkillReferences: parsed.showSkillReferences,
          showCite: parsed.showCite,
          showFullText: parsed.showFullText,
          canDownloadSource: parsed.canDownloadSource,
          showWholeResponse: parsed.showWholeResponse
        }
      },
      {
        ...txOpts,
        upsert: true
      }
    );
  }

  async incrementUsagePointsByShareId({
    shareId,
    delta,
    lastTime,
    tx
  }: { shareId: string; delta: number; lastTime?: Date } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validDelta = z.number().parse(delta);
    const parsedTime = lastTime !== undefined ? PersistedDateSchema.parse(lastTime) : new Date();
    if (shareId.length === 0) {
      return false;
    }

    // 历史存量文档可能存在 usagePoints 为 null 或缺省；管道更新按 0 归一后累加，与 ReadSchema 归约保持对称。
    const result = await this.model.updateOne(
      { shareId },
      [
        {
          $set: {
            usagePoints: {
              $add: [{ $ifNull: ['$usagePoints', 0] }, validDelta]
            },
            lastTime: parsedTime
          }
        }
      ],
      txOpts
    );
    return (result.matchedCount ?? 0) === 1;
  }

  async transferOwnerByApps({
    teamId,
    fromTmbId,
    toTmbId,
    appIds,
    tx
  }: {
    teamId: string;
    fromTmbId: string;
    toTmbId: string;
    appIds: readonly string[];
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const validToTmbId = EntityIdStringSchema.parse(toTmbId);
    const teamOid = this.tryOid(teamId);
    const fromTmbOid = this.tryOid(fromTmbId);
    const appOids = this.validUniqueOids(appIds);
    if (teamOid === null || fromTmbOid === null || appOids.length === 0) {
      return 0;
    }

    const toTmbOid = this.oid(validToTmbId);
    let modified = 0;
    for (const chunk of this.chunkBatch(appOids)) {
      const result = await this.model.updateMany(
        {
          teamId: teamOid,
          tmbId: fromTmbOid,
          appId: buildEqOrInFilter(chunk)
        },
        {
          $set: { tmbId: toTmbOid }
        },
        txOpts
      );
      modified += result.modifiedCount ?? 0;
    }
    return modified;
  }

  async transferOwnerByIds({
    teamId,
    ids,
    expectedTmbId,
    nextTmbId,
    tx
  }: {
    teamId: string;
    ids: readonly string[];
    expectedTmbId: string;
    nextTmbId: string;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const validNextTmbId = EntityIdStringSchema.parse(nextTmbId);
    const teamOid = this.tryOid(teamId);
    const expectedTmbOid = this.tryOid(expectedTmbId);
    const idOids = this.validUniqueOids(ids);
    if (teamOid === null || expectedTmbOid === null || idOids.length === 0) {
      return 0;
    }

    const nextTmbOid = this.oid(validNextTmbId);
    let modified = 0;
    for (const chunk of this.chunkBatch(idOids)) {
      const result = await this.model.updateMany(
        {
          _id: buildEqOrInFilter(chunk),
          teamId: teamOid,
          tmbId: expectedTmbOid
        },
        {
          $set: { tmbId: nextTmbOid }
        },
        txOpts
      );
      modified += result.modifiedCount ?? 0;
    }
    return modified;
  }

  async deleteById({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return 0;
    }

    return this.deleteOneCount({ _id: idOid, teamId: teamOid }, txOpts);
  }

  async deleteByTeam({ teamId, tx }: { teamId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    if (teamOid === null) {
      return 0;
    }

    return this.deleteManyCount({ teamId: teamOid }, txOpts);
  }

  async deleteByTeamAndApps({
    teamId,
    appIds,
    tx
  }: { teamId: string; appIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const teamOid = this.tryOid(teamId);
    const appOids = this.validUniqueOids(appIds);
    if (teamOid === null || appOids.length === 0) {
      return 0;
    }

    return this.deleteManyByInChunks({
      values: appOids,
      buildFilter: (appFilter) => ({
        teamId: teamOid,
        appId: appFilter
      }),
      txOpts
    });
  }

  async setWechatQrAttempt({
    id,
    teamId,
    attemptId,
    tx
  }: { id: string; teamId: string; attemptId: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const validAttemptId = NonEmptyStringWriteSchema.parse(attemptId);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return false;
    }

    // 兼容历史缺失或为 null 的 app 对象：聚合管道 $mergeObjects 安全构建对象，并用 $literal 防路径注入。
    const result = await this.model.updateOne(
      {
        _id: idOid,
        teamId: teamOid,
        type: PublishChannelEnum.wechat
      },
      [
        {
          $set: {
            app: {
              $mergeObjects: [
                { $cond: [{ $eq: [{ $type: '$app' }, 'object'] }, '$app', {}] },
                { qrAttemptId: { $literal: validAttemptId } }
              ]
            }
          }
        }
      ],
      txOpts
    );
    return (result.matchedCount ?? 0) === 1;
  }

  async confirmWechatBinding({
    id,
    teamId,
    data,
    tx
  }: {
    id: string;
    teamId: string;
    data: ConfirmWechatBindingWriteInput;
  } & DbWriteOptions): Promise<ConfirmWechatBindingResult> {
    const txOpts = this.txOpts(tx);
    const parsed = ConfirmWechatBindingWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return 'expired';
    }

    const currentAttemptFilter = {
      _id: idOid,
      teamId: teamOid,
      type: PublishChannelEnum.wechat,
      'app.qrAttemptId': parsed.attemptId
    };

    const result = await this.model.updateOne(
      {
        ...currentAttemptFilter,
        'app.bindingId': { $ne: parsed.attemptId }
      },
      {
        $set: {
          'app.token': parsed.token,
          'app.baseUrl': parsed.baseUrl,
          'app.accountId': parsed.accountId,
          'app.userId': parsed.userId,
          'app.status': 'online',
          'app.bindingId': parsed.attemptId,
          'app.loginTime': parsed.loginTime,
          'app.syncBuf': '',
          'app.lastError': ''
        }
      },
      txOpts
    );
    if ((result.modifiedCount ?? 0) > 0) {
      return 'confirmed';
    }

    // CAS 未命中时回读实存绑定状态，精确区分并发同会话已确认与会话已过期/被替换。
    const existing = await this.model
      .findOne(
        {
          ...currentAttemptFilter,
          'app.bindingId': parsed.attemptId
        },
        { _id: 1 },
        txOpts
      )
      .lean();
    return existing !== null ? 'already_confirmed' : 'expired';
  }

  async logoutWechatChannel({
    id,
    teamId,
    tx
  }: { id: string; teamId: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    const teamOid = this.tryOid(teamId);
    if (idOid === null || teamOid === null) {
      return false;
    }

    // 兼容历史缺失或为 null 的 app 对象，原子置下线并移除待确认扫码会话。
    const result = await this.model.updateOne(
      {
        _id: idOid,
        teamId: teamOid,
        type: PublishChannelEnum.wechat
      },
      [
        {
          $set: {
            app: {
              $mergeObjects: [
                { $cond: [{ $eq: [{ $type: '$app' }, 'object'] }, '$app', {}] },
                { status: 'offline', token: '', lastError: '' }
              ]
            }
          }
        },
        {
          $unset: 'app.qrAttemptId'
        }
      ],
      txOpts
    );
    return (result.matchedCount ?? 0) === 1;
  }

  async findActiveWechatByShareId({
    shareId,
    tx,
    useReadReplica
  }: { shareId: string } & DbReadOptions): Promise<OutLinkActiveWechatDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (shareId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne(
        {
          shareId,
          ...ACTIVE_WECHAT_CHANNEL_FILTER
        },
        OUT_LINK_ACTIVE_WECHAT_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseNullable(doc, OutLinkActiveWechatReadSchema);
  }

  async existsActiveWechatByShareId({
    shareId,
    tx,
    useReadReplica
  }: { shareId: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (shareId.length === 0) {
      return false;
    }

    const doc = await this.model
      .findOne(
        {
          shareId,
          ...ACTIVE_WECHAT_CHANNEL_FILTER
        },
        { _id: 1 },
        readOpts
      )
      .lean();
    return doc !== null;
  }

  async *iterateOnlineWechatShareIds(params: DbReadOptions = {}): AsyncGenerator<string> {
    const readOpts = this.readOpts({ ...params, forcePrimary: true });

    const cursor = this.model
      .find(ACTIVE_WECHAT_CHANNEL_FILTER, { _id: 1, shareId: 1 }, readOpts)
      .lean()
      .cursor({ batchSize: 100 });
    for await (const row of this.iterateRows(cursor, OutLinkShareIdReadSchema)) yield row.shareId;
  }

  async existsWechatCursorBinding({
    shareId,
    binding,
    expectedSyncBuf,
    tx,
    useReadReplica
  }: {
    shareId: string;
    binding: OutLinkWechatBindingInput;
    expectedSyncBuf?: string;
  } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const parsedBinding = OutLinkWechatBindingSchema.parse(binding);
    if (shareId.length === 0) {
      return false;
    }

    const doc = await this.model
      .findOne(
        {
          ...buildWechatBindingFilter({ shareId, binding: parsedBinding }),
          'app.syncBuf': expectedSyncBuf ?? null
        },
        { _id: 1 },
        readOpts
      )
      .lean();
    return doc !== null;
  }

  async advanceWechatSyncBuf({
    shareId,
    binding,
    expectedSyncBuf,
    nextSyncBuf,
    tx
  }: {
    shareId: string;
    binding: OutLinkWechatBindingInput;
    expectedSyncBuf?: string;
    nextSyncBuf: string;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsedBinding = OutLinkWechatBindingSchema.parse(binding);
    const validNextSyncBuf = NonEmptyStringWriteSchema.parse(nextSyncBuf);
    if (shareId.length === 0) {
      return false;
    }

    const result = await this.model.updateOne(
      {
        ...buildWechatBindingFilter({ shareId, binding: parsedBinding }),
        'app.syncBuf': expectedSyncBuf ?? null
      },
      {
        $set: { 'app.syncBuf': validNextSyncBuf }
      },
      txOpts
    );
    return (result.matchedCount ?? 0) > 0;
  }

  async markWechatPollingError({
    shareId,
    binding,
    lastError,
    tx
  }: {
    shareId: string;
    binding: OutLinkWechatBindingInput;
    lastError: WechatConnectionErrorType;
  } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsedBinding = OutLinkWechatBindingSchema.parse(binding);
    const validLastError = WechatConnectionErrorSchema.parse(lastError);
    if (shareId.length === 0) {
      return false;
    }

    const result = await this.model.updateOne(
      buildWechatBindingFilter({ shareId, binding: parsedBinding }),
      {
        $set: {
          'app.status': 'error',
          'app.lastError': validLastError
        }
      },
      txOpts
    );
    return (result.modifiedCount ?? 0) > 0;
  }
}
