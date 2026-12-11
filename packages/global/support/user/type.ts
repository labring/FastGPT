import { AccountCancellationSummarySchema } from './account/cancellation/type';
import z from 'zod';
import { ObjectIdSchema } from '../../common/type/mongo';
import { LanguageSchema, type LangEnum } from '../../common/i18n/type';
import { requiredFallbackEnum, strictEnum } from '../../common/zod/enum';
import { TeamPermission } from '../permission/user/controller';
import { UserStatusEnum } from './constant';
import { TeamMemberStatusEnum } from './team/constant';
import { TeamMemberStatusReadSchema, TeamTmbItemSchema } from './team/type';
import type { FastGPTSemType } from '../marketing/type';

export const UserTagsSchema = strictEnum(['wecom'], {
  reason: '用户标签用于精准权限/模板匹配与写侧强校验；读路径数组由 UserTagsReadSchema 过滤未知标签'
});
export const UserTagsEnum = UserTagsSchema.enum;
export type UserTagsType = z.infer<typeof UserTagsSchema>;

const normalizeUserTagsRead = (value: unknown): unknown => {
  if (!Array.isArray(value)) return value;
  return value.filter((item): item is UserTagsType => UserTagsSchema.safeParse(item).success);
};

/** 读路径用户标签列表：丢弃跨版本未识别标签，避免未知标签混入匹配集合导致误命中。 */
export const UserTagsReadSchema = z.preprocess(
  normalizeUserTagsRead,
  z.array(UserTagsSchema).optional()
);

export const UserStatusWriteSchema = strictEnum(UserStatusEnum, {
  reason: '用户账号状态写路径强校验，禁止未知状态写入数据库'
});
export const UserStatusReadSchema = requiredFallbackEnum(UserStatusEnum);
export type UserStatusReadType = z.infer<typeof UserStatusReadSchema>;

// cancelled 只用于管理端筛选与展示，不能写入 users.status。
export const AdminUserStatusFilterSchema = strictEnum(
  { ...UserStatusEnum, cancelled: 'cancelled' },
  {
    reason: '管理端用户状态多选筛选枚举（含虚拟 cancelled 状态），不可静默放宽或丢弃'
  }
);
export type AdminUserStatusFilterType = z.infer<typeof AdminUserStatusFilterSchema>;

export type UserMetaType = {
  isActivatedWecomLicense?: boolean;
};

export type UserModelSchema = {
  _id: string;
  username: string;
  password?: string;
  openaiKey: string;
  createTime: number;
  timezone: string;
  language: `${LangEnum}`;
  status: UserStatusEnum;
  lastLoginTmbId?: string;
  passwordUpdateTime?: Date;
  fastgpt_sem?: FastGPTSemType;
  contact?: string | null;
  tags: UserTagsType[];
  meta?: UserMetaType;
};

export const UserSchema = z.object({
  _id: ObjectIdSchema,
  username: z.string(),
  avatar: z.string().nullish(),
  timezone: z.string(),
  // 会话读取兼容历史 null/空串及未知语言偏好，回退英文而不阻断登录恢复。
  language: LanguageSchema.catch('en').optional(),
  accountCancellation: AccountCancellationSummarySchema.optional(),
  team: TeamTmbItemSchema,
  permission: z.instanceof(TeamPermission),
  contact: z.string().nullish(),
  tags: UserTagsReadSchema,
  hasPassword: z.boolean(),
  passwordAvailable: z.boolean().optional(),
  status: UserStatusReadSchema.meta({ description: '账号状态' })
});
export type UserType = z.infer<typeof UserSchema>;

export const SourceMemberSchema = z.object({
  name: z.string().meta({ example: '张三', description: '成员名称' }),
  avatar: z.string().nullish().meta({ description: '成员头像' }),
  status: TeamMemberStatusReadSchema.meta({
    example: TeamMemberStatusEnum.active,
    description: '成员状态'
  })
});
export type SourceMemberType = z.infer<typeof SourceMemberSchema>;

export const TeamMetaSchema = z.object({
  wecom: z
    .object({
      permanentCode: z.string(),
      corpId: z.string(),
      licenseCapacity: z.int().min(0).default(0)
    })
    .optional()
});

export type TeamMetaType = z.infer<typeof TeamMetaSchema>;
