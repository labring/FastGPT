import type z from 'zod';
import { fallbackEnum } from '../../../common/zod/enum';
import { GroupMemberRole } from './constant';
import type { Permission } from '../controller';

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
