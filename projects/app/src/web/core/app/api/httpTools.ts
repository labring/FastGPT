import { POST, PUT } from '@/web/common/api/request';
import type {
  CreateHttpToolsBodyType,
  GetApiSchemaByUrlBodyType,
  GetApiSchemaByUrlResponseType,
  RunHttpToolBodyType,
  RunHttpToolResponseType,
  UpdateHttpToolsBodyType,
  UpdateHttpToolsResponseType
} from '@fastgpt/global/openapi/core/app/httpTools/api';
import type { CreateAppResponseType } from '@fastgpt/global/openapi/core/app/common/api';

/* ============ http tools ============== */
export const getApiSchemaByUrl = (
  url: GetApiSchemaByUrlBodyType['url'],
  cancelToken?: AbortController
) =>
  POST<GetApiSchemaByUrlResponseType>({
    url: '/core/app/httpTools/getApiSchemaByUrl',
    data: { url },
    config: {
      timeout: 30000,
      cancelToken
    }
  });

export const postCreateHttpTools = (data: CreateHttpToolsBodyType) =>
  POST<CreateAppResponseType>({ url: '/core/app/httpTools/create', data });

export const putUpdateHttpTool = (data: UpdateHttpToolsBodyType) =>
  PUT<UpdateHttpToolsResponseType>({ url: '/core/app/httpTools/update', data });

export const postRunHTTPTool = (data: RunHttpToolBodyType) =>
  POST<RunHttpToolResponseType>({
    url: '/core/app/httpTools/runTool',
    data,
    config: {
      timeout: 600000
    }
  });
