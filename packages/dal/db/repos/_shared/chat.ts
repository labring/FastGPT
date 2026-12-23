import type { ChatAppLogExportFilter, ChatAppLogFilter, ChatAppLogSort } from '../chat/repo.type';

/**
 * 校验 `listAppLogsPage` 游标续页必须显式声明 `{ updateTime: -1, _id: -1 }`，
 * 禁止省略 `updateTime` 或 `_id`、或更改排序方向，避免双引擎同毫秒平局顺序漂移。
 */
export const assertChatAppLogCursorSort = (
  filter: ChatAppLogFilter,
  sort: ChatAppLogSort | undefined
): void => {
  if (filter.cursor !== undefined && (sort?.updateTime !== -1 || sort?._id !== -1)) {
    throw new RangeError(
      'ChatRepository.listAppLogsPage with filter.cursor requires sort { updateTime: -1, _id: -1 }'
    );
  }
};

/** 校验 `openAppLogExportStream` 运行期未透传不支持的 `filter.cursor`。 */
export const assertChatAppLogExportFilterWithoutCursor = (filter: ChatAppLogExportFilter): void => {
  const rawFilter: ChatAppLogFilter = filter;
  if (rawFilter.cursor !== undefined) {
    throw new RangeError('ChatRepository.openAppLogExportStream does not support filter.cursor');
  }
};
