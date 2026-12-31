import type { FilterQuery } from 'mongoose';
import { EntityIdStringSchema, createEntityId } from '@fastgpt/global/common/string/entityId';
import type { MongoReadOpts, MongoTxOpts } from '../../../mongo/session';
import { MongoRepositoryBase } from '../../../mongo/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  DEFAULT_MODERATION_PLUGIN_SOURCE,
  EnableSingleIfMatchTargetSystemModerationPluginWriteSchema,
  EnableSingleSystemModerationPluginWriteSchema,
  ModerationEnableTargetChangedError,
  RestoreSystemModerationPluginWriteSchema,
  SoftDeleteSystemModerationPluginWriteSchema,
  SystemModerationPluginDomainReadSchema,
  SystemModerationPluginEnableTargetSchema,
  UpsertSystemModerationPluginWriteSchema,
  isSameModerationEnableTarget,
  normalizeModerationPluginSource,
  pickModerationEnableTarget,
  type EnableSingleIfMatchTargetSystemModerationPluginWriteInput,
  type EnableSingleSystemModerationPluginWriteInput,
  type RestoreSystemModerationPluginWriteInput,
  type SoftDeleteSystemModerationPluginWriteInput,
  type SystemModerationPluginDomainDTO,
  type SystemModerationPluginEnableTargetDTO,
  type SystemModerationPluginRepository,
  type UpsertSystemModerationPluginWriteInput
} from '../repo.type';
import {
  systemModerationPluginMongoCollection,
  type SystemModerationPluginMongoDoc
} from './schema';

const SYSTEM_MODERATION_PLUGIN_PROJECTION = {
  _id: 1,
  pluginId: 1,
  source: 1,
  version: 1,
  enabled: 1,
  secretsVal: 1,
  deleted: 1,
  deletedAt: 1,
  deletedByTmbId: 1,
  createTime: 1,
  updateTime: 1
} as const;

const MODERATION_ENABLE_TARGET_PROJECTION = {
  _id: 1,
  pluginId: 1,
  source: 1,
  version: 1,
  enabled: 1,
  deleted: 1,
  updateTime: 1
} as const;

const SYSTEM_SOURCE_COMPAT_OR: FilterQuery<SystemModerationPluginMongoDoc>[] = [
  { source: DEFAULT_MODERATION_PLUGIN_SOURCE },
  { source: null },
  { source: '' }
];

const buildSourceReadFilter = ({
  pluginId,
  source
}: {
  pluginId: string;
  source?: string;
}): FilterQuery<SystemModerationPluginMongoDoc> => {
  const normalizedSource = normalizeModerationPluginSource(source);
  if (normalizedSource === DEFAULT_MODERATION_PLUGIN_SOURCE) {
    return {
      pluginId,
      $or: SYSTEM_SOURCE_COMPAT_OR
    };
  }
  return {
    pluginId,
    source: normalizedSource
  };
};

type ModerationCandidateFields = {
  _id: unknown;
  enabled?: boolean | null;
  deleted?: boolean | null;
  updateTime?: Date | null;
};

type ModerationDisableCandidate = ModerationCandidateFields & {
  pluginId: string;
};

const isActiveEnabledModerationDoc = (
  doc: Pick<ModerationCandidateFields, 'enabled' | 'deleted'>
) => doc.enabled === true && doc.deleted !== true;

const getModerationUpdateTimeMs = (doc: Pick<ModerationCandidateFields, 'updateTime'>): number =>
  doc.updateTime instanceof Date && !Number.isNaN(doc.updateTime.getTime())
    ? doc.updateTime.getTime()
    : Number.NEGATIVE_INFINITY;

const findMaxPeerUpdateTimeMs = <T extends Pick<ModerationCandidateFields, '_id' | 'updateTime'>>(
  docs: readonly T[],
  predicate: (doc: T) => boolean
): number => {
  let maxPeerTimeMs = Number.NEGATIVE_INFINITY;
  for (const doc of docs) {
    if (!predicate(doc)) continue;
    const timeMs = getModerationUpdateTimeMs(doc);
    if (timeMs > maxPeerTimeMs) {
      maxPeerTimeMs = timeMs;
    }
  }
  return maxPeerTimeMs;
};

const resolveOrderPreservingTime = ({
  now,
  maxPeerTimeMs
}: {
  now: Date;
  maxPeerTimeMs: number;
}): Date =>
  Number.isFinite(maxPeerTimeMs) && maxPeerTimeMs >= now.getTime()
    ? new Date(maxPeerTimeMs + 1)
    : now;

const compareCanonicalModerationDoc = (
  a: ModerationCandidateFields,
  b: ModerationCandidateFields
): number => {
  const aActive = isActiveEnabledModerationDoc(a);
  const bActive = isActiveEnabledModerationDoc(b);
  if (aActive !== bActive) {
    return aActive ? -1 : 1;
  }

  const aTime = getModerationUpdateTimeMs(a);
  const bTime = getModerationUpdateTimeMs(b);
  if (aTime !== bTime) {
    return bTime - aTime;
  }

  const aId = String(a._id);
  const bId = String(b._id);
  return bId > aId ? 1 : bId < aId ? -1 : 0;
};

const pickCanonicalModerationDoc = <T extends ModerationCandidateFields>(
  docs: readonly T[]
): T | undefined => {
  let best: T | undefined;
  for (const doc of docs) {
    if (best === undefined || compareCanonicalModerationDoc(doc, best) < 0) {
      best = doc;
    }
  }
  return best;
};

/** SystemModerationPlugin 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoSystemModerationPluginRepository
  extends MongoRepositoryBase<
    SystemModerationPluginMongoDoc,
    typeof SystemModerationPluginDomainReadSchema
  >
  implements SystemModerationPluginRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: systemModerationPluginMongoCollection,
      readSchema: SystemModerationPluginDomainReadSchema,
      runtime
    });
  }

  async findByPluginAndSource({
    pluginId,
    source,
    tx
  }: {
    pluginId: string;
    source?: string;
    tx?: DbSession;
  }): Promise<SystemModerationPluginDomainDTO | null> {
    const readOpts = this.readOpts({ tx });
    if (pluginId.length === 0) {
      return null;
    }

    const normalizedSource = normalizeModerationPluginSource(source);
    if (normalizedSource === DEFAULT_MODERATION_PLUGIN_SOURCE) {
      // 同一系统插件在 unique(pluginId, source) 下最多共存 system/null/'' 三条别名：
      // 优先命中当前实际启用的未删除记录，确保掩码合并、普通编辑与运行时读取一致；无启用记录时按 updateTime/_id 降序选主。
      const docs = await this.model
        .find(
          buildSourceReadFilter({ pluginId, source: normalizedSource }),
          SYSTEM_MODERATION_PLUGIN_PROJECTION,
          readOpts
        )
        .lean();
      return this.parseNullable(pickCanonicalModerationDoc(docs) ?? null);
    }

    const doc = await this.model
      .findOne(
        { pluginId, source: normalizedSource },
        SYSTEM_MODERATION_PLUGIN_PROJECTION,
        readOpts
      )
      .lean();

    return this.parseNullable(doc);
  }

  /**
   * 预检、事务复核与 `enableSingle` 共用的按 `pluginId` 跨来源候选加载：
   * 命中 `{ pluginId: 1, source: 1 }` 索引且仅投影选主与兼容校验必需字段（不读 `secretsVal` / `deletedAt`）；
   * 对全部候选执行单行 fail-fast 校验，任一关键字段损坏立即抛 `DbRecordCorruptedError`，避免静默跳过后写入另一条记录。
   */
  private async loadEnableTargetCandidates({
    pluginId,
    readOpts
  }: {
    pluginId: string;
    readOpts: MongoReadOpts;
  }): Promise<{
    candidates: SystemModerationPluginEnableTargetDTO[];
    target: SystemModerationPluginEnableTargetDTO | null;
  }> {
    if (pluginId.length === 0) {
      return { candidates: [], target: null };
    }

    const rawCandidates = await this.model
      .find({ pluginId }, MODERATION_ENABLE_TARGET_PROJECTION, readOpts)
      .lean();

    const candidates = rawCandidates
      .map((doc) => this.parseRow(doc, SystemModerationPluginEnableTargetSchema))
      .sort((a, b) => {
        const aTime = a.updateTime?.getTime() ?? Number.NEGATIVE_INFINITY;
        const bTime = b.updateTime?.getTime() ?? Number.NEGATIVE_INFINITY;
        if (bTime !== aTime) {
          return bTime > aTime ? 1 : -1;
        }
        return b._id > a._id ? 1 : b._id < a._id ? -1 : 0;
      });

    return {
      candidates,
      target: pickModerationEnableTarget(candidates) ?? null
    };
  }

  async findEnableTargetByPluginId({
    pluginId,
    tx
  }: {
    pluginId: string;
    tx?: DbSession;
  }): Promise<SystemModerationPluginEnableTargetDTO | null> {
    const readOpts = this.readOpts({ tx });
    const { target } = await this.loadEnableTargetCandidates({ pluginId, readOpts });
    return target;
  }

  async listAll({
    tx
  }: {
    tx?: DbSession;
  } = {}): Promise<SystemModerationPluginDomainDTO[]> {
    const readOpts = this.readOpts({ tx });
    // 沿 _id 游标稳定分批全量读取，避免硬截断丢失第 501 条之后最早软删除墓碑的恢复入口，并按 (updateTime desc, _id desc) 排序。
    const rows = await this.findAllByIdCursor({
      projection: SYSTEM_MODERATION_PLUGIN_PROJECTION,
      defaultBatchSize: 200,
      maxBatchSize: 500,
      readOpts
    });

    return rows.sort((a, b) => {
      const aTime = a.updateTime?.getTime() ?? Number.NEGATIVE_INFINITY;
      const bTime = b.updateTime?.getTime() ?? Number.NEGATIVE_INFINITY;
      if (bTime !== aTime) {
        return bTime > aTime ? 1 : -1;
      }
      return b._id > a._id ? 1 : b._id < a._id ? -1 : 0;
    });
  }

  async findEnabled({
    tx
  }: { tx?: DbSession } = {}): Promise<SystemModerationPluginDomainDTO | null> {
    const readOpts = this.readOpts({ tx });

    // 按存量原位冻结索引 { enabled: 1, updateTime: -1 } 走 IXSCAN，同时按任务规范保留 _id: -1 作为小表同时间戳稳定副键。
    const doc = await this.model
      .findOne({ enabled: true, deleted: { $ne: true } }, SYSTEM_MODERATION_PLUGIN_PROJECTION, {
        ...readOpts,
        sort: { updateTime: -1, _id: -1 }
      })
      .lean();

    return this.parseNullable(doc);
  }

  async upsertConfig({
    data,
    tx
  }: {
    data: UpsertSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<SystemModerationPluginDomainDTO> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const parsed = UpsertSystemModerationPluginWriteSchema.parse(data);
    const now = parsed.now ?? new Date();

    const setFields: {
      deleted: boolean;
      updateTime: Date;
      version?: string;
      enabled?: boolean;
      secretsVal?: Record<string, unknown>;
    } = {
      deleted: false,
      updateTime: now
    };
    if (parsed.version !== undefined) {
      setFields.version = parsed.version;
    }
    if (parsed.enabled !== undefined) {
      setFields.enabled = parsed.enabled;
    }
    if (parsed.secretsVal !== undefined) {
      setFields.secretsVal = parsed.secretsVal;
    }

    return this.upsertWithSystemCompat({
      pluginId: parsed.pluginId,
      source: parsed.source,
      setFields,
      unsetFields: {
        deletedAt: 1,
        deletedByTmbId: 1
      },
      setOnInsertFields: parsed.enabled === undefined ? { enabled: false } : undefined,
      now,
      readOpts,
      txOpts
    });
  }

  private async disableEnabledDocsWithTxOpts({
    exceptId,
    exceptDoc,
    now,
    readOpts,
    txOpts
  }: {
    exceptId?: string;
    exceptDoc?: Pick<SystemModerationPluginDomainDTO, '_id' | 'pluginId'>;
    now: Date;
    readOpts: MongoReadOpts;
    txOpts: MongoTxOpts;
  }): Promise<number> {
    const resolvedExceptId = exceptDoc?._id ?? exceptId;
    const exceptObjectId = resolvedExceptId !== undefined ? this.oid(resolvedExceptId) : undefined;
    const enabledFilter: FilterQuery<SystemModerationPluginMongoDoc> =
      exceptObjectId !== undefined
        ? { enabled: true, _id: { $ne: exceptObjectId } }
        : { enabled: true };

    const enabledDocs = await this.model
      .find(enabledFilter, { _id: 1, pluginId: 1, enabled: 1, deleted: 1, updateTime: 1 }, readOpts)
      .lean();

    if (enabledDocs.length === 0) {
      return 0;
    }

    const exceptPluginId =
      exceptDoc !== undefined
        ? exceptDoc.pluginId
        : exceptObjectId !== undefined
          ? await this.model
              .findOne({ _id: exceptObjectId }, { _id: 1, pluginId: 1 }, readOpts)
              .lean()
              .then((doc) => doc?.pluginId)
          : undefined;

    // 按 pluginId 聚合当前未删除的启用记录，与 findEnabled / 无 source enableSingle 的跨来源选主口径保持一致；
    // 停用时仅刷新每个 pluginId 在停用前实际生效的唯一权威行 updateTime，使其继续领先同插件其余记录。
    const activeByPluginId = new Map<string, ModerationDisableCandidate[]>();
    for (const doc of enabledDocs) {
      if (!isActiveEnabledModerationDoc(doc)) continue;
      if (doc.pluginId === exceptPluginId) continue;
      const group = activeByPluginId.get(doc.pluginId);
      if (group !== undefined) {
        group.push(doc);
      } else {
        activeByPluginId.set(doc.pluginId, [doc]);
      }
    }

    const canonicalDocs: ModerationDisableCandidate[] = [];
    for (const group of activeByPluginId.values()) {
      const canonical = pickCanonicalModerationDoc(group);
      if (canonical !== undefined) {
        canonicalDocs.push(canonical);
      }
    }

    let modifiedCount = 0;

    if (canonicalDocs.length > 0) {
      const peerDocs = await this.model
        .find(
          { pluginId: { $in: canonicalDocs.map((doc) => doc.pluginId) } },
          { _id: 1, pluginId: 1, updateTime: 1 },
          readOpts
        )
        .lean();

      for (const canonicalDoc of canonicalDocs) {
        const canonicalId = String(canonicalDoc._id);
        const maxPeerTimeMs = findMaxPeerUpdateTimeMs(
          peerDocs,
          (peer) => peer.pluginId === canonicalDoc.pluginId && String(peer._id) !== canonicalId
        );
        const preservedUpdateTime = resolveOrderPreservingTime({ now, maxPeerTimeMs });
        const result = await this.model.updateOne(
          { _id: canonicalDoc._id, enabled: true },
          { $set: { enabled: false, updateTime: preservedUpdateTime } },
          txOpts
        );
        modifiedCount += result.modifiedCount ?? 0;
      }
    }

    // 其余非权威、已软删除或与 exceptId 同 pluginId 的冗余启用记录只置 enabled: false，不改 updateTime。
    const remainingResult = await this.model.updateMany(
      enabledFilter,
      { $set: { enabled: false } },
      txOpts
    );
    modifiedCount += remainingResult.modifiedCount ?? 0;

    return modifiedCount;
  }

  async disableOthers({ exceptId, tx }: { exceptId: string; tx?: DbSession }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const normalizedExceptId = EntityIdStringSchema.parse(exceptId);
    return this.disableEnabledDocsWithTxOpts({
      exceptId: normalizedExceptId,
      now: new Date(),
      readOpts,
      txOpts
    });
  }

  async disableAll({ tx }: { tx?: DbSession } = {}): Promise<number> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    return this.disableEnabledDocsWithTxOpts({ now: new Date(), readOpts, txOpts });
  }

  private async upsertWithSystemCompat({
    pluginId,
    source,
    setFields,
    unsetFields,
    setOnInsertFields,
    now,
    readOpts,
    txOpts
  }: {
    pluginId: string;
    source?: string;
    setFields: Record<string, unknown>;
    unsetFields?: Record<string, 1>;
    setOnInsertFields?: Record<string, unknown>;
    now: Date;
    readOpts: MongoReadOpts;
    txOpts: MongoTxOpts;
  }): Promise<SystemModerationPluginDomainDTO> {
    const normalizedSource = normalizeModerationPluginSource(source);

    if (normalizedSource === DEFAULT_MODERATION_PLUGIN_SOURCE) {
      // 兼容历史上 source 缺失或为 null 的系统记录：
      // 统一与 findByPluginAndSource 使用同一选主优先级（当前实际启用且未删除记录优先，否则按 updateTime/_id 降序），
      // 确保读、掩码合并、普通编辑与显式启用始终命中同一条权威记录，且停用同插件其余历史别名。
      const compatFilter = buildSourceReadFilter({ pluginId, source: normalizedSource });
      const candidates = await this.model
        .find(compatFilter, { _id: 1, enabled: 1, deleted: 1, updateTime: 1 }, readOpts)
        .lean();
      const target = pickCanonicalModerationDoc(candidates);

      if (target !== undefined) {
        const effectiveNow = resolveOrderPreservingTime({
          now,
          maxPeerTimeMs: findMaxPeerUpdateTimeMs(
            candidates,
            (candidate) => String(candidate._id) !== String(target._id)
          )
        });
        const effectiveSetFields =
          effectiveNow.getTime() !== now.getTime()
            ? {
                ...setFields,
                updateTime: effectiveNow,
                ...(setFields.deletedAt === now ? { deletedAt: effectiveNow } : {})
              }
            : setFields;
        const updateDoc = {
          $set: effectiveSetFields,
          ...(unsetFields !== undefined && Object.keys(unsetFields).length > 0
            ? { $unset: unsetFields }
            : {})
        };
        const updatedExisting = await this.model
          .findOneAndUpdate({ _id: target._id }, updateDoc, {
            ...txOpts,
            returnDocument: 'after',
            projection: SYSTEM_MODERATION_PLUGIN_PROJECTION
          })
          .lean();

        if (updatedExisting !== null) {
          if (setFields.enabled !== undefined) {
            // 显式启用或停用/软删除系统来源插件时同步关停同插件其余历史别名上的启用态，不改 updateTime 与 deleted。
            await this.model.updateMany(
              {
                ...compatFilter,
                _id: { $ne: updatedExisting._id },
                enabled: true
              },
              { $set: { enabled: false } },
              txOpts
            );
          }
          return this.parseRow(updatedExisting);
        }
      }
    }

    return this.upsertRow({
      uniqueKey: {
        pluginId,
        source: normalizedSource
      },
      set: setFields,
      ...(unsetFields !== undefined ? { unset: unsetFields } : {}),
      setOnInsert: {
        ...(setOnInsertFields ?? {}),
        createTime: now
      },
      insertId: createEntityId(),
      projection: SYSTEM_MODERATION_PLUGIN_PROJECTION,
      txOpts
    });
  }

  private async enableSingleAcrossSources({
    pluginId,
    expectedTarget,
    enforceExpectedTarget,
    now,
    readOpts,
    txOpts
  }: {
    pluginId: string;
    expectedTarget?: Pick<SystemModerationPluginEnableTargetDTO, '_id' | 'source' | 'version'> | null;
    enforceExpectedTarget: boolean;
    now: Date;
    readOpts: MongoReadOpts;
    txOpts: MongoTxOpts;
  }): Promise<void> {
    // 未指定 source（如 updateModerationPolicy）时与预检共用同一候选加载与选主逻辑，
    // 既保留已有配置来源（如 team），又在 enforceExpectedTarget 为 true 时原子绑定已校验目标的身份与固定版本。
    const { candidates, target } = await this.loadEnableTargetCandidates({
      pluginId,
      readOpts
    });

    if (
      enforceExpectedTarget &&
      !isSameModerationEnableTarget(target, expectedTarget ?? null)
    ) {
      throw new ModerationEnableTargetChangedError();
    }

    let enabledDoc: Pick<SystemModerationPluginDomainDTO, '_id' | 'pluginId'>;
    if (target !== null) {
      const enableNow = resolveOrderPreservingTime({
        now,
        maxPeerTimeMs: findMaxPeerUpdateTimeMs(
          candidates,
          (candidate) => candidate._id !== target._id
        )
      });
      const updateFilter: FilterQuery<SystemModerationPluginMongoDoc> = {
        _id: this.oid(target._id),
        ...(enforceExpectedTarget && expectedTarget !== undefined && expectedTarget !== null
          ? expectedTarget.version !== undefined
            ? { version: expectedTarget.version }
            : { version: null }
          : {})
      };
      const updated = await this.model
        .findOneAndUpdate(
          updateFilter,
          {
            $set: {
              enabled: true,
              deleted: false,
              updateTime: enableNow
            },
            $unset: {
              deletedAt: 1,
              deletedByTmbId: 1
            }
          },
          {
            ...txOpts,
            returnDocument: 'after',
            projection: SYSTEM_MODERATION_PLUGIN_PROJECTION
          }
        )
        .lean();
      if (updated === null && enforceExpectedTarget) {
        throw new ModerationEnableTargetChangedError();
      }
      enabledDoc = this.parseRow(updated);
    } else {
      enabledDoc = await this.upsertWithSystemCompat({
        pluginId,
        source: DEFAULT_MODERATION_PLUGIN_SOURCE,
        setFields: {
          enabled: true,
          deleted: false,
          updateTime: now
        },
        unsetFields: {
          deletedAt: 1,
          deletedByTmbId: 1
        },
        now,
        readOpts,
        txOpts
      });
    }

    await this.disableEnabledDocsWithTxOpts({ exceptDoc: enabledDoc, now, readOpts, txOpts });
  }

  async enableSingle({
    data,
    tx
  }: {
    data: EnableSingleSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const parsed = EnableSingleSystemModerationPluginWriteSchema.parse(data);
    const now = parsed.now ?? new Date();
    const explicitSource = parsed.source?.trim();

    if (explicitSource !== undefined && explicitSource.length > 0) {
      const enabledDoc = await this.upsertWithSystemCompat({
        pluginId: parsed.pluginId,
        source: explicitSource,
        setFields: {
          enabled: true,
          deleted: false,
          updateTime: now
        },
        unsetFields: {
          deletedAt: 1,
          deletedByTmbId: 1
        },
        now,
        readOpts,
        txOpts
      });
      await this.disableEnabledDocsWithTxOpts({ exceptDoc: enabledDoc, now, readOpts, txOpts });
      return;
    }

    await this.enableSingleAcrossSources({
      pluginId: parsed.pluginId,
      enforceExpectedTarget: false,
      now,
      readOpts,
      txOpts
    });
  }

  async enableSingleIfMatchTarget({
    data,
    tx
  }: {
    data: EnableSingleIfMatchTargetSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const parsed = EnableSingleIfMatchTargetSystemModerationPluginWriteSchema.parse(data);
    await this.enableSingleAcrossSources({
      pluginId: parsed.pluginId,
      expectedTarget: parsed.expectedTarget,
      enforceExpectedTarget: true,
      now: parsed.now ?? new Date(),
      readOpts,
      txOpts
    });
  }

  async softDelete({
    data,
    tx
  }: {
    data: SoftDeleteSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<SystemModerationPluginDomainDTO> {
    const txOpts = this.txOpts(tx);
    const readOpts = this.readOpts({ tx, forcePrimary: true });
    const parsed = SoftDeleteSystemModerationPluginWriteSchema.parse(data);
    const now = parsed.now ?? new Date();

    const setFields: {
      deleted: boolean;
      enabled: boolean;
      deletedAt: Date;
      updateTime: Date;
      deletedByTmbId?: string;
    } = {
      deleted: true,
      enabled: false,
      deletedAt: now,
      updateTime: now
    };
    if (parsed.deletedByTmbId !== undefined) {
      setFields.deletedByTmbId = parsed.deletedByTmbId;
    }

    return this.upsertWithSystemCompat({
      pluginId: parsed.pluginId,
      source: parsed.source,
      setFields,
      now,
      readOpts,
      txOpts
    });
  }

  async restoreDeleted({
    data,
    tx
  }: {
    data: RestoreSystemModerationPluginWriteInput;
    tx?: DbSession;
  }): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsed = RestoreSystemModerationPluginWriteSchema.parse(data);
    const dedupedIds = dedupeNonEmptyStrings(parsed.pluginIds);
    if (dedupedIds.length === 0) {
      return 0;
    }

    const normalizedSource = normalizeModerationPluginSource(parsed.source);
    const now = parsed.now ?? new Date();

    const filter: FilterQuery<SystemModerationPluginMongoDoc> =
      normalizedSource === DEFAULT_MODERATION_PLUGIN_SOURCE
        ? {
            pluginId: { $in: dedupedIds },
            deleted: true,
            $or: SYSTEM_SOURCE_COMPAT_OR
          }
        : {
            pluginId: { $in: dedupedIds },
            deleted: true,
            source: normalizedSource
          };

    const result = await this.model.updateMany(
      filter,
      {
        $set: { deleted: false, enabled: false, updateTime: now },
        $unset: { deletedAt: 1, deletedByTmbId: 1 }
      },
      txOpts
    );

    return result.modifiedCount ?? 0;
  }
}
