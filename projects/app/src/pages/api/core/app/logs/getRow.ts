import { NextAPI } from '@/service/middleware/entry';
import type { ApiRequestProps } from '@fastgpt/next/type';
import {
  GetAppChatLogRowBodySchema,
  GetAppChatLogRowResponseSchema,
  type GetAppChatLogRowResponse
} from '@fastgpt/global/openapi/core/app/log/api';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { getAppChatLogList } from '@fastgpt/service/core/app/logs/service';
import { extendChatPublishSources } from '@fastgpt/service/core/chat/publishSource/service';
import { formatAppChatLogList, getAuthenticatedAppChatLogFilter } from '@/service/core/app/logs';

/** 反馈写入后按当前筛选回读一条日志。 */
async function handler(req: ApiRequestProps): Promise<GetAppChatLogRowResponse> {
  const { body } = parseApiInput({ req, bodySchema: GetAppChatLogRowBodySchema });
  const { teamId, appId, empty, where } = await getAuthenticatedAppChatLogFilter({ req, body });
  if (empty) return GetAppChatLogRowResponseSchema.parse(null);

  const list = await getAppChatLogList({
    appId,
    filter: where,
    sort: {},
    skip: 0,
    limit: 1,
    logId: body.logId,
    extendPublishSources: (list) => extendChatPublishSources({ list, teamId, appId })
  });
  const [row] = await formatAppChatLogList({ list, teamId, locale: getLocale(req) });
  return GetAppChatLogRowResponseSchema.parse(row ?? null);
}

export default NextAPI(handler);
