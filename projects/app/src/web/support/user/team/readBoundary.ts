import { assertResponseObject } from '@/web/common/api/readBoundary';
import {
  TeamMemberRoleReadSchema,
  TeamMemberStatusReadSchema,
  type TeamTmbItemType
} from '@fastgpt/global/support/user/team/type';
import type { SourceMemberType } from '@fastgpt/global/support/user/type';

/** 归一化团队上下文对象（`TeamTmbItemType` / `OpenAPIUserType['team']`）的 `role` 与 `status`。 */
export const normalizeTeamTmbRead = <
  T extends { role?: TeamTmbItemType['role']; status: TeamTmbItemType['status'] }
>(
  team: T,
  label = 'team'
): T => {
  const valid = assertResponseObject(team, label);
  return {
    ...valid,
    role: TeamMemberRoleReadSchema.parse(valid.role),
    status: TeamMemberStatusReadSchema.parse(valid.status)
  };
};

/** 归一化 `SourceMember`（及扩展类型如 `UsageSourceMember`）中的团队成员状态读边界。 */
export const normalizeSourceMember = <T extends { status: SourceMemberType['status'] }>(
  member: T,
  label = 'sourceMember'
): T => {
  const valid = assertResponseObject(member, label);
  return {
    ...valid,
    status: TeamMemberStatusReadSchema.parse(valid.status)
  };
};

/** 归一化可选或可空 `SourceMember`；缺失或 `null` 原样保留，非空对象校验结构并归一化 `status`。 */
export function normalizeOptionalSourceMember<T extends { status: SourceMemberType['status'] }>(
  member: T | undefined,
  label?: string
): T | undefined;
export function normalizeOptionalSourceMember<T extends { status: SourceMemberType['status'] }>(
  member: T | null | undefined,
  label?: string
): T | null | undefined;
export function normalizeOptionalSourceMember<T extends { status: SourceMemberType['status'] }>(
  member: T | null | undefined,
  label = 'sourceMember'
): T | null | undefined {
  if (member === undefined || member === null) return member;
  return normalizeSourceMember(member, label);
}
