import { AccountCancellationSummarySchema } from './account/cancellation/type';
import z from 'zod';
import { ObjectIdSchema } from '../../common/type/mongo';
import { fallbackEnum, strictEnum } from '../../common/zod/enum';
import { LanguageSchema, type LangEnum } from '../../common/i18n/type';
import { TeamPermission } from '../permission/user/controller';
import { UserStatusEnum } from './constant';
import { TeamMemberStatusEnum } from './team/constant';
import { TeamTmbItemSchema } from './team/type';
import type { FastGPTSemType } from '../marketing/type';

export const UserTagsSchema = strictEnum(['wecom'], {
  reason: '用户标签写契约与白名单；读路径通过 AppTemplateUserTagListReadSchema 过滤未知项'
});
export const UserTagsEnum = UserTagsSchema.enum;
export type UserTagsType = z.infer<typeof UserTagsSchema>;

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
  tags: z.array(UserTagsSchema).optional(),
  hasPassword: z.boolean(),
  passwordAvailable: z.boolean().optional(),
  status: fallbackEnum(UserStatusEnum, UserStatusEnum.forbidden).meta({ description: '账号状态' })
});
export type UserType = z.infer<typeof UserSchema>;

export const SourceMemberSchema = z.object({
  name: z.string().meta({ example: '张三', description: '成员名称' }),
  avatar: z.string().nullish().meta({ description: '成员头像' }),
  status: fallbackEnum(TeamMemberStatusEnum, TeamMemberStatusEnum.leave).meta({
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
