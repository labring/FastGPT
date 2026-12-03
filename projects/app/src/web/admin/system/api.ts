import { GET } from '@/web/admin/common/request';
import type { ConfigStoreType } from '@/pageComponents/admin/config/type';

export const getInitFormData = () =>
  GET<ConfigStoreType>({ url: '/proApi/admin/system/getConfig' });
