import { GET, POST } from '@/web/common/api/request';
import { assertResponseObject, normalizeArrayResponse } from '@/web/common/api/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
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
export const getUserModelCatalog = async ({
  version,
  outLinkAuthData,
  orderBy,
  includeSourceMember
}: GetModelCatalogQuery = {}): Promise<GetModelCatalogResponse> => {
  const response = assertResponseObject(
    await GET<GetModelCatalogResponse>({
      url: coreModelPath + '/catalog',
      params: {
        version,
        orderBy,
        includeSourceMember,
        outLinkAuthData: outLinkAuthData ? JSON.stringify(outLinkAuthData) : undefined
      },
      config: { deduplicate: true }
    }),
    'user model catalog'
  );
  if (response.data === undefined) return response;
  const data = assertResponseObject(response.data, 'user model catalog data');
  return {
    ...response,
    data: {
      ...data,
      models: normalizeArrayResponse(data.models, (model) => ({
        ...model,
        ...(model.sourceMember !== undefined
          ? { sourceMember: normalizeSourceMember(model.sourceMember, 'model sourceMember') }
          : {})
      }))
    }
  };
};

/** 批量详情接口；选择器调用时只提交当前一个模型 ID。 */
export const getUserModelSummaries = (body: GetModelSummariesBody) =>
  POST<GetModelSummariesResponse>({ url: '/core/ai/model/summary', data: body });
