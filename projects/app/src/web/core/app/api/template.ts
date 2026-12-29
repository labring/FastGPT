import { GET } from '@/web/common/api/request';
import { normalizeListResponse } from '@/web/common/api/readBoundary';
import { normalizeAppTemplateItem } from '@/web/core/app/readBoundary';
import type { AppTemplateSchemaType } from '@fastgpt/global/core/app/type';
import type {
  GetAppTemplateDetailQueryType,
  GetAppTemplateDetailResponseType,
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
