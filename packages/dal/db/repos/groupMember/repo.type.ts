import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { fallbackEnum, strictEnum } from '@fastgpt/global/common/zod/enum';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { nullishToDefault } from '../../parse';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../types';

export const GROUP_MEMBER_ROLE_VALUES = Object.values(GroupMemberRole) as [
  `${GroupMemberRole}`,
  ...`${GroupMemberRole}`[]
];
export const GroupMemberRoleSchema = strictEnum(GROUP_MEMBER_ROLE_VALUES, {
  reason: '群组成员角色直接控制鉴权与写库，不可静默降级'
});
export type GroupMemberRoleValue = z.infer<typeof GroupMemberRoleSchema>;

/** 群组成员展示/编辑视图角色读契约：保留跨版本未知角色为 `'unknown'`，避免列表编辑漏行导致全量覆盖删除成员。 */
export const GroupMemberDisplayRoleSchema = fallbackEnum(GroupMemberRole);
export type GroupMemberDisplayRoleValue = z.infer<typeof GroupMemberDisplayRoleSchema>;

/**
 * 群组成员关系领域读模型契约：
 * - 将 MongoDB `ObjectId` 归一化为小写 24-hex `EntityId`
 * - 历史文档若缺省 `role` 或为 `null`，归约为默认角色 `member`（查询侧按角色筛选时保持空值对称）
 */
export const GroupMemberReadSchema = z.object({
  _id: EntityIdSchema,
  groupId: EntityIdSchema,
  tmbId: EntityIdSchema,
  role: nullishToDefault(GroupMemberRoleSchema, GroupMemberRole.member)
});
export type GroupMemberDTO = z.infer<typeof GroupMemberReadSchema>;

/** 群组成员展示/编辑视图读模型：仅用于列表与编辑展示，不可用于鉴权或写权限放行。 */
export const GroupMemberDisplayReadSchema = z.object({
  _id: EntityIdSchema,
  groupId: EntityIdSchema,
  tmbId: EntityIdSchema,
  role: nullishToDefault(GroupMemberDisplayRoleSchema, GroupMemberRole.member)
});
export type GroupMemberDisplayDTO = z.infer<typeof GroupMemberDisplayReadSchema>;

/** 新建群组成员关系严进写模型。 */
export const CreateGroupMemberWriteSchema = z.object({
  groupId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema,
  role: GroupMemberRoleSchema.default(GroupMemberRole.member)
});
export type CreateGroupMemberWriteInput = z.input<typeof CreateGroupMemberWriteSchema>;

/** 替换群组全量成员时的单条成员严进写模型。 */
export const ReplaceGroupMemberItemWriteSchema = z.object({
  tmbId: EntityIdStringSchema,
  role: GroupMemberRoleSchema
});
export type ReplaceGroupMemberItemWriteInput = z.input<typeof ReplaceGroupMemberItemWriteSchema>;

/** 群组成员关系公开仓储契约。 */
export type GroupMemberRepository = {
  /** 查询指定成员在指定群组中的关系记录。 */
  findByGroupAndTmb: (
    params: { groupId: string; tmbId: string } & DbReadOptions
  ) => Promise<GroupMemberDTO | null>;

  /** 按成员查询所属群组关系列表（支持按角色集合筛选，与默认角色 `member` 保持空值对称）。 */
  listByTmb: (
    params: {
      tmbId: string;
      roles?: readonly GroupMemberRoleValue[];
    } & DbReadOptions
  ) => Promise<GroupMemberDTO[]>;

  /** 按群组 ID 列表分片查询成员关系（可选叠加 `tmbIds` 过滤）。 */
  listByGroupIds: (
    params: {
      groupIds: readonly string[];
      tmbIds?: readonly string[];
    } & DbReadOptions
  ) => Promise<GroupMemberDTO[]>;

  /**
   * 按群组查询展示/编辑视图的成员关系（保留跨版本未知角色为 `'unknown'`，不因严格校验静默丢行）。
   * 仅用于成员列表与群组编辑器展示；鉴权与写权限判定必须继续使用 `findByGroupAndTmb` / `listByTmb` / `listByGroupIds`。
   */
  listDisplayByGroupId: (
    params: { groupId: string } & DbReadOptions
  ) => Promise<GroupMemberDisplayDTO[]>;

  /** 创建单条群组成员关系。 */
  create: (
    params: { data: CreateGroupMemberWriteInput } & DbWriteOptions
  ) => Promise<GroupMemberDTO>;

  /**
   * 原子替换指定群组的全部成员关系（先删旧关系再按 500 条分片有序写入）。
   * 因内部为多步写操作，必须由调用方传入活跃事务 `tx`。
   */
  replaceByGroup: (params: {
    groupId: string;
    members: readonly ReplaceGroupMemberItemWriteInput[];
    tx: DbSession;
  }) => Promise<number>;

  /**
   * 原子移交单个群组的所有者角色（原 `owner` 降为 `admin`，目标成员升为/插入为 `owner`）。
   * 因内部为多步写操作，必须由调用方传入活跃事务 `tx`。
   */
  transferOwner: (params: {
    groupId: string;
    newOwnerTmbId: string;
    tx: DbSession;
  }) => Promise<void>;

  /**
   * 离职交接批量转移多个群组的所有者（按 500 条分片将目标成员 upsert 为 `owner`，再分片删除原成员关系）。
   * 因内部为多步写操作，必须由调用方传入活跃事务 `tx`。
   */
  reassignOwnerForGroups: (params: {
    groupIds: readonly string[];
    fromTmbId: string;
    toTmbId: string;
    tx: DbSession;
  }) => Promise<number>;

  /** 按群组 ID 列表分片删除成员关系，返回删除条数。 */
  deleteByGroupIds: (params: { groupIds: readonly string[] } & DbWriteOptions) => Promise<number>;

  /** 按成员 ID 删除其全部群组关系，返回删除条数。 */
  deleteByTmb: (params: { tmbId: string } & DbWriteOptions) => Promise<number>;
};
