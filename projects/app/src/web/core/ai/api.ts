import { GET, POST } from '@/web/common/api/request';
import type { CreateQuestionGuideV2BodyType } from '@fastgpt/global/openapi/core/ai/agent/api';
import type { LLMRequestRecordSchemaType } from '@fastgpt/global/openapi/core/ai/api';

export const postQuestionGuide = (
  data: CreateQuestionGuideV2BodyType,
  cancelToken: AbortController
) =>
  POST<string[]>({ url: '/core/ai/agent/v2/createQuestionGuide', data, config: { cancelToken } });

export const getLLMRequestRecordAPI = (requestId: string) =>
  GET<LLMRequestRecordSchemaType>({ url: `/core/ai/record/getRecord?requestId=${requestId}` });
