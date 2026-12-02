import { GET, POST } from '@/web/admin/common/request';
import type {
  CreateModelDeprecationInformBodyType,
  CreateModelDeprecationInformResponseType,
  ListModelDeprecationInformQueryType,
  ListModelDeprecationInformResponseType,
  ListModelDeprecationInformFailuresBodyType,
  ListModelDeprecationInformFailuresResponseType,
  ModelDeprecationInformRunBodyType,
  RetryModelDeprecationInformRunResponseType,
  ModelDeprecationInformRunResponseType,
  TerminateModelDeprecationInformPlanBodyType,
  TerminateModelDeprecationInformPlanResponseType,
  SendSystemInformBodyType,
  UpdateSystemModalBodyType,
  UpdateOperationalAdBodyType,
  UpdateActivityAdBodyType,
  SystemMsgModalValueType,
  OperationalAdResponseType,
  ActivityAdResponseType
} from '@fastgpt/global/openapi/admin/system/inform/api';

export const postSendSystemMsg = (data: SendSystemInformBodyType) =>
  POST({ url: '/proApi/admin/system/inform/sendSystemInform', data });

export const postCreateModelDeprecationInform = (data: CreateModelDeprecationInformBodyType) =>
  POST<CreateModelDeprecationInformResponseType>({
    url: '/proApi/admin/system/inform/modelDeprecation/create',
    data
  });

export const postListModelDeprecationInforms = (data: ListModelDeprecationInformQueryType) =>
  POST<ListModelDeprecationInformResponseType>({
    url: '/proApi/admin/system/inform/modelDeprecation/list',
    data
  });

export const postListModelDeprecationFailures = (
  data: ListModelDeprecationInformFailuresBodyType
) =>
  POST<ListModelDeprecationInformFailuresResponseType>({
    url: '/proApi/admin/system/inform/modelDeprecation/failures',
    data
  });

export const postRetryModelDeprecationInformRun = (data: ModelDeprecationInformRunBodyType) =>
  POST<RetryModelDeprecationInformRunResponseType>({
    url: '/proApi/admin/system/inform/modelDeprecation/retry',
    data
  });

export const postRecoverModelDeprecationInformRun = (data: ModelDeprecationInformRunBodyType) =>
  POST<ModelDeprecationInformRunResponseType>({
    url: '/proApi/admin/system/inform/modelDeprecation/recover',
    data
  });

export const postTerminateModelDeprecationInform = (
  data: TerminateModelDeprecationInformPlanBodyType
) =>
  POST<TerminateModelDeprecationInformPlanResponseType>({
    url: '/proApi/admin/system/inform/modelDeprecation/terminate',
    data
  });

// 系统公告
export const getSystemMsgModal = () =>
  GET<SystemMsgModalValueType, undefined>({
    url: '/proApi/support/user/inform/getSystemMsgModal',
    config: { fallback: undefined }
  });
export const postUpdateSystemMsgModal = (data: UpdateSystemModalBodyType) =>
  POST({ url: '/proApi/admin/system/inform/updateSystemModal', data });

// 全屏广告
export const postUpdateOperationalAd = (data: UpdateOperationalAdBodyType) =>
  POST({ url: '/proApi/admin/system/inform/updateOperationalAd', data });
export const getOperationalAd = () =>
  GET<OperationalAdResponseType, undefined>({
    url: '/proApi/support/user/inform/getOperationalAd',
    config: { fallback: undefined }
  });

// 底部广告
export const postUpdateActivityAd = (data: UpdateActivityAdBodyType) =>
  POST({ url: '/proApi/admin/system/inform/updateActivityAd', data });
export const getActivityAd = () =>
  GET<ActivityAdResponseType, undefined>({
    url: '/proApi/support/user/inform/getActivityAd',
    config: { fallback: undefined }
  });
