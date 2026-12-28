import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { optionalFallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { TeamMemberStatusReadSchema } from '@fastgpt/global/support/user/team/type';
import { nullishToDefault, omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 历史兼容成员状态（已弃用，仍保留读取与等值分桶分页支持）。 */
export const LEGACY_TEAM_MEMBER_WAITING_STATUS = 'waiting' as const;

/** 全部状态视图下的固定等值分组顺序：活跃 -> 待确认离开 -> 离职 -> 停用 -> 历史待确认。 */
export const ORDERED_TEAM_MEMBER_STATUSES = [
  TeamMemberStatusEnum.active,
  TeamMemberStatusEnum.pendingLeave,
  TeamMemberStatusEnum.leave,
  TeamMemberStatusEnum.forbidden,
  LEGACY_TEAM_MEMBER_WAITING_STATUS
] as const;

/** 存储层允许出现的全部成员状态值（含历史 `'waiting'` 兼容值）。 */
export type TeamMemberStoredStatus = (typeof ORDERED_TEAM_MEMBER_STATUSES)[number];

// 保留字段缺省（undefined）与显式未知值（'unknown'）的区分，避免下游将未知/锁定状态误判为缺省 active。
const TeamMemberStatusFieldReadSchema = TeamMemberStatusReadSchema.optional();
const TeamMemberRoleFieldReadSchema = optionalFallbackEnum(TeamMemberRoleEnum);

const TeamMemberStatusWriteSchema = strictEnum(TeamMemberStatusEnum, {
  reason: '团队成员写入状态决定账号登录、凭证校验与离职交接状态机流转，不可静默降级'
});

const TeamMemberRoleWriteSchema = strictEnum(TeamMemberRoleEnum, {
  reason: '团队成员写入角色决定所有者判定与所有权校验，不可静默降级'
});

const optionalAuditDisplayStringSchema = z
  .preprocess((value) => (typeof value === 'string' ? value : undefined), z.string().optional())
  .optional();

const optionalRawRoleStringSchema = z
  .preprocess(
    (value) => (typeof value === 'string' || value === null ? value : undefined),
    z.string().nullish()
  )
  .optional();

const tolerantMemberNameSchema = z
  .unknown()
  .optional()
  .transform((value): string => (typeof value === 'string' ? value : 'Member'));

/**
 * 团队成员领域读模型基准 Schema：
 * - 统一将 `_id`/`teamId`/`userId` 归一化为小写 24-hex `EntityId`；
 * - 刻意排除内部排序键 `nameSortKey` 与已废弃字段 `defaultTeam`，防止泄露至业务出参；
 * - 历史非字符串或缺失 `name`/`avatar` 按字段独立降级，避免列表/分页/导出静默跳过有效成员；
 * - 历史 `role` 未知或缺失值经 `optionalFallbackEnum` 降级为 `undefined`；`status` 保留缺省 `undefined` 与历史 `'waiting'`，显式未知值归一为 `'unknown'`。
 */
const TeamMemberBaseReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  userId: EntityIdSchema,
  name: tolerantMemberNameSchema,
  avatar: optionalAuditDisplayStringSchema,
  isSetMemberName: optionalNullToUndefined(z.boolean()),
  role: TeamMemberRoleFieldReadSchema,
  status: TeamMemberStatusFieldReadSchema,
  forbiddenBeforePendingLeave: optionalNullToUndefined(z.boolean()),
  createTime: nullishToDefault(PersistedDateSchema, () => new Date(0)),
  updateTime: optionalNullToUndefined(PersistedDateSchema),
  lastSwitchTime: optionalNullToUndefined(PersistedDateSchema)
});

export const TeamMemberReadSchema = TeamMemberBaseReadSchema.transform(
  ({
    avatar,
    isSetMemberName,
    role,
    status,
    forbiddenBeforePendingLeave,
    updateTime,
    lastSwitchTime,
    ...requiredFields
  }) => ({
    ...requiredFields,
    ...omitUndefinedFields({
      avatar,
      isSetMemberName,
      role,
      status,
      forbiddenBeforePendingLeave,
      updateTime,
      lastSwitchTime
    })
  })
);
export type TeamMemberDTO = z.infer<typeof TeamMemberReadSchema>;

/** 仅含主键的窄 Read Schema（存在性校验与 ID 集合返回，隔离无关历史脏字段）。 */
export const TeamMemberIdReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true
});
export type TeamMemberIdDTO = z.infer<typeof TeamMemberIdReadSchema>;

/** 成员 `userId` 窄 Read Schema（仅投影 `_id`/`userId`）。 */
export const TeamMemberUserIdReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true,
  userId: true
});
export type TeamMemberUserIdDTO = z.infer<typeof TeamMemberUserIdReadSchema>;

/** 成员 `teamId` 窄 Read Schema（仅投影 `_id`/`teamId`）。 */
export const TeamMemberTeamIdReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true,
  teamId: true
});
export type TeamMemberTeamIdDTO = z.infer<typeof TeamMemberTeamIdReadSchema>;

/** 成员头像窄 Read Schema（仅投影 `_id`/`avatar`，供会话续约校验复用）。 */
export const TeamMemberAvatarReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true,
  avatar: true
});
export type TeamMemberAvatarDTO = z.infer<typeof TeamMemberAvatarReadSchema>;

/** 账号更新页成员用户与头像窄 Read Schema（仅投影 `_id`/`userId`/`avatar`）。 */
export const TeamMemberUserAvatarReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true,
  userId: true,
  avatar: true
});
export type TeamMemberUserAvatarDTO = z.infer<typeof TeamMemberUserAvatarReadSchema>;

/** 成员角色窄 Read Schema（仅投影 `_id`/`role`，供应用 API Key whoami 校验复用）。 */
export const TeamMemberRoleSummaryReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true,
  role: true
});
export type TeamMemberRoleSummaryDTO = z.infer<typeof TeamMemberRoleSummaryReadSchema>;

/** 成员状态窄 Read Schema（仅投影 `_id`/`status`，供外链 root 探测与锁内状态复核使用）。 */
export const TeamMemberStatusSummaryReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true,
  status: true
});
export type TeamMemberStatusSummaryDTO = z.infer<typeof TeamMemberStatusSummaryReadSchema>;

/** 成员身份三元组窄 Read Schema（仅投影 `_id`/`teamId`/`userId`）。 */
export const TeamMemberIdentityReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true,
  teamId: true,
  userId: true
});
export type TeamMemberIdentityDTO = z.infer<typeof TeamMemberIdentityReadSchema>;

/** 运行人信息与管理员跨团队成员身份及名称窄 Read Schema（仅投影 `_id`/`teamId`/`userId`/`name`）。 */
export const TeamMemberIdentityNameReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true,
  teamId: true,
  userId: true,
  name: true
});
export type TeamMemberIdentityNameDTO = z.infer<typeof TeamMemberIdentityNameReadSchema>;

/** 成员所属团队及名称窄 Read Schema（用于资源所有者变更目标校验与审计日志）。 */
export const TeamMemberTeamNameReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  name: optionalAuditDisplayStringSchema
});
export type TeamMemberTeamNameDTO = z.infer<typeof TeamMemberTeamNameReadSchema>;

/** 成员关系摘要窄 Read Schema（仅投影 `_id`/`teamId`/`userId`/`role`/`status`）。 */
export const TeamMemberMembershipReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true,
  teamId: true,
  userId: true,
  role: true,
  status: true
});
export type TeamMemberMembershipDTO = z.infer<typeof TeamMemberMembershipReadSchema>;

/**
 * 后台团队成员巡检窄 Read Schema（仅投影 `_id`/`teamId`/`userId`/`role`/`status`）：
 * 保留旧管理接口可接受的原始 `status`/`role` 字符串（含历史未知状态与 `'member'` 角色及 `null`），
 * 避免未知状态折叠为 `undefined` 导致 `GetTeamMembersResponseSchema` 整页校验失败，同时不改动其他业务枚举读模型。
 */
export const TeamMemberAdminMembershipReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  userId: EntityIdSchema,
  role: optionalRawRoleStringSchema,
  status: optionalAuditDisplayStringSchema
});
export type TeamMemberAdminMembershipDTO = z.infer<typeof TeamMemberAdminMembershipReadSchema>;

/**
 * 成员名称容错窄 Read Schema：
 * 始终保留 `_id`，对非字符串展示脏值独立降级为 `undefined`，绝不丢弃存活成员行。
 */
export const TeamMemberNameReadSchema = z.object({
  _id: EntityIdSchema,
  name: optionalAuditDisplayStringSchema
});
export type TeamMemberNameDTO = z.infer<typeof TeamMemberNameReadSchema>;

/** 成员展示资料容错窄 Read Schema（仅投影 `_id`/`name`/`avatar`）。 */
export const TeamMemberDisplayReadSchema = z.object({
  _id: EntityIdSchema,
  name: optionalAuditDisplayStringSchema,
  avatar: optionalAuditDisplayStringSchema
});
export type TeamMemberDisplayDTO = z.infer<typeof TeamMemberDisplayReadSchema>;

/** 成员展示资料及用户 ID 窄 Read Schema（仅投影 `_id`/`name`/`avatar`/`userId`）。 */
export const TeamMemberDisplayWithUserReadSchema = z.object({
  _id: EntityIdSchema,
  name: optionalAuditDisplayStringSchema,
  avatar: optionalAuditDisplayStringSchema,
  userId: EntityIdSchema
});
export type TeamMemberDisplayWithUserDTO = z.infer<typeof TeamMemberDisplayWithUserReadSchema>;

/**
 * 审计与来源成员展示容错窄 Read Schema（仅投影 `_id`/`name`/`avatar`/`status`）：
 * 对历史非字符串展示脏值独立降级，绝不在 `parseList` 静默丢行而误标 `deleted: true`。
 */
export const TeamMemberAuditDisplayReadSchema = z.object({
  _id: EntityIdSchema,
  name: optionalAuditDisplayStringSchema,
  avatar: optionalAuditDisplayStringSchema,
  status: TeamMemberStatusFieldReadSchema
});
export type TeamMemberAuditDisplayDTO = z.infer<typeof TeamMemberAuditDisplayReadSchema>;

/** 离职资源交接目标成员窄 Read Schema（仅投影 `_id`/`userId`/`role`/`name`）。 */
export const TeamMemberTransferTargetReadSchema = z.object({
  _id: EntityIdSchema,
  userId: EntityIdSchema,
  role: TeamMemberRoleFieldReadSchema,
  name: optionalAuditDisplayStringSchema
});
export type TeamMemberTransferTargetDTO = z.infer<typeof TeamMemberTransferTargetReadSchema>;

/** 上游成员同步状态窄 Read Schema（仅投影同步复核所需字段）。 */
export const TeamMemberSyncStateReadSchema = z.object({
  _id: EntityIdSchema,
  userId: EntityIdSchema,
  name: optionalAuditDisplayStringSchema,
  avatar: optionalAuditDisplayStringSchema,
  status: TeamMemberStatusFieldReadSchema,
  forbiddenBeforePendingLeave: optionalNullToUndefined(z.boolean())
});
export type TeamMemberSyncStateDTO = z.infer<typeof TeamMemberSyncStateReadSchema>;

/** 登录会话与团队切换窄 Read Schema（含 `lastSwitchTime`）。 */
export const TeamMemberSessionInfoReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true,
  teamId: true,
  userId: true,
  name: true,
  isSetMemberName: true,
  avatar: true,
  role: true,
  status: true,
  lastSwitchTime: true
});
export type TeamMemberSessionInfoDTO = z.infer<typeof TeamMemberSessionInfoReadSchema>;

/** 成员分页列表与导出窄 Read Schema（与原 `TEAM_MEMBER_LIST_PROJECTION` 严格对齐，绝不透出 `nameSortKey`）。 */
export const TeamMemberListItemReadSchema = TeamMemberBaseReadSchema.pick({
  _id: true,
  teamId: true,
  userId: true,
  name: true,
  isSetMemberName: true,
  role: true,
  status: true,
  avatar: true,
  createTime: true,
  updateTime: true
});
export type TeamMemberListItemDTO = z.infer<typeof TeamMemberListItemReadSchema>;

/* ============ DB-Agnostic Write Schemas & Query Parameter Types ============ */

const CreateTeamMemberBaseWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  userId: EntityIdStringSchema,
  avatar: z.string().optional(),
  isSetMemberName: z.boolean().optional(),
  role: TeamMemberRoleWriteSchema.optional(),
  status: TeamMemberStatusWriteSchema.optional(),
  forbiddenBeforePendingLeave: z.boolean().optional(),
  createTime: PersistedDateSchema.optional(),
  updateTime: PersistedDateSchema.optional(),
  lastSwitchTime: PersistedDateSchema.optional()
});

/**
 * 新建团队成员严进写契约：
 * - 若显式传入 `name`，则必须同时携带非空 `nameSortKey`，确保写入期排序索引零漂移；
 * - 若同时省略 `name` 与 `nameSortKey`，底层 Schema 默认写入 `'Member'` 与 `'0:m:1:member'`。
 */
export const CreateTeamMemberWriteSchema = z.union([
  CreateTeamMemberBaseWriteSchema.extend({
    name: z.undefined().optional(),
    nameSortKey: z.undefined().optional()
  }),
  CreateTeamMemberBaseWriteSchema.extend({
    name: z.string(),
    nameSortKey: z.string().min(1)
  })
]);
export type CreateTeamMemberWriteInput = z.input<typeof CreateTeamMemberWriteSchema>;

export type FindTeamMemberPageParams = {
  teamId: string;
  status?: TeamMemberStoredStatus;
  statuses?: readonly TeamMemberStoredStatus[];
  offset: number;
  pageSize: number;
  pinnedTmbId?: string;
  matchedTmbIds?: readonly string[];
  excludeUserId?: string;
  search?: {
    searchKey?: string;
    matchedUserIds: readonly string[];
  };
};

export type FindTeamMemberPageResult = {
  members: TeamMemberListItemDTO[];
  total: number;
};

/** 团队成员领域仓储公开契约（Phase 1A Mongo 先行收口）。 */
export type TeamMemberRepository = {
  /** 查询指定团队内处于 `active` 状态的 `userId -> tmbId` 映射；非法 ID 自动忽略。 */
  findActiveTeamMemberIdsByUserIds: (
    params: {
      teamId: string;
      userIds: readonly string[];
    } & DbReadOptions
  ) => Promise<Map<string, string>>;

  /** 校验并返回指定团队内处于 `active` 状态的 `tmbId` 集合；非法 ID 自动忽略。 */
  findActiveTeamMemberIds: (
    params: {
      teamId: string;
      tmbIds: readonly string[];
    } & DbReadOptions
  ) => Promise<Set<string>>;

  /** 按主键查询所属用户 ID（仅投影 `_id`/`userId`）。 */
  findUserIdById: (params: { id: string } & DbReadOptions) => Promise<TeamMemberUserIdDTO | null>;

  /** 按主键查询用户 ID 与头像（仅投影 `_id`/`userId`/`avatar`）。 */
  findUserAndAvatarById: (
    params: { id: string } & DbReadOptions
  ) => Promise<TeamMemberUserAvatarDTO | null>;

  /** 按主键查询所属团队 ID（仅投影 `_id`/`teamId`）。 */
  findTeamIdById: (params: { id: string } & DbReadOptions) => Promise<TeamMemberTeamIdDTO | null>;

  /**
   * 按主键（可选限定团队）查询成员展示资料（仅投影 `_id`/`name`/`avatar`，不限定状态，包含已离队/待离队记录）。
   * 非法 `id` / 非法 `teamId`、记录不存在或所属团队不匹配均返回 `null`；先校验会话/事务方言与数据源再执行非法 ID 早退。
   */
  findDisplayById: (
    params: { id: string; teamId?: string } & DbReadOptions
  ) => Promise<TeamMemberDisplayDTO | null>;

  /** 按主键查询成员所属团队与展示名称（仅投影 `_id`/`teamId`/`name`）。 */
  findTeamDisplayById: (
    params: { id: string } & DbReadOptions
  ) => Promise<TeamMemberTeamNameDTO | null>;

  /** 按主键查询成员身份三元组（仅投影 `_id`/`teamId`/`userId`，隔离非身份字段）。 */
  findIdentityById: (
    params: { id: string } & DbReadOptions
  ) => Promise<TeamMemberIdentityDTO | null>;

  /** 按主键查询成员身份与名称（仅投影 `_id`/`teamId`/`userId`/`name`）。 */
  findIdentityAndNameById: (
    params: { id: string } & DbReadOptions
  ) => Promise<TeamMemberIdentityNameDTO | null>;

  /** 按团队与主键查询展示资料及用户 ID（仅投影 `_id`/`name`/`avatar`/`userId`）。 */
  findDisplayWithUserByTeamAndId: (
    params: { teamId: string; id: string } & DbReadOptions
  ) => Promise<TeamMemberDisplayWithUserDTO | null>;

  /** 按主键查询活跃（或非停用转入的 `pendingLeave`）成员会话信息。 */
  findActiveOrPendingLeaveSessionById: (
    params: { id: string; allowPendingLeave?: boolean } & DbReadOptions
  ) => Promise<TeamMemberSessionInfoDTO | null>;

  /** 查询用户首个活跃团队成员会话信息。 */
  findFirstActiveSessionByUser: (
    params: { userId: string } & DbReadOptions
  ) => Promise<TeamMemberSessionInfoDTO | null>;

  /** 查询用户首个成员记录（供默认团队初始化复用）。 */
  findFirstByUser: (params: { userId: string } & DbReadOptions) => Promise<TeamMemberDTO | null>;

  /** 按主键与团队查询成员角色（仅投影 `_id`/`role`）。 */
  findRoleByIdAndTeam: (
    params: { id: string; teamId: string } & DbReadOptions
  ) => Promise<TeamMemberRoleSummaryDTO | null>;

  /** 按主键、用户与团队校验活跃状态并返回头像（仅投影 `_id`/`avatar`）。 */
  findActiveAvatarByIdentity: (
    params: { id: string; userId: string; teamId: string } & DbReadOptions
  ) => Promise<TeamMemberAvatarDTO | null>;

  /** 按团队与用户查询成员 ID（仅投影 `_id`）。 */
  findIdByTeamAndUser: (
    params: { teamId: string; userId: string } & DbReadOptions
  ) => Promise<string | null>;

  /** 按团队与用户查询成员状态（仅投影 `_id`/`status`）。 */
  findStatusByTeamAndUser: (
    params: { teamId: string; userId: string } & DbReadOptions
  ) => Promise<TeamMemberStatusSummaryDTO | null>;

  /** 按团队与主键查询成员状态（仅投影 `_id`/`status`）。 */
  findStatusByTeamAndId: (
    params: { teamId: string; id: string } & DbReadOptions
  ) => Promise<TeamMemberStatusSummaryDTO | null>;

  /** 按主键与用户查询所属团队 ID（仅投影 `_id`/`teamId`）。 */
  findTeamIdByIdAndUser: (
    params: { id: string; userId: string } & DbReadOptions
  ) => Promise<TeamMemberTeamIdDTO | null>;

  /** 按主键与团队校验活跃状态并解析身份三元组（仅投影 `_id`/`teamId`/`userId`）。 */
  findActiveIdentityByIdAndTeam: (
    params: { id: string; teamId: string } & DbReadOptions
  ) => Promise<TeamMemberIdentityDTO | null>;

  /** 按团队与用户校验活跃状态并解析身份三元组（仅投影 `_id`/`teamId`/`userId`）。 */
  findActiveIdentityByTeamAndUser: (
    params: { teamId: string; userId: string } & DbReadOptions
  ) => Promise<TeamMemberIdentityDTO | null>;

  /** 按主键与团队校验活跃成员并返回 `_id`。 */
  findActiveIdByIdAndTeam: (
    params: { id: string; teamId: string } & DbReadOptions
  ) => Promise<string | null>;

  /** 按团队与用户校验活跃成员并返回 `_id`。 */
  findActiveIdByTeamAndUser: (
    params: { teamId: string; userId: string } & DbReadOptions
  ) => Promise<string | null>;

  /** 按主键与团队查询活跃成员名称（仅投影 `_id`/`name`）。 */
  findActiveNameByIdAndTeam: (
    params: { id: string; teamId: string } & DbReadOptions
  ) => Promise<TeamMemberNameDTO | null>;

  /** 按主键与团队查询活跃或非停用转入的 `pendingLeave` 成员用户 ID（仅投影 `_id`/`userId`）。 */
  findActiveOrPendingLeaveUserId: (
    params: { id: string; teamId: string } & DbReadOptions
  ) => Promise<TeamMemberUserIdDTO | null>;

  /** 按团队与用户查询活跃成员 ID 与名称（仅投影 `_id`/`name`）。 */
  findActiveIdAndNameByTeamAndUser: (
    params: { teamId: string; userId: string } & DbReadOptions
  ) => Promise<TeamMemberNameDTO | null>;

  /** 解析并校验离职交接目标成员（显式传 `tmbId` 按主键校验，缺省取团队活跃 owner）。 */
  findActiveForTransfer: (
    params: { teamId: string; tmbId?: string } & DbReadOptions
  ) => Promise<TeamMemberTransferTargetDTO | null>;

  /** 查询团队持久化所有者展示资料（仅投影 `_id`/`name`/`avatar`）。 */
  findOwnerDisplayByTeam: (
    params: { teamId: string } & DbReadOptions
  ) => Promise<TeamMemberDisplayDTO | null>;

  /** 查询用户首个活跃成员所属团队（仅投影 `_id`/`teamId`）。 */
  findFirstActiveTeamByUser: (
    params: { userId: string } & DbReadOptions
  ) => Promise<TeamMemberTeamIdDTO | null>;

  /** 按团队与主键查询成员列表项窄视图。 */
  findByTeamAndId: (
    params: { teamId: string; id: string } & DbReadOptions
  ) => Promise<TeamMemberListItemDTO | null>;

  /** 判断用户是否拥有至少一条团队成员记录（仅探测 `_id`）。 */
  existsByUser: (params: { userId: string } & DbReadOptions) => Promise<boolean>;

  /** 判断团队内是否存在指定主键成员（仅探测 `_id`）。 */
  existsByIdAndTeam: (params: { id: string; teamId: string } & DbReadOptions) => Promise<boolean>;

  /** 判断团队内是否存在处于活跃或非停用转入 `pendingLeave` 的指定成员（仅探测 `_id`）。 */
  existsActiveOrPendingLeaveByIdAndTeam: (
    params: { id: string; teamId: string } & DbReadOptions
  ) => Promise<boolean>;

  /** 判断指定成员 ID 列表中是否存在属于特定用户的记录（仅探测 `_id`）。 */
  existsByIdsAndUser: (
    params: { ids: readonly string[]; userId: string } & DbReadOptions
  ) => Promise<boolean>;

  /** 按主键列表分片批量回表 `userId`（仅投影 `_id`/`userId`）。 */
  listUserIdsByIds: (
    params: { ids: readonly string[] } & DbReadOptions
  ) => Promise<TeamMemberUserIdDTO[]>;

  /** 按主键列表（可选限定团队）分片批量回表成员名称（仅投影 `_id`/`name`）。 */
  listNamesByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<TeamMemberNameDTO[]>;

  /** 按主键列表（可选限定团队）分片批量回表展示资料（仅投影 `_id`/`name`/`avatar`）。 */
  listDisplaysByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<TeamMemberDisplayDTO[]>;

  /** 按主键列表（可选限定团队）分片批量回表审计/来源展示资料（仅投影 `_id`/`name`/`avatar`/`status`）。 */
  listAuditDisplaysByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<TeamMemberAuditDisplayDTO[]>;

  /** 按团队与主键列表分片批量回表展示资料及用户 ID（仅投影 `_id`/`name`/`avatar`/`userId`）。 */
  listDisplaysWithUserByIds: (
    params: { teamId: string; ids: readonly string[] } & DbReadOptions
  ) => Promise<TeamMemberDisplayWithUserDTO[]>;

  /** 按主键列表（可选限定团队）分片批量回表完整成员记录。 */
  listByIds: (
    params: { ids: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<TeamMemberDTO[]>;

  /** 按团队与主键列表分片查询匹配状态白名单的成员 ID 列表（仅投影 `_id`）。 */
  listIdsByTeamAndIds: (
    params: {
      teamId: string;
      ids: readonly string[];
      statuses?: readonly TeamMemberStatusEnum[];
    } & DbReadOptions
  ) => Promise<string[]>;

  /** 按团队与用户 ID 列表分片查询成员 ID 列表（仅投影 `_id`）。 */
  listIdsByTeamAndUserIds: (
    params: { teamId: string; userIds: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;

  /** 按用户 ID 列表分片查询所属全部成员 ID（仅投影 `_id`）。 */
  listIdsByUserIds: (params: { userIds: readonly string[] } & DbReadOptions) => Promise<string[]>;

  /** 按团队（可选按单个状态过滤）列举成员主键列表（仅投影 `_id`，隔离非身份字段）。 */
  listIdsByTeam: (
    params: { teamId: string; status?: TeamMemberStatusEnum } & DbReadOptions
  ) => Promise<string[]>;

  /**
   * 按团队与 `_id` 升序稳定游标分页列举成员主键（仅投影 `_id`，覆盖全部状态）。
   * - 非法 `teamId` / `afterId` 或非正整数 `limit` 返回 `{ items: [] }`；
   * - `nextCursor` 取本页实际扫描到的末行 `_id`，确保跨页续跑不因坏行中断；
   * - 过渡期可选以保持 OceanBase 零改动兼容。
   */
  listIdPageByTeam?: (
    params: { teamId: string; afterId?: string; limit: number } & DbReadOptions
  ) => Promise<{
    items: string[];
    nextCursor?: string;
  }>;

  /** 按团队列举成员用户 ID（仅投影 `_id`/`userId`，可选按单个状态过滤）。 */
  listUserIdsByTeam: (
    params: { teamId: string; status?: TeamMemberStatusEnum } & DbReadOptions
  ) => Promise<string[]>;

  /** 按用户列举成员所属团队摘要（仅投影 `_id`/`teamId`）。 */
  listTeamIdsByUser: (params: { userId: string } & DbReadOptions) => Promise<TeamMemberTeamIdDTO[]>;

  /** 按用户列举活跃团队摘要（可选排除单个团队，按 `createTime` 升序排列）。 */
  listActiveTeamIdsByUser: (
    params: { userId: string; excludeTeamId?: string } & DbReadOptions
  ) => Promise<TeamMemberTeamIdDTO[]>;

  /**
   * 按 `(userId, teamId)` 稳定升序游标分页列举活跃团队摘要。
   * - `userId` 或显式传入的 `cursorTeamId` 非法时返回 `{ items: [] }`；
   * - `nextCursorTeamId` 按实际扫描到的末行决定（即使本页含被归一化跳过的脏行仍可继续推进）；
   * - 过渡期暂设为可选（待独立 OceanBase 适配 PR 接入后收紧为必填）。
   */
  listActiveTeamIdsByUserPage?: (
    params: {
      userId: string;
      cursorTeamId?: string;
      limit: number;
    } & DbReadOptions
  ) => Promise<{
    items: TeamMemberTeamIdDTO[];
    nextCursorTeamId?: string;
  }>;

  /** 按用户列举成员关系摘要（仅投影 `_id`/`teamId`/`userId`/`role`/`status`）。 */
  listMembershipsByUser: (
    params: { userId: string } & DbReadOptions
  ) => Promise<TeamMemberMembershipDTO[]>;

  /** 按用户 ID 列表与状态白名单分片查询成员摘要（仅投影 `_id`/`teamId`/`userId`/`name`）。 */
  listByUserIdsAndStatuses: (
    params: {
      userIds: readonly string[];
      statuses: readonly TeamMemberStatusEnum[];
    } & DbReadOptions
  ) => Promise<TeamMemberIdentityNameDTO[]>;

  /** 按团队 ID 列表分片列举成员关系摘要（仅投影 `_id`/`teamId`/`userId`/`role`/`status`）。 */
  listMembershipsByTeamIds: (
    params: { teamIds: readonly string[] } & DbReadOptions
  ) => Promise<TeamMemberMembershipDTO[]>;

  /** 按团队列举后台巡检原始成员关系摘要（保留原始 `status`/`role` 字符串，仅投影 `_id`/`teamId`/`userId`/`role`/`status`）。 */
  listAdminMembershipsByTeam: (
    params: { teamId: string } & DbReadOptions
  ) => Promise<TeamMemberAdminMembershipDTO[]>;

  /** 按团队列举非活跃状态成员用户 ID（仅投影 `_id`/`userId`）。 */
  listNonActiveUserIdsByTeam: (params: { teamId: string } & DbReadOptions) => Promise<string[]>;

  /** 按团队（可选限定用户 ID 列表）列举成员同步状态窄视图。 */
  listSyncStatesByTeam: (
    params: { teamId: string; userIds?: readonly string[] } & DbReadOptions
  ) => Promise<TeamMemberSyncStateDTO[]>;

  /** 按团队与主键列表（可选排除状态）查询成员审计展示信息。 */
  listAuditDisplaysByTeamAndIds: (
    params: {
      teamId: string;
      ids: readonly string[];
      excludeStatuses?: readonly TeamMemberStatusEnum[];
    } & DbReadOptions
  ) => Promise<TeamMemberAuditDisplayDTO[]>;

  /** 按团队列举成员展示资料（可选排除指定用户与条数上限）。 */
  listDisplaysByTeam: (
    params: { teamId: string; excludeUserId?: string; limit?: number } & DbReadOptions
  ) => Promise<TeamMemberDisplayDTO[]>;

  /** 按可选用户/成员/状态/角色条件查询会话级团队成员信息。 */
  listSessionsByQuery: (
    params: {
      userId?: string;
      tmbId?: string;
      status?: TeamMemberStoredStatus;
      role?: TeamMemberRoleEnum;
    } & DbReadOptions
  ) => Promise<TeamMemberSessionInfoDTO[]>;

  /** 按团队列举成员列表项窄视图（可选按状态过滤及排除特定用户）。 */
  listByTeam: (
    params: {
      teamId: string;
      status?: TeamMemberStatusEnum;
      excludeUserId?: string;
    } & DbReadOptions
  ) => Promise<TeamMemberListItemDTO[]>;

  /** 按团队与成员名称关键字或候选用户 ID 列表查询成员 ID（仅投影 `_id`）。 */
  listIdsByTeamAndNameOrUsers: (
    params: {
      teamId: string;
      searchKey: string;
      userIds: readonly string[];
    } & DbReadOptions
  ) => Promise<string[]>;

  /** 按团队与用户 ID 列表查询成员 `_id`/`userId` 映射列表。 */
  listByTeamAndUserIds: (
    params: { teamId: string; userIds: readonly string[] } & DbReadOptions
  ) => Promise<TeamMemberUserIdDTO[]>;

  /** 统计团队内符合条件（可选排除特定用户、按单个或一组状态）的成员数。 */
  countByTeam: (
    params: {
      teamId: string;
      excludeUserId?: string;
      status?: TeamMemberStatusEnum;
      statuses?: readonly TeamMemberStatusEnum[];
    } & DbReadOptions
  ) => Promise<number>;

  /** 统计指定用户拥有指定角色的成员记录数。 */
  countByUserAndRole: (
    params: { userId: string; role: TeamMemberRoleEnum } & DbReadOptions
  ) => Promise<number>;

  /** 统计指定用户处于指定状态白名单的成员记录数。 */
  countByUserAndStatuses: (
    params: { userId: string; statuses: readonly TeamMemberStatusEnum[] } & DbReadOptions
  ) => Promise<number>;

  /** 按团队分页查询成员列表（基于 `fg_team_member_status_sort` 索引分桶与未迁移回落）。 */
  findPage: (params: FindTeamMemberPageParams & DbReadOptions) => Promise<FindTeamMemberPageResult>;

  /** 按团队分页查询用量筛选成员选项（固定 `statusOrder` 1..5 顺序）。 */
  findUsageFilterPageByTeam: (
    params: {
      teamId: string;
      searchKey?: string;
      offset: number;
      pageSize: number;
    } & DbReadOptions
  ) => Promise<{ list: TeamMemberAuditDisplayDTO[]; total: number }>;

  /** 创建单个团队成员，违反 `(userId, teamId)` 唯一约束时映射为 `DbUniqueConflictError`。 */
  create: (params: { data: CreateTeamMemberWriteInput } & DbWriteOptions) => Promise<TeamMemberDTO>;

  /** 按输入顺序分片有序创建团队成员，违反唯一约束时映射为 `DbUniqueConflictError`。 */
  createMany: (
    params: { items: readonly CreateTeamMemberWriteInput[] } & DbWriteOptions
  ) => Promise<TeamMemberDTO[]>;

  /**
   * 原子 upsert `root` 用户在指定团队中的活跃成员记录，内置唯一索引并发冲突收敛重试。
   */
  upsertRootMember: (
    params: {
      teamId: string;
      userId: string;
      isOwner: boolean;
      lastSwitchTime: Date;
      nameSortKey: string;
      avatar: string;
    } & DbWriteOptions
  ) => Promise<TeamMemberDTO>;

  /**
   * 接受邀请加入或重新激活团队成员（内置 `(userId, teamId)` 唯一冲突重试），返回成员主键。
   */
  upsertActiveMemberOnInvitation: (
    params: {
      teamId: string;
      userId: string;
      name: string;
      nameSortKey: string;
      isSetMemberName: boolean;
    } & DbWriteOptions
  ) => Promise<TeamMemberIdDTO>;

  /**
   * 更新当前成员名称并同步 `nameSortKey`，返回更新前窄快照（`{ _id, name, avatar }`）。
   */
  updateNameById: (
    params: {
      id: string;
      name: string;
      nameSortKey: string;
      isSetMemberName: boolean;
    } & DbWriteOptions
  ) => Promise<TeamMemberDisplayDTO | null>;

  /** 按团队与主键更新成员名称及 `nameSortKey`，返回是否命中记录。 */
  updateNameByTeamAndId: (
    params: {
      teamId: string;
      id: string;
      name: string;
      nameSortKey: string;
      isSetMemberName: boolean;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按用户 ID 更新成员名称、排序键及更新时间，返回修改条数。 */
  updateNameByUserId: (
    params: {
      userId: string;
      name: string;
      nameSortKey: string;
      isSetMemberName: boolean;
      updateTime: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 按主键更新成员头像，返回是否命中记录。 */
  updateAvatarById: (params: { id: string; avatar: string } & DbWriteOptions) => Promise<boolean>;

  /** 按主键更新成员最近切换团队时间，返回是否命中记录。 */
  updateLastSwitchTimeById: (
    params: { id: string; lastSwitchTime: Date } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按主键与用户更新成员状态与更新时间，返回是否命中记录。 */
  updateStatusByIdAndUser: (
    params: {
      id: string;
      userId: string;
      status: TeamMemberStatusEnum;
      updateTime: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按团队与主键更新成员状态（支持清除 `forbiddenBeforePendingLeave` 标记）。 */
  updateStatusByTeamAndId: (
    params: {
      teamId: string;
      id: string;
      status: TeamMemberStatusEnum;
      clearForbiddenBeforePendingLeave?: boolean;
      updateTime: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 仅将处于 `forbidden` 状态的同步移除成员恢复为 `active`，返回更新前窄快照。 */
  restoreForbiddenToActive: (
    params: { id: string; teamId: string; updateTime: Date } & DbWriteOptions
  ) => Promise<TeamMemberDisplayDTO | null>;

  /** 在团队锁内读取最新原始状态，若尚未离开且未待离开则以原状态等值条件原子推进为 `pendingLeave`。 */
  markPendingLeaveIfNotLeft: (
    params: {
      id: string;
      teamId: string;
      updateTime: Date;
    } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按团队与成员 ID 列表批量更新成员状态与 `forbiddenBeforePendingLeave` 标记。 */
  batchUpdateStatusByIds: (
    params: {
      teamId: string;
      ids: readonly string[];
      expectedStatus?: TeamMemberStatusEnum;
      excludeStatuses?: readonly TeamMemberStatusEnum[];
      status: TeamMemberStatusEnum;
      setForbiddenBeforePendingLeave?: boolean;
      clearForbiddenBeforePendingLeave?: boolean;
      updateTime: Date;
    } & DbWriteOptions
  ) => Promise<number>;

  /** 在同一事务中转移团队所有者角色（新 owner 置 `owner`，旧 owner 清除 `role`）。 */
  transferOwnerRole: (
    params: {
      teamId: string;
      oldOwnerUserId: string;
      newOwnerUserId: string;
      updateTime: Date;
    } & DbWriteOptions
  ) => Promise<{ newOwnerMatched: boolean; oldOwnerMatched: boolean }>;

  /** 按团队删除全部成员记录，返回删除条数。 */
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
};
