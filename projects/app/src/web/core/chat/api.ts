import { GET, POST, DELETE, PUT } from '@/web/common/api/request';
import { assertResponseObject } from '@/web/common/api/readBoundary';
import { ChatGenerateStatusReadSchema } from '@fastgpt/global/core/chat/schema';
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
  GET<GetRecentlyUsedAppsResponseType>({
    url: '/core/chat/recentlyUsed',
    config: { maxQuantity: 1 }
  });

const OptionalChatGenerateStatusReadSchema = ChatGenerateStatusReadSchema.optional();

const normalizeOptionalChatGenerateStatus = <T extends { chatGenerateStatus?: unknown }>(
  response: T,
  label: string
): T => {
  const validResponse = assertResponseObject(response, label);
  if (validResponse.chatGenerateStatus === undefined) {
    return validResponse;
  }
  return {
    ...validResponse,
    chatGenerateStatus: OptionalChatGenerateStatusReadSchema.parse(validResponse.chatGenerateStatus)
  };
};

/**
 * 获取初始化聊天内容，并在读边界归一化跨版本数字生成态。
 */
export const getInitChatInfo = async (data: InitChatQueryType): Promise<InitChatResponseType> =>
  normalizeOptionalChatGenerateStatus(
    await GET<InitChatResponseType>({ url: `/core/chat/init`, params: data }),
    'init chat'
  );
export const getInitOutLinkChatInfo = async (
  data: InitOutLinkChatQueryType
): Promise<InitOutLinkChatResponseType> =>
  normalizeOptionalChatGenerateStatus(
    await GET<InitOutLinkChatResponseType>({
      url: `/core/chat/outLink/init`,
      params: toChatAuthQueryInput(data)
    }),
    'init outLink chat'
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
  normalizeOptionalChatGenerateStatus(
    await POST<StopV2ChatResponse>({ url: '/v2/chat/stop', data }),
    'stop chat'
  );
