import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { NextAPI } from '@/service/middleware/entry';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { InvokeProcessor } from '@fastgpt/service/support/invoke/invoke';
import {
  InvokeDatasetSearchBodySchema,
  InvokeDatasetSearchResponseSchema,
  type InvokeDatasetSearchResponseType
} from '@fastgpt/global/openapi/plugin/invoke';
import { searchDatasetForInvoke } from '@/service/core/dataset/invokeSearch';

const extractBearerToken = (authorization?: string | string[]): string => {
  const rawHeader = Array.isArray(authorization) ? authorization[0] : authorization;
  if (!rawHeader) return '';
  const match = rawHeader.trim().match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? '';
};

const extractLang = (acceptLanguage?: string | string[]): string | undefined => {
  const rawHeader = Array.isArray(acceptLanguage) ? acceptLanguage[0] : acceptLanguage;
  const primary = rawHeader?.split(',')[0]?.trim();
  return primary || undefined;
};

export async function handler(
  req: ApiRequestProps,
  _res: ApiResponseType<InvokeDatasetSearchResponseType>
): Promise<InvokeDatasetSearchResponseType> {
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

  return InvokeDatasetSearchResponseSchema.parse(result);
}

export default NextAPI(handler);
