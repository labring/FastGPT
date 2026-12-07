import { GET, POST, DELETE, PUT } from '@/web/common/api/request';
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
import { toChatAuthQueryInput } from '@/web/core/chat/utils';

export const getRecentlyUsedApps = () =>
  GET<GetRecentlyUsedAppsResponseType>('/core/chat/recentlyUsed', undefined, { maxQuantity: 1 });

/**
 * 获取初始化聊天内容
 */
export const getInitChatInfo = (data: InitChatQueryType) =>
  GET<InitChatResponseType>(`/core/chat/init`, data);
export const getInitOutLinkChatInfo = (data: InitOutLinkChatQueryType) =>
  GET<InitOutLinkChatResponseType>(`/core/chat/outLink/init`, toChatAuthQueryInput(data));

/** 上报外链品牌事件；成功表示接口已完成处理，不依赖第三方统计脚本。 */
export const postOutLinkBrandTrack = (data: PushOutLinkBrandTrackBodyType) =>
  POST('/common/tracks/push', data, { timeout: 10000 });

/*---------- chat setting ------------*/
export const getChatSetting = () => GET<ChatSettingType>('/proApi/core/chat/setting/detail');

export const updateChatSetting = (data: UpdateChatSettingBody) =>
  POST<Partial<ChatSettingType>>('/proApi/core/chat/setting/update', data);

export const getFavouriteApps = (data?: GetChatFavouriteListParamsType) =>
  GET<ChatFavouriteAppType[]>('/proApi/core/chat/setting/favourite/list', data);

export const updateFavouriteApps = (data: UpdateFavouriteAppParamsType[]) =>
  POST<ChatFavouriteAppType[]>('/proApi/core/chat/setting/favourite/update', data);

export const updateFavouriteAppOrder = (data: { id: string; order: number }[]) =>
  PUT<null>('/proApi/core/chat/setting/favourite/order', data);

export const updateFavouriteAppTags = (data: { id: string; tags: string[] }[]) =>
  PUT<null>('/proApi/core/chat/setting/favourite/tags', data);

export const deleteFavouriteApp = (data: { id: string }) =>
  DELETE<null>('/proApi/core/chat/setting/favourite/delete', data);

/* Chat controller */
export const postStopV2Chat = (data: StopV2ChatParams) =>
  POST<StopV2ChatResponse>('/v2/chat/stop', data);
