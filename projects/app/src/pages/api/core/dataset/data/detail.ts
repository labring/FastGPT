import { NextAPI } from '@/service/middleware/entry';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { authDatasetData } from '@fastgpt/service/support/permission/dataset/auth';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  GetDatasetDataDetailQuerySchema,
  GetDatasetDataDetailResponseSchema,
  type GetDatasetDataDetailResponse
} from '@fastgpt/global/openapi/core/dataset/data/api';
import {
  getCollectionPageBoundaries,
  resolveDataPageRange
} from '@fastgpt/service/core/dataset/pageRange';

async function handler(req: ApiRequestProps): Promise<GetDatasetDataDetailResponse> {
  const { id: dataId } = parseApiInput({ req, querySchema: GetDatasetDataDetailQuerySchema }).query;

  const { datasetData, collection } = await authDatasetData({
    req,
    authToken: true,
    authApiKey: true,
    dataId,
    per: ReadPermissionVal
  });

  // 原始文件页码；系统页码与用户 metadata 分开保存。
  const pageBoundaries = getCollectionPageBoundaries(collection?.systemPageInfo);
  const range = resolveDataPageRange({
    systemPageRange: datasetData.systemPageRange,
    pageBoundaries
  });

  return GetDatasetDataDetailResponseSchema.parse({
    ...datasetData,
    pageStart: range?.pageStart ?? null,
    pageEnd: range?.pageEnd ?? null
  });
}

export default NextAPI(handler);
