import { GET, POST, PUT, DELETE } from '@/web/common/api/request';
import type {
  CollaboratorListType,
  DeletePermissionQuery,
  UpdateClbPermissionProps
} from '@fastgpt/global/support/permission/collaborator';
import type {
  CreateTeamProps,
  UpdateInviteProps,
  UpdateTeamProps
} from '@fastgpt/global/support/user/team/controller';
import type {
  TeamTmbItemType,
  TeamMemberItemType,
  TeamMemberSchema,
  TeamInvoiceHeaderType
} from '@fastgpt/global/support/user/team/type';
import type { TeamSubSchemaType } from '@fastgpt/global/support/wallet/sub/type';
import type {
  GetTeamPlanStatusResponse,
  GetTeamPlanEntitlementsResponse,
  SwitchTeamResponseType
} from '@fastgpt/global/openapi/support/user/team/api';
import type { PaginationProps, PaginationResponse } from '@fastgpt/global/openapi/api';
import type {
  CreateInvitationLinkBodyType,
  GetInvitationLinkInfoResponseType,
  GetInvitationLinkListResponseType
} from '@fastgpt/global/openapi/support/user/team/invitationLink/api';
import type { PermissionValueType } from '@fastgpt/global/support/permission/type';
import type { DeleteTeamMemberQueryType } from '@fastgpt/global/openapi/support/user/team/member/api';

/* --------------- team  ---------------- */
export const getTeamList = (status: `${TeamMemberSchema['status']}`) =>
  GET<TeamTmbItemType[]>({ url: `/proApi/support/user/team/list`, params: { status } });
export const postCreateTeam = (data: CreateTeamProps) =>
  POST<string>({ url: `/proApi/support/user/team/create`, data });
export const putUpdateTeam = (data: UpdateTeamProps) =>
  PUT({ url: `/support/user/team/update`, data });
export const putSwitchTeam = (teamId: string) =>
  PUT<SwitchTeamResponseType>({ url: `/proApi/support/user/team/switch`, data: { teamId } });
export const putTransferTeamOwnership = (userId: string) =>
  PUT({ url: `/proApi/support/user/team/changeOwner`, data: { userId } });

/* --------------- team member ---------------- */
export const getTeamMembers = (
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
) =>
  POST<PaginationResponse<TeamMemberItemType>>({
    url: `/proApi/support/user/team/member/list`,
    data: props,
    config: {
      cancelToken
    }
  });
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

export const getInvitationLinkList = () =>
  GET<GetInvitationLinkListResponseType>({ url: `/proApi/support/user/team/invitationLink/list` });

export const postAcceptInvitationWithMemberName = (data: { linkId: string; memberName: string }) =>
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
export const getTeamPlanStatus = () =>
  // 统一响应会将查询失败时的 undefined 转为 data: null。
  GET<GetTeamPlanStatusResponse | null>({
    url: `/support/user/team/plan/getTeamPlanStatus`,
    params: {
      maxQuantity: 1
    }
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
  GET<TeamSubSchemaType[]>({ url: `/proApi/support/user/team/plan/getTeamPlans` });

export const redeemCoupon = (couponCode: string) =>
  GET({ url: `/proApi/support/wallet/coupon/redeem`, params: { key: couponCode } });

export const getTeamInvoiceHeader = () =>
  GET<TeamInvoiceHeaderType>({ url: `/proApi/support/wallet/bill/invoice/account/getTeamHeader` });

export const updateTeamInvoiceHeader = (data: TeamInvoiceHeaderType) =>
  POST({ url: `/proApi/support/wallet/bill/invoice/account/updateHeader`, data });
