import { GET } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import { normalizeAppTemplateItem } from '@/web/core/app/readBoundary';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import type { AppTemplateSchemaType } from '@fastgpt/global/core/app/type';
import { defaultTemplateTypes } from '@fastgpt/web/core/workflow/constants';
import type {
  GetAppTemplateDetailQueryType,
  GetAppTemplateDetailResponseType,
  GetTemplateTypesResponseType,
  ListAppTemplateQueryType,
  ListAppTemplateResponseType
} from '@fastgpt/global/openapi/core/app/template/api';

export const getTemplateMarketItemList = async (
  data: ListAppTemplateQueryType
): Promise<ListAppTemplateResponseType> =>
  normalizeListResponse(
    await GET<ListAppTemplateResponseType>({ url: `/core/app/template/list`, params: data }),
    normalizeAppTemplateItem
  );

export const getTemplateMarketItemDetail = async (
  templateId: GetAppTemplateDetailQueryType['templateId']
): Promise<AppTemplateSchemaType> => {
  const template = await GET<GetAppTemplateDetailResponseType>({
    url: `/core/app/template/detail?templateId=${templateId}`
  });
  if (!template) {
    throw new Error(`Template not found: ${templateId}`);
  }

  return normalizeAppTemplateItem(template);
};

export const getTemplateTagList = () => {
  return useSystemStore.getState()?.feConfigs?.isPlus
    ? GET<GetTemplateTypesResponseType>({ url: '/proApi/core/app/template/getTemplateTypes' })
    : Promise.resolve(defaultTemplateTypes);
};
