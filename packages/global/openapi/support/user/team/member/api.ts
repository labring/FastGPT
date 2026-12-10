import z from 'zod';
import { createEntityIdSchema } from '../../../../../common/string/entityId';
import { BoolSchema } from '../../../../../common/zod';
import { fallbackEnum, optionalFallbackEnum, strictEnum } from '../../../../../common/zod/enum';
import { ObjectIdSchema } from '../../../../../common/type/mongo';
import { GroupMemberRole } from '../../../../../support/permission/memberGroup/constant';
import { PermissionSchema } from '../../../../../support/permission/controller';
import { TeamMemberStatusEnum } from '../../../../../support/user/team/constant';
import { TeamMemberNameSchema } from '../../../../../support/user/team/memberName';
import {
  TeamMemberStatusWriteSchema,
  TeamTmbItemSchema
} from '../../../../../support/user/team/type';
import { PaginationResponseSchema, createPaginationSchema } from '../../../../api';

const TeamMemberIdSchema = ObjectIdSchema.meta({
  example: '68ad85a7463006c963799a06',
  description: '团队成员 ID'
});

/** 离开/移出接口使用的规范化成员 ID（统一归一化为小写 24 位 hex，确保与数据库等值比较一致）。 */
const NormalizedTeamMemberIdSchema = createEntityIdSchema({
  example: '68ad85a7463006c963799a06',
  description: '团队成员 ID'
});

const TeamMemberStatusFilterSchema = TeamMemberStatusWriteSchema.meta({
  example: TeamMemberStatusEnum.active,
  description: '团队成员状态'
});

const TEAM_MEMBER_LIST_STATUS_VALUES = [
  TeamMemberStatusEnum.active,
  TeamMemberStatusEnum.pendingLeave,
  TeamMemberStatusEnum.leave,
  TeamMemberStatusEnum.forbidden,
  'waiting'
] as const;

/** 团队成员列表响应状态读契约：兼容历史 `waiting`，其余跨版本未知状态降级为 `'unknown'`（绝不误判为活跃）。 */
export const TeamMemberListStatusReadSchema = fallbackEnum(TEAM_MEMBER_LIST_STATUS_VALUES).meta({
  example: TeamMemberStatusEnum.active,
  description: '团队成员状态；waiting 为历史兼容值（已弃用），未知跨版本状态回退为 unknown'
});
export type TeamMemberListStatusReadType = z.infer<typeof TeamMemberListStatusReadSchema>;

/** 团队成员列表群组角色读契约：未知角色 fail-closed 降级为 `undefined`。 */
export const TeamMemberListGroupRoleReadSchema = optionalFallbackEnum(GroupMemberRole).meta({
  description: '成员在筛选成员组中的角色'
});

/* ============================================================================
 * API: 获取团队成员数量
 * Route: GET /api/proApi/support/user/team/member/count
 * Method: GET
 * Description: 获取当前团队未离开及未停用的成员数量。
 * Tags: ['成员管理', '团队管理', 'Read']
 * ============================================================================ */

export const GetTeamMemberCountResponseSchema = z.object({
  count: z.number().int().nonnegative().meta({
    example: 10,
    description: '当前团队成员数量'
  })
});
export type GetTeamMemberCountResponseType = z.infer<typeof GetTeamMemberCountResponseSchema>;

/* ============================================================================
 * API: 删除团队成员
 * Route: DELETE /api/proApi/support/user/team/member/delete
 * Method: DELETE
 * Description: 将指定团队成员移出当前团队或确认待交接离职成员离开，必须指定成员接收其资源与权限。
 * Tags: ['成员管理', '团队管理', 'Delete']
 * ============================================================================ */

export const DeleteTeamMemberActionEnum = strictEnum(['remove', 'confirmLeave'], {
  reason: '移出成员或确认离职交接动作直接控制不可逆权限变更，不可静默降级'
}).meta({
  description: '界面确认的操作类型：remove 移出团队、confirmLeave 确认待离开成员离职交接'
});
export type DeleteTeamMemberActionType = z.infer<typeof DeleteTeamMemberActionEnum>;

export const DeleteTeamMemberQuerySchema = z.object({
  tmbId: NormalizedTeamMemberIdSchema,
  transferTmbId: NormalizedTeamMemberIdSchema.meta({
    description: '接收离职成员资源与权限的活跃团队成员 ID（必填）'
  }),
  action: DeleteTeamMemberActionEnum.optional().meta({
    description:
      '显式操作类型；确认 pendingLeave 成员离开时必传 confirmLeave，缺省在非同步模式下按 remove 处理，若目标已变为 pendingLeave 则返回 409 提示刷新'
  })
});
export type DeleteTeamMemberQueryType = z.infer<typeof DeleteTeamMemberQuerySchema>;

/* ============================================================================
 * API: 停用团队成员
 * Route: POST /api/proApi/support/user/team/member/forbid
 * Method: POST
 * Description: 在外部成员同步模式下停用指定活跃团队成员（保留原有资源、权限与凭证）。
 * Tags: ['成员管理', '团队管理', 'Write']
 * ============================================================================ */

export const ForbidTeamMemberBodySchema = z.object({
  tmbId: NormalizedTeamMemberIdSchema.meta({ description: '需要停用的团队成员 ID' })
});
export type ForbidTeamMemberBodyType = z.infer<typeof ForbidTeamMemberBodySchema>;

/* ============================================================================
 * API: 导出团队成员
 * Route: GET /api/proApi/support/user/team/member/export
 * Method: GET
 * Description: 将当前团队成员信息导出为 XLSX 文件。
 * Tags: ['成员管理', '团队管理', 'Read']
 * ============================================================================ */

export const ExportTeamMembersResponseSchema = z.string().meta({
  description: '导出的团队成员 XLSX 文件',
  format: 'binary'
});
export type ExportTeamMembersResponseType = z.infer<typeof ExportTeamMembersResponseSchema>;

/* ============================================================================
 * API: 离开团队
 * Route: DELETE /api/proApi/support/user/team/member/leave
 * Method: DELETE
 * Description: 当前用户主动离开当前团队，必须指定成员接收其资源与权限；团队所有者不能执行此操作。
 * Tags: ['成员管理', '团队管理', 'Delete']
 * ============================================================================ */

export const LeaveTeamQuerySchema = z.object({
  transferTmbId: NormalizedTeamMemberIdSchema.meta({
    description: '接收离职成员资源与权限的活跃团队成员 ID（必填）'
  })
});
export type LeaveTeamQueryType = z.infer<typeof LeaveTeamQuerySchema>;

/* ============================================================================
 * API: 获取团队成员列表
 * Route: POST /api/proApi/support/user/team/member/list
 * Method: POST
 * Description: 分页获取当前团队成员，支持状态、关键词、组织、成员组和指定成员 ID 筛选，默认按状态分组后按成员名首字母/拼音排序（同首字母中文优先于英文，数字和其他字符排在后面），并可选择将当前登录成员置顶及返回权限与组织信息。
 * Tags: ['成员管理', '团队管理', 'Read']
 * ============================================================================ */

export const ListTeamMembersBodySchema = createPaginationSchema({
  withPermission: z.boolean().optional().meta({
    description: '是否返回成员权限信息'
  }),
  withOrgs: z.boolean().optional().meta({
    description: '是否返回成员所属组织信息'
  }),
  searchKey: z.string().optional().meta({
    example: '张三',
    description: '按用户名、联系方式或成员名称搜索'
  }),
  groupId: ObjectIdSchema.optional().meta({
    example: '68ad85a7463006c963799a07',
    description: '按成员组 ID 筛选'
  }),
  orgId: z
    .union([ObjectIdSchema, z.literal('')])
    .optional()
    .meta({
      example: '68ad85a7463006c963799a08',
      description: '按组织 ID 筛选；空字符串表示根组织'
    }),
  status: TeamMemberStatusFilterSchema.optional(),
  statuses: z
    .array(TeamMemberStatusFilterSchema)
    .optional()
    .meta({
      example: [TeamMemberStatusEnum.pendingLeave, TeamMemberStatusEnum.leave],
      description: '按多个成员状态筛选；与 status 同时传入时优先使用 statuses，空数组返回空列表'
    }),
  tmbIds: z.array(TeamMemberIdSchema).optional().meta({
    description: '按成员 ID 精确筛选；空数组返回空列表，可与组织和成员组筛选求交'
  }),
  currentFirst: BoolSchema.optional().meta({
    description: '是否将当前登录成员置于列表首位；搜索和其他筛选条件仍优先生效'
  })
});
export type ListTeamMembersBodyType = z.infer<typeof ListTeamMembersBodySchema>;
export const TeamMemberListItemSchema = z
  .object({
    userId: ObjectIdSchema.meta({ description: '用户 ID' }),
    username: z.string().meta({
      description: '登录用户名',
      example: 'zhangsan'
    }),
    tmbId: TeamMemberIdSchema,
    teamId: ObjectIdSchema.meta({ description: '团队 ID' }),
    memberName: TeamTmbItemSchema.shape.memberName.meta({
      description: '团队成员名；即数据库成员名，未显式设置过时为加入时的回落值'
    }),
    isSetMemberName: z.boolean().default(false).meta({
      description:
        '成员名是否已由显式来源设置；为 false 时 memberName 是待确认的回落展示名，不是用户提交值'
    }),
    avatar: z.string().nullish().meta({ description: '团队成员头像' }),
    role: z.string().optional().meta({ description: '团队成员角色，owner 表示所有者' }),
    status: TeamMemberListStatusReadSchema,
    contact: z.string().nullish().meta({ description: '成员联系方式' }),
    createTime: z.coerce.date().meta({ description: '加入团队时间' }),
    updateTime: z.coerce.date().optional().meta({ description: '成员信息更新时间' }),
    permission: PermissionSchema.optional().meta({ description: '成员权限信息' }),
    orgs: z.array(z.string()).optional().meta({ description: '成员所属组织路径列表' }),
    groupRole: TeamMemberListGroupRoleReadSchema
  })
  .meta({ description: '团队成员信息' });

export const ListTeamMembersResponseSchema = PaginationResponseSchema(TeamMemberListItemSchema);
export type ListTeamMembersResponseType = z.infer<typeof ListTeamMembersResponseSchema>;

/* ============================================================================
 * API: 恢复团队成员
 * Route: POST /api/proApi/support/user/team/member/restore
 * Method: POST
 * Description: 将指定团队成员状态恢复为 active。
 * Tags: ['成员管理', '团队管理', 'Write']
 * ============================================================================ */

export const RestoreTeamMemberBodySchema = z.object({
  tmbId: TeamMemberIdSchema.meta({ description: '需要恢复的团队成员 ID' })
});
export type RestoreTeamMemberBodyType = z.infer<typeof RestoreTeamMemberBodySchema>;

/* ============================================================================
 * API: 更新团队成员邀请状态
 * Route: PUT /api/proApi/support/user/team/member/updateInvite
 * Method: PUT
 * Description: 当前用户更新自己的团队成员邀请状态。
 * Tags: ['成员管理', '团队管理', 'Write']
 * ============================================================================ */

export const UpdateTeamMemberInviteBodySchema = z.object({
  tmbId: TeamMemberIdSchema,
  status: TeamMemberStatusFilterSchema
});
export type UpdateTeamMemberInviteBodyType = z.infer<typeof UpdateTeamMemberInviteBodySchema>;
/* ============================================================================
 * API: 更新当前用户成员名称
 * Route: PUT /api/proApi/support/user/team/member/updateName
 * Method: PUT
 * Description: 当前用户更新自己在当前团队中的成员名称。
 * Tags: ['成员管理', '团队管理', 'Write']
 * ============================================================================ */

export const UpdateTeamMemberNameBodySchema = z.object({
  name: TeamMemberNameSchema.meta({
    example: '张三',
    description: '新的成员名称，trim 后不能为空，最多 20 个字符且不能使用系统保留值'
  })
});
export type UpdateTeamMemberNameBodyType = z.infer<typeof UpdateTeamMemberNameBodySchema>;

/* ============================================================================
 * API: 管理员更新团队成员名称
 * Route: PUT /api/proApi/support/user/team/member/updateNameByManager
 * Method: PUT
 * Description: 团队管理员更新指定团队成员的名称。
 * Tags: ['成员管理', '团队管理', 'Write']
 * ============================================================================ */

export const UpdateTeamMemberNameByManagerBodySchema = z.object({
  tmbId: TeamMemberIdSchema.meta({ description: '需要修改名称的团队成员 ID' }),
  name: TeamMemberNameSchema.meta({
    example: '李四',
    description: '新的成员名称，trim 后不能为空，最多 20 个字符且不能使用系统保留值'
  })
});
export type UpdateTeamMemberNameByManagerBodyType = z.infer<
  typeof UpdateTeamMemberNameByManagerBodySchema
>;
