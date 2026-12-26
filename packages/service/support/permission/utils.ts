import type { CollaboratorIdType } from '@fastgpt/global/support/permission/collaborator';

export type MemberAclIdentity = {
  tmbId?: string;
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
  isRoot?: boolean;
};

/**
 * 判定当前运行身份是否允许按成员 ACL 校验或作为快照未命中时的回退主体。
 * 仅当入口显式确认已鉴权团队成员且非匿名访客时放行，避免匿名外链、Bot 渠道、
 * 应用级 API Key、单应用 MCP 等代理入口借用发布者/团队所有者 `tmbId` 越权。
 */
export const canUseMemberAcl = (identity?: MemberAclIdentity): boolean =>
  Boolean(
    identity?.hasVerifiedMember &&
    !identity.isAnonymousVisitor &&
    (identity.tmbId || identity.isRoot)
  );

export const pickCollaboratorIdFields = (clb: CollaboratorIdType) => {
  return {
    ...(clb.tmbId && { tmbId: clb.tmbId }),
    ...(clb.groupId && { groupId: clb.groupId }),
    ...(clb.orgId && { orgId: clb.orgId })
  };
};
