import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import {
  BUILT_IN_NON_SSO_EXTERNAL_ACCOUNT_TYPES,
  DEFAULT_SSO_EXTERNAL_ACCOUNT_TYPE,
  EXTERNAL_ACCOUNT_TYPE_MAX_LENGTH
} from '@fastgpt/global/support/user/account/externalAccount';
import { PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 本期内置外部认证源类型常量；Schema 放开为非空字符串以便支持 sso-service 动态 type 与多源 SSO。 */
export const EXTERNAL_ACCOUNT_TYPES = [
  DEFAULT_SSO_EXTERNAL_ACCOUNT_TYPE,
  ...BUILT_IN_NON_SSO_EXTERNAL_ACCOUNT_TYPES
] as const;
export type BuiltInExternalAccountType = (typeof EXTERNAL_ACCOUNT_TYPES)[number];

/** 外部认证源标识 Schema（与未来 OceanBase VARCHAR(64) 对齐）。 */
export const ExternalAccountTypeSchema = z
  .string()
  .trim()
  .min(1)
  .max(EXTERNAL_ACCOUNT_TYPE_MAX_LENGTH);
/** 外部主体唯一标识 Schema（非空字符串，区分大小写）。 */
export const ExternalAccountIdSchema = z.string().trim().min(1);

/** 外部认证身份结构体，供 OAuth / WeChat / WeCom / SSO 认证结果统一传递。 */
export type ExternalAccountIdentity = {
  type: string;
  externalId: string;
  rawUsername?: string;
};

/** user_external_accounts 读路径归一化基准 Schema。 */
export const UserAccountReadSchema = z.object({
  _id: EntityIdSchema,
  userId: EntityIdSchema,
  type: ExternalAccountTypeSchema,
  externalId: ExternalAccountIdSchema,
  rawUsername: optionalNullToUndefined(z.string()),
  boundAt: PersistedDateSchema,
  lastLoginAt: optionalNullToUndefined(PersistedDateSchema),
  updateTime: PersistedDateSchema
});
export type UserAccountDTO = z.infer<typeof UserAccountReadSchema>;

/** 绑定外部身份写契约。 */
export const BindUserAccountWriteSchema = z.object({
  userId: EntityIdStringSchema,
  type: ExternalAccountTypeSchema,
  externalId: ExternalAccountIdSchema,
  rawUsername: z.string().min(1).optional(),
  boundAt: PersistedDateSchema.optional(),
  lastLoginAt: PersistedDateSchema.optional()
});
export type BindUserAccountWriteInput = z.input<typeof BindUserAccountWriteSchema>;

/** 外部身份绑定表仓储公开契约（与底层数据库实现完全解耦）。 */
export type UserAccountRepository = {
  /** 按唯一键 (type, externalId) 精确反查绑定记录。 */
  findByIdentity: (
    params: {
      type: string;
      externalId: string;
    } & DbReadOptions
  ) => Promise<UserAccountDTO | null>;
  /** 按 (type, externalIds) 批量反查绑定记录，用于组织同步与企业微信管理员查询。 */
  findByIdentities: (
    params: {
      type: string;
      externalIds: readonly string[];
    } & DbReadOptions
  ) => Promise<UserAccountDTO[]>;
  /** 查询单个用户的全部（或指定 type 的）外部身份绑定。 */
  listByUserId: (
    params: {
      userId: string;
      type?: string;
    } & DbReadOptions
  ) => Promise<UserAccountDTO[]>;
  /** 批量查询多个用户的外部身份绑定，消除同步与管理列表页的 N+1 查询。 */
  listByUserIds: (
    params: {
      userIds: readonly string[];
      type?: string;
    } & DbReadOptions
  ) => Promise<UserAccountDTO[]>;
  /**
   * 幂等绑定外部身份到目标用户。
   * - 若 (type, externalId) 尚不存在，则创建绑定；
   * - 若已绑定到同一 userId，则幂等刷新元信息并返回；
   * - 若已绑定到不同 userId，抛出 DbUniqueConflictError，绝不覆写归属。
   */
  bind: (params: { data: BindUserAccountWriteInput } & DbWriteOptions) => Promise<UserAccountDTO>;
  /**
   * 批量幂等绑定外部身份（供同步建号与存量迁移任务复用）。
   * 若任一条 (type, externalId) 已绑定到不同 userId，抛出 DbUniqueConflictError。
   */
  bulkBind: (
    params: {
      items: readonly BindUserAccountWriteInput[];
    } & DbWriteOptions
  ) => Promise<{ boundCount: number; existingCount: number }>;
  /** 仅在绑定归属匹配时更新最近登录时间。 */
  touchLastLogin: (
    params: {
      type: string;
      externalId: string;
      userId: string;
      lastLoginAt?: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;
  /** 删除指定用户的全部外部身份绑定（用于账号注销匿名化等清理路径）。 */
  deleteByUserId: (params: { userId: string } & DbWriteOptions) => Promise<number>;
};
