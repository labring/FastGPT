import { GET, POST, DELETE, PUT } from '@/web/common/api/request';
import { assertResponseObject } from '@/web/common/api/readBoundary';
import { normalizeInitChatAppField } from '@/web/core/app/readBoundary';
import type {
  InitOutLinkChatQueryType,
  InitOutLinkChatResponseType
} from '@fastgpt/global/openapi/core/chat/outLink/api';
import type { PushOutLinkBrandTrackBodyType } from '@fastgpt/global/openapi/common/other/api';
import type { ChatSettingType } from '@fastgpt/global/core/chat/setting/type';
import type { UpdateChatSettingBody } from '@fastgpt/global/openapi/core/chat/setting/api';
import type {
  GetChatFavouriteListParamsType,
  UpdateFavouriteAppParamsType
} from '@fastgpt/global/openapi/core/chat/favourite/api';
import type { ChatFavouriteAppType } from '@fastgpt/global/core/chat/favouriteApp/type';
import type {
  InitChatQueryType,
  InitChatResponseType,
  StopV2ChatParams,
  StopV2ChatResponse
} from '@fastgpt/global/openapi/core/chat/controler/api';
import type { GetRecentlyUsedAppsResponseType } from '@fastgpt/global/openapi/core/chat/api';
import type {
  CancelChatInterruptBodyInput,
  CancelChatInterruptResponse,
  SubmitChatInterruptBodyInput,
  SubmitChatInterruptResponse
} from '@fastgpt/global/openapi/core/chat/interrupt/api';
import {
  normalizeOptionalChatGenerateStatusField,
  toChatAuthQueryInput
} from '@/web/core/chat/utils';

export const getRecentlyUsedApps = () =>
  GET<GetRecentlyUsedAppsResponseType>({
    url: '/core/chat/recentlyUsed',
    config: { maxQuantity: 1 }
  });

/**
 * 获取初始化聊天内容，并在读边界归一化跨版本数字生成态、应用类型与语音播报模式。
 */
export const getInitChatInfo = async (data: InitChatQueryType): Promise<InitChatResponseType> =>
  normalizeOptionalChatGenerateStatusField(
    normalizeInitChatAppField(
      await GET<InitChatResponseType>({ url: `/core/chat/init`, params: data }),
      'init chat'
    )
  );
export const getInitOutLinkChatInfo = async (
  data: InitOutLinkChatQueryType
): Promise<InitOutLinkChatResponseType> =>
  normalizeOptionalChatGenerateStatusField(
    normalizeInitChatAppField(
      await GET<InitOutLinkChatResponseType>({
        url: `/core/chat/outLink/init`,
        params: toChatAuthQueryInput(data)
      }),
      'init outLink chat'
    )
  );

/** 上报外链品牌事件；成功表示接口已完成处理，不依赖第三方统计脚本。 */
export const postOutLinkBrandTrack = (data: PushOutLinkBrandTrackBodyType) =>
  POST({ url: '/common/tracks/push', data, config: { timeout: 10000 } });

/*---------- chat setting ------------*/
export const getChatSetting = () =>
  GET<ChatSettingType>({ url: '/proApi/core/chat/setting/detail' });

export const updateChatSetting = (data: UpdateChatSettingBody) =>
  POST<Partial<ChatSettingType>>({ url: '/proApi/core/chat/setting/update', data });

export const getFavouriteApps = (data?: GetChatFavouriteListParamsType) =>
  GET<ChatFavouriteAppType[]>({ url: '/proApi/core/chat/setting/favourite/list', params: data });

export const updateFavouriteApps = (data: UpdateFavouriteAppParamsType[]) =>
  POST<ChatFavouriteAppType[]>({ url: '/proApi/core/chat/setting/favourite/update', data });

export const updateFavouriteAppOrder = (data: { id: string; order: number }[]) =>
  PUT<null>({ url: '/proApi/core/chat/setting/favourite/order', data });

export const updateFavouriteAppTags = (data: { id: string; tags: string[] }[]) =>
  PUT<null>({ url: '/proApi/core/chat/setting/favourite/tags', data });

export const deleteFavouriteApp = (data: { id: string }) =>
  DELETE<null>({ url: '/proApi/core/chat/setting/favourite/delete', data });

/* Chat controller */
export const postStopV2Chat = async (data: StopV2ChatParams): Promise<StopV2ChatResponse> =>
  normalizeOptionalChatGenerateStatusField(
    assertResponseObject(
      await POST<StopV2ChatResponse>({ url: '/v2/chat/stop', data }),
      'stop chat'
    )
  );

/** 提交单张或多张工作流交互卡片答卷（热路径直达在途 Worker，冷路径入队后挂接 resume 流）。 */
export const postSubmitChatInterrupt = async (
  data: SubmitChatInterruptBodyInput
): Promise<SubmitChatInterruptResponse> =>
  assertResponseObject(
    await POST<SubmitChatInterruptResponse>({ url: '/core/chat/interrupt/submit', data }),
    'submit chat interrupt'
  );

/** 放弃当前会话全部未决工作流交互并清理活跃断点。 */
export const postCancelChatInterrupt = async (
  data: CancelChatInterruptBodyInput
): Promise<CancelChatInterruptResponse> =>
  assertResponseObject(
    await POST<CancelChatInterruptResponse>({ url: '/core/chat/interrupt/cancel', data }),
    'cancel chat interrupt'
  );
