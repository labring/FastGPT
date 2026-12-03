import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { extractBearerToken, InvokeProcessor } from '@fastgpt/service/support/invoke/invoke';
import {
  DatasetSearchResultSchema,
  type DatasetSearchResult
} from '@fastgpt/global/core/dataset/search/type';
import { InvokeDatasetSearchBodySchema } from '@fastgpt/global/openapi/plugin/invoke';
import { searchDatasetForInvoke } from '@/service/core/dataset/invokeSearch';

const extractLang = (acceptLanguage?: string | string[]): string | undefined => {
  const rawHeader = Array.isArray(acceptLanguage) ? acceptLanguage[0] : acceptLanguage;
  const primary = rawHeader?.split(',')[0]?.trim();
  return primary !== undefined && primary.length > 0 ? primary : undefined;
};

export async function handler(
  req: ApiRequestProps,
  _res: ApiResponseType<DatasetSearchResult>
): Promise<DatasetSearchResult> {
  const token = extractBearerToken(req.headers.authorization);
  const processor = InvokeProcessor.getInstanceFromToken(token);
  const session = processor.getDatasetReadSession();

  const { body } = parseApiInput({
    req,
    bodySchema: InvokeDatasetSearchBodySchema
  });

  const lang = extractLang(req.headers['accept-language']);
  const result = await searchDatasetForInvoke({
    params: {
      ...body,
      query: {
        text: body.query.text,
        imageKeys: []
      }
    },
    session,
    resolveToolName: () => processor.resolveToolName({ lang })
  });

  return DatasetSearchResultSchema.parse(result);
}

export default NextAPI(handler);
