import { GET } from '@/web/common/api/request';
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

export const getTemplateMarketItemList = (data: ListAppTemplateQueryType) =>
  GET<ListAppTemplateResponseType>({ url: `/core/app/template/list`, params: data });

export const getTemplateMarketItemDetail = (
  templateId: GetAppTemplateDetailQueryType['templateId']
) =>
  GET<GetAppTemplateDetailResponseType>({
    url: `/core/app/template/detail?templateId=${templateId}`
  }).then((template): AppTemplateSchemaType => {
    if (!template) {
      throw new Error(`Template not found: ${templateId}`);
    }

    return template;
  });

export const getTemplateTagList = () => {
  return useSystemStore.getState()?.feConfigs?.isPlus
    ? GET<GetTemplateTypesResponseType>({ url: '/proApi/core/app/template/getTemplateTypes' })
    : Promise.resolve(defaultTemplateTypes);
};
