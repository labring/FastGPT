import { POST } from '@/web/admin/common/request';
import type { GetDatasetsBodyType } from '@fastgpt/global/openapi/admin/dataset/api';
import type { PaginationResponse } from '@fastgpt/global/openapi/api';

/** 知识库列表返回（原 pro/admin 的 GetDatasetsResponseData 内联） */
export type AdminDatasetListItemType = {
  id: string;
  teamId: string;
  name: string;
  intro: string;
  username: string;
  totalDatas: number;
  totalVectors: number;
};

export const getDatasets = (data: GetDatasetsBodyType) =>
  POST<PaginationResponse<AdminDatasetListItemType>>({
    url: '/proApi/admin/dataset/getDatasets',
    data,
    config: {
      maxQuantity: 1
    }
  });
