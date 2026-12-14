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
  getDataPageLines,
  resolvePageRange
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

  // IPD 1154869：原始文件页码（无边界 / 老数据均为 null）
  // 与 list 保持一致：只用 collection.metadata 的边界判定，不再按文件名扩展名门控
  const pageBoundaries = getCollectionPageBoundaries(collection?.metadata);
  const range = pageBoundaries
    ? resolvePageRange({ pageBoundaries, ...getDataPageLines(datasetData.metadata) })
    : null;

  return GetDatasetDataDetailResponseSchema.parse({
    ...datasetData,
    pageStart: range?.pageStart ?? null,
    pageEnd: range?.pageEnd ?? null
  });
}

export default NextAPI(handler);
