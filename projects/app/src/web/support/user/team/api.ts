import { GET, POST, PUT, DELETE } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import { normalizeTeamTmbRead } from './readBoundary';
import type {
  CollaboratorListType,
  DeletePermissionQuery,
  UpdateClbPermissionProps
} from '@fastgpt/global/support/permission/collaborator';
import type {
  UpdateInviteProps,
  UpdateTeamProps
} from '@fastgpt/global/support/user/team/controller';
import {
  TeamMemberRoleReadSchema,
  type TeamMemberRoleReadType,
  type TeamTmbItemType,
  type TeamMemberItemType,
  type TeamMemberSchema,
  type TeamInvoiceHeaderType
} from '@fastgpt/global/support/user/team/type';
import {
  StandardSubLevelReadSchema,
  type TeamSubSchemaType
} from '@fastgpt/global/support/wallet/sub/type';
import type {
  CreateTeamBodyType,
  CreateTeamResponseType,
  GetTeamPlanStatusResponse,
  GetTeamPlansResponseType,
  GetTeamPlanEntitlementsResponse,
  SwitchTeamResponseType
} from '@fastgpt/global/openapi/support/user/team/api';
import type { PaginationProps, PaginationResponse } from '@fastgpt/global/openapi/api';
import { InvitationUsedTimesLimitReadSchema } from '@fastgpt/global/support/user/team/invitationLink/type';
import type {
  AcceptInvitationWithMemberNameBodyType,
  CreateInvitationLinkBodyType,
  GetInvitationLinkInfoResponseType,
  GetInvitationLinkListResponseType
} from '@fastgpt/global/openapi/support/user/team/invitationLink/api';
import type { PermissionValueType } from '@fastgpt/global/support/permission/type';
import {
  GroupMemberRoleReadSchema,
  type GroupMemberRoleReadType
} from '@fastgpt/global/support/permission/memberGroup/type';
import {
  TeamMemberListStatusReadSchema,
  type DeleteTeamMemberQueryType,
  type TeamMemberListStatusReadType
} from '@fastgpt/global/openapi/support/user/team/member/api';

/** 前端成员分页读边界条目类型：状态、角色与群组角色字段宽化为含降级语义的读联合，保持服务端 `TeamMemberItemType` 纯净。 */
export type TeamMemberReadItemType<
  Options extends {
    withPermission?: boolean;
    withOrgs?: boolean;
    withGroupRole?: boolean;
  } = { withPermission: true; withOrgs: true; withGroupRole: false }
> = Omit<TeamMemberItemType<Options>, 'status' | 'role' | 'groupRole'> & {
  status: TeamMemberListStatusReadType;
  role: TeamMemberRoleReadType;
} & (Options['withGroupRole'] extends true
    ? {
        groupRole?: GroupMemberRoleReadType;
      }
    : unknown);

/* --------------- team  ---------------- */
export const getTeamList = async (
  status: `${TeamMemberSchema['status']}`
): Promise<TeamTmbItemType[]> => {
  const response = await GET<TeamTmbItemType[]>({
    url: `/proApi/support/user/team/list`,
    params: { status }
  });
  return normalizeArrayResponse(response, (item) => normalizeTeamTmbRead(item, 'team'));
};
export const postCreateTeam = (data: CreateTeamBodyType) =>
  POST<CreateTeamResponseType>({ url: `/proApi/support/user/team/create`, data });
export const putUpdateTeam = (data: UpdateTeamProps) =>
  PUT({ url: `/support/user/team/update`, data });
export const putSwitchTeam = (teamId: string) =>
  PUT<SwitchTeamResponseType>({ url: `/proApi/support/user/team/switch`, data: { teamId } });
export const putTransferTeamOwnership = (userId: string) =>
  PUT({ url: `/proApi/support/user/team/changeOwner`, data: { userId } });

/* --------------- team member ---------------- */
export const getTeamMembers = async (
  props: PaginationProps<{
    status?: `${TeamMemberSchema['status']}` | 'inactive';
    statuses?: `${TeamMemberSchema['status']}`[];
    withOrgs?: boolean;
    withPermission?: boolean;
    searchKey?: string;
    orgId?: string;
    groupId?: string;
    tmbIds?: string[];
    currentFirst?: boolean;
  }>,
  cancelToken?: AbortController
): Promise<PaginationResponse<TeamMemberReadItemType>> => {
  const response = await POST<
    PaginationResponse<
      TeamMemberReadItemType<{ withPermission: true; withOrgs: true; withGroupRole: true }>
    >
  >({
    url: `/proApi/support/user/team/member/list`,
    data: props,
    config: {
      cancelToken
    }
  });
  return normalizeListResponse(response, (item) => {
    const groupRole =
      item.groupRole !== undefined ? GroupMemberRoleReadSchema.parse(item.groupRole) : undefined;
    const { groupRole: _rawGroupRole, ...rest } = item;
    return {
      ...rest,
      role: TeamMemberRoleReadSchema.parse(item.role),
      status: TeamMemberListStatusReadSchema.parse(item.status),
      ...(groupRole !== undefined ? { groupRole } : {})
    };
  });
};
export const getTeamMemberCount = () =>
  GET<{ count: number }>({ url: `/proApi/support/user/team/member/count` });

// export const postInviteTeamMember = (data: InviteMemberProps) =>
//   POST<InviteMemberResponse>(`/proApi/support/user/team/member/invite`, data);
export const putUpdateMemberNameByManager = (tmbId: string, name: string) =>
  PUT({ url: `/proApi/support/user/team/member/updateNameByManager`, data: { tmbId, name } });

export const putUpdateMemberName = (name: string) =>
  PUT({ url: `/proApi/support/user/team/member/updateName`, data: { name } });
const TEAM_MEMBER_TRANSFER_REQUEST_TIMEOUT_MS = 180_000;

export const delRemoveMember = ({ tmbId, transferTmbId, action }: DeleteTeamMemberQueryType) =>
  DELETE({
    url: `/proApi/support/user/team/member/delete`,
    data: {
      tmbId,
      transferTmbId,
      ...(action ? { action } : {})
    },
    config: {
      timeout: TEAM_MEMBER_TRANSFER_REQUEST_TIMEOUT_MS
    }
  });
export const postForbidMember = (tmbId: string) =>
  POST({ url: '/proApi/support/user/team/member/forbid', data: { tmbId } });
export const updateInviteResult = (data: UpdateInviteProps) =>
  PUT({ url: '/proApi/support/user/team/member/updateInvite', data });
export const postRestoreMember = (tmbId: string) =>
  POST({ url: '/proApi/support/user/team/member/restore', data: { tmbId } });
export const delLeaveTeam = (transferTmbId: string) =>
  DELETE({
    url: '/proApi/support/user/team/member/leave',
    data: { transferTmbId },
    config: {
      timeout: TEAM_MEMBER_TRANSFER_REQUEST_TIMEOUT_MS
    }
  });

/* -------------- team invitaionlink -------------------- */

export const postCreateInvitationLink = (data: CreateInvitationLinkBodyType) =>
  POST<string>({ url: `/proApi/support/user/team/invitationLink/create`, data });

export const getInvitationLinkList = async (): Promise<GetInvitationLinkListResponseType> => {
  const response = await GET<GetInvitationLinkListResponseType>({
    url: `/proApi/support/user/team/invitationLink/list`
  });
  return normalizeArrayResponse(response, (item) => ({
    ...item,
    ...(item.usedTimesLimit !== undefined
      ? { usedTimesLimit: InvitationUsedTimesLimitReadSchema.parse(item.usedTimesLimit) }
      : {})
  }));
};

export const postAcceptInvitationWithMemberName = (data: AcceptInvitationWithMemberNameBodyType) =>
  POST<{ teamId: string; tmbId: string }>({
    url: `/proApi/support/user/team/invitationLink/acceptWithMemberName`,
    data
  });

export const getInvitationInfo = (linkId: string) =>
  GET<GetInvitationLinkInfoResponseType>({
    url: `/proApi/support/user/team/invitationLink/info`,
    params: {
      linkId
    }
  });
export const putForbidInvitationLink = (linkId: string) =>
  PUT<string>({ url: `/proApi/support/user/team/invitationLink/forbid`, data: { linkId } });

/* -------------- team collaborator -------------------- */
export const getTeamClbs = () =>
  GET<CollaboratorListType>({ url: `/proApi/support/user/team/collaborator/list` });
export const updateMemberPermission = (data: UpdateClbPermissionProps) =>
  POST({ url: '/proApi/support/user/team/collaborator/update', data });
export const updateOneMemberPermission = (data: {
  tmbId?: string;
  orgId?: string;
  groupId?: string;
  permission: PermissionValueType;
}) => PUT({ url: '/proApi/support/user/team/collaborator/updateOne', data });
export const deleteMemberPermission = (id: DeletePermissionQuery) =>
  DELETE({ url: '/proApi/support/user/team/collaborator/delete', data: id });

/* team limit */
export const checkTeamExportDatasetLimit = (datasetId: string) =>
  GET({ url: `/support/user/team/limit/exportDatasetLimit`, params: { datasetId } });
export const checkTeamWebSyncLimit = () => GET({ url: `/support/user/team/limit/webSyncLimit` });
export const checkTeamDatasetSizeLimit = (size: number) =>
  GET({ url: `/support/user/team/limit/datasetSizeLimit`, params: { size } });

/* plans */
// 只转换套餐等级，保留客户端已有日期与积分的传输形态。
const normalizeSubscriptionLevels = <
  T extends Partial<Pick<TeamSubSchemaType, 'currentSubLevel' | 'nextSubLevel'>>
>(
  item: T
): T => {
  const plan = assertResponseObject(item, 'subscription');
  return {
    ...plan,
    ...(plan.currentSubLevel === undefined
      ? {}
      : { currentSubLevel: StandardSubLevelReadSchema.parse(plan.currentSubLevel) }),
    ...(plan.nextSubLevel === undefined
      ? {}
      : { nextSubLevel: StandardSubLevelReadSchema.parse(plan.nextSubLevel) })
  };
};

export const getTeamPlanStatus = () =>
  // 统一响应会将查询失败时的 undefined 转为 data: null。
  GET<GetTeamPlanStatusResponse | null>({
    url: `/support/user/team/plan/getTeamPlanStatus`,
    params: {
      levelFormat: 'extended',
      maxQuantity: 1
    }
  }).then((status) => {
    if (status === null || status === undefined) return status;
    const valid = assertResponseObject(status, 'team plan status');
    return valid.standard
      ? { ...valid, standard: normalizeSubscriptionLevels(valid.standard) }
      : valid;
  });
/** 只读取当前团队权益，不依赖套餐资源用量统计。 */
export const getTeamPlanEntitlements = () =>
  GET<GetTeamPlanEntitlementsResponse | null>({
    url: '/support/user/team/plan/getTeamPlanStatus',
    params: {
      scope: 'entitlements'
    }
  });
export const getTeamPlans = () =>
  GET<GetTeamPlansResponseType>({
    url: `/proApi/support/user/team/plan/getTeamPlans`,
    params: { levelFormat: 'extended' }
  }).then((plans) => normalizeArrayResponse(plans, normalizeSubscriptionLevels));

export const redeemCoupon = (couponCode: string) =>
  GET({ url: `/proApi/support/wallet/coupon/redeem`, params: { key: couponCode } });

export const getTeamInvoiceHeader = () =>
  GET<TeamInvoiceHeaderType>({ url: `/proApi/support/wallet/bill/invoice/account/getTeamHeader` });

export const updateTeamInvoiceHeader = (data: TeamInvoiceHeaderType) =>
  POST({ url: `/proApi/support/wallet/bill/invoice/account/updateHeader`, data });
