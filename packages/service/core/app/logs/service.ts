import { findAppChatLogPage } from './entity';
import type { AppLogsListItemType } from '@fastgpt/global/openapi/core/app/log/api';

/**
 * 查询日志分页行，并允许上层注入跨域来源扩展。
 * 日志域不直接依赖其他 service，保持实体访问与业务编排分层。
 */
export const getAppChatLogList = async ({
  extendPublishSources,
  ...page
}: Parameters<typeof findAppChatLogPage>[0] & {
  extendPublishSources: (list: AppLogsListItemType[]) => Promise<AppLogsListItemType[]>;
}) => {
  const list = await findAppChatLogPage(page);
  return extendPublishSources(list);
};
