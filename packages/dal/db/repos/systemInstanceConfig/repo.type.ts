import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import {
  SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
  SystemInstanceConfigScopeKeySchema,
  SystemInstanceConfigUpdatedBySchema,
  type SystemInstanceConfigDomainKey,
  type SystemInstanceConfigScopeKey
} from '@fastgpt/global/common/system/config/schema';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { fallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import { PersistedDateSchema, nullishToDefault } from '../../parse';
import type { DbSession } from '../../types';

/** 并发首建 `instanceId` 作用域的固定 24-hex 竞争主键。 */
export const SYSTEM_INSTANCE_ID_DOC_ID = '000000000000000000000001';
/** 并发首建 `license` 作用域的固定 24-hex 竞争主键。 */
export const SYSTEM_LICENSE_DOC_ID = '000000000000000000000002';

/** 持久化读路径兼容历史可空字段与未来新增 actor 值（未知操作者降级为 system）。 */
export const SystemInstanceConfigUpdatedByReadSchema = z.object({
  userId: optionalNullToUndefined(z.string()),
  actor: fallbackEnum(['admin', 'migration', 'system'], 'system'),
  username: optionalNullToUndefined(z.string())
});
export type SystemInstanceConfigUpdatedByDTO = z.infer<
  typeof SystemInstanceConfigUpdatedByReadSchema
>;

/** 兼容标准 24-hex 实体主键以及开发期极早期以域名字符串充当 `_id` 的遗留文档。 */
const SystemInstanceConfigIdSchema = z.union([EntityIdSchema, z.string().min(1)]);
/** WriteSchema 专用主键入参校验：保持 `z.input` 为 `string`（24-hex 自动转小写，兼容历史非 24-hex 字符串主键）。 */
const SystemInstanceConfigWriteIdSchema = z.union([EntityIdStringSchema, z.string().min(1)]);
const OverridesRecordSchema = z.record(z.string(), z.unknown());

const RESERVED_OVERRIDE_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/** 校验 `overrides` 局部点分路径段合法性，拒绝空段、`$` 操作符前缀与原型污染保留字。 */
export const isValidOverrideDotPath = (rawKey: string): boolean => {
  const key = rawKey.startsWith('overrides.') ? rawKey.slice('overrides.'.length) : rawKey;
  if (key.length === 0) return false;
  return key
    .split('.')
    .every(
      (segment) =>
        segment.length > 0 &&
        !segment.startsWith('$') &&
        !RESERVED_OVERRIDE_PATH_SEGMENTS.has(segment)
    );
};

export const OverrideDotPathKeySchema = z
  .string()
  .min(1)
  .refine(isValidOverrideDotPath, 'Invalid override dot-path key');

const PatchOverridesRecordSchema = z.record(OverrideDotPathKeySchema, z.unknown());
/** 读取业务/辅助域配置时保留可能损坏的非对象根值（如 string/array/null），交由上层执行 fail-closed 与管理端修复；仅缺字段（undefined）归为空对象。 */
const PersistedOverridesReadSchema = z
  .unknown()
  .optional()
  .transform((value) => (value === undefined ? {} : value));

/**
 * 兼容历史持久化中 `explicitDefaultPaths` 为非数组（如字符串）或含非字符串元素的情况：
 * 与管理端保存口径一致，非数组归为空列表，数组仅保留其中的字符串标记；写入侧仍走严格 `z.array(z.string())`。
 */
const PersistedExplicitDefaultPathsReadSchema = z
  .unknown()
  .optional()
  .transform((value): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  );

/** SystemInstanceConfig 完整域文档读路径归一化 Schema。 */
export const SystemInstanceConfigDomainReadSchema = z.object({
  _id: SystemInstanceConfigIdSchema,
  domain: SystemInstanceConfigScopeKeySchema,
  schemaVersion: nullishToDefault(z.number().int(), SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION),
  revision: nullishToDefault(z.number().int().min(0), 0),
  overrides: PersistedOverridesReadSchema,
  explicitDefaultPaths: PersistedExplicitDefaultPathsReadSchema,
  updatedBy: optionalNullToUndefined(SystemInstanceConfigUpdatedByReadSchema),
  createdAt: optionalNullToUndefined(PersistedDateSchema),
  updatedAt: optionalNullToUndefined(PersistedDateSchema)
});
export type SystemInstanceConfigDomainDTO = z.infer<typeof SystemInstanceConfigDomainReadSchema>;

/** 轮询版本元数据轻量投影 DTO。 */
export const SystemInstanceConfigScopeVersionReadSchema = z.object({
  _id: SystemInstanceConfigIdSchema,
  domain: SystemInstanceConfigScopeKeySchema,
  revision: nullishToDefault(z.number().int().min(0), 0)
});
export type SystemInstanceConfigScopeVersionDTO = z.infer<
  typeof SystemInstanceConfigScopeVersionReadSchema
>;

/** 仅读取 overrides 与版本的轻量投影 DTO（用于轮询授权快照等热路径）。 */
export const SystemInstanceConfigOverridesReadSchema = z.object({
  _id: SystemInstanceConfigIdSchema,
  domain: SystemInstanceConfigScopeKeySchema,
  revision: nullishToDefault(z.number().int().min(0), 0),
  overrides: PersistedOverridesReadSchema
});
export type SystemInstanceConfigOverridesDTO = z.infer<
  typeof SystemInstanceConfigOverridesReadSchema
>;

/**
 * 历史/迁移原始文档读取 Schema：保留缺失 `revision`（`undefined`）、旧 scope 名、
 * 以及待迁移诊断/校验的原始 `overrides` 与 `explicitDefaultPaths` 形态。
 */
export const SystemInstanceConfigRawDocReadSchema = z.object({
  _id: SystemInstanceConfigIdSchema,
  domain: optionalNullToUndefined(z.string()),
  schemaVersion: optionalNullToUndefined(z.number()),
  revision: optionalNullToUndefined(z.number()),
  overrides: z.unknown().optional(),
  explicitDefaultPaths: z.unknown().optional(),
  updatedBy: z.unknown().optional(),
  createdAt: optionalNullToUndefined(PersistedDateSchema),
  updatedAt: optionalNullToUndefined(PersistedDateSchema)
});
export type SystemInstanceConfigRawDocDTO = z.infer<typeof SystemInstanceConfigRawDocReadSchema>;

export const CreateSystemInstanceConfigWriteSchema = z.object({
  domain: SystemInstanceConfigScopeKeySchema,
  revision: z.number().int().min(0).optional(),
  schemaVersion: z.number().int().optional(),
  overrides: OverridesRecordSchema,
  explicitDefaultPaths: z.array(z.string()).default([]),
  updatedBy: SystemInstanceConfigUpdatedBySchema.optional(),
  createdAt: PersistedDateSchema.optional(),
  updatedAt: PersistedDateSchema.optional()
});
export type CreateSystemInstanceConfigWriteInput = z.input<
  typeof CreateSystemInstanceConfigWriteSchema
>;

export const UpdateDomainByRevisionCasWriteSchema = z.object({
  id: SystemInstanceConfigWriteIdSchema.optional(),
  domain: SystemInstanceConfigScopeKeySchema,
  expectedRevision: z.number().int().min(0),
  overrides: OverridesRecordSchema,
  explicitDefaultPaths: z.array(z.string()),
  updatedBy: SystemInstanceConfigUpdatedBySchema.optional(),
  now: PersistedDateSchema.optional()
});
export type UpdateDomainByRevisionCasWriteInput = z.input<
  typeof UpdateDomainByRevisionCasWriteSchema
>;

export const UpsertDomainOverridesWriteSchema = z.object({
  fixedId: SystemInstanceConfigWriteIdSchema.optional(),
  domain: SystemInstanceConfigScopeKeySchema,
  mode: strictEnum(['replace', 'patch'], {
    reason: 'DAL 覆盖写入模式契约强校验'
  }).default('replace'),
  overrides: OverridesRecordSchema.optional(),
  patchEntries: PatchOverridesRecordSchema.optional(),
  unsetOverrideKeys: z.array(OverrideDotPathKeySchema).optional(),
  updatedBy: SystemInstanceConfigUpdatedBySchema.optional(),
  upsertIfMissing: z.boolean().default(true)
});
export type UpsertDomainOverridesWriteInput = z.input<typeof UpsertDomainOverridesWriteSchema>;

export const EnsureFixedFieldIfMissingWriteSchema = z.object({
  id: SystemInstanceConfigWriteIdSchema,
  domain: SystemInstanceConfigScopeKeySchema,
  overrideKey: OverrideDotPathKeySchema,
  value: z.string()
});
export type EnsureFixedFieldIfMissingWriteInput = z.input<
  typeof EnsureFixedFieldIfMissingWriteSchema
>;

export const CompareAndSetOverridesByRevisionWriteSchema = z.object({
  id: SystemInstanceConfigWriteIdSchema.optional(),
  fixedInsertId: SystemInstanceConfigWriteIdSchema.optional(),
  domain: SystemInstanceConfigScopeKeySchema,
  expectedRevision: z.number().int().min(0).optional(),
  matchMissingRevision: z.boolean().default(false),
  setEntries: PatchOverridesRecordSchema.optional(),
  unsetOverrideKeys: z.array(OverrideDotPathKeySchema).optional(),
  upsertOnInsert: z.boolean().default(false)
});
export type CompareAndSetOverridesByRevisionWriteInput = z.input<
  typeof CompareAndSetOverridesByRevisionWriteSchema
>;

export const UpdateRawSystemInstanceConfigCasWriteSchema = z.object({
  id: SystemInstanceConfigWriteIdSchema,
  domain: z.string().min(1).optional(),
  expectedRevision: z.number().optional(),
  matchMissingRevision: z.boolean().default(false),
  /** 迁移专用 CAS 写入承接旧集合已诊断的非对象历史根值，日常保存走严格 OverridesRecordSchema。 */
  setOverrides: z.unknown().optional(),
  setPatchEntries: PatchOverridesRecordSchema.optional(),
  explicitDefaultPaths: z.array(z.string()).optional(),
  updatedBy: SystemInstanceConfigUpdatedBySchema.optional(),
  updatedAt: PersistedDateSchema.optional()
});
export type UpdateRawSystemInstanceConfigCasWriteInput = z.input<
  typeof UpdateRawSystemInstanceConfigCasWriteSchema
>;

export const UpsertRawDomainIfMissingWriteSchema = z.object({
  domain: z.string().min(1),
  schemaVersion: z.number().int().default(SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION),
  revision: z.number().int().min(0).default(1),
  /** 迁移专用首建写入承接旧 `systemConfigs` Mixed 根值（含非对象历史损坏值）以保留告警与管理员修复路径。 */
  overrides: z.unknown(),
  explicitDefaultPaths: z.array(z.string()).optional(),
  updatedBy: SystemInstanceConfigUpdatedBySchema.optional(),
  createdAt: PersistedDateSchema.optional(),
  updatedAt: PersistedDateSchema.optional()
});
export type UpsertRawDomainIfMissingWriteInput = z.input<
  typeof UpsertRawDomainIfMissingWriteSchema
>;

export type SystemInstanceConfigRepository = {
  /** 从主库读取单个域的完整配置文档。 */
  findByDomain: (params: {
    domain: SystemInstanceConfigScopeKey;
    tx?: DbSession;
  }) => Promise<SystemInstanceConfigDomainDTO | null>;

  /** 从主库读取单个域的轻量 overrides 与版本信息。 */
  findOverridesByDomain: (params: {
    domain: SystemInstanceConfigScopeKey;
    tx?: DbSession;
  }) => Promise<SystemInstanceConfigOverridesDTO | null>;

  /** 从主库批量读取指定作用域集合的权威 overrides 与版本投影（单行 Fail-Fast）。 */
  findOverridesByDomains: (params: {
    domains: readonly SystemInstanceConfigScopeKey[];
    tx?: DbSession;
  }) => Promise<SystemInstanceConfigOverridesDTO[]>;

  /** 从主库读取全部当前合法作用域的权威 overrides 与版本投影（供运行期快照加载与事务一致性快照，单行 Fail-Fast）。 */
  findAllScopes: (params?: { tx?: DbSession }) => Promise<SystemInstanceConfigOverridesDTO[]>;

  /** 从主库批量读取轮询所需版本元数据 `{ _id, domain, revision }`（单行 Fail-Fast）。 */
  findScopeVersions: (params?: {
    domains?: readonly SystemInstanceConfigScopeKey[];
    tx?: DbSession;
  }) => Promise<SystemInstanceConfigScopeVersionDTO[]>;

  /** 新建单个作用域配置文档；重复域冲突映射为 `DbUniqueConflictError`。 */
  createDomainConfig: (params: {
    data: CreateSystemInstanceConfigWriteInput;
    tx?: DbSession;
  }) => Promise<SystemInstanceConfigDomainDTO>;

  /** 首次初始化判空并批量创建全部默认域文档；并发首建由唯一索引仲裁。 */
  initializeAllDomainsIfEmpty: (params: {
    documents: readonly CreateSystemInstanceConfigWriteInput[];
    totalDomainCount: number;
    tx?: DbSession;
  }) => Promise<{ createdDomains: SystemInstanceConfigDomainKey[] }>;

  /** 基于 `{ domain, expectedRevision }` 的事务/乐观锁 CAS 更新，原子递增 `revision`。 */
  updateDomainByRevisionCas: (params: {
    data: UpdateDomainByRevisionCasWriteInput;
    tx?: DbSession;
  }) => Promise<SystemInstanceConfigDomainDTO | null>;

  /** Upsert 整域或局部 dot-path `overrides`，原子递增 `revision`（保留 `setOnInsert` 默认值）。 */
  upsertDomainOverrides: (params: {
    data: UpsertDomainOverridesWriteInput;
    tx?: DbSession;
  }) => Promise<SystemInstanceConfigDomainDTO | null>;

  /** 固定 24-hex 主键幂等初始化单个缺失字段（如 `instanceId`），并发冲突按 `DbUniqueConflictError` 抛给调用方重读赢家。 */
  ensureFixedFieldIfMissing: (params: {
    data: EnsureFixedFieldIfMissingWriteInput;
    tx?: DbSession;
  }) => Promise<SystemInstanceConfigDomainDTO | null>;

  /** 按 `{ _id, domain, revision }` 条件更新授权等辅助域局部字段，支持固定 24-hex 主键首次竞争插入。 */
  compareAndSetOverridesByRevision: (params: {
    data: CompareAndSetOverridesByRevisionWriteInput;
    tx?: DbSession;
  }) => Promise<{ matchedCount: number; upsertedCount: number }>;

  /** 迁移专用的主库原始文档列表读取（兼容字符串 `_id`、旧 scope 及未规整字段）。 */
  listRawDocuments: (params?: {
    domains?: readonly string[];
    limit?: number;
    tx?: DbSession;
  }) => Promise<SystemInstanceConfigRawDocDTO[]>;

  /** 迁移专用的主库单域原始文档读取（可选兼容字符串 `_id === domain`）。 */
  findRawByDomain: (params: {
    domain: string;
    includeStringIdFallback?: boolean;
    tx?: DbSession;
  }) => Promise<SystemInstanceConfigRawDocDTO | null>;

  /** 迁移重试专用的按原始 `_id` 主库读取（兼容字符串 `_id`）。 */
  findRawById: (params: {
    id: string;
    tx?: DbSession;
  }) => Promise<SystemInstanceConfigRawDocDTO | null>;

  /** 迁移专用的 `{ _id, revision }` 原始文档 CAS 更新（兼容字符串 `_id` 与缺失 `revision`）。 */
  updateRawByCas: (params: {
    data: UpdateRawSystemInstanceConfigCasWriteInput;
    tx?: DbSession;
  }) => Promise<{ matchedCount: number; modifiedCount: number }>;

  /** 迁移专用的幂等首建作用域文档（仅 `$setOnInsert` 写入）。 */
  upsertRawDomainIfMissing: (params: {
    data: UpsertRawDomainIfMissingWriteInput;
    tx?: DbSession;
  }) => Promise<{ upserted: boolean }>;

  /** 迁移专用的 `{ _id, domain, revision }` 条件清理旧文档。 */
  deleteRawByCas: (params: {
    id: string;
    domain: string;
    expectedRevision?: number;
    matchMissingRevision?: boolean;
    tx?: DbSession;
  }) => Promise<number>;

  /** 确保 `domain` 唯一索引就绪（供迁移事务外幂等预建）。 */
  ensureDomainUniqueIndex: () => Promise<void>;

  /** 校验非稀疏、无部分过滤条件的 `domain_1` 唯一索引是否存在。 */
  hasDomainUniqueIndex: () => Promise<boolean>;
};
