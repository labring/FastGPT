import type z from 'zod';
import type {
  GetPlaygroundVisibilityConfigParamsType,
  PlaygroundUpdateResponseType,
  UpdatePlaygroundVisibilityConfigParamsType
} from '@fastgpt/global/openapi/core/app/publishChannel/playground/api';
import type {
  OutLinkSchemaType as CoreOutLinkSchemaType,
  OutlinkAppType,
  PlaygroundVisibilityConfigType
} from '@fastgpt/global/support/outLink/type';
import type {
  OutLinkCreateBodySchema,
  OutLinkCreateResponseType,
  OutLinkCountQueryType,
  OutLinkCountResponseType,
  OutLinkDeleteQueryType,
  OutLinkDeleteResponseType,
  OutLinkListQueryType,
  OutLinkListResponseType,
  WechatOutLinkListItemType,
  OutLinkUpdateBodySchema,
  OutLinkUpdateResponseType
} from '@fastgpt/global/openapi/support/outLink/api';
import type { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { GET, POST, DELETE, PUT } from '@/web/common/api/request';

type OutLinkCreateRequestBodyType = z.input<typeof OutLinkCreateBodySchema>;
type OutLinkUpdateRequestBodyType = z.input<typeof OutLinkUpdateBodySchema>;
type TypedOutLinkListItem<T extends OutlinkAppType> = CoreOutLinkSchemaType<T> &
  Pick<OutLinkListResponseType[number], 'sourceMember'>;

type LegacyOutLinkCreateBodyType =
  | Omit<
      Extract<OutLinkCreateRequestBodyType, { type: PublishChannelEnum.share }>,
      'allowAnonymous'
    >
  | Exclude<OutLinkCreateRequestBodyType, { type: PublishChannelEnum.share }>;

export function createShareChat(data: LegacyOutLinkCreateBodyType) {
  return POST<OutLinkCreateResponseType>({
    url: `/support/outLink/create`,
    data: {
      ...data,
      allowAnonymous: true
    }
  });
}

export const putShareChat = (data: OutLinkUpdateRequestBodyType) =>
  PUT<OutLinkUpdateResponseType>({ url: `/support/outLink/update`, data });

// get shareChat
export function getShareChatList(
  data: OutLinkListQueryType & { type: PublishChannelEnum.wechat }
): Promise<WechatOutLinkListItemType[]>;
export function getShareChatList(data: OutLinkListQueryType): Promise<OutLinkListResponseType>;
export function getShareChatList<T extends OutlinkAppType>(
  data: OutLinkListQueryType
): Promise<TypedOutLinkListItem<T>[]>;
export function getShareChatList(
  data: OutLinkListQueryType
): Promise<OutLinkListResponseType | TypedOutLinkListItem<OutlinkAppType>[]> {
  return GET<OutLinkListResponseType>({ url: `/support/outLink/list`, params: data });
}

export const getOutLinkCounts = (data: OutLinkCountQueryType) =>
  GET<OutLinkCountResponseType>({ url: '/support/outLink/count', params: data });

// delete a  shareChat
export function delShareChatById(id: OutLinkDeleteQueryType['id']) {
  return DELETE<OutLinkDeleteResponseType>({ url: `/support/outLink/delete?id=${id}` });
}

// update a shareChat
export function updateShareChat(data: OutLinkUpdateRequestBodyType) {
  return PUT<OutLinkUpdateResponseType>({ url: `/support/outLink/update`, data });
}

export function getPlaygroundVisibilityConfig(data: GetPlaygroundVisibilityConfigParamsType) {
  return GET<PlaygroundVisibilityConfigType>({
    url: '/support/outLink/playground/config',
    params: data
  });
}

export function updatePlaygroundVisibilityConfig(data: UpdatePlaygroundVisibilityConfigParamsType) {
  return PUT<PlaygroundUpdateResponseType>({ url: `/support/outLink/playground/update`, data });
}

// /**
//  * create a shareChat
//  */
// export const createWecomLinkChat = (
//   data: OutLinkConfigEditType & {
//     appId: string;
//     type: OutLinkSchemaType['type'];
//   }
// ) => POST<string>(`/support/outLink/create`, data);
