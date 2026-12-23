import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { fallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import type { FastGPTSemType } from '@fastgpt/global/support/marketing/type';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  UserStatusWriteSchema,
  UserTagsEnum,
  UserTagsSchema,
  type AdminUserStatusFilterType,
  type UserTagsType
} from '@fastgpt/global/support/user/type';
import { omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 管理端用户分页默认每页条数。 */
export const DEFAULT_USER_PAGE_LIMIT = 20;
/** 管理端用户分页单页条数上限（对齐 OpenAPI `PaginationPageSizeLimit`）。 */
export const MAX_USER_PAGE_LIMIT = PaginationPageSizeLimit;

/**
 * 与旧 Mongoose `UserSchema.password` `set` 保持 1:1 兼容的存储哈希编码：
 * 历史缺失、`null` 和空字符串必须保留原样，不能被哈希成有效摘要。
 */
export const hashUserPasswordForStorage = (password: string): string =>
  password.length > 0 ? hashStr(password) : password;

export type UserStatus = z.infer<typeof UserStatusWriteSchema>;

/**
 * 持久化用户状态读契约：
 * - 保留字段缺省（`undefined`，供旧 Mongoose 水合默认 `active` 路径识别）与显式无效值（`'unknown'`，`null`/未知枚举）的区分；
 * - 避免把显式损坏的持久化状态静默折叠为缺省而误当作 `active`。
 */
export const UserStatusFieldReadSchema = fallbackEnum(UserStatusEnum).optional();

const USER_TAG_VALUE_SET = new Set<string>(Object.values(UserTagsEnum));

export const UserDashboardGranularitySchema = strictEnum(['day', 'month', 'quarter'] as const, {
  reason: '管理端用户注册趋势聚合仅支持 day / month / quarter 三种粒度'
});
export type UserDashboardGranularity = z.infer<typeof UserDashboardGranularitySchema>;

const optionalStringSchema = z
  .unknown()
  .optional()
  .transform((value): string | undefined => (typeof value === 'string' ? value : undefined));

/** 保留 `string` 与显式 `null`（如 `contact: null` 透传），历史非字符串/缺失归约为 `undefined`。 */
const nullableDisplayStringSchema = z
  .unknown()
  .optional()
  .transform((value): string | null | undefined => {
    if (value === null) return null;
    return typeof value === 'string' ? value : undefined;
  });

const optionalEntityIdSchema = z
  .unknown()
  .optional()
  .transform((value): string | undefined => {
    const parsed = EntityIdSchema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  });

const tolerantUserTagsSchema = z
  .unknown()
  .optional()
  .transform((value): UserTagsType[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const valid = value.filter(
      (item): item is UserTagsType => typeof item === 'string' && USER_TAG_VALUE_SET.has(item)
    );
    return valid;
  });

const tolerantFastgptSemSchema = z
  .unknown()
  .optional()
  .transform((value): FastGPTSemType | undefined => {
    if (!isPlainRecord(value)) return undefined;
    const pickString = (key: keyof FastGPTSemType) =>
      typeof value[key] === 'string' ? value[key] : undefined;
    return omitUndefinedFields({
      shortUrlSource: pickString('shortUrlSource'),
      shortUrlMedium: pickString('shortUrlMedium'),
      shortUrlContent: pickString('shortUrlContent'),
      keyword: pickString('keyword'),
      search: pickString('search'),
      sourceDomain: pickString('sourceDomain'),
      visitor_id: pickString('visitor_id')
    });
  });

const tolerantUserMetaSchema = z
  .unknown()
  .optional()
  .transform((value): { isActivatedWecomLicense?: boolean } | undefined => {
    if (!isPlainRecord(value)) return undefined;
    return omitUndefinedFields({
      isActivatedWecomLicense:
        typeof value.isActivatedWecomLicense === 'boolean'
          ? value.isActivatedWecomLicense
          : undefined
    });
  });

const tolerantOpenaiAccountSchema = z
  .unknown()
  .optional()
  .transform((value): { key?: string; baseUrl?: string } | undefined => {
    if (!isPlainRecord(value)) return undefined;
    return omitUndefinedFields({
      key: typeof value.key === 'string' ? value.key : undefined,
      baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : undefined
    });
  });

/**
 * 用户领域读模型基准 Schema（严禁直接暴露持久化 `password` 哈希）：
 * - `_id` / `lastLoginTmbId` 统一归一化为小写 24-hex `EntityId`；
 * - 展示型可选字段（`contact` / `timezone` / `language` / `avatar` / `tags` / `fastgpt_sem` / `meta`）独立容错，
 *   不因历史非标准格式或脏字段阻断主流程或静默丢行；
 * - 显式保留 `contact: null` 与 `status: undefined`（供 `.lean()` 路径如注销资格/同步 1:1 消费）。
 */
const UserBaseReadSchema = z.object({
  _id: EntityIdSchema,
  username: z.string(),
  status: UserStatusFieldReadSchema,
  createTime: optionalNullToUndefined(PersistedDateSchema),
  passwordUpdateTime: optionalNullToUndefined(PersistedDateSchema),
  openaiAccount: tolerantOpenaiAccountSchema,
  timezone: optionalStringSchema,
  language: optionalStringSchema,
  lastLoginTmbId: optionalEntityIdSchema,
  fastgpt_sem: tolerantFastgptSemSchema,
  phonePrefix: optionalNullToUndefined(z.number()),
  contact: nullableDisplayStringSchema,
  tags: tolerantUserTagsSchema,
  meta: tolerantUserMetaSchema,
  avatar: optionalStringSchema
});

/** 写入返回专用的完整用户领域读模型（`create`/`createMany` 保证返回严格 `UserStatus`，绝不暴露 `password` 散列）。 */
export const UserReadSchema = UserBaseReadSchema.extend({
  status: UserStatusWriteSchema
}).transform(
  ({
    createTime,
    passwordUpdateTime,
    openaiAccount,
    timezone,
    language,
    lastLoginTmbId,
    fastgpt_sem,
    phonePrefix,
    contact,
    tags,
    meta,
    avatar,
    _id,
    username,
    status
  }) => ({
    _id,
    username,
    status,
    ...omitUndefinedFields({
      createTime,
      passwordUpdateTime,
      openaiAccount,
      timezone,
      language,
      lastLoginTmbId,
      fastgpt_sem,
      phonePrefix,
      contact,
      tags,
      meta,
      avatar
    })
  })
);
export type UserDTO = z.infer<typeof UserReadSchema>;

/** 仅含主键的窄 Read Schema。 */
export const UserIdReadSchema = UserBaseReadSchema.pick({ _id: true });
export type UserIdDTO = z.infer<typeof UserIdReadSchema>;

/** 用户名映射与主体解析窄 Read Schema（仅投影 `_id`/`username`）。 */
export const UserUsernameReadSchema = UserBaseReadSchema.pick({
  _id: true,
  username: true
});
export type UserUsernameDTO = z.infer<typeof UserUsernameReadSchema>;

/** 用户状态窄 Read Schema（保留 `.lean()` 缺省 `status` 为 `undefined`）。 */
export const UserStatusReadSchema = UserBaseReadSchema.pick({
  _id: true,
  status: true
});
export type UserStatusDTO = z.infer<typeof UserStatusReadSchema>;

/** 身份与状态校验窄 Read Schema（供会话、Whoami、团队切主与管理员改密/匿名化使用）。 */
export const UserIdentityStatusReadSchema = UserBaseReadSchema.pick({
  _id: true,
  username: true,
  status: true
});
export type UserIdentityStatusDTO = z.infer<typeof UserIdentityStatusReadSchema>;

/** 仅续期、切换团队和凭证复核读取改密时间，不扩大成员同步的身份投影。 */
export const UserSessionIdentityReadSchema = UserIdentityStatusReadSchema.extend({
  passwordUpdateTime: UserBaseReadSchema.shape.passwordUpdateTime
});
export type UserSessionIdentityDTO = z.infer<typeof UserSessionIdentityReadSchema>;

/** 账号注销流程用户基础资料窄 Read Schema（仅投影 `_id`/`username`/`status`/`language`）。 */
export const UserCancellationProfileReadSchema = UserBaseReadSchema.pick({
  _id: true,
  username: true,
  status: true,
  language: true
});
export type UserCancellationProfileDTO = z.infer<typeof UserCancellationProfileReadSchema>;

/** 用户名与联系方式窄 Read Schema（仅投影 `_id`/`username`/`contact`）。 */
export const UserContactReadSchema = UserBaseReadSchema.pick({
  _id: true,
  username: true,
  contact: true
});
export type UserContactDTO = z.infer<typeof UserContactReadSchema>;

/** 运行时上下文窄 Read Schema（仅投影 `_id`/`username`/`contact`/`timezone`）。 */
export const UserRunningInfoReadSchema = UserBaseReadSchema.pick({
  _id: true,
  username: true,
  contact: true,
  timezone: true
});
export type UserRunningInfoDTO = z.infer<typeof UserRunningInfoReadSchema>;

/** 时区窄 Read Schema（仅投影 `_id`/`timezone`）。 */
export const UserTimezoneReadSchema = UserBaseReadSchema.pick({
  _id: true,
  timezone: true
});
export type UserTimezoneDTO = z.infer<typeof UserTimezoneReadSchema>;

/** 语言偏好窄 Read Schema（仅投影 `_id`/`language`）。 */
export const UserLanguageReadSchema = UserBaseReadSchema.pick({
  _id: true,
  language: true
});
export type UserLanguageDTO = z.infer<typeof UserLanguageReadSchema>;

/** 站内信与通知投递窄 Read Schema（仅投影 `_id`/`username`/`language`/`contact`）。 */
export const UserInformTargetReadSchema = UserBaseReadSchema.pick({
  _id: true,
  username: true,
  language: true,
  contact: true
});
export type UserInformTargetDTO = z.infer<typeof UserInformTargetReadSchema>;

/** CRM 访客归因窄 Read Schema（仅投影 `_id`/`fastgpt_sem`）。 */
export const UserFastgptSemReadSchema = UserBaseReadSchema.pick({
  _id: true,
  fastgpt_sem: true
});
export type UserFastgptSemDTO = z.infer<typeof UserFastgptSemReadSchema>;

/** 密码校验与过期检查窄 Read Schema（仅返回 `hasPassword` 布尔值，绝不透出密码散列）。 */
export const UserPasswordCheckReadSchema = z.object({
  _id: EntityIdSchema,
  username: z.string(),
  passwordUpdateTime: optionalNullToUndefined(PersistedDateSchema),
  hasPassword: z.boolean()
});
export type UserPasswordCheckDTO = z.infer<typeof UserPasswordCheckReadSchema>;

/** 改密敏感验证窄 Read Schema（仅投影 `_id`/`username`/`status`/`language`/`hasPassword`）。 */
export const UserPasswordVerificationReadSchema = z.object({
  _id: EntityIdSchema,
  username: z.string(),
  status: UserStatusFieldReadSchema,
  language: optionalStringSchema,
  hasPassword: z.boolean()
});
export type UserPasswordVerificationDTO = z.infer<typeof UserPasswordVerificationReadSchema>;

/** 用户详情聚合窄 Read Schema（供 `getUserDetail` 组装 `UserDetailType`，绝不透出密码散列）。 */
export const UserDetailReadSchema = UserBaseReadSchema.pick({
  _id: true,
  username: true,
  status: true,
  timezone: true,
  contact: true,
  language: true,
  tags: true
}).extend({
  hasPassword: z.boolean()
});
export type UserDetailDTO = z.infer<typeof UserDetailReadSchema>;

/** 登录状态流转窄 Read Schema（供密码/验证码/OAuth 登录事务读写）。 */
export const UserLoginReadSchema = UserBaseReadSchema.pick({
  _id: true,
  username: true,
  status: true,
  lastLoginTmbId: true,
  language: true,
  contact: true,
  fastgpt_sem: true
});
export type UserLoginDTO = z.infer<typeof UserLoginReadSchema>;

/** 管理端用户列表分页窄 Read Schema（透传持久化 `status`/`createTime`，不在仓储虚构默认值，由外层响应契约保持原有校验语义）。 */
export const UserAdminListItemReadSchema = UserBaseReadSchema.pick({
  _id: true,
  username: true,
  contact: true,
  avatar: true,
  status: true,
  createTime: true
}).transform(({ _id, username, contact, avatar, status, createTime }) => ({
  _id,
  username,
  ...omitUndefinedFields({ contact, avatar, status, createTime })
}));
export type UserAdminListItemDTO = z.infer<typeof UserAdminListItemReadSchema>;

/** 管理端注册趋势图分桶聚合窄 Read Schema。 */
export const UserDashboardBucketReadSchema = z.object({
  date: PersistedDateSchema,
  count: z.number()
});
export type UserDashboardBucketDTO = z.infer<typeof UserDashboardBucketReadSchema>;

/* ============ DB-Agnostic Write Schemas & Parameter Types ============ */

const WriteFastgptSemSchema = z.object({
  shortUrlSource: z.string().optional(),
  shortUrlMedium: z.string().optional(),
  shortUrlContent: z.string().optional(),
  keyword: z.string().optional(),
  search: z.string().optional(),
  sourceDomain: z.string().optional(),
  visitor_id: z.string().optional()
});

/** 新建用户严进写契约。 */
export const CreateUserWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  username: z.string().min(1),
  password: z.string().optional(),
  status: UserStatusWriteSchema.optional(),
  passwordUpdateTime: PersistedDateSchema.optional(),
  createTime: PersistedDateSchema.optional(),
  timezone: z.string().optional(),
  language: z.string().optional(),
  lastLoginTmbId: EntityIdStringSchema.optional(),
  fastgpt_sem: WriteFastgptSemSchema.optional(),
  phonePrefix: z.number().finite().optional(),
  contact: z.string().nullish(),
  tags: z.array(UserTagsSchema).optional(),
  meta: z.object({ isActivatedWecomLicense: z.boolean().optional() }).optional(),
  avatar: z.string().optional()
});
export type CreateUserWriteInput = z.input<typeof CreateUserWriteSchema>;

/** 局部更新用户资料写契约（仅持久化调用方实际传入的非 `undefined` 字段）。 */
export const UpdateUserProfileWriteSchema = z.object({
  username: z.string().min(1).optional(),
  password: z.string().optional(),
  passwordUpdateTime: PersistedDateSchema.optional(),
  status: UserStatusWriteSchema.optional(),
  timezone: z.string().optional(),
  language: z.string().optional(),
  lastLoginTmbId: EntityIdStringSchema.optional(),
  contact: z.string().nullish(),
  fastgpt_sem: WriteFastgptSemSchema.optional()
});
export type UpdateUserProfileWriteInput = z.input<typeof UpdateUserProfileWriteSchema>;

/** `users` 领域仓储公开契约（Phase 1A Mongo 先行收口）。 */
export type UserRepository = {
  /** 按用户名查询用户主键 ID（仅投影 `_id`）。 */
  findIdByUsername: (params: { username: string } & DbReadOptions) => Promise<string | null>;

  /** 按主键查询用户名摘要（仅投影 `_id`/`username`）。 */
  findUsernameById: (params: { id: string } & DbReadOptions) => Promise<UserUsernameDTO | null>;

  /** 按主键查询用户名与状态（仅投影 `_id`/`username`/`status`）。 */
  findIdentityStatusById: (
    params: { id: string } & DbReadOptions
  ) => Promise<UserIdentityStatusDTO | null>;

  /** 复核会话身份、账号状态与密码更新时间。 */
  findSessionIdentityById: (
    params: { id: string } & DbReadOptions
  ) => Promise<UserSessionIdentityDTO | null>;

  /** 按主键查询账号注销流程所需窄资料（仅投影 `_id`/`username`/`status`/`language`）。 */
  findCancellationProfileById: (
    params: { id: string } & DbReadOptions
  ) => Promise<UserCancellationProfileDTO | null>;

  /** 按主键查询 `getUserDetail` 所需用户详情窄视图（含 `hasPassword`）。 */
  findDetailById: (params: { id: string } & DbReadOptions) => Promise<UserDetailDTO | null>;

  /** 按主键查询登录流程窄视图（不含密码散列）。 */
  findLoginById: (params: { id: string } & DbReadOptions) => Promise<UserLoginDTO | null>;

  /** 按用户名查询登录流程窄视图（不含密码散列）。 */
  findLoginByUsername: (
    params: { username: string } & DbReadOptions
  ) => Promise<UserLoginDTO | null>;

  /** 按用户名与单层摘要密码校验凭据并返回登录窄视图（`""` 保持非空校验语义）。 */
  findLoginByCredentials: (
    params: { username: string; password: string } & DbReadOptions
  ) => Promise<UserLoginDTO | null>;

  /** 按主键查询密码过期检查及 root 改密所需窄视图（含 `hasPassword`）。 */
  findPasswordCheckById: (
    params: { id: string } & DbReadOptions
  ) => Promise<UserPasswordCheckDTO | null>;

  /** 按主键查询改密敏感验证所需窄视图（含 `hasPassword`）。 */
  findPasswordVerificationById: (
    params: { id: string } & DbReadOptions
  ) => Promise<UserPasswordVerificationDTO | null>;

  /** 按主键查询运行人上下文窄视图（仅投影 `_id`/`username`/`contact`/`timezone`）。 */
  findRunningInfoById: (
    params: { id: string } & DbReadOptions
  ) => Promise<UserRunningInfoDTO | null>;

  /** 按主键查询用户时区窄视图（仅投影 `_id`/`timezone`）。 */
  findTimezoneById: (params: { id: string } & DbReadOptions) => Promise<UserTimezoneDTO | null>;

  /** 按主键查询用户用户名与联系方式（仅投影 `_id`/`username`/`contact`）。 */
  findContactById: (params: { id: string } & DbReadOptions) => Promise<UserContactDTO | null>;

  /** 按主键查询通知发送目标信息（仅投影 `_id`/`username`/`language`/`contact`）。 */
  findInformTargetById: (
    params: { id: string } & DbReadOptions
  ) => Promise<UserInformTargetDTO | null>;

  /** 按主键查询用户语言偏好（仅投影 `_id`/`language`）。 */
  findLanguageById: (params: { id: string } & DbReadOptions) => Promise<UserLanguageDTO | null>;

  /** 按主键查询 CRM 归因参数（仅投影 `_id`/`fastgpt_sem`）。 */
  findFastgptSemById: (params: { id: string } & DbReadOptions) => Promise<UserFastgptSemDTO | null>;

  /** 在候选用户 ID 列表中查找首个已激活企微许可证的用户 ID（仅投影 `_id`）。 */
  findFirstActivatedWecomLicenseIdByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<string | null>;

  /** 判断指定用户名是否已存在。 */
  existsByUsername: (params: { username: string } & DbReadOptions) => Promise<boolean>;

  /** 判断指定主键且处于特定状态的用户是否存在。 */
  existsByIdAndStatus: (
    params: { id: string; status: UserStatus } & DbReadOptions
  ) => Promise<boolean>;

  /** 校验用户主键与单层摘要密码是否匹配。 */
  existsByIdAndPassword: (
    params: { id: string; password: string } & DbReadOptions
  ) => Promise<boolean>;

  /** 统计系统总用户数。 */
  countAll: (params?: DbReadOptions) => Promise<number>;

  /** 统计创建时间早于指定时间的用户数。 */
  countCreatedBefore: (params: { before: Date } & DbReadOptions) => Promise<number>;

  /** 按 username 批量查询用户 ID 映射（`userId -> username`）。 */
  findUserIdMapByUsernames: (
    params: { usernames: readonly string[] } & DbReadOptions
  ) => Promise<Map<string, string>>;

  /** 按用户 ID 列表分片批量回表用户名（仅投影 `_id`/`username`）。 */
  listUsernamesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<UserUsernameDTO[]>;

  /** 按用户名列表分片批量回表用户 ID 与用户名（仅投影 `_id`/`username`）。 */
  listUsernamesByUsernames: (
    params: { usernames: readonly string[] } & DbReadOptions
  ) => Promise<UserUsernameDTO[]>;

  /** 按用户 ID 列表分片批量回表用户名与联系方式（仅投影 `_id`/`username`/`contact`）。 */
  listContactsByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<UserContactDTO[]>;

  /** 按用户 ID 列表分片批量回表用户状态（仅投影 `_id`/`status`）。 */
  listStatusesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<UserStatusDTO[]>;

  /** 按用户 ID 列表分片批量回表语言偏好（仅投影 `_id`/`language`）。 */
  listLanguagesByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<UserLanguageDTO[]>;

  /** 游标分批列举全量用户主键 ID（用于全员站内信投递）。 */
  listAllIds: (params?: DbReadOptions) => Promise<string[]>;

  /** 按用户名或联系方式关键字（可选限定候选 ID）检索匹配用户 ID 列表。 */
  listIdsByKeyword: (
    params: { searchKey: string; ids?: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;

  /** 按直接命中的用户 ID 列表或作用域内关键字正则匹配用户联系方式列表（仅投影 `_id`/`username`/`contact`）。 */
  listContactsByIdsOrKeyword: (
    params: {
      includedIds: readonly string[];
      scopeIds: readonly string[];
      searchKey: string;
    } & DbReadOptions
  ) => Promise<UserContactDTO[]>;

  /** 在候选用户 ID 范围内按用户名前缀筛选同期同步候选记录（仅投影 `_id`/`username`/`status`）。 */
  listSyncCandidatesByIdsAndPrefix: (
    params: { ids: readonly string[]; prefix: string } & DbReadOptions
  ) => Promise<UserIdentityStatusDTO[]>;

  /** 管理端用户列表分页查询（支持精确 `userId`、模糊 `username` 与多选虚拟状态过滤）。 */
  findAdminPage: (
    params: {
      userId?: string;
      username?: string;
      statuses?: readonly AdminUserStatusFilterType[];
      offset: number;
      limit: number;
    } & DbReadOptions
  ) => Promise<{ list: UserAdminListItemDTO[]; total: number }>;

  /** 管理端按日/月/季度及指定时区统计新增注册用户分桶聚合。 */
  aggregateRegistrationBuckets: (
    params: {
      startTime: Date;
      timezone: string;
      granularity: UserDashboardGranularity;
    } & DbReadOptions
  ) => Promise<UserDashboardBucketDTO[]>;

  /** 创建单个用户（`username` 唯一冲突映射为 `DbUniqueConflictError`）。 */
  create: (params: { data: CreateUserWriteInput } & DbWriteOptions) => Promise<UserDTO>;

  /** 按输入顺序分片有序创建用户（`username` 唯一冲突映射为 `DbUniqueConflictError`）。 */
  createMany: (
    params: { items: readonly CreateUserWriteInput[] } & DbWriteOptions
  ) => Promise<UserDTO[]>;

  /** 仅当持久化记录缺少 `status` 字段时，将其初始化为 `inactive`（用于旧库升级后 `root` 激活）。 */
  markInactiveIfStatusMissing: (params: { id: string } & DbWriteOptions) => Promise<boolean>;

  /** 带状态守卫的原子改密（激活并写入 `passwordUpdateTime`），返回是否命中并更新。 */
  updatePasswordWithStatusGuard: (
    params: {
      id: string;
      password: string;
      passwordUpdateTime: Date;
      expectedStatus?: UserStatus;
      excludeStatus?: UserStatus;
      requireUsername?: string;
      nextStatus?: UserStatus;
      language?: string;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按主键局部更新用户资料（仅写入非 `undefined` 字段，支持 `contact: null` 显式清空）。 */
  updateProfileById: (
    params: {
      id: string;
      data: UpdateUserProfileWriteInput;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按主键列表分片批量更新用户状态。 */
  updateStatusByIds: (
    params: { ids: readonly string[]; status: UserStatus } & DbWriteOptions
  ) => Promise<number>;

  /** 按企微用户名更新 `meta.isActivatedWecomLicense` 标记。 */
  updateWecomLicenseByUsername: (
    params: { username: string; activated: boolean } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按主键更新 `meta.isActivatedWecomLicense` 标记，避免并发改名写错对象。 */
  updateWecomLicenseById: (
    params: { id: string; activated: boolean } & DbWriteOptions
  ) => Promise<boolean>;

  /** 账号注销终态匿名化：置为禁用、替换不可登录用户名与随机密码，并 `$unset` 敏感/关联字段。 */
  anonymizeById: (
    params: { id: string; username: string; password: string } & DbWriteOptions
  ) => Promise<boolean>;
};
