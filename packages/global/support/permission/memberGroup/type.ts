import type z from 'zod';
import { fallbackEnum, strictEnum } from '../../../common/zod/enum';
import { GroupMemberRole } from './constant';
import type { Permission } from '../controller';

export const GROUP_MEMBER_ROLE_VALUES = [
  `${GroupMemberRole.owner}`,
  `${GroupMemberRole.admin}`,
  `${GroupMemberRole.member}`
] as const;

/** 成员组角色写契约：直接控制鉴权与写库，拒绝非法或未知角色。 */
export const GroupMemberRoleWriteSchema = strictEnum(GROUP_MEMBER_ROLE_VALUES, {
  reason: '群组成员角色直接控制鉴权与写库，不可静默降级'
});
export type GroupMemberRoleWriteType = z.infer<typeof GroupMemberRoleWriteSchema>;

/** 成员组角色读契约：保留跨版本未知角色为 `'unknown'`，避免列表/编辑视图静默丢行或误写回 `member`。鉴权与写入继续使用严格契约。 */
export const GroupMemberRoleReadSchema = fallbackEnum(GroupMemberRole);
export type GroupMemberRoleReadType = z.infer<typeof GroupMemberRoleReadSchema>;

export type MemberGroupSchemaType = {
  _id: string;
  teamId: string;
  name: string;
  avatar: string;
  updateTime: Date;
};

export type GroupMemberSchemaType = {
  groupId: string;
  tmbId: string;
  role: `${GroupMemberRole}`;
};

export type MemberGroupListItemType<WithMembers extends boolean | undefined> =
  MemberGroupSchemaType & {
    members: WithMembers extends true
      ? {
          tmbId: string;
          name: string;
          avatar: string;
        }[]
      : undefined;
    count: WithMembers extends true ? number : undefined;
    owner?: WithMembers extends true
      ? {
          tmbId: string;
          name: string;
          avatar: string;
        }
      : undefined;
    permission: WithMembers extends true ? Permission : undefined;
  };

export type GroupMemberItemType = {
  tmbId: string;
  name: string;
  avatar: string;
  role: `${GroupMemberRole}`;
};
