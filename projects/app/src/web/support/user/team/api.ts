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
  TeamMemberSchema
} from '@fastgpt/global/support/user/team/type';
import type { TeamSubSchemaType } from '@fastgpt/global/support/wallet/sub/type';
import type {
  GetTeamPlanStatusResponse,
  GetTeamPlanEntitlementsResponse
} from '@fastgpt/global/openapi/support/user/team/api';
import type { TeamInvoiceHeaderType } from '@fastgpt/global/support/user/team/type';
import type { PaginationProps, PaginationResponse } from '@fastgpt/global/openapi/api';
import type {
  InvitationInfoType,
  InvitationLinkCreateType,
  InvitationType
} from '@fastgpt/service/support/user/team/invitationLink/type';
import type { PermissionValueType } from '@fastgpt/global/support/permission/type';
import type { DeleteTeamMemberActionType } from '@fastgpt/global/openapi/support/user/team/member/api';

/* --------------- team  ---------------- */
export const getTeamList = (status: `${TeamMemberSchema['status']}`) =>
  GET<TeamTmbItemType[]>(`/proApi/support/user/team/list`, { status });
export const postCreateTeam = (data: CreateTeamProps) =>
  POST<string>(`/proApi/support/user/team/create`, data);
export const putUpdateTeam = (data: UpdateTeamProps) => PUT(`/support/user/team/update`, data);
export const putSwitchTeam = (teamId: string) =>
  PUT<string>(`/proApi/support/user/team/switch`, { teamId });
export const putTransferTeamOwnership = (userId: string) =>
  PUT(`/proApi/support/user/team/changeOwner`, { userId });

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
  POST<PaginationResponse<TeamMemberItemType>>(`/proApi/support/user/team/member/list`, props, {
    cancelToken
  });
export const getTeamMemberCount = () =>
  GET<{ count: number }>(`/proApi/support/user/team/member/count`);

// export const postInviteTeamMember = (data: InviteMemberProps) =>
//   POST<InviteMemberResponse>(`/proApi/support/user/team/member/invite`, data);
export const putUpdateMemberNameByManager = (tmbId: string, name: string) =>
  PUT(`/proApi/support/user/team/member/updateNameByManager`, { tmbId, name });

export const putUpdateMemberName = (name: string) =>
  PUT(`/proApi/support/user/team/member/updateName`, { name });
const TEAM_MEMBER_TRANSFER_REQUEST_TIMEOUT_MS = 180_000;

export const delRemoveMember = (
  tmbId: string,
  transferTmbId?: string,
  action?: DeleteTeamMemberActionType
) =>
  DELETE(
    `/proApi/support/user/team/member/delete`,
    {
      tmbId,
      ...(transferTmbId ? { transferTmbId } : {}),
      ...(action ? { action } : {})
    },
    {
      timeout: TEAM_MEMBER_TRANSFER_REQUEST_TIMEOUT_MS
    }
  );
export const updateInviteResult = (data: UpdateInviteProps) =>
  PUT('/proApi/support/user/team/member/updateInvite', data);
export const postRestoreMember = (tmbId: string) =>
  POST('/proApi/support/user/team/member/restore', { tmbId });
export const delLeaveTeam = (transferTmbId?: string) =>
  DELETE('/proApi/support/user/team/member/leave', transferTmbId ? { transferTmbId } : {}, {
    timeout: TEAM_MEMBER_TRANSFER_REQUEST_TIMEOUT_MS
  });

/* -------------- team invitaionlink -------------------- */

export const postCreateInvitationLink = (data: InvitationLinkCreateType) =>
  POST<string>(`/proApi/support/user/team/invitationLink/create`, data);

export const getInvitationLinkList = () =>
  GET<InvitationType[]>(`/proApi/support/user/team/invitationLink/list`);

export const postAcceptInvitationWithMemberName = (data: { linkId: string; memberName: string }) =>
  POST<{ teamId: string; tmbId: string }>(
    `/proApi/support/user/team/invitationLink/acceptWithMemberName`,
    data
  );

export const getInvitationInfo = (linkId: string) =>
  GET<InvitationInfoType>(`/proApi/support/user/team/invitationLink/info`, { linkId });
export const putForbidInvitationLink = (linkId: string) =>
  PUT<string>(`/proApi/support/user/team/invitationLink/forbid`, { linkId });

/* -------------- team collaborator -------------------- */
export const getTeamClbs = () =>
  GET<CollaboratorListType>(`/proApi/support/user/team/collaborator/list`);
export const updateMemberPermission = (data: UpdateClbPermissionProps) =>
  POST('/proApi/support/user/team/collaborator/update', data);
export const updateOneMemberPermission = (data: {
  tmbId?: string;
  orgId?: string;
  groupId?: string;
  permission: PermissionValueType;
}) => PUT('/proApi/support/user/team/collaborator/updateOne', data);
export const deleteMemberPermission = (id: DeletePermissionQuery) =>
  DELETE('/proApi/support/user/team/collaborator/delete', id);

/* team limit */
export const checkTeamExportDatasetLimit = (datasetId: string) =>
  GET(`/support/user/team/limit/exportDatasetLimit`, { datasetId });
export const checkTeamWebSyncLimit = () => GET(`/support/user/team/limit/webSyncLimit`);
export const checkTeamDatasetSizeLimit = (size: number) =>
  GET(`/support/user/team/limit/datasetSizeLimit`, { size });

/* plans */
export const getTeamPlanStatus = () =>
  // 统一响应会将查询失败时的 undefined 转为 data: null。
  GET<GetTeamPlanStatusResponse | null>(`/support/user/team/plan/getTeamPlanStatus`, {
    maxQuantity: 1
  });
/** 只读取当前团队权益，不依赖套餐资源用量统计。 */
export const getTeamPlanEntitlements = () =>
  GET<GetTeamPlanEntitlementsResponse | null>('/support/user/team/plan/getTeamPlanStatus', {
    scope: 'entitlements'
  });
export const getTeamPlans = () =>
  GET<TeamSubSchemaType[]>(`/proApi/support/user/team/plan/getTeamPlans`);

export const redeemCoupon = (couponCode: string) =>
  GET(`/proApi/support/wallet/coupon/redeem`, { key: couponCode });

export const getTeamInvoiceHeader = () =>
  GET<TeamInvoiceHeaderType>(`/proApi/support/wallet/bill/invoice/account/getTeamHeader`);

export const updateTeamInvoiceHeader = (data: TeamInvoiceHeaderType) =>
  POST(`/proApi/support/wallet/bill/invoice/account/updateHeader`, data);
