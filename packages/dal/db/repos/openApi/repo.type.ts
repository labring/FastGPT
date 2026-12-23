import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { ApiKeyTypeSchema } from '@fastgpt/global/support/openapi/schema';
import { PersistedDateSchema, nullishToDefault } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** API Key 名称最大长度上限（与全局创建契约及存量表定义保持一致）。 */
export const OPEN_API_NAME_MAX_LENGTH = 50;
/** API Key 缺失或为 null 时的历史默认名称。 */
export const OPEN_API_DEFAULT_NAME = 'Api Key';
/** API Key 配额未限制时的默认积分上限。 */
export const OPEN_API_DEFAULT_MAX_USAGE_POINTS = -1;

const normalizeOptionalAppId = (val: unknown): unknown => {
  if (val === undefined || val === null || val === '') {
    return undefined;
  }
  if (typeof val === 'string') {
    return val;
  }
  if (
    typeof val === 'object' &&
    !Array.isArray(val) &&
    'toHexString' in val &&
    typeof val.toHexString === 'function'
  ) {
    return val.toHexString();
  }
  // Return false so arrays (which coerce via String()) and plain objects fail EntityIdSchema validation.
  return false;
};

const NonBlankOpenApiNameWriteSchema = z
  .string()
  .min(1)
  .max(OPEN_API_NAME_MAX_LENGTH)
  .refine((value) => value.trim().length > 0, {
    message: 'OpenAPI key name must not be blank'
  });

/** OpenAPI 配额限制读模型归一化。 */
export const OpenApiLimitReadSchema = z.object({
  expiredTime: optionalNullToUndefined(PersistedDateSchema),
  maxUsagePoints: nullishToDefault(z.number(), OPEN_API_DEFAULT_MAX_USAGE_POINTS)
});
export type OpenApiLimitDTO = z.infer<typeof OpenApiLimitReadSchema>;

/**
 * OpenAPI Key 领域读模型契约：
 * - 缺省 `type` 的历史个人记录兜底为 `personal`，显式 `null` 或非法值仍校验失败
 * - `appId` 将 `null`/空字符串归一为 `undefined`，拒绝数组与普通对象
 * - 兼容历史缺失/为 `null` 的 `createTime`、`tagIds`、`authProxy`、`disabled`、`name`、`usagePoints`
 */
export const OpenApiDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  tmbId: EntityIdSchema,
  apiKey: z.string().min(1),
  type: ApiKeyTypeSchema.default(ApiKeyTypeEnum.personal),
  createTime: nullishToDefault(PersistedDateSchema, () => new Date(0)),
  lastUsedTime: optionalNullToUndefined(PersistedDateSchema),
  appId: z.preprocess(normalizeOptionalAppId, EntityIdSchema.optional()),
  appName: optionalNullToUndefined(z.string()),
  tagIds: nullishToDefault(z.array(EntityIdSchema), () => []),
  authProxy: nullishToDefault(z.boolean(), false),
  disabled: nullishToDefault(z.boolean(), false),
  name: nullishToDefault(z.string(), OPEN_API_DEFAULT_NAME),
  usagePoints: nullishToDefault(z.number(), 0),
  limit: optionalNullToUndefined(OpenApiLimitReadSchema)
});
export type OpenApiDomainDTO = z.infer<typeof OpenApiDomainReadSchema>;

/** 按 ID 批量回填发布来源名称时使用的窄 Read Schema。 */
export const OpenApiNameReadSchema = OpenApiDomainReadSchema.pick({
  _id: true,
  name: true
});
export type OpenApiNameDTO = z.infer<typeof OpenApiNameReadSchema>;

/** 成员离职或应用交接时批量迁移应用 Key 归属的窄 Read Schema。 */
export const OpenApiTransferKeyReadSchema = OpenApiDomainReadSchema.pick({
  _id: true,
  name: true,
  appId: true,
  tmbId: true
});
export type OpenApiTransferKeyDTO = z.infer<typeof OpenApiTransferKeyReadSchema>;

/** 个人 API Key 标签绑定数量聚合 Read Schema。 */
export const OpenApiTagKeyCountReadSchema = z.object({
  tagId: EntityIdSchema,
  count: z.number().int().nonnegative()
});
export type OpenApiTagKeyCountDTO = z.infer<typeof OpenApiTagKeyCountReadSchema>;

/** 同步删除应用时涉及的 OpenAPI 关联清理量（应用 Key、其标签子行、默认绑定该应用的个人 Key）。 */
export const OpenApiAppCleanupImpactReadSchema = z.object({
  appKeyCount: z.number().int().nonnegative(),
  appKeyTagCount: z.number().int().nonnegative(),
  personalKeyCount: z.number().int().nonnegative()
});
export type OpenApiAppCleanupImpactDTO = z.output<typeof OpenApiAppCleanupImpactReadSchema>;

/** OpenAPI 配额限制写模型契约。 */
export const OpenApiLimitWriteSchema = z.object({
  expiredTime: PersistedDateSchema.optional(),
  maxUsagePoints: z.number().optional()
});
export type OpenApiLimitWriteInput = z.input<typeof OpenApiLimitWriteSchema>;

/** 创建 OpenAPI Key 写契约（强校验个人 Key 不带 `appId`，应用 Key 必填 `appId`）。 */
export const CreateOpenApiWriteSchema = z
  .object({
    _id: EntityIdStringSchema.optional(),
    teamId: EntityIdStringSchema,
    tmbId: EntityIdStringSchema,
    apiKey: z.string().min(1),
    type: ApiKeyTypeSchema,
    appId: EntityIdStringSchema.optional(),
    tagIds: z.array(EntityIdStringSchema).default([]),
    authProxy: z.boolean().default(false),
    disabled: z.boolean().default(false),
    name: NonBlankOpenApiNameWriteSchema.default(OPEN_API_DEFAULT_NAME),
    usagePoints: z.number().default(0),
    limit: OpenApiLimitWriteSchema.optional(),
    createTime: PersistedDateSchema.optional(),
    lastUsedTime: PersistedDateSchema.optional()
  })
  .superRefine((data, ctx) => {
    if (data.type === ApiKeyTypeEnum.app && !data.appId) {
      ctx.addIssue({
        code: 'custom',
        path: ['appId'],
        message: 'Application API key requires appId'
      });
    }
    if (data.type === ApiKeyTypeEnum.personal && data.appId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['appId'],
        message: 'Personal API key must not set appId'
      });
    }
  });
export type CreateOpenApiWriteInput = z.input<typeof CreateOpenApiWriteSchema>;

/** 更新 OpenAPI Key 写契约（至少需提供 `name`、`limit`、`authProxy` 或 `tagIds` 之一）。 */
export const UpdateOpenApiWriteSchema = z
  .object({
    name: NonBlankOpenApiNameWriteSchema.optional(),
    limit: OpenApiLimitWriteSchema.optional(),
    authProxy: z.boolean().optional(),
    tagIds: z.array(EntityIdStringSchema).optional()
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.limit !== undefined ||
      data.authProxy !== undefined ||
      data.tagIds !== undefined,
    {
      message: 'At least one of name, limit, authProxy, or tagIds must be provided'
    }
  );
export type UpdateOpenApiWriteInput = z.input<typeof UpdateOpenApiWriteSchema>;

/** 按团队与成员成对定位 OpenAPI Key 的标识对。 */
export type OpenApiTeamMemberPair = {
  teamId: string;
  tmbId: string;
};

export type OpenApiRepository = {
  findByApiKey: (params: { apiKey: string } & DbReadOptions) => Promise<OpenApiDomainDTO | null>;
  findById: (params: { id: string } & DbReadOptions) => Promise<OpenApiDomainDTO | null>;
  findByIdInTeam: (
    params: { id: string; teamId: string } & DbReadOptions
  ) => Promise<OpenApiDomainDTO | null>;
  findNamesByTeamAndIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<OpenApiNameDTO[]>;
  listForManage: (
    params: {
      teamId: string;
      type: ApiKeyTypeEnum;
      tmbId?: string;
      appId?: string;
      tags?: readonly string[];
    } & DbReadOptions
  ) => Promise<OpenApiDomainDTO[]>;
  countForCreateQuota: (
    params: {
      teamId: string;
      type: ApiKeyTypeEnum;
      appId?: string;
      tmbId?: string;
      excludeDisabled?: boolean;
    } & DbReadOptions
  ) => Promise<number>;
  findAppKeysForTransfer: (
    params: {
      teamId: string;
      tmbIds: readonly string[];
      appIds?: readonly string[];
    } & DbReadOptions
  ) => Promise<OpenApiTransferKeyDTO[]>;
  create: (params: { data: CreateOpenApiWriteInput } & DbWriteOptions) => Promise<OpenApiDomainDTO>;
  updateById: (
    params: { id: string; teamId: string; data: UpdateOpenApiWriteInput } & DbWriteOptions
  ) => Promise<boolean>;
  transferAppKeyOwner: (
    params: {
      id: string;
      teamId: string;
      expectedTmbId: string;
      expectedAppId: string;
      nextTmbId: string;
    } & DbWriteOptions
  ) => Promise<boolean>;
  touchLastUsedTime: (
    params: { id: string; lastUsedTime?: Date } & DbWriteOptions
  ) => Promise<boolean>;
  incrementUsagePointsByApiKey: (
    params: { apiKey: string; delta: number } & DbWriteOptions
  ) => Promise<boolean>;
  disablePersonalKeysByMembers: (
    params: { teamId: string; tmbIds: readonly string[] } & DbWriteOptions
  ) => Promise<number>;
  deleteById: (params: { id: string; teamId: string } & DbWriteOptions) => Promise<number>;
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
  deleteAppKeysByApps: (
    params: { teamId: string; appIds: readonly string[] } & DbWriteOptions
  ) => Promise<number>;
  unsetDefaultAppByApps: (
    params: { teamId: string; appIds: readonly string[] } & DbWriteOptions
  ) => Promise<number>;
  /**
   * 统计同步删除应用时 OpenAPI 域将清理的行数：待删应用 Key 数、待删应用 Key 标签子行数，
   * 以及默认绑定这些应用、待解除绑定的个人 Key 数。应用 Key 与标签子行取同一快照统计。
   */
  countAppCleanupImpactByApps: (
    params: { teamId: string; appIds: readonly string[] } & DbReadOptions
  ) => Promise<OpenApiAppCleanupImpactDTO>;
  countPersonalKeysByTagIds: (
    params: { teamId: string; tmbId: string; tagIds: readonly string[] } & DbReadOptions
  ) => Promise<OpenApiTagKeyCountDTO[]>;
  unbindTagFromPersonalKeys: (
    params: { teamId: string; tmbId: string; tagId: string } & DbWriteOptions
  ) => Promise<number>;
  deleteByTeamMemberPairs: (
    params: { pairs: readonly OpenApiTeamMemberPair[] } & DbWriteOptions
  ) => Promise<number>;
  countByTeamMemberPairs: (
    params: { pairs: readonly OpenApiTeamMemberPair[] } & DbReadOptions
  ) => Promise<number>;
};
