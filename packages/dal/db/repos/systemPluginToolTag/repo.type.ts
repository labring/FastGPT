import z from 'zod';
import { I18nUnionStringSchema } from '@fastgpt/global/common/i18n/type';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { PluginToolTagSchema } from '@fastgpt/global/core/plugin/type';
import { nullishToDefault } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/**
 * 读边界归一化历史 `tagName`：
 * - 字符串原样保留，`null`/`undefined` 归约为 `''`；
 * - 多语言对象严格区分键缺失/`null` 与显式空串 `''`：
 *   - `zh-CN` 缺失或非字符串时按旧 `parseI18nString` 回退语义以 `en` 补齐，避免补空串阻断回退；
 *   - 可选语言键（`zh-Hant` / `ko-KR` / `tr-TR`）仅在值为字符串时挂载，绝不写入 `undefined` 自有属性阻断 `lang in str` 回退。
 */
const normalizePersistedTagName = (raw: unknown): unknown => {
  if (typeof raw === 'string') {
    return raw;
  }
  if (raw === null || raw === undefined) {
    return '';
  }
  if (!isPlainRecord(raw)) {
    return raw;
  }

  const en = typeof raw.en === 'string' ? raw.en : '';
  const zhCN = typeof raw['zh-CN'] === 'string' ? raw['zh-CN'] : en;
  const normalized: {
    en: string;
    'zh-CN': string;
    'zh-Hant'?: string;
    'ko-KR'?: string;
    'tr-TR'?: string;
  } = {
    en,
    'zh-CN': zhCN
  };
  if (typeof raw['zh-Hant'] === 'string') {
    normalized['zh-Hant'] = raw['zh-Hant'];
  }
  if (typeof raw['ko-KR'] === 'string') {
    normalized['ko-KR'] = raw['ko-KR'];
  }
  if (typeof raw['tr-TR'] === 'string') {
    normalized['tr-TR'] = raw['tr-TR'];
  }
  return normalized;
};

export const SystemPluginToolTagNameReadSchema = z.preprocess(
  normalizePersistedTagName,
  I18nUnionStringSchema
);

/**
 * SystemPluginToolTag 领域读模型契约：
 * - 将 MongoDB `ObjectId` 归一化为小写 24-hex `EntityId`
 * - 兼容历史缺省或为 `null` 的 `tagOrder`（归约为 `0`）、`isSystem`（归约为 `false`）及部分语言缺失的 `tagName`
 * - `tagId` 为核心标识字段，空串/缺失行由单查 Fail-Fast 或列表 Warn & Skip 隔离
 */
export const SystemPluginToolTagReadSchema = z.object({
  _id: EntityIdSchema,
  tagId: z.string().min(1),
  tagName: SystemPluginToolTagNameReadSchema,
  tagOrder: nullishToDefault(z.number().finite(), 0),
  isSystem: nullishToDefault(z.boolean(), false)
});
export type SystemPluginToolTagDTO = z.infer<typeof SystemPluginToolTagReadSchema>;

/** 创建系统工具标签写契约。 */
export const CreateSystemPluginToolTagWriteSchema = z.object({
  tagId: z.string().min(1),
  tagName: I18nUnionStringSchema,
  tagOrder: z.number().finite().default(0),
  isSystem: z.boolean().default(false)
});
export type CreateSystemPluginToolTagWriteInput = z.input<
  typeof CreateSystemPluginToolTagWriteSchema
>;

/** 更新系统工具标签名称写契约。 */
export const UpdateSystemPluginToolTagNameWriteSchema = z.object({
  tagName: z.string().trim().min(1)
});
export type UpdateSystemPluginToolTagNameWriteInput = z.input<
  typeof UpdateSystemPluginToolTagNameWriteSchema
>;

/** 批量重排系统工具标签顺序条目写契约（派生自共享 `PluginToolTagSchema`）。 */
export const UpdateSystemPluginToolTagOrdersWriteSchema = z.object({
  tags: z.array(
    PluginToolTagSchema.pick({
      tagId: true,
      tagOrder: true
    }).extend({
      tagId: z.string().min(1),
      tagOrder: z.number().finite()
    })
  )
});
export type UpdateSystemPluginToolTagOrdersWriteInput = z.input<
  typeof UpdateSystemPluginToolTagOrdersWriteSchema
>;

/** 系统启动初始化批量幂等写入内置标签契约。 */
export const UpsertSystemPluginToolTagsWriteSchema = z.object({
  tags: z.array(CreateSystemPluginToolTagWriteSchema)
});
export type UpsertSystemPluginToolTagsWriteInput = z.input<
  typeof UpsertSystemPluginToolTagsWriteSchema
>;

export type SystemPluginToolTagRepository = {
  /** 全量游标读取系统工具标签并按 `tagOrder` 升序、`_id` 升序排列。 */
  listAll: (params?: DbReadOptions) => Promise<SystemPluginToolTagDTO[]>;

  /** 读取当前所有标签中的最小有效 `tagOrder`（与读契约一致将缺失/`null` 视为 `0`），无记录时返回 `null`。 */
  findMinTagOrder: (params?: DbReadOptions) => Promise<number | null>;

  /** 创建新标签；`tagId` 唯一冲突时映射为 `DbUniqueConflictError`。 */
  create: (
    params: { data: CreateSystemPluginToolTagWriteInput } & DbWriteOptions
  ) => Promise<SystemPluginToolTagDTO>;

  /** 按 `tagId` 更新标签名称。 */
  updateNameByTagId: (
    params: { tagId: string; data: UpdateSystemPluginToolTagNameWriteInput } & DbWriteOptions
  ) => Promise<{ matchedCount: number; modifiedCount: number }>;

  /** 按 `tagId` 批量更新标签顺序。 */
  updateOrders: (
    params: { data: UpdateSystemPluginToolTagOrdersWriteInput } & DbWriteOptions
  ) => Promise<void>;

  /** 按 `tagId` 批量幂等写入或覆盖内置标签配置。 */
  upsertMany: (
    params: { data: UpsertSystemPluginToolTagsWriteInput } & DbWriteOptions
  ) => Promise<void>;

  /** 按 `tagId` 删除单条标签记录，返回删除条数。 */
  deleteByTagId: (params: { tagId: string } & DbWriteOptions) => Promise<number>;
};
