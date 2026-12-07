import type { GetAppsBodyType, GetAppsResponseType } from '@fastgpt/global/openapi/admin/app/api';
import { POST } from '@/web/admin/common/request';

export const getApps = (data: GetAppsBodyType) =>
  POST<GetAppsResponseType>({ url: '/proApi/admin/app/getApps', data, config: { maxQuantity: 1 } });
