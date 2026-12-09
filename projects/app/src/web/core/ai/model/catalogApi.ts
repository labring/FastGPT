import { GET, POST } from '@/web/common/api/request';
import type {
  GetModelCatalogQuery,
  GetModelCatalogResponse,
  GetSystemModelsResponse
} from '@fastgpt/global/openapi/core/ai/model/api';
import type {
  GetModelSummariesBody,
  GetModelSummariesResponse
} from '@fastgpt/global/openapi/core/ai/model/summary';

const coreModelPath = '/core/ai/model';

export const getPublicModelList = () =>
  GET<GetSystemModelsResponse>({
    url: coreModelPath + '/list',
    config: { deduplicate: true }
  }).then((res) => res.models);
export const getPublicModelCatalog = () =>
  GET<GetSystemModelsResponse>({ url: coreModelPath + '/list', config: { deduplicate: true } });
export const getUserModelCatalog = ({
  version,
  outLinkAuthData,
  orderBy,
  includeSourceMember
}: GetModelCatalogQuery = {}) =>
  GET<GetModelCatalogResponse>({
    url: coreModelPath + '/catalog',
    params: {
      version,
      orderBy,
      includeSourceMember,
      outLinkAuthData: outLinkAuthData ? JSON.stringify(outLinkAuthData) : undefined
    },
    config: { deduplicate: true }
  });

/** 批量详情接口；选择器调用时只提交当前一个模型 ID。 */
export const getUserModelSummaries = (body: GetModelSummariesBody) =>
  POST<GetModelSummariesResponse>({ url: '/core/ai/model/summary', data: body });
