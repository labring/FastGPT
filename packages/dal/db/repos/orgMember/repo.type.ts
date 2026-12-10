import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../types';

/** 组织成员关系领域读模型契约（将 MongoDB `ObjectId` 归一化为小写 24-hex `EntityId`）。 */
export const OrgMemberReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  orgId: EntityIdSchema,
  tmbId: EntityIdSchema
});
export type OrgMemberDTO = z.infer<typeof OrgMemberReadSchema>;

/** 成员所属组织 ID 窄读模型（仅提取 `_id`/`orgId`，供权限计算与用户信息接口使用）。 */
export const OrgMemberOrgIdReadSchema = OrgMemberReadSchema.pick({
  _id: true,
  orgId: true
});
export type OrgMemberOrgIdDTO = z.infer<typeof OrgMemberOrgIdReadSchema>;

/** 组织下成员 ID 窄读模型（仅提取 `_id`/`tmbId`，供用量筛选与成员列表筛选使用）。 */
export const OrgMemberTmbIdReadSchema = OrgMemberReadSchema.pick({
  _id: true,
  tmbId: true
});
export type OrgMemberTmbIdDTO = z.infer<typeof OrgMemberTmbIdReadSchema>;

/** 新建组织成员关系严进写模型。 */
export const CreateOrgMemberWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  orgId: EntityIdStringSchema,
  tmbId: EntityIdStringSchema
});
export type CreateOrgMemberWriteInput = z.input<typeof CreateOrgMemberWriteSchema>;

/** 组织成员批量按团队与成员查询的团队作用域参数。 */
export type OrgMemberTeamScope =
  | { teamId: string; teamIds?: never }
  | { teamIds: readonly string[]; teamId?: never };

/** 组织成员关系公开仓储契约。 */
export type OrgMemberRepository = {
  /** 按团队与成员查询其直属组织 ID 列表（仅投影 `_id`/`orgId`）。 */
  listOrgIdsByTeamAndTmb: (
    params: { teamId: string; tmbId: string } & DbReadOptions
  ) => Promise<OrgMemberOrgIdDTO[]>;

  /** 按团队与组织 ID 列表分片查询成员 `tmbId` 列表（仅投影 `_id`/`tmbId`）。 */
  listTmbIdsByTeamAndOrgIds: (
    params: { teamId: string; orgIds: readonly string[] } & DbReadOptions
  ) => Promise<string[]>;

  /** 按组织 ID 列表（可选限定团队）分片查询完整组织成员关系。 */
  listByOrgIds: (
    params: { orgIds: readonly string[]; teamId?: string } & DbReadOptions
  ) => Promise<OrgMemberDTO[]>;

  /** 按团队列举全部组织成员关系（供成员导出批量关联部门使用）。 */
  listByTeam: (params: { teamId: string } & DbReadOptions) => Promise<OrgMemberDTO[]>;

  /** 按单团队或多团队与成员 ID 列表分片查询组织成员关系（命中 `{ teamId, tmbId }` 索引）。 */
  listByTmbs: (
    params: OrgMemberTeamScope & { tmbIds: readonly string[] } & DbReadOptions
  ) => Promise<OrgMemberDTO[]>;

  /** 判断指定成员是否属于指定团队的指定组织（仅探测 `_id`）。 */
  existsByTeamOrgAndTmb: (
    params: { teamId: string; orgId: string; tmbId: string } & DbReadOptions
  ) => Promise<boolean>;

  /** 统计指定团队与组织下的成员数量（可选排除特定成员 ID，如外来 root）。 */
  countByTeamAndOrg: (
    params: { teamId: string; orgId: string; excludeTmbId?: string } & DbReadOptions
  ) => Promise<number>;

  /** 无水合分片批量写入组织成员关系，违反 `(teamId, orgId, tmbId)` 唯一约束时映射为 `DbUniqueConflictError`。 */
  createMany: (
    params: { items: readonly CreateOrgMemberWriteInput[] } & DbWriteOptions
  ) => Promise<number>;

  /**
   * 原子替换指定团队与组织的全部成员关系（先删旧关系再按 500 条分片有序写入）。
   * 因内部为多步写操作，必须由调用方传入活跃事务 `tx`。
   */
  replaceByTeamAndOrg: (params: {
    teamId: string;
    orgId: string;
    tmbIds: readonly string[];
    tx: DbSession;
  }) => Promise<number>;

  /** 删除指定团队、组织、成员的单条关系记录，返回是否实际删除。 */
  deleteOne: (
    params: { teamId: string; orgId: string; tmbId: string } & DbWriteOptions
  ) => Promise<boolean>;

  /** 按团队与组织删除全部成员关系，返回删除条数。 */
  deleteByTeamAndOrg: (
    params: { teamId: string; orgId: string } & DbWriteOptions
  ) => Promise<number>;

  /** 按团队与成员删除其全部组织关系，返回删除条数。 */
  deleteByTeamAndTmb: (
    params: { teamId: string; tmbId: string } & DbWriteOptions
  ) => Promise<number>;

  /** 按团队删除全部组织成员关系，返回删除条数。 */
  deleteByTeam: (params: { teamId: string } & DbWriteOptions) => Promise<number>;
};
