import { GET, POST } from '@/web/common/api/request';
import { assertResponseObject, normalizeArrayResponse } from '@/web/common/api/readBoundary';
import { normalizeSourceMember } from '@/web/support/user/team/readBoundary';
import {
  ModelScopeReadSchema,
  ModelTypeOptionalReadSchema
} from '@fastgpt/global/core/ai/model/schema';
import { AutoRerankStatusReadSchema } from '@fastgpt/global/core/dataset/search/utils';
import type {
  GetModelCatalogQuery,
  GetModelCatalogResponse,
  GetSystemModelsResponse
} from '@fastgpt/global/openapi/core/ai/model/api';
import type {
  GetModelSummariesBody,
  GetModelSummariesResponse,
  ModelSummary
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
  const { autoRerankStatus, ...restData } = data;
  const normalizedAutoRerankStatus = AutoRerankStatusReadSchema.parse(autoRerankStatus);
  return {
    ...response,
    data: {
      ...restData,
      ...(normalizedAutoRerankStatus !== undefined
        ? { autoRerankStatus: normalizedAutoRerankStatus }
        : {}),
      models: normalizeArrayResponse(data.models, (model) => {
        const validModel = assertResponseObject(model, 'user model catalog item');
        return {
          ...validModel,
          scope: ModelScopeReadSchema.parse(validModel.scope),
          ...(validModel.sourceMember !== undefined
            ? {
                sourceMember: normalizeSourceMember(validModel.sourceMember, 'model sourceMember')
              }
            : {})
        };
      })
    }
  };
};

const normalizeModelSummary = (item: ModelSummary): ModelSummary => {
  const validItem = assertResponseObject(item, 'model summary item');
  if (validItem.status === 'deleted') return validItem;
  return {
    ...validItem,
    ...(validItem.type !== undefined
      ? { type: ModelTypeOptionalReadSchema.parse(validItem.type) }
      : {})
  };
};

/** 批量详情接口；选择器调用时只提交当前一个模型 ID。 */
export const getUserModelSummaries = async (
  body: GetModelSummariesBody
): Promise<GetModelSummariesResponse> => {
  const response = assertResponseObject(
    await POST<GetModelSummariesResponse>({ url: '/core/ai/model/summary', data: body }),
    'user model summaries'
  );
  return {
    ...response,
    models: normalizeArrayResponse(response.models, normalizeModelSummary)
  };
};
