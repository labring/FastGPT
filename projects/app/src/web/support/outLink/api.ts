import type z from 'zod';
import type {
  GetPlaygroundVisibilityConfigParamsType,
  PlaygroundUpdateResponseType,
  UpdatePlaygroundVisibilityConfigParamsType
} from '@fastgpt/global/openapi/core/app/publishChannel/playground/api';
import {
  PublishChannelReadSchema,
  WechatAppSchema,
  WechatConnectionErrorReadSchema,
  type OutLinkEditType,
  type OutLinkSchemaType as CoreOutLinkSchemaType,
  type OutlinkAppType,
  type PlaygroundVisibilityConfigType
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
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { GET, POST, DELETE, PUT } from '@/web/common/api/request';
import { normalizeArrayResponse } from '@/web/common/api/readBoundary';

type OutLinkCreateRequestBodyType = z.input<typeof OutLinkCreateBodySchema>;
type OutLinkUpdateRequestBodyType = z.input<typeof OutLinkUpdateBodySchema>;
type TypedOutLinkListItem<T extends OutlinkAppType> = CoreOutLinkSchemaType<T> &
  Pick<OutLinkListResponseType[number], 'sourceMember'>;

type ShareOutLinkCreateBodyType = Omit<
  Extract<OutLinkCreateRequestBodyType, { type: PublishChannelEnum.share }>,
  'allowAnonymous'
> & {
  allowAnonymous?: boolean;
};

type LegacyOutLinkCreateBodyType =
  | ShareOutLinkCreateBodyType
  | Exclude<OutLinkCreateRequestBodyType, { type: PublishChannelEnum.share }>;

export function createShareChat(data: LegacyOutLinkCreateBodyType) {
  return POST<OutLinkCreateResponseType>({
    url: `/support/outLink/create`,
    data: {
      ...data,
      ...(data.type === PublishChannelEnum.share
        ? { allowAnonymous: data.allowAnonymous ?? true }
        : {})
    }
  });
}

export const putShareChat = (data: OutLinkUpdateRequestBodyType) =>
  PUT<OutLinkUpdateResponseType>({ url: `/support/outLink/update`, data });

type OutLinkListRequestQueryType = Pick<OutLinkListQueryType, 'appId'> & {
  type: PublishChannelEnum;
};

// get shareChat
export function getShareChatList(
  data: OutLinkListRequestQueryType & { type: PublishChannelEnum.wechat }
): Promise<WechatOutLinkListItemType[]>;
export function getShareChatList(
  data: OutLinkListRequestQueryType
): Promise<OutLinkListResponseType>;
export function getShareChatList<T extends OutlinkAppType>(
  data: OutLinkListRequestQueryType
): Promise<TypedOutLinkListItem<T>[]>;
export async function getShareChatList(
  data: OutLinkListRequestQueryType
): Promise<OutLinkListResponseType | TypedOutLinkListItem<OutlinkAppType>[]> {
  const list = await GET<OutLinkListResponseType>({ url: `/support/outLink/list`, params: data });

  const normalizeWechatListApp = (app: unknown): WechatOutLinkListItemType['app'] => {
    const hasApp = typeof app === 'object' && app !== null;
    const status = WechatAppSchema.shape.status.parse(
      hasApp && 'status' in app ? app.status : undefined
    );
    const errorReason =
      status === 'error'
        ? WechatConnectionErrorReadSchema.parse(
            hasApp && 'errorReason' in app ? app.errorReason : undefined
          )
        : undefined;

    return {
      status,
      isBound: Boolean(hasApp && 'isBound' in app ? app.isBound : false),
      ...(errorReason !== undefined ? { errorReason } : {})
    };
  };

  return normalizeArrayResponse(list, (item) => {
    const type = PublishChannelReadSchema.parse(item.type);
    if (type === PublishChannelEnum.wechat) {
      return {
        ...item,
        type,
        app: normalizeWechatListApp(item.app)
      };
    }
    return {
      ...item,
      type
    };
  });
}

export const getOutLinkCounts = (data: OutLinkCountQueryType) =>
  GET<OutLinkCountResponseType>({ url: '/support/outLink/count', params: data });

// delete a  shareChat
export function delShareChatById(id: OutLinkDeleteQueryType['id']) {
  return DELETE<OutLinkDeleteResponseType>({ url: `/support/outLink/delete?id=${id}` });
}

/** 对比编辑前的展示值，避免仅改名称或积分时把历史 QPM 的展示兜底写回数据库。 */
export function updateShareChat(
  { limit, ...data }: Omit<OutLinkUpdateRequestBodyType, 'limit'> & Pick<OutLinkEditType, 'limit'>,
  initial: OutLinkEditType['limit']
) {
  const changes: NonNullable<OutLinkUpdateRequestBodyType['limit']> = {};
  if (limit?.QPM !== undefined && limit.QPM !== initial?.QPM) changes.QPM = limit.QPM;
  if (limit?.maxUsagePoints !== undefined && limit.maxUsagePoints !== initial?.maxUsagePoints) {
    changes.maxUsagePoints = limit.maxUsagePoints;
  }
  if (limit?.hookUrl !== undefined && limit.hookUrl !== (initial?.hookUrl ?? '')) {
    changes.hookUrl = limit.hookUrl;
  }
  if (limit?.expiredTime !== undefined) {
    // 日期控件清空时返回无效日期，toJSON 将它转为更新契约中的 null。
    const current = new Date(limit.expiredTime).toJSON();
    const previous =
      initial?.expiredTime === undefined ? null : new Date(initial.expiredTime).toJSON();
    if (current !== previous) changes.expiredTime = current;
  }

  return putShareChat(Object.keys(changes).length ? { ...data, limit: changes } : data);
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
