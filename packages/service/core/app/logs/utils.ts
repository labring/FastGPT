import type {
  ChatAppLogExportFilter,
  ChatAppLogFilter
} from '@fastgpt/dal/db/repos/chat/repo.type';
import type {
  AppLogsListItemType,
  AppChatLogSearchType,
  getAppChatLogsBody,
  AppChatLogsSearchCursor
} from '@fastgpt/global/openapi/core/app/log/api';
import { parseCursor } from '../../../common/api/pagination';

/** 列表和流式导出共用筛选条件；DB 无关结构化筛选由仓储负责构造具体索引查询。 */
export const buildAppChatLogFilter = ({
  appId,
  dateStart,
  dateEnd,
  sources,
  tmbIds,
  outLinkUids,
  chatSearch,
  searchType,
  feedbackType,
  unreadOnly,
  errorFilter
}: Omit<getAppChatLogsBody, 'pageNum' | 'pageSize'> & {
  appId: string;
  searchType?: AppChatLogSearchType;
}): ChatAppLogExportFilter => {
  const normalizedChatSearch =
    chatSearch && (searchType === 'chatId' || chatSearch.trim()) ? chatSearch : undefined;

  return {
    appId,
    dateStart: new Date(dateStart),
    dateEnd: new Date(dateEnd),
    ...(sources !== undefined ? { sources } : {}),
    ...(tmbIds !== undefined ? { tmbIds } : {}),
    ...(outLinkUids !== undefined ? { outLinkUids } : {}),
    ...(normalizedChatSearch !== undefined
      ? {
          chatSearch: normalizedChatSearch,
          ...(searchType !== undefined ? { searchType } : {})
        }
      : {}),
    ...(feedbackType !== undefined ? { feedbackType } : {}),
    ...(unreadOnly !== undefined ? { unreadOnly } : {}),
    ...(errorFilter !== undefined ? { errorFilter } : {})
  };
};

/**
 * 在原有日志筛选条件上追加游标边界。
 * 使用 updateTime 与 _id 联合排序，同一更新时间内也能稳定向后翻页。
 */
export const buildAppChatLogSearchFilter = ({
  where,
  cursor
}: {
  where: ChatAppLogFilter;
  cursor?: AppChatLogsSearchCursor;
}): ChatAppLogFilter => {
  if (!cursor) return where;

  const { updateTime, id } = parseCursor(cursor);

  return {
    ...where,
    cursor: {
      timestamp: updateTime.getTime(),
      id
    }
  };
};

/** 用当前页最后一条已返回记录生成下一页游标，不能取预读的第 51 条。 */
export const getAppChatLogNextCursor = ({
  list,
  hasMore
}: {
  list: Pick<AppLogsListItemType, '_id' | 'updateTime'>[];
  hasMore: boolean;
}) => {
  const lastItem = list.at(-1);
  return hasMore && lastItem
    ? {
        timestamp: new Date(lastItem.updateTime).getTime(),
        id: lastItem._id
      }
    : undefined;
};
