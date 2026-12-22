import z from 'zod';
import type { FilterQuery, UpdateQuery, UpdateWithAggregationPipeline } from 'mongoose';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { MongoRepositoryBase } from '../../../mongo/base';
import { buildEqOrInFilter, normalizeMongoNumericFields } from '../../../mongo/query';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateSystemPluginToolWriteSchema,
  SystemPluginToolReadSchema,
  UpdateSystemPluginToolChildrenWriteSchema,
  UpsertSystemPluginToolOrdersWriteSchema,
  UpsertSystemPluginToolWriteSchema,
  encodeSystemPluginToolStatus,
  type CreateSystemPluginToolWriteInput,
  type SystemPluginToolCustomConfigDTO,
  type SystemPluginToolDTO,
  type SystemPluginToolRepository,
  type UpdateSystemPluginToolChildrenWriteInput,
  type UpsertSystemPluginToolOrdersWriteInput,
  type UpsertSystemPluginToolWriteInput
} from '../repo.type';
import { systemPluginToolMongoCollection, type SystemPluginToolMongoDoc } from './schema';

const SYSTEM_PLUGIN_TOOL_PROJECTION = {
  _id: 1,
  pluginId: 1,
  status: 1,
  originCost: 1,
  currentCost: 1,
  hasTokenFee: 1,
  pluginOrder: 1,
  systemKeyCost: 1,
  customConfig: 1,
  secretsVal: 1,
  inputListVal: 1,
  promoteTags: 1,
  hideTags: 1
} as const;

const SYSTEM_PLUGIN_TOOL_LIST_BATCH_SIZE = 500;
const RESTORE_OFFLINE_PREFIX_CHUNK_SIZE = 100;
// 与 repo.type.ts 中 LEGACY_DECIMAL_NUMBER_RE 保持单一语义对齐，供服务端历史数值字符串查询/聚合复用。
const LEGACY_DECIMAL_NUMBER_PATTERN = '^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?$';

const SYSTEM_PLUGIN_TOOL_NUMERIC_FIELDS = [
  'status',
  'originCost',
  'currentCost',
  'systemKeyCost',
  'pluginOrder'
] as const;

// Mongo 读边界统一先将 Decimal128/Long/Int32/Double 等 BSON 数值对象归一为 JS number，
// 使逐条/批量 DTO 读取与聚合结果复用完全一致的数值规则，同时保持 repo.type.ts 零驱动依赖。
const MongoSystemPluginToolReadSchema = z.preprocess(
  (doc) => normalizeMongoNumericFields(doc, SYSTEM_PLUGIN_TOOL_NUMERIC_FIELDS),
  SystemPluginToolReadSchema
);

const MinPluginOrderBucketSchema = z.preprocess(
  (row) => normalizeMongoNumericFields(row, ['minOrder']),
  z.object({
    minOrder: z
      .number()
      .finite()
      .transform((val) => (val === 0 ? 0 : val))
  })
);

const stripUndefinedCustomConfig = (
  customConfig: SystemPluginToolCustomConfigDTO
): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  if (customConfig.name !== undefined) result.name = customConfig.name;
  if (customConfig.avatar !== undefined) result.avatar = customConfig.avatar;
  if (customConfig.intro !== undefined) result.intro = customConfig.intro;
  if (customConfig.version !== undefined) result.version = customConfig.version;
  if (customConfig.tags !== undefined) result.tags = customConfig.tags;
  if (customConfig.associatedPluginId !== undefined) {
    result.associatedPluginId = customConfig.associatedPluginId;
  }
  if (customConfig.userGuide !== undefined) result.userGuide = customConfig.userGuide;
  if (customConfig.author !== undefined) result.author = customConfig.author;
  return result;
};

type SystemPluginToolScalarSetDoc = {
  status?: number;
  originCost?: number;
  currentCost?: number;
  hasTokenFee?: boolean;
  systemKeyCost?: number;
  pluginOrder?: number;
  promoteTags?: string[] | null;
  hideTags?: string[] | null;
  secretsVal?: Record<string, unknown> | null;
};

const buildPatchParts = (
  parsed: ReturnType<typeof UpsertSystemPluginToolWriteSchema.parse>
): {
  setDoc: SystemPluginToolScalarSetDoc;
  customConfigPatch?: Record<string, unknown>;
} => {
  const setDoc: SystemPluginToolScalarSetDoc = {};
  if (parsed.status !== undefined) {
    setDoc.status = encodeSystemPluginToolStatus(parsed.status);
  }
  if (parsed.originCost !== undefined) {
    setDoc.originCost = parsed.originCost;
  }
  if (parsed.currentCost !== undefined) {
    setDoc.currentCost = parsed.currentCost;
  }
  if (parsed.hasTokenFee !== undefined) {
    setDoc.hasTokenFee = parsed.hasTokenFee;
  }
  if (parsed.systemKeyCost !== undefined) {
    setDoc.systemKeyCost = parsed.systemKeyCost;
  }
  if (parsed.pluginOrder !== undefined) {
    setDoc.pluginOrder = parsed.pluginOrder;
  }
  if (parsed.promoteTags !== undefined) {
    setDoc.promoteTags = parsed.promoteTags;
  }
  if (parsed.hideTags !== undefined) {
    setDoc.hideTags = parsed.hideTags;
  }
  if (parsed.secretsVal !== undefined) {
    setDoc.secretsVal = parsed.secretsVal;
  }
  const strippedCustomConfig =
    parsed.customConfig !== undefined ? stripUndefinedCustomConfig(parsed.customConfig) : undefined;
  return {
    setDoc,
    ...(strippedCustomConfig && Object.keys(strippedCustomConfig).length > 0
      ? { customConfigPatch: strippedCustomConfig }
      : {})
  };
};

const buildDefaultSetOnInsertDoc = (
  excludedFields: ReadonlySet<string>
): Record<string, unknown> => {
  const defaults: Record<string, unknown> = {};
  if (!excludedFields.has('status')) {
    defaults.status = encodeSystemPluginToolStatus(PluginStatusEnum.Normal);
  }
  if (!excludedFields.has('originCost')) {
    defaults.originCost = 0;
  }
  if (!excludedFields.has('currentCost')) {
    defaults.currentCost = 0;
  }
  if (!excludedFields.has('hasTokenFee')) {
    defaults.hasTokenFee = false;
  }
  if (!excludedFields.has('systemKeyCost')) {
    defaults.systemKeyCost = 0;
  }
  return defaults;
};

/**
 * 构造 `customConfig` 原子局部合并更新管道：
 * - 已有文档 `customConfig` 为对象时用 `$mergeObjects` 仅覆盖本次提交子键，完整保留历史附加键（如 `toolDescription`）；
 * - 历史 `customConfig` 缺失、`null` 或非对象脏值时安全初始化为新子对象，避免点路径 `$set` 触发 MongoDB 28（PathNotViable）；
 * - 所有外部字段值一律以 `$literal` 包裹，防止 `$` 前缀被误解析为聚合表达式路径；
 * - upsert 新建路径通过 `$_id` 缺失判定仅在插入时补全默认字段，绝不篡改已有文档。
 */
const buildMergedCustomConfigUpdatePipeline = ({
  setDoc,
  customConfigPatch,
  includeInsertDefaults
}: {
  setDoc: SystemPluginToolScalarSetDoc;
  customConfigPatch: Record<string, unknown>;
  includeInsertDefaults: boolean;
}): UpdateWithAggregationPipeline => {
  const setStage: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(setDoc)) {
    setStage[key] = { $literal: value };
  }

  setStage.customConfig = {
    $cond: {
      if: { $eq: [{ $type: '$customConfig' }, 'object'] },
      then: {
        $mergeObjects: ['$customConfig', { $literal: customConfigPatch }]
      },
      else: { $literal: customConfigPatch }
    }
  };

  if (includeInsertDefaults) {
    const defaults = buildDefaultSetOnInsertDoc(new Set(Object.keys(setDoc)));
    for (const [key, defaultValue] of Object.entries(defaults)) {
      setStage[key] = {
        $cond: {
          if: { $eq: [{ $type: '$_id' }, 'missing'] },
          then: defaultValue,
          else: `$${key}`
        }
      };
    }
  }

  return [{ $set: setStage }];
};

/** SystemPluginTool 仓储的 MongoDB 策略实现（Phase 1A Mongo 先行收口）。 */
export class MongoSystemPluginToolRepository
  extends MongoRepositoryBase<SystemPluginToolMongoDoc, typeof MongoSystemPluginToolReadSchema>
  implements SystemPluginToolRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: systemPluginToolMongoCollection,
      readSchema: MongoSystemPluginToolReadSchema,
      runtime
    });
  }

  async findByPluginId({
    pluginId,
    tx,
    useReadReplica
  }: { pluginId: string } & DbReadOptions): Promise<SystemPluginToolDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (pluginId.length === 0) {
      return null;
    }

    const doc = await this.model
      .findOne({ pluginId }, SYSTEM_PLUGIN_TOOL_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc);
  }

  async findByPluginIds({
    pluginIds,
    tx,
    useReadReplica
  }: { pluginIds: readonly string[] } & DbReadOptions): Promise<SystemPluginToolDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueIds = dedupeNonEmptyStrings(pluginIds);
    if (uniqueIds.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: uniqueIds,
      buildFilter: (pluginIdFilter) => ({ pluginId: pluginIdFilter }),
      projection: SYSTEM_PLUGIN_TOOL_PROJECTION,
      readOpts
    });
  }

  async listAll({ tx, useReadReplica }: DbReadOptions = {}): Promise<SystemPluginToolDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    return this.findAllByIdCursor({
      projection: SYSTEM_PLUGIN_TOOL_PROJECTION,
      defaultBatchSize: SYSTEM_PLUGIN_TOOL_LIST_BATCH_SIZE,
      maxBatchSize: SYSTEM_PLUGIN_TOOL_LIST_BATCH_SIZE,
      readOpts
    });
  }

  async findMinPluginOrder({ tx, useReadReplica }: DbReadOptions = {}): Promise<number | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    // 将 BSON 数值（含 Decimal128）或已校验十进制字符串统一转为有限 double，溢出/NaN/Infinity 归约为 0，
    // 确保服务端 $min 与 Mongo 读边界（normalizeMongoNumericFields + parseLegacyPersistedFiniteNumber）完全对称。
    const buildFiniteDoubleOrZeroExpr = (inputExpr: unknown) => ({
      $let: {
        vars: {
          converted: {
            $convert: {
              input: inputExpr,
              to: 'double',
              onError: null,
              onNull: null
            }
          }
        },
        in: {
          $cond: {
            if: {
              $and: [
                { $ne: ['$$converted', null] },
                { $gt: ['$$converted', Number.NEGATIVE_INFINITY] },
                { $lt: ['$$converted', Number.POSITIVE_INFINITY] }
              ]
            },
            then: '$$converted',
            else: 0
          }
        }
      }
    });

    const effectiveOrderExpr = {
      $switch: {
        branches: [
          {
            case: { $isNumber: '$pluginOrder' },
            then: buildFiniteDoubleOrZeroExpr('$pluginOrder')
          },
          {
            case: { $eq: [{ $type: '$pluginOrder' }, 'string'] },
            then: {
              $let: {
                vars: {
                  trimmed: { $trim: { input: '$pluginOrder' } }
                },
                in: {
                  $cond: {
                    if: {
                      $regexMatch: {
                        input: '$$trimmed',
                        regex: LEGACY_DECIMAL_NUMBER_PATTERN
                      }
                    },
                    then: buildFiniteDoubleOrZeroExpr('$$trimmed'),
                    else: 0
                  }
                }
              }
            }
          }
        ],
        default: 0
      }
    };

    const rows = await this.model.aggregate(
      [
        {
          $group: {
            _id: null,
            minOrder: { $min: effectiveOrderExpr }
          }
        }
      ],
      readOpts
    );

    const first = rows[0];
    if (!first) {
      return null;
    }
    return MinPluginOrderBucketSchema.parse(first).minOrder;
  }

  async create({
    data,
    tx
  }: { data: CreateSystemPluginToolWriteInput } & DbWriteOptions): Promise<SystemPluginToolDTO> {
    const txOpts = this.txOpts(tx);
    const parsed = CreateSystemPluginToolWriteSchema.parse(data);

    const doc: Omit<SystemPluginToolMongoDoc, '_id'> = {
      pluginId: parsed.pluginId,
      status: encodeSystemPluginToolStatus(parsed.status),
      originCost: parsed.originCost,
      currentCost: parsed.currentCost,
      hasTokenFee: parsed.hasTokenFee,
      systemKeyCost: parsed.systemKeyCost,
      ...(parsed.pluginOrder !== undefined ? { pluginOrder: parsed.pluginOrder } : {}),
      ...(parsed.promoteTags !== undefined ? { promoteTags: parsed.promoteTags } : {}),
      ...(parsed.hideTags !== undefined ? { hideTags: parsed.hideTags } : {}),
      ...(parsed.secretsVal !== undefined ? { secretsVal: parsed.secretsVal } : {}),
      ...(parsed.customConfig !== undefined
        ? { customConfig: stripUndefinedCustomConfig(parsed.customConfig) }
        : {})
    };

    return this.createOne({ doc, txOpts });
  }

  async updateByPluginId({
    pluginId,
    data,
    tx
  }: {
    pluginId: string;
    data: UpsertSystemPluginToolWriteInput;
  } & DbWriteOptions): Promise<{ matchedCount: number; modifiedCount: number }> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertSystemPluginToolWriteSchema.parse(data);
    if (pluginId.length === 0) {
      return { matchedCount: 0, modifiedCount: 0 };
    }

    const { setDoc, customConfigPatch } = buildPatchParts(parsed);
    if (Object.keys(setDoc).length === 0 && customConfigPatch === undefined) {
      const existing = await this.model.findOne({ pluginId }, { _id: 1 }, txOpts).lean();
      return { matchedCount: existing !== null ? 1 : 0, modifiedCount: 0 };
    }

    const res =
      customConfigPatch !== undefined
        ? await this.model.updateOne(
            { pluginId },
            buildMergedCustomConfigUpdatePipeline({
              setDoc,
              customConfigPatch,
              includeInsertDefaults: false
            }),
            txOpts
          )
        : await this.model.updateOne({ pluginId }, { $set: setDoc }, txOpts);

    return {
      matchedCount: res.matchedCount ?? 0,
      modifiedCount: res.modifiedCount ?? 0
    };
  }

  async upsertByPluginId({
    pluginId,
    data,
    tx
  }: {
    pluginId: string;
    data: UpsertSystemPluginToolWriteInput;
  } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertSystemPluginToolWriteSchema.parse(data);
    if (pluginId.length === 0) {
      return;
    }

    const { setDoc, customConfigPatch } = buildPatchParts(parsed);
    if (customConfigPatch !== undefined) {
      await this.withUniqueConflict(() =>
        this.model.updateOne(
          { pluginId },
          buildMergedCustomConfigUpdatePipeline({
            setDoc,
            customConfigPatch,
            includeInsertDefaults: true
          }),
          { ...txOpts, upsert: true }
        )
      );
      return;
    }

    const setKeys = new Set(Object.keys(setDoc));
    const setOnInsertDoc = buildDefaultSetOnInsertDoc(setKeys);

    const updateDoc: UpdateQuery<SystemPluginToolMongoDoc> = {
      ...(setKeys.size > 0 ? { $set: setDoc } : {}),
      ...(Object.keys(setOnInsertDoc).length > 0 ? { $setOnInsert: setOnInsertDoc } : {})
    };

    await this.withUniqueConflict(() =>
      this.model.updateOne({ pluginId }, updateDoc, { ...txOpts, upsert: true })
    );
  }

  async updateChildrenByParentPrefix({
    parentPluginId,
    data,
    tx
  }: {
    parentPluginId: string;
    data: UpdateSystemPluginToolChildrenWriteInput;
  } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateSystemPluginToolChildrenWriteSchema.parse(data);
    if (parentPluginId.length === 0) {
      return 0;
    }

    const setDoc: { status?: number; secretsVal?: Record<string, unknown> | null } = {};
    if (parsed.status !== undefined) {
      setDoc.status = encodeSystemPluginToolStatus(parsed.status);
    }
    if (parsed.secretsVal !== undefined) {
      setDoc.secretsVal = parsed.secretsVal;
    }
    if (Object.keys(setDoc).length === 0) {
      return 0;
    }

    const res = await this.model.updateMany(
      { pluginId: { $regex: `^${replaceRegChars(parentPluginId)}/` } },
      { $set: setDoc },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async upsertPluginOrders({
    data,
    tx
  }: { data: UpsertSystemPluginToolOrdersWriteInput } & DbWriteOptions): Promise<void> {
    const txOpts = this.txOpts(tx);
    const parsed = UpsertSystemPluginToolOrdersWriteSchema.parse(data);
    if (parsed.plugins.length === 0) {
      return;
    }

    const dedupedByPluginId = new Map<string, number>();
    for (const plugin of parsed.plugins) {
      dedupedByPluginId.set(plugin.pluginId, plugin.pluginOrder);
    }

    const defaultInsertFields = buildDefaultSetOnInsertDoc(new Set(['pluginOrder']));

    await this.bulkUpsertChunked({
      operations: Array.from(dedupedByPluginId.entries()).map(([pluginId, pluginOrder]) => ({
        filter: { pluginId },
        update: {
          $set: { pluginOrder },
          $setOnInsert: defaultInsertFields
        }
      })),
      uniqueKeyFields: ['pluginId'],
      retryMode: 'all',
      txOpts
    });
  }

  async removeTagFromAll({ tagId, tx }: { tagId: string } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    if (tagId.length === 0) {
      return 0;
    }

    // 历史脏行 customConfig.tags 可能缺失、为 null 或非数组；用 $type: 'array' 守卫避免 Mongo $pull 报错 16837。
    const res = await this.model.updateMany(
      {
        $and: [{ 'customConfig.tags': { $type: 'array' } }, { 'customConfig.tags': tagId }]
      },
      {
        $pull: {
          'customConfig.tags': tagId
        }
      },
      txOpts
    );
    return res.modifiedCount ?? 0;
  }

  async clearAssociatedPluginIds({
    associatedPluginIds,
    tx
  }: { associatedPluginIds: readonly string[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const uniqueIds = dedupeNonEmptyStrings(associatedPluginIds);
    if (uniqueIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const res = await this.model.updateMany(
        { 'customConfig.associatedPluginId': buildEqOrInFilter(chunk) },
        { $unset: { 'customConfig.associatedPluginId': '' } },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }

  async countByAssociatedPluginIds({
    associatedPluginIds,
    tx,
    useReadReplica
  }: { associatedPluginIds: readonly string[] } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueIds = dedupeNonEmptyStrings(associatedPluginIds);
    if (uniqueIds.length === 0) {
      return 0;
    }

    let total = 0;
    for (const chunk of this.chunkBatch(uniqueIds)) {
      total += await this.model.countDocuments(
        { 'customConfig.associatedPluginId': buildEqOrInFilter(chunk) },
        readOpts
      );
    }
    return total;
  }

  async restoreOfflineByPluginPrefixes({
    pluginPrefixes,
    tx
  }: { pluginPrefixes: readonly string[] } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const uniquePrefixes = dedupeNonEmptyStrings(pluginPrefixes);
    if (uniquePrefixes.length === 0) {
      return 0;
    }

    const offlineCode = encodeSystemPluginToolStatus(PluginStatusEnum.Offline);
    const normalCode = encodeSystemPluginToolStatus(PluginStatusEnum.Normal);

    // 与 decodeSystemPluginToolStatus 严格对称：除规范数字 3 外，同时匹配历史十进制字符串状态码（如 "3"、" 3 "）；
    // 必须把 $type === 'string' 放在 $expr 的 $cond 短路内，避免查询规划器重排导致 $trim 收到非字符串 BSON 值报错。
    const offlineStatusFilter: FilterQuery<SystemPluginToolMongoDoc> = {
      $or: [
        { status: offlineCode },
        {
          $expr: {
            $cond: {
              if: { $eq: [{ $type: '$status' }, 'string'] },
              then: {
                $let: {
                  vars: { trimmed: { $trim: { input: '$status' } } },
                  in: {
                    $and: [
                      {
                        $regexMatch: {
                          input: '$$trimmed',
                          regex: LEGACY_DECIMAL_NUMBER_PATTERN
                        }
                      },
                      {
                        $eq: [
                          {
                            $convert: {
                              input: '$$trimmed',
                              to: 'double',
                              onError: null,
                              onNull: null
                            }
                          },
                          offlineCode
                        ]
                      }
                    ]
                  }
                }
              },
              else: false
            }
          }
        }
      ]
    };

    let modified = 0;
    for (const chunk of this.chunkBatch(uniquePrefixes, RESTORE_OFFLINE_PREFIX_CHUNK_SIZE)) {
      const res = await this.model.updateMany(
        {
          $and: [
            {
              $or: [
                { pluginId: buildEqOrInFilter(chunk) },
                ...chunk.map((prefix) => ({
                  pluginId: { $regex: `^${replaceRegChars(prefix)}/` }
                }))
              ]
            },
            offlineStatusFilter
          ]
        },
        {
          $set: { status: normalCode }
        },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }
}
