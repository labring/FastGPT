import type { TeamMetaType } from '../type';
import { ObjectIdSchema } from '../../../common/type/mongo';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '../../../common/zod/enum';
import { TeamMemberRoleEnum, TeamMemberStatusEnum } from './constant';
import type { GroupMemberRole } from '../../permission/memberGroup/constant';
import { TeamPermission } from '../../permission/user/controller';
import { z } from 'zod';
import { TeamAccountCancellationStatusSchema } from '../account/cancellation/type';

/** 团队成员状态写契约：用于写路径变更与查询筛选入参，非法值必须返回 400。 */
export const TeamMemberStatusWriteSchema = strictEnum(TeamMemberStatusEnum, {
  reason: '团队成员状态写路径与查询筛选强校验，禁止静默降级为活跃状态或放宽筛选'
});

/** 团队成员状态读契约：保留历史 `'waiting'`（已弃用），其余显式未知状态统一回退为 `'unknown'`，绝不可误判为活跃成员。 */
export const TeamMemberStatusReadSchema = fallbackEnum({
  ...TeamMemberStatusEnum,
  waiting: 'waiting'
} as const);

/** 团队成员角色读契约：保留 `owner` 与历史 `null`/`undefined`，其余未知角色 fail-closed 降级为 `undefined`。 */
export const TeamMemberRoleReadSchema = z.union([
  z.null(),
  optionalFallbackEnum(TeamMemberRoleEnum)
]);

export const OpenaiAccountSchema = z.object({
  key: z.string(),
  baseUrl: z.string()
});
export type OpenaiAccountType = z.infer<typeof OpenaiAccountSchema>;

export const ThidPartyAccountSchema = z.object({
  openaiAccount: OpenaiAccountSchema.optional(),
  externalWorkflowVariables: z.record(z.string(), z.string()).optional()
});
export type ThirdPartyAccountType = z.infer<typeof ThidPartyAccountSchema>;

export type TeamSchema = {
  _id: string;
  name: string;
  ownerId: string;
  avatar: string;
  createTime: Date;
  balance: number;
  limit: {
    lastExportDatasetTime: Date;
    lastWebsiteSyncTime: Date;
  };
  notificationAccount?: string;
  meta?: TeamMetaType;
  deleteTime?: Date;
} & ThirdPartyAccountType;

export type TeamMemberSchema = {
  _id: string;
  teamId: string;
  userId: string;
  createTime: Date;
  updateTime?: Date;
  lastSwitchTime?: Date;
  name: string;
  /**
   * 基于成员名生成的规范化拼音排序键（0:字母/拼音、1:数字、2:其他），供索引排序分页使用。
   * v4.18.0 后台迁移过渡期暂保持可选，下一版本确认全量回填后改为必填。
   */
  nameSortKey?: string;
  /** 成员名是否由显式来源设置；false 表示 name 是待确认的 username 回落值。存量文档迁移前可能缺失该字段。 */
  isSetMemberName?: boolean;
  role: TeamMemberRoleEnum;
  status: TeamMemberStatusEnum;
  /** 进入 `pendingLeave` 前是否已由管理员显式停用（`forbidden`）；为 true 时暂存期间不放行个人 API Key 与 MCP，同步复出后恢复为 `forbidden`。 */
  forbiddenBeforePendingLeave?: boolean;
  avatar: string;
};

export const TeamTmbItemSchema = ThidPartyAccountSchema.extend({
  userId: ObjectIdSchema,
  teamId: ObjectIdSchema,
  teamAvatar: z.string().nullish(),
  teamName: z.string(),
  // 兼容历史 null 和缺失值，输出保持字符串；已有空串和名称原样返回。
  memberName: z
    .preprocess((value) => value ?? undefined, z.string().default('Member'))
    .meta({ description: '成员展示名称；历史空值回落为 Member', example: '张三' }),
  isSetMemberName: z.boolean().default(false),
  avatar: z.string().nullish(),
  balance: z.number().optional(),
  tmbId: ObjectIdSchema,
  role: TeamMemberRoleReadSchema,
  status: TeamMemberStatusReadSchema,
  notificationAccount: z.string().nullish(),
  permission: z.instanceof(TeamPermission),
  isWecomTeam: z.boolean().optional(),
  lastSwitchTime: z.union([z.date(), z.iso.datetime({ offset: true })]).optional(),
  accountCancellation: z
    .object({
      status: TeamAccountCancellationStatusSchema,
      scheduledCancelAt: z.union([z.date(), z.iso.datetime({ offset: true })]).optional()
    })
    .optional()
});
export type TeamTmbItemType = z.infer<typeof TeamTmbItemSchema>;

export type TeamMemberItemType<
  Options extends {
    withPermission?: boolean;
    withOrgs?: boolean;
    withGroupRole?: boolean;
  } = { withPermission: true; withOrgs: true; withGroupRole: false }
> = {
  userId: string;
  /** 登录用户名，仅在查询了关联用户的接口中返回。 */
  username?: string;
  tmbId: string;
  teamId: string;
  memberName: string;
  /** 成员名是否已由显式来源设置；为 false 时 memberName 是待确认的回落展示名（登录用户名或空串），不是用户提交值。 */
  isSetMemberName: boolean;
  avatar: string;
  role: `${TeamMemberRoleEnum}`;
  status: `${TeamMemberStatusEnum}`;
  contact?: string | null;
  createTime: Date;
  updateTime?: Date;
} & (Options extends { withPermission: true }
  ? {
      permission: TeamPermission;
    }
  : unknown) &
  (Options extends { withOrgs: true }
    ? {
        orgs?: string[]; // full path name, pattern: /teamName/orgname1/orgname2
      }
    : unknown) &
  (Options extends { withGroupRole: true }
    ? {
        groupRole?: `${GroupMemberRole}`;
      }
    : unknown);

export type TeamInvoiceHeaderType = {
  teamName: string;
  unifiedCreditCode: string;
  companyAddress?: string;
  companyPhone?: string;
  bankName?: string;
  bankAccount?: string;
  needSpecialInvoice: boolean;
  contactPhone: string;
  emailAddress: string;
};

export type TeamInvoiceHeaderInfoSchemaType = TeamInvoiceHeaderType & {
  _id: string;
  teamId: string;
};

export type TransferredResourceKind =
  | 'agent'
  | 'workflow'
  | 'appFolder'
  | 'plugin'
  | 'toolFolder'
  | 'dataset'
  | 'datasetFolder'
  | 'skill'
  | 'skillFolder'
  | 'group';

export type TransferredResourceItem = {
  kind: TransferredResourceKind;
  name: string;
};
