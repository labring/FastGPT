import { normalizeListResponse } from '@/web/common/api/readBoundary';
import {
  StandardSubLevelReadSchema,
  type StandardSubLevelReadType
} from '@fastgpt/global/support/wallet/sub/type';
import { POST } from '@/web/admin/common/request';
import type { GetPlansBodyType } from '@fastgpt/global/openapi/admin/wallet/plan/api';
import type { PaginationResponse } from '@fastgpt/global/openapi/api';
import type {
  StandardSubLevelEnum,
  SubTypeEnum
} from '@fastgpt/global/support/wallet/sub/constants';

export type AdminPlanType = {
  id: string;
  teamId: string;
  teamName: string;
  userName: string;
  type: `${SubTypeEnum}`;
  level: `${StandardSubLevelEnum}`;
  createTime: string;
  expiredTime: string;
  startTime: string;
  totalPoints: number;
  surplusPoints: number;
  extraDatasetSize: number;
  maxTeamMember?: number;
  maxApp?: number;
  maxDataset?: number;
  maxDatasetSize?: number;
  requestsPerMinute?: number;
  teamModelRequestsPerMinute?: number | null;
  websiteSyncPerDataset?: number;
  chatHistoryStoreDuration?: number;
  appRegistrationCount?: number;
  auditLogStoreDuration?: number;
  ticketResponseTime?: number;
  customDomain?: number;
  maxUploadFileSize?: number;
  maxUploadFileCount?: number;
  canHideShareBrandOverride?: boolean;
  enableSandbox?: boolean;
};

export type AdminAddPlanData = {
  teamId: string;
  type: SubTypeEnum;
  startTime: string;
  expiredTime: string;
  price: number;
  level: StandardSubLevelEnum;
  extraDatasetSize: number;
  totalPoints: number;
  surplusPoints: number;
};

export type AdminUpdatePlanData = Partial<AdminPlanType> & {
  id: string;
  price: number;
};

type AdminPlanListItem = Omit<AdminPlanType, 'level' | 'startTime' | 'expiredTime'> & {
  level: StandardSubLevelReadType;
  startTime?: string | null;
  expiredTime?: string | null;
};

export const getPlans = (data: GetPlansBodyType) =>
  POST<PaginationResponse<AdminPlanListItem>>({
    url: '/proApi/admin/wallet/plan/getPlans',
    data: { ...data, levelFormat: 'extended' },
    config: {
      maxQuantity: 1
    }
  }).then((response) =>
    normalizeListResponse(response, (plan) =>
      plan.type === 'standard'
        ? { ...plan, level: StandardSubLevelReadSchema.parse(plan.level) }
        : plan
    )
  );

export const addPlan = (data: AdminAddPlanData) =>
  POST({ url: '/proApi/admin/wallet/plan/addPlans', data });

export const updatePlan = (data: AdminUpdatePlanData) =>
  POST({ url: '/proApi/admin/wallet/plan/updatePlan', data });
