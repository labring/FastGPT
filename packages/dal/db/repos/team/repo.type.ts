import { PointReminderSchema } from '@fastgpt/global/support/wallet/sub/type';
import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import {
  NullableDisplayStringSchema,
  omitUndefinedFields,
  OptionalDisplayStringSchema,
  OptionalEntityIdSchema,
  PersistedDateSchema
} from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 管理端团队分页默认每页条数。 */
export const DEFAULT_TEAM_PAGE_LIMIT = 20;
/** 管理端团队分页单页条数上限（对齐 OpenAPI `PaginationPageSizeLimit`）。 */
export const MAX_TEAM_PAGE_LIMIT = PaginationPageSizeLimit;

const tolerantOpenaiAccountSchema = z
  .unknown()
  .optional()
  .transform((value): { key: string; baseUrl: string } | undefined => {
    if (!isPlainRecord(value)) return undefined;
    const key = typeof value.key === 'string' ? value.key : '';
    const baseUrl = typeof value.baseUrl === 'string' ? value.baseUrl : '';
    if (!key && !baseUrl) return undefined;
    return { key, baseUrl };
  });

const tolerantExternalWorkflowVariablesSchema = z
  .unknown()
  .optional()
  .transform((value): Record<string, string> | undefined => {
    if (!isPlainRecord(value)) return undefined;
    const result: Record<string, string> = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string') {
        result[key] = item;
      }
    }
    return result;
  });

export type TeamWecomMetaDTO = {
  permanentCode?: string;
  corpId?: string;
  licenseCapacity?: number;
  licensePendingCapacity?: number;
};

export type TeamMetaDTO = {
  wecom?: TeamWecomMetaDTO;
  [key: string]: unknown;
};

const tolerantTeamMetaSchema = z
  .unknown()
  .optional()
  .transform((value): TeamMetaDTO | undefined => {
    if (!isPlainRecord(value)) return undefined;
    const rawWecom = value.wecom;
    const normalizedWecom: TeamWecomMetaDTO | undefined = isPlainRecord(rawWecom)
      ? omitUndefinedFields({
          permanentCode:
            typeof rawWecom.permanentCode === 'string' ? rawWecom.permanentCode : undefined,
          corpId: typeof rawWecom.corpId === 'string' ? rawWecom.corpId : undefined,
          licenseCapacity:
            typeof rawWecom.licenseCapacity === 'number' &&
            Number.isFinite(rawWecom.licenseCapacity)
              ? rawWecom.licenseCapacity
              : undefined,
          licensePendingCapacity:
            typeof rawWecom.licensePendingCapacity === 'number' &&
            Number.isFinite(rawWecom.licensePendingCapacity)
              ? rawWecom.licensePendingCapacity
              : undefined
        })
      : undefined;

    const rest: Record<string, unknown> = { ...value };
    if (normalizedWecom !== undefined) {
      rest.wecom = normalizedWecom;
    } else {
      delete rest.wecom;
    }
    return rest;
  });

const TeamBaseReadSchema = z.object({
  _id: EntityIdSchema,
  name: z.string(),
  ownerId: OptionalEntityIdSchema,
  avatar: OptionalDisplayStringSchema,
  createTime: optionalNullToUndefined(PersistedDateSchema),
  balance: optionalNullToUndefined(z.number()),
  openaiAccount: tolerantOpenaiAccountSchema,
  externalWorkflowVariables: tolerantExternalWorkflowVariablesSchema,
  notificationAccount: NullableDisplayStringSchema,
  meta: tolerantTeamMetaSchema,
  deleteTime: optionalNullToUndefined(PersistedDateSchema)
});

/** 完整团队领域读模型（保持旧 `.lean()` 缺省语义并归一化 ID/数值）。 */
export const TeamReadSchema = TeamBaseReadSchema.transform(
  ({
    ownerId,
    avatar,
    createTime,
    balance,
    openaiAccount,
    externalWorkflowVariables,
    notificationAccount,
    meta,
    deleteTime,
    _id,
    name
  }) => ({
    _id,
    name,
    ...omitUndefinedFields({
      ownerId,
      avatar,
      createTime,
      balance,
      openaiAccount,
      externalWorkflowVariables,
      notificationAccount,
      meta,
      deleteTime
    })
  })
);
export type TeamDTO = z.infer<typeof TeamReadSchema>;

/** 仅含主键的窄 Read Schema。 */
export const TeamIdReadSchema = TeamBaseReadSchema.pick({ _id: true });
export type TeamIdDTO = z.infer<typeof TeamIdReadSchema>;

/** 团队名称映射窄 Read Schema（仅投影 `_id`/`name`）。 */
export const TeamNameReadSchema = TeamBaseReadSchema.pick({
  _id: true,
  name: true
});
export type TeamNameDTO = z.infer<typeof TeamNameReadSchema>;

/** 团队头像窄 Read Schema（仅投影 `_id`/`avatar`）。 */
export const TeamAvatarReadSchema = TeamBaseReadSchema.pick({
  _id: true,
  avatar: true
});
export type TeamAvatarDTO = z.infer<typeof TeamAvatarReadSchema>;

/**
 * 审计与列表资源展示容错窄 Read Schema（仅投影 `_id`/`name`/`avatar`）：
 * 对历史非字符串 `name`/`avatar` 独立降级为 `undefined`，绝不在 `parseList` 丢弃存活团队行而误标 `deleted: true`。
 */
export const TeamAuditDisplayReadSchema = z.object({
  _id: EntityIdSchema,
  name: OptionalDisplayStringSchema,
  avatar: OptionalDisplayStringSchema
});
export type TeamAuditDisplayDTO = z.infer<typeof TeamAuditDisplayReadSchema>;

/** 团队基础展示与归属窄 Read Schema（仅投影 `_id`/`name`/`avatar`/`ownerId`）。 */
export const TeamBasicDisplayReadSchema = TeamBaseReadSchema.pick({
  _id: true,
  name: true,
  avatar: true,
  ownerId: true
});
export type TeamBasicDisplayDTO = z.infer<typeof TeamBasicDisplayReadSchema>;

/** 团队选择器项窄 Read Schema（仅投影 `_id`/`name`/`avatar`）。 */
export const TeamSelectorItemReadSchema = TeamBaseReadSchema.pick({
  _id: true,
  name: true,
  avatar: true
});
export type TeamSelectorItemDTO = z.infer<typeof TeamSelectorItemReadSchema>;

/** 团队所有者窄 Read Schema（仅投影 `_id`/`ownerId`）。 */
export const TeamOwnerReadSchema = TeamBaseReadSchema.pick({
  _id: true,
  ownerId: true
});
export type TeamOwnerDTO = z.infer<typeof TeamOwnerReadSchema>;

/** 团队名称与所有者窄 Read Schema（仅投影 `_id`/`name`/`ownerId`）。 */
export const TeamOwnerNameReadSchema = TeamBaseReadSchema.pick({
  _id: true,
  name: true,
  ownerId: true
});
export type TeamOwnerNameDTO = z.infer<typeof TeamOwnerNameReadSchema>;

/** 工作流运行时外部 AI/全局变量配置窄 Read Schema（仅投影 `_id`/`name`/`openaiAccount`/`externalWorkflowVariables`；`name` 按展示字符串容错归约为 `undefined`，避免缺名或非字符串历史团队阻断对话与工作流）。 */
export const TeamExternalProviderReadSchema = z.object({
  _id: EntityIdSchema,
  name: OptionalDisplayStringSchema,
  openaiAccount: tolerantOpenaiAccountSchema,
  externalWorkflowVariables: tolerantExternalWorkflowVariablesSchema
});
export type TeamExternalProviderDTO = z.infer<typeof TeamExternalProviderReadSchema>;

// 团队积分提醒只在充值或兑换成功时重置，不能使用 30 天自动清理的通用计数器。
export const PointNoticeSchema = z.object({
  revision: z.string().min(1),
  lowCount: z.int().min(0).max(2),
  lastLowAt: z.number().optional(),
  exhausted: z.boolean()
});
export type PointNotice = z.infer<typeof PointNoticeSchema>;

/** 已知缺省沿用默认值，无法解释的设置禁止发送，不影响其他通知。 */
export const TeamPointNoticeReadSchema = z.object({
  pointReminder: optionalNullToUndefined(PointReminderSchema).catch('off'),
  pointNotice: optionalNullToUndefined(PointNoticeSchema).catch(undefined)
});
export type TeamPointNoticeDTO = z.infer<typeof TeamPointNoticeReadSchema>;

/** 团队通知目标。 */
export const TeamInformTargetReadSchema = z.object({
  _id: EntityIdSchema,
  ownerId: OptionalEntityIdSchema,
  name: OptionalDisplayStringSchema,
  notificationAccount: NullableDisplayStringSchema
});
export type TeamInformTargetDTO = z.infer<typeof TeamInformTargetReadSchema>;

/** 管理端团队列表分页项窄 Read Schema（仅投影 `_id`/`name`/`balance`/`createTime`/`ownerId`）。 */
export const TeamAdminPageItemReadSchema = TeamBaseReadSchema.pick({
  _id: true,
  name: true,
  balance: true,
  createTime: true,
  ownerId: true
});
export type TeamAdminPageItemDTO = z.infer<typeof TeamAdminPageItemReadSchema>;

/** 创建团队写契约（`createTime` 由服务端按需省略回落为当前时间）。 */
export const CreateTeamWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  name: z.string().min(1),
  ownerId: EntityIdStringSchema.optional(),
  avatar: z.string().optional(),
  createTime: PersistedDateSchema.optional(),
  balance: z.number().optional(),
  openaiAccount: z
    .object({
      key: z.string(),
      baseUrl: z.string()
    })
    .optional(),
  externalWorkflowVariables: z.record(z.string(), z.string()).optional(),
  notificationAccount: z.string().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
  deleteTime: PersistedDateSchema.nullable().optional()
});
export type CreateTeamWriteInput = z.input<typeof CreateTeamWriteSchema>;

/** 管理端更新团队基础展示字段写契约。 */
export const UpdateTeamProfileWriteSchema = z.object({
  name: z.string().optional(),
  avatar: z.string().optional()
});
export type UpdateTeamProfileWriteInput = z.input<typeof UpdateTeamProfileWriteSchema>;

/** 更新团队配置及外部凭据/环境变量写契约（保留 `$unset` 清除语义）。 */
export const UpdateTeamSettingsWriteSchema = z.object({
  pointReminder: PointReminderSchema.optional(),
  name: z.string().optional(),
  avatar: z.string().optional(),
  openaiAccount: z
    .union([
      z.object({
        key: z.string(),
        baseUrl: z.string().optional()
      }),
      z.literal(null)
    ])
    .optional(),
  externalWorkflowVariable: z
    .object({
      key: z.string().min(1),
      value: z.string().nullable()
    })
    .optional()
});
export type UpdateTeamSettingsWriteInput = z.input<typeof UpdateTeamSettingsWriteSchema>;

/** 原子余额领取窄只读视图：命中文档必须可解析为有限正数，否则触发 `DbRecordCorruptedError` 回滚事务。 */
export const TeamClaimedBalanceReadSchema = z.object({
  balance: z.number().finite().positive()
});

/** `teams` 领域仓储接口（100% 数据库无关，Phase 1A 仅提供 MongoDB 实现）。 */
export type TeamRepository = {
  iterateMarkedDeletionIds: () => AsyncGenerator<string>;
  create: (params: { data: CreateTeamWriteInput } & DbWriteOptions) => Promise<TeamDTO>;

  existsById: (params: { id: string } & DbReadOptions) => Promise<boolean>;

  existsActiveById: (params: { id: string } & DbReadOptions) => Promise<boolean>;

  findById: (params: { id: string } & DbReadOptions) => Promise<TeamDTO | null>;

  findByIdAndOwner: (
    params: { id: string; ownerId: string } & DbReadOptions
  ) => Promise<TeamOwnerNameDTO | null>;

  findByWecomCorpId: (params: { corpId: string } & DbReadOptions) => Promise<TeamDTO | null>;

  findNameById: (params: { id: string } & DbReadOptions) => Promise<TeamNameDTO | null>;

  findActiveNameById: (params: { id: string } & DbReadOptions) => Promise<TeamNameDTO | null>;

  findOwnerById: (params: { id: string } & DbReadOptions) => Promise<TeamOwnerDTO | null>;

  findOwnerNameById: (params: { id: string } & DbReadOptions) => Promise<TeamOwnerNameDTO | null>;

  findBasicDisplayById: (
    params: { id: string } & DbReadOptions
  ) => Promise<TeamBasicDisplayDTO | null>;

  findAuditDisplayById: (
    params: { id: string } & DbReadOptions
  ) => Promise<TeamAuditDisplayDTO | null>;

  findActiveBasicDisplayById: (
    params: { id: string } & DbReadOptions
  ) => Promise<TeamBasicDisplayDTO | null>;

  findActiveSelectorByIdExcludingOwner: (
    params: {
      id: string;
      excludeOwnerId: string;
      searchKey?: string;
    } & DbReadOptions
  ) => Promise<TeamSelectorItemDTO | null>;

  findExternalProviderById: (
    params: { id: string } & DbReadOptions
  ) => Promise<TeamExternalProviderDTO | null>;

  findPointNoticeById?: (
    params: { id: string } & DbReadOptions
  ) => Promise<TeamPointNoticeDTO | null>;

  /** 条件更新提醒状态，防止旧扫描覆盖充值或兑换后的新状态。 */
  savePointNotice?: (
    params: { id: string; notice: PointNotice; expectedRevision?: string | null } & DbWriteOptions
  ) => Promise<boolean>;
  findInformTargetById: (
    params: { id: string } & DbReadOptions
  ) => Promise<TeamInformTargetDTO | null>;

  findActiveInformTargetById: (
    params: { id: string } & DbReadOptions
  ) => Promise<TeamInformTargetDTO | null>;

  findOldestActiveIdByOwner: (
    params: {
      ownerId: string;
      excludeTeamId?: string;
      sortBy?: 'createTime' | '_id';
    } & DbReadOptions
  ) => Promise<string | null>;

  findOldestByOwner: (params: { ownerId: string } & DbReadOptions) => Promise<TeamDTO | null>;

  findLatestActiveId: (params?: DbReadOptions) => Promise<string | null>;

  listActiveInformTargetsByIdRange: (
    params: {
      cursorTeamId: string | null;
      upperTeamId: string;
      limit: number;
    } & DbReadOptions
  ) => Promise<{ items: TeamInformTargetDTO[]; nextCursor: string | null }>;

  countActive: (params: { searchKey?: string } & DbReadOptions) => Promise<number>;

  countActiveByOwner: (params: { ownerId: string } & DbReadOptions) => Promise<number>;

  listIdsByOwner: (params: { ownerId: string } & DbReadOptions) => Promise<string[]>;

  listActiveNamesByOwner: (params: { ownerId: string } & DbReadOptions) => Promise<TeamNameDTO[]>;

  listByIds: (params: { ids: readonly string[] } & DbReadOptions) => Promise<TeamDTO[]>;

  listNamesByIds: (params: { ids: readonly string[] } & DbReadOptions) => Promise<TeamNameDTO[]>;

  listActiveNamesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<TeamNameDTO[]>;

  listActiveIdsByIds: (params: { ids: readonly string[] } & DbReadOptions) => Promise<string[]>;

  listAuditDisplaysByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<TeamAuditDisplayDTO[]>;

  listOwnersByIds: (params: { ids: readonly string[] } & DbReadOptions) => Promise<TeamOwnerDTO[]>;

  listOwnerNamesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<TeamOwnerNameDTO[]>;

  findAdminPage: (
    params: {
      teamId?: string;
      teamName?: string;
      offset: number;
      limit: number;
    } & DbReadOptions
  ) => Promise<{ list: TeamAdminPageItemDTO[]; total: number }>;

  updateProfileById: (
    params: { id: string; data: UpdateTeamProfileWriteInput } & DbWriteOptions
  ) => Promise<boolean>;

  updateSettingsAndReturnPreviousAvatarById: (
    params: { id: string; data: UpdateTeamSettingsWriteInput } & DbWriteOptions
  ) => Promise<{ previousAvatar?: string } | null>;

  updateNotificationAccountById: (
    params: { id: string; notificationAccount: string } & DbWriteOptions
  ) => Promise<TeamOwnerDTO | null>;

  /** @ob-pending [setNotificationAccountIfEmptyByOwner.notificationAccount] 仅补填缺省或 null，保留主动解绑的空串 */
  setNotificationAccountIfEmptyByOwner: (
    params: { ownerId: string; notificationAccount: string } & DbWriteOptions
  ) => Promise<boolean>;

  updateOwnerByIdAndOwner: (
    params: { id: string; oldOwnerId: string; newOwnerId: string } & DbWriteOptions
  ) => Promise<boolean>;

  markDeletedById: (params: { id: string; deleteTime?: Date } & DbWriteOptions) => Promise<boolean>;

  clearSensitiveFieldsById: (params: { id: string } & DbWriteOptions) => Promise<boolean>;

  deleteById: (params: { id: string } & DbWriteOptions) => Promise<boolean>;

  setBalanceById: (params: { id: string; balance: number } & DbWriteOptions) => Promise<boolean>;

  /** 仅当团队余额大于 0 时原子清零并返回清零前余额，用于余额兑换防并发双花与防吞入账。 */
  claimPositiveBalanceToZero: (params: { id: string } & DbWriteOptions) => Promise<number | null>;

  incrementBalanceById: (
    params: { id: string; amount: number } & DbWriteOptions
  ) => Promise<boolean>;

  updateWecomPermanentCodeById: (
    params: { id: string; permanentCode: string } & DbWriteOptions
  ) => Promise<boolean>;

  /** 原子登记企微在途购证席位，用于阻止同团队并发/交错订单重复计算未入账席位缺口。 */
  reserveWecomLicensePendingCapacityById: (
    params: { id: string; delta: number } & DbWriteOptions
  ) => Promise<boolean>;

  /** 原子释放明确拒单（未扣费）的企微在途购证席位（下限归零）。 */
  releaseWecomLicensePendingCapacityById: (
    params: { id: string; delta: number } & DbWriteOptions
  ) => Promise<boolean>;

  incrementWecomLicenseCapacityById: (
    params: { id: string; delta: number; releasePendingDelta?: number } & DbWriteOptions
  ) => Promise<boolean>;

  touchExportDatasetLimitById: (
    params: { id: string; now?: Date } & DbWriteOptions
  ) => Promise<boolean>;

  isExportDatasetLimitAllowed: (
    params: { id: string; cutoff: Date } & DbReadOptions
  ) => Promise<boolean>;

  touchWebSyncLimitById: (params: { id: string; now?: Date } & DbWriteOptions) => Promise<boolean>;

  clearWebSyncLimitById: (params: { id: string } & DbWriteOptions) => Promise<boolean>;

  isWebSyncLimitAllowed: (params: { id: string; cutoff: Date } & DbReadOptions) => Promise<boolean>;
};
