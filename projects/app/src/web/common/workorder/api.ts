import { GET } from '@/web/common/api/request';
export const getWorkorderURL = () =>
  GET<{
    redirectUrl: string;
  }>({ url: '/proApi/common/workorder/create' });
