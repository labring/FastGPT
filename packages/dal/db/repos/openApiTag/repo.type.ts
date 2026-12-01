import z from 'zod';
import {
  EntityIdSchema,
  EntityIdStringSchema,
  type EntityId
} from '@fastgpt/global/common/string/entityId';
import { OpenApiTagTypeSchema } from '@fastgpt/global/openapi/support/openapi/tag';
import type { DbSession } from '../../types';

/** API Key 标签默认排序权重。 */
export const DEFAULT_OPEN_API_TAG_ORDER = 100;
/** API Key 标签名称最大长度上限。 */
export const OPEN_API_TAG_NAME_MAX_LENGTH = 50;

/**
 * 必填持久化时间校验 Schema：仅接受有效 `Date` 实例，
 * 显式拒绝字符串日期、`null`、空字符串 `''`、`NaN` 及无效 `Date`。
 */
export const RequiredPersistedDateSchema = z
  .date()
  .refine((d) => !Number.isNaN(d.getTime()), { message: 'Invalid date' });

const NonBlankTagNameWriteSchema = z
  .string()
  .min(1)
  .max(OPEN_API_TAG_NAME_MAX_LENGTH)
  .refine((value) => value.trim().length > 0, { message: 'Tag name must not be blank' });

const NonBlankNormalizedNameWriteSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim().length > 0, { message: 'Normalized tag name must not be blank' });

/**
 * OpenApiTag 读路径归一化基准 Schema（复用共享 `OpenApiTagTypeSchema`，
 * 并兼容历史可能缺省或为 `null` 的 `order` 字段，统一兜底为 `DEFAULT_OPEN_API_TAG_ORDER`）。
 */
export const OpenApiTagDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  name: z.string(),
  normalizedName: z.string(),
  type: OpenApiTagTypeSchema,
  order: z.preprocess(
    (v) => (v === null || v === undefined ? DEFAULT_OPEN_API_TAG_ORDER : v),
    z.number()
  ),
  createTime: RequiredPersistedDateSchema,
  updateTime: RequiredPersistedDateSchema
});
export type OpenApiTagDomainDTO = z.infer<typeof OpenApiTagDomainReadSchema>;

/** 查询成员首条标签排序权重时使用的窄 Read Schema。 */
export const OpenApiTagOrderReadSchema = OpenApiTagDomainReadSchema.pick({
  _id: true,
  order: true
});
export type OpenApiTagOrderDTO = z.infer<typeof OpenApiTagOrderReadSchema>;

/** 批量校验标签存在性时使用的窄 ID Read Schema。 */
export const OpenApiTagIdReadSchema = OpenApiTagDomainReadSchema.pick({
  _id: true
});
export type OpenApiTagIdDTO = z.infer<typeof OpenApiTagIdReadSchema>;

/** 创建 API Key 标签写契约（支持 `'system'` 兼容测试/迁移数据与 `'custom'` 新建）。 */
export const CreateOpenApiTagWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  name: NonBlankTagNameWriteSchema,
  normalizedName: NonBlankNormalizedNameWriteSchema,
  type: OpenApiTagTypeSchema.default('custom'),
  order: z.number().finite().default(DEFAULT_OPEN_API_TAG_ORDER),
  createTime: RequiredPersistedDateSchema.optional(),
  updateTime: RequiredPersistedDateSchema.optional()
});
export type CreateOpenApiTagWriteInput = z.input<typeof CreateOpenApiTagWriteSchema>;

/** 更新 API Key 标签写契约（至少需提供 `name`、`normalizedName`、`order` 或 `updateTime` 之一）。 */
export const UpdateOpenApiTagWriteSchema = z
  .object({
    name: NonBlankTagNameWriteSchema.optional(),
    normalizedName: NonBlankNormalizedNameWriteSchema.optional(),
    order: z.number().finite().optional(),
    updateTime: RequiredPersistedDateSchema.optional()
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.normalizedName !== undefined ||
      data.order !== undefined ||
      data.updateTime !== undefined,
    {
      message: 'At least one of name, normalizedName, order, or updateTime must be provided'
    }
  )
  .refine((data) => (data.name === undefined) === (data.normalizedName === undefined), {
    message: 'name and normalizedName must be provided together'
  });
export type UpdateOpenApiTagWriteInput = z.input<typeof UpdateOpenApiTagWriteSchema>;

export type OpenApiTagRepository = {
  findByIdForMember: (params: {
    id: string;
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<OpenApiTagDomainDTO | null>;
  existsByNormalizedName: (params: {
    teamId: string;
    tmbId: string;
    normalizedName: string;
    excludeId?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<boolean>;
  findFirstOrderByMember: (params: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<OpenApiTagOrderDTO | null>;
  findByMember: (params: {
    teamId: string;
    tmbId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<OpenApiTagDomainDTO[]>;
  findByIdsForMember: (params: {
    teamId: string;
    tmbId: string;
    tagIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<OpenApiTagDomainDTO[]>;
  findExistingIdsForMember: (params: {
    teamId: string;
    tmbId: string;
    tagIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<EntityId[]>;
  create: (params: {
    data: CreateOpenApiTagWriteInput;
    tx?: DbSession;
  }) => Promise<OpenApiTagDomainDTO>;
  updateByIdForMember: (params: {
    id: string;
    teamId: string;
    tmbId: string;
    data: UpdateOpenApiTagWriteInput;
    tx?: DbSession;
  }) => Promise<{ matchedCount: number; modifiedCount: number }>;
  deleteByIdForMember: (params: {
    id: string;
    teamId: string;
    tmbId: string;
    tx?: DbSession;
  }) => Promise<number>;
};
