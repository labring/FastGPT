import { GET, POST } from '@/web/common/api/request';
import {
  assertResponseObject,
  normalizeArrayResponse,
  normalizeListResponse
} from '@/web/common/api/readBoundary';
import { InformLevelReadSchema } from '@fastgpt/global/support/user/inform/type';
import type {
  GetUnreadInformResponseType,
  UserInformItemType
} from '@fastgpt/global/openapi/support/user/inform/api';
import type { SystemMsgModalValueType } from '@fastgpt/global/openapi/admin/system/inform/api';
import type { PaginationProps, PaginationResponse } from '@fastgpt/global/openapi/api';

const normalizeUserInformItem = (item: UserInformItemType): UserInformItemType => ({
  ...assertResponseObject(item, 'user inform item'),
  level: InformLevelReadSchema.parse(item.level)
});

export const getInforms = async (
  data: PaginationProps
): Promise<PaginationResponse<UserInformItemType>> => {
  const response = await POST<PaginationResponse<UserInformItemType>>({
    url: `/proApi/support/user/inform/list`,
    data
  });
  return normalizeListResponse(response, normalizeUserInformItem);
};

export const getUnreadCount = async (): Promise<GetUnreadInformResponseType> => {
  const response = await GET<GetUnreadInformResponseType>({
    url: '/proApi/support/user/inform/countUnread'
  });
  if (response === 0) return 0;
  const summary = assertResponseObject(response, 'unread inform summary');
  return {
    ...summary,
    importantInforms: normalizeArrayResponse(summary.importantInforms, normalizeUserInformItem)
  };
};
export const readInform = (id: string) =>
  GET({ url: `/proApi/support/user/inform/read`, params: { id } });

export const getSystemMsgModalData = () =>
  GET<SystemMsgModalValueType>({ url: `/proApi/support/user/inform/getSystemMsgModal` });
