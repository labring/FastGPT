import { GET, POST } from '@/web/admin/common/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import {
  ModelDeprecationInformChannelReadSchema,
  ModelDeprecationInformFailureStatusReadSchema,
  ModelDeprecationInformRunKindReadSchema,
  ModelDeprecationInformRunStatusReadSchema
} from '@fastgpt/global/support/user/inform/modelDeprecation';
import type {
  CreateModelDeprecationInformBodyType,
  CreateModelDeprecationInformResponseType,
  ListModelDeprecationInformQueryType,
  ListModelDeprecationInformResponseType,
  ListModelDeprecationInformFailuresBodyType,
  ListModelDeprecationInformFailuresResponseType,
  ModelDeprecationInformFailureType,
  ModelDeprecationInformHistoryItemType,
  ModelDeprecationInformHistoryRunType,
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

const normalizeModelDeprecationInformRun = (
  run: ModelDeprecationInformHistoryRunType
): ModelDeprecationInformHistoryRunType => {
  const normalizedRun = assertResponseObject(run, 'model deprecation inform run');
  return {
    ...normalizedRun,
    kind: ModelDeprecationInformRunKindReadSchema.parse(normalizedRun.kind),
    status: ModelDeprecationInformRunStatusReadSchema.parse(normalizedRun.status),
    ...(normalizedRun.channels !== undefined
      ? {
          channels: normalizeArrayResponse(normalizedRun.channels, (channel) =>
            ModelDeprecationInformChannelReadSchema.parse(channel)
          )
        }
      : {})
  };
};

const normalizeModelDeprecationInformHistoryItem = (
  item: ModelDeprecationInformHistoryItemType
): ModelDeprecationInformHistoryItemType => {
  const normalizedItem = assertResponseObject(item, 'model deprecation inform item');
  return {
    ...normalizedItem,
    runs: normalizeArrayResponse(normalizedItem.runs, normalizeModelDeprecationInformRun)
  };
};

const normalizeModelDeprecationFailureItem = (
  item: ModelDeprecationInformFailureType
): ModelDeprecationInformFailureType => {
  const normalizedItem = assertResponseObject(item, 'model deprecation inform failure');
  return {
    ...normalizedItem,
    channel: ModelDeprecationInformChannelReadSchema.parse(normalizedItem.channel),
    status: ModelDeprecationInformFailureStatusReadSchema.parse(normalizedItem.status)
  };
};

export const postListModelDeprecationInforms = async (
  data: ListModelDeprecationInformQueryType
): Promise<ListModelDeprecationInformResponseType> => {
  const response = await POST<ListModelDeprecationInformResponseType>({
    url: '/proApi/admin/system/inform/modelDeprecation/list',
    data
  });
  return normalizeListResponse(response, normalizeModelDeprecationInformHistoryItem);
};

export const postListModelDeprecationFailures = async (
  data: ListModelDeprecationInformFailuresBodyType
): Promise<ListModelDeprecationInformFailuresResponseType> => {
  const response = await POST<ListModelDeprecationInformFailuresResponseType>({
    url: '/proApi/admin/system/inform/modelDeprecation/failures',
    data
  });
  return normalizeListResponse(response, normalizeModelDeprecationFailureItem);
};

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
