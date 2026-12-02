import { GET, isAdminProUnavailableFallback } from '@/web/admin/common/request';
import type { ConfigStoreType } from '@/pageComponents/admin/config/type';

export const getInitFormData = async (): Promise<ConfigStoreType | undefined> => {
  const res = await GET<ConfigStoreType>({ url: '/proApi/admin/system/getConfig' });
  return isAdminProUnavailableFallback(res) ? undefined : res;
};
