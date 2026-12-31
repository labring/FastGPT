import { getApiDatasetRequest } from '@fastgpt/service/core/dataset/apiDataset';
import { runApiDatasetHttpRequest } from '@fastgpt/service/core/dataset/apiDataset/httpError';
import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { authCert } from '@fastgpt/service/support/permission/auth/common';
import {
  GetApiDatasetCatalogBodySchema,
  GetApiDatasetCatalogResponseSchema,
  type GetApiDatasetCatalogBody,
  type GetApiDatasetCatalogResponse
} from '@fastgpt/global/openapi/core/dataset/apiDataset/api';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';

async function handler(
  req: ApiRequestProps<GetApiDatasetCatalogBody>
): Promise<GetApiDatasetCatalogResponse> {
  const { body } = parseApiInput({ req, bodySchema: GetApiDatasetCatalogBodySchema });
  const { parentId, searchKey = '', apiDatasetServer } = body;

  await authCert({ req, authToken: true });

  // Remove basePath from apiDatasetServer（顶层的开关字段是布尔值，只有 provider 子对象才带 basePath）
  if (apiDatasetServer) {
    Object.values(apiDatasetServer).forEach((server) => {
      if (server && typeof server === 'object' && 'basePath' in server && server.basePath) {
        delete server.basePath;
      }
    });
  }

  const data = await runApiDatasetHttpRequest(async () =>
    (await getApiDatasetRequest(apiDatasetServer)).listFiles({ parentId, searchKey })
  );

  const folders = data?.filter((item) => item.hasChild === true) ?? [];

  return GetApiDatasetCatalogResponseSchema.parse(folders);
}

export default NextAPI(handler);
