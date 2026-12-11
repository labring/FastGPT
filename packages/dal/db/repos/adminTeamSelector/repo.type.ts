import z from 'zod';
import { EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import type { DbReadOptions } from '../../types';

const optionalDisplayStringSchema = z
  .unknown()
  .optional()
  .transform((value): string | undefined => (typeof value === 'string' ? value : undefined));

/** 管理员跨团队选择器最近切换团队窄 Read Schema。 */
export const AdminTeamSelectorSwitchedTeamReadSchema = z.object({
  _id: EntityIdSchema,
  name: z.string(),
  avatar: optionalDisplayStringSchema
});
export type AdminTeamSelectorSwitchedTeamDTO = z.infer<
  typeof AdminTeamSelectorSwitchedTeamReadSchema
>;

/** 管理员团队选择器跨集合只读 CQRS 仓储（关联 `teams` 与 `team_members` 排序分页）。 */
export type AdminTeamSelectorRepository = {
  /** 分页查询用户自有团队（当前所在团队置顶，其余按最近切换时间与创建时间倒序）。 */
  findOwnedTeamsPage: (
    params: {
      userId: string;
      currentTeamId?: string;
      searchKey?: string;
      offset: number;
      limit: number;
    } & DbReadOptions
  ) => Promise<{ list: AdminTeamSelectorSwitchedTeamDTO[]; total: number }>;

  /** 分页查询用户最近切换的非自有团队（按 `lastSwitchTime` 倒序）。 */
  findSwitchedNonOwnedTeamsPage: (
    params: {
      userId: string;
      excludeTeamId?: string;
      searchKey?: string;
      offset: number;
      limit: number;
    } & DbReadOptions
  ) => Promise<{ list: AdminTeamSelectorSwitchedTeamDTO[]; total: number }>;

  /** 分页查询未切换过的非自有团队（按创建时间倒序）。 */
  findUnswitchedNonOwnedTeamsPage: (
    params: {
      userId: string;
      excludeTeamId?: string;
      searchKey?: string;
      offset: number;
      limit: number;
    } & DbReadOptions
  ) => Promise<AdminTeamSelectorSwitchedTeamDTO[]>;
};
