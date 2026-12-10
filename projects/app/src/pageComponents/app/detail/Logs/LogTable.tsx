import { formatToISOWithTimezone } from '@fastgpt/global/common/string/time';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import {
  getChatPublishSourceName,
  getChatPublishSourceType
} from '@fastgpt/global/common/chat/publishSource';
import {
  formatAppLogRegion,
  getLogIdentity,
  normalizeAppLogKeys,
  type AppLogIpDisplayType
} from '@fastgpt/global/core/app/logs/utils';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import {
  Box,
  Button,
  Flex,
  HStack,
  Table,
  Tbody,
  Td,
  Th,
  Thead,
  Tr,
  Checkbox
} from '@chakra-ui/react';
import { ChatSourceMap, type ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import DateRangePicker from '@fastgpt/web/components/common/DateRangePicker';
import {
  FilterInput,
  MultiSelectFilter,
  createMultiSelectFilter,
  toMultiSelectFilterQuery,
  useCommonFilterLabels
} from '@fastgpt/web/components/common/TagFilter';
import SingleSelectFilter from '@fastgpt/web/components/common/TagFilter/SingleSelectFilter';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useDebounce, useEventListener, useLatest, useLocalStorageState } from 'ahooks';
import { getLogKeys, searchAppChatLogs } from '@/web/core/app/api/log';
import type { AppLogKeysType } from '@fastgpt/global/core/app/logs/type';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import {
  AppLogKeysEnum,
  AppLogKeysEnumMap,
  DefaultAppLogKeys
} from '@fastgpt/global/core/app/logs/constants';
import { isEqual } from 'lodash-es';
import SyncLogKeysPopover from './SyncLogKeysPopover';
import LogKeysConfigPopover from './LogKeysConfigPopover';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';
import { downloadFetch } from '@/web/common/system/utils';
import { useStaticVirtualList } from '@fastgpt/web/hooks/useVirtualList';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import type {
  AppChatLogsSearchCursor,
  AppLogsListItemType,
  SearchAppChatLogsBody,
  AppChatLogSearchType
} from '@fastgpt/global/openapi/core/app/log/api';
import dayjs from 'dayjs';
import UserBox from '@fastgpt/web/components/common/UserBox';
import MyIcon from '@fastgpt/web/components/common/Icon';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import dynamic from 'next/dynamic';
import type { HeaderControlProps } from './LogChart';
import FeedbackTypeFilter from './FeedbackTypeFilter';
import UserIpTypeFilter from './UserIpTypeFilter';
import ErrorCountFilter from './ErrorCountFilter';
import UserFilter, { parseUserKey } from './UserFilter';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useContextSelector } from 'use-context-selector';
import { AppContext } from '../context';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import { batchDeleteChatHistories } from '@/web/core/chat/history/api';
import { useTableMultipleSelect } from '@fastgpt/web/hooks/useTableMultipleSelect';
import MyIconButton from '@fastgpt/web/components/common/Icon/button';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import MyLoading from '@fastgpt/web/components/common/MyLoading';
import { getFeedbackRecordIds } from '@/web/core/chat/feedback/api';
import type { LogFeedbackActions } from '@/components/core/chat/ChatContainer/context/chatFeedbackContext';
import type { ChatFeedbackPatch } from '@/components/core/chat/ChatContainer/ChatBox/type';

const DetailLogsModal = dynamic(() => import('./DetailLogsModal'));
const logRowHeight = 57;

/** 隔离输入态，避免每次键入都重渲染日志表格。 */
const LogSearchInput = React.memo(
  ({
    onSearch,
    searchType,
    setSearchType
  }: {
    onSearch: (value: string) => void;
    searchType: AppChatLogSearchType;
    setSearchType: (value: AppChatLogSearchType) => void;
  }) => {
    const { t } = useSafeTranslation();
    const [value, setValue] = useState('');
    const debouncedValue = useDebounce(value, { wait: 400 });

    React.useEffect(() => {
      onSearch(searchType === 'chatId' ? debouncedValue : debouncedValue.trim());
    }, [debouncedValue, onSearch, searchType]);

    return (
      <Flex
        flex={'0 1 340px'}
        minW={0}
        sx={{
          '&:hover:not(:focus-within) > div > button:not([aria-expanded="true"]), &:hover:not(:focus-within) > div + div':
            {
              borderColor: 'primary.300'
            },
          '& > div > button:hover:not([aria-expanded="true"])': { boxShadow: 'none' }
        }}
      >
        <Box flexShrink={0} sx={{ '& > button': { borderRightRadius: 0 } }}>
          <SingleSelectFilter
            title={null}
            value={searchType}
            onChange={setSearchType}
            options={[
              { value: 'title', label: t('app:logs_title') },
              { value: 'chatId', label: t('app:logs_keys_sessionId') }
            ]}
          />
        </Box>
        <FilterInput
          flex={1}
          minW={0}
          ml={'-1px'}
          borderLeftRadius={0}
          placeholder={
            searchType === 'chatId'
              ? t('app:logs_search_chat_id_placeholder')
              : t('app:logs_search_title_placeholder')
          }
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </Flex>
    );
  }
);
LogSearchInput.displayName = 'LogSearchInput';

type LogTableProps = HeaderControlProps;
type LogRow = AppLogsListItemType & { hidden?: boolean };
type LogRowPatch = Partial<Pick<LogRow, 'hidden' | 'markCount' | 'customFeedbacksCount'>>;
type LogFeedback = {
  key: symbol;
  counts: Pick<LogRow, 'markCount' | 'customFeedbacksCount'>;
  /** 按消息锁定写入，只有恢复为未读的请求需要被查询等待。 */
  pending: Map<string, Promise<unknown> | undefined>;
  unreadRevision?: symbol;
};

const getPendingUnreadRestorations = ({ pending }: LogFeedback) =>
  [...pending.values()].filter((response) => response !== undefined);

const mergeLogRows = (rows: LogRow[], changes: ReadonlyMap<string, LogRowPatch | null>) =>
  rows.flatMap((row) => {
    const change = changes.get(row.chatId);
    if (change === null) return [];
    return [change ? { ...row, ...change } : row];
  });

const LogTable = ({
  appId,
  sourceFilter,
  setSourceFilter,
  dateRange,
  setDateRange,
  showSourceSelector = true,
  px = [4, 8]
}: LogTableProps) => {
  const { t } = useSafeTranslation();
  const labels = useCommonFilterLabels();
  const { feConfigs } = useSystemStore();

  const [detailLogData, setDetailLogData] = useState<{
    chatId: string;
    feedbackUserName?: string;
    feedbackKey: symbol;
    changes: ReadonlyMap<string, ChatFeedbackPatch>;
    pendingIds: string[];
  }>();
  const appName = useContextSelector(AppContext, (v) => v.appDetail.name);
  const [unreadOnly, setUnreadOnly] = useState<boolean>(false);
  const [userIpType, setUserIpType] = useState<AppLogIpDisplayType>('all');
  const [feedbackType, setFeedbackType] = useState<'all' | 'has_feedback' | 'good' | 'bad'>('all');
  const [errorFilter, setErrorFilter] = useState<'all' | 'has_error'>('all');

  const sourceOptions = useMemo(
    () =>
      Object.entries(ChatSourceMap).map(([key, value]) => ({
        label: t(value.name),
        value: key as ChatSourceEnum
      })),
    [t]
  );

  // user filter
  const [userFilter, setUserFilter] = useState(createMultiSelectFilter());

  // chat
  const [searchQuery, setSearchQuery] = useState('');
  const [storedSearchType, setSearchType] = useLocalStorageState<AppChatLogSearchType>(
    `app_log_search_type_${appId}`,
    { defaultValue: 'title' }
  );
  const searchType: AppChatLogSearchType = storedSearchType === 'chatId' ? 'chatId' : 'title';
  const [searchResult, setSearchResult] = useState<{
    list: LogRow[];
    nextCursor?: AppChatLogsSearchCursor;
    loading: boolean;
    error: boolean;
  }>({ list: [], loading: false, error: false });
  const searchNextCursorRef = useRef<AppChatLogsSearchCursor>();
  const pendingSearch = useRef<{
    appId: string;
    controller: AbortController;
    rowChanges: Map<string, LogRowPatch | null>;
  }>();
  const feedbackByChat = useMemoEnhance(() => new Map<string, LogFeedback>(), [appId]);
  const latestFeedbackByChat = useLatest(feedbackByChat);
  React.useEffect(() => () => feedbackByChat.clear(), [feedbackByChat]);

  // log keys
  const [storedLogKeys, setLogKeys] = useLocalStorageState<AppLogKeysType[]>(
    `app_log_keys_${appId}`
  );
  const logKeys = useMemo(() => normalizeAppLogKeys(storedLogKeys), [storedLogKeys]);
  const { runAsync: fetchLogKeys, data: teamLogKeys } = useRequest(
    async () => {
      return getLogKeys({ appId });
    },
    {
      manual: false,
      refreshDeps: [appId],
      onSuccess: (res) => {
        if (storedLogKeys?.length) return;
        if (res.logKeys.length > 0) {
          setLogKeys(normalizeAppLogKeys(res.logKeys));
        } else if (res.logKeys.length === 0) {
          setLogKeys(DefaultAppLogKeys);
        }
      }
    }
  );
  const showSyncPopover = useMemo(() => {
    const teamLogKeysList = normalizeAppLogKeys(teamLogKeys?.logKeys).filter((item) => item.enable);
    const personalLogKeysList = logKeys.filter((item) => item.enable);
    return !isEqual(teamLogKeysList, personalLogKeysList);
  }, [teamLogKeys, logKeys]);

  const { tmbIds, outLinkUids } = useMemo(() => {
    if (userFilter.mode !== 'selected') {
      return { tmbIds: undefined, outLinkUids: undefined };
    }
    const selectedUsers = userFilter.values.map(parseUserKey);
    return {
      tmbIds: selectedUsers.filter((u) => u.tmbId && !u.outLinkUid).map((u) => u.tmbId!),
      outLinkUids: selectedUsers.filter((u) => u.outLinkUid).map((u) => u.outLinkUid!)
    };
  }, [userFilter]);

  // 失败提示和 loading 由 PopoverConfirm 统一处理，避免重复 toast。
  const exportLogs = async () => {
    const enabledKeys = logKeys.filter((item) => item.enable).map((item) => item.key);
    const headerTitle = [
      ...enabledKeys.map((k) => t(AppLogKeysEnumMap[k])),
      t('app:logs_keys_chatDetails')
    ].join(',');
    await downloadFetch({
      url: '/api/core/app/logs/exportLogs',
      filename: t('app:export_log_filename', { name: appName }),
      body: {
        appId,
        dateStart: formatToISOWithTimezone(dateRange.from),
        dateEnd: formatToISOWithTimezone(dateRange.to),
        sources: toMultiSelectFilterQuery(sourceFilter),
        tmbIds,
        outLinkUids,
        chatSearch: searchQuery,
        searchType,
        title: headerTitle,
        logKeys: enabledKeys,
        sourcesMap: Object.fromEntries(
          Object.entries(ChatSourceMap).map(([key, config]) => [
            key,
            {
              label: t(config.name)
            }
          ])
        ),
        feedbackType,
        unreadOnly,
        errorFilter: errorFilter === 'all' ? undefined : errorFilter
      }
    });
  };
  const params = useMemoEnhance<SearchAppChatLogsBody & { appId: string }>(
    () => ({
      appId,
      dateStart: dateRange.from!,
      dateEnd: dateRange.to!,
      sources: toMultiSelectFilterQuery(sourceFilter),
      tmbIds,
      outLinkUids,
      chatSearch: searchQuery,
      searchType,
      feedbackType,
      unreadOnly: feedbackType === 'all' ? undefined : unreadOnly,
      errorFilter: errorFilter === 'all' ? undefined : errorFilter
    }),
    [
      appId,
      sourceFilter,
      dateRange.from,
      dateRange.to,
      tmbIds,
      outLinkUids,
      searchQuery,
      searchType,
      feedbackType,
      unreadOnly,
      errorFilter
    ]
  );
  const latestParams = useLatest(params);

  // @types/react 18 的 DOM ref 与 FixedTable 的 RefObject<HTMLDivElement> 签名兼容。
  const virtualContainerRef = useRef<HTMLDivElement>(null!);
  const logs = useMemo(() => searchResult.list.filter((item) => !item.hidden), [searchResult.list]);
  const { virtualDataList, topPlaceholderHeight, bottomPlaceholderHeight } = useStaticVirtualList({
    data: logs,
    itemHeight: logRowHeight,
    overscan: 8,
    containerRef: virtualContainerRef
  });

  /**
   * 加载一页搜索结果。重置请求会取消旧搜索；追加请求保留已有列表。
   * 只接收当前请求的响应，并合入查询期间已确认的写入。
   */
  const loadSearchPage = useCallback(
    async ({ reset = false }: { reset?: boolean } = {}) => {
      if (!reset && (pendingSearch.current || !searchNextCursorRef.current)) return;

      if (reset) {
        pendingSearch.current?.controller.abort();
        searchNextCursorRef.current = undefined;
        if (virtualContainerRef.current) virtualContainerRef.current.scrollTop = 0;
      }

      const controller = new AbortController();
      const request = {
        appId: params.appId,
        controller,
        rowChanges: new Map<string, LogRowPatch | null>()
      };
      pendingSearch.current = request;
      setSearchResult((prev) => ({
        list: reset ? [] : prev.list,
        nextCursor: reset ? undefined : prev.nextCursor,
        loading: true,
        error: false
      }));

      try {
        if (reset && params.unreadOnly) {
          // 新筛选会由服务端决定行是否入选，恢复未读的写入结算后再查询。
          const restores = [...feedbackByChat.values()].flatMap(getPendingUnreadRestorations);
          if (restores.length) await Promise.allSettled(restores);
          if (pendingSearch.current !== request) return;
        }

        const res = await searchAppChatLogs(
          {
            ...params,
            cursor: reset ? undefined : searchNextCursorRef.current
          },
          controller
        );
        if (pendingSearch.current !== request) return;

        const page = mergeLogRows(res.list, request.rowChanges);
        searchNextCursorRef.current = res.nextCursor;
        setSearchResult((prev) => ({
          list: reset ? page : [...prev.list, ...page],
          nextCursor: res.nextCursor,
          loading: false,
          error: false
        }));
      } catch {
        if (pendingSearch.current !== request) return;
        setSearchResult((prev) => ({ ...prev, loading: false, error: true }));
      } finally {
        if (pendingSearch.current === request) pendingSearch.current = undefined;
      }
    },
    [params, feedbackByChat]
  );

  React.useEffect(() => {
    loadSearchPage({ reset: true });
    return () => {
      pendingSearch.current?.controller.abort();
      pendingSearch.current = undefined;
    };
  }, [loadSearchPage]);

  useEventListener(
    'scroll',
    () => {
      const container = virtualContainerRef.current;
      if (
        !container ||
        pendingSearch.current ||
        searchResult.error ||
        !searchNextCursorRef.current
      ) {
        return;
      }
      if (container.scrollTop + container.clientHeight >= container.scrollHeight - 100) {
        loadSearchPage();
      }
    },
    { target: virtualContainerRef, passive: true }
  );

  const {
    selectedItems,
    toggleSelect,
    isSelected,
    getRowSelectionProps,
    FloatingActionBar,
    isSelecteAll,
    selectAllTrigger,
    setSelectedItems
  } = useTableMultipleSelect({
    list: logs,
    getItemId: (item) => item._id
  });
  React.useEffect(() => {
    setSelectedItems([]);
  }, [params, setSelectedItems]);
  const chatIds = useMemoEnhance(() => selectedItems.map((item) => item.chatId), [selectedItems]);
  const { loading, error, nextCursor } = searchResult;
  const openDetail = (row: LogRow) => {
    const counts = { markCount: row.markCount, customFeedbacksCount: row.customFeedbacksCount };
    const feedback = feedbackByChat.get(row.chatId) ?? {
      key: Symbol(),
      counts,
      pending: new Map()
    };
    // 写入在途时，新的搜索结果可能已经包含该次写入。
    if (!feedback.pending.size) feedback.counts = counts;
    feedbackByChat.set(row.chatId, feedback);
    setDetailLogData({
      chatId: row.chatId,
      feedbackUserName: getLogIdentity(row).name,
      feedbackKey: feedback.key,
      changes: new Map(),
      pendingIds: [...feedback.pending.keys()]
    });
  };

  /** 已确认的变更同时合入当前列表和在途分页，旧快照无法回写这些字段。 */
  const applyRowChanges = (changes: ReadonlyMap<string, LogRowPatch | null>) => {
    const request = pendingSearch.current;
    if (request?.appId === appId) {
      for (const [chatId, change] of changes) {
        const previous = request.rowChanges.get(chatId);
        if (previous !== null) {
          request.rowChanges.set(chatId, change === null ? null : { ...previous, ...change });
        }
      }
    }
    setSearchResult((prev) => ({ ...prev, list: mergeLogRows(prev.list, changes) }));
    setSelectedItems((items) =>
      items.filter(({ chatId }) => {
        const change = changes.get(chatId);
        return change !== null && !change?.hidden;
      })
    );
  };

  const isCurrentFeedback = (chatId: string, feedback: LogFeedback) =>
    latestFeedbackByChat.current?.get(chatId) === feedback;

  const { run: updateUnreadRow } = useRequest(async (chatId: string, feedback: LogFeedback) => {
    // 已确认的写入会使此前的未读查询失效，包括当前未开启仅未读时的写入。
    const revision = Symbol();
    feedback.unreadRevision = revision;
    const params = latestParams.current;
    if (!params?.unreadOnly || !params.feedbackType || params.feedbackType === 'all') return;
    const { unreadOnly, feedbackType } = params;

    const { dataIds } = await getFeedbackRecordIds({ appId, chatId, feedbackType, unreadOnly });
    // 恢复请求成功时会产生更新的未读结果；失败时当前结果仍有效。
    const restores = getPendingUnreadRestorations(feedback);
    if (restores.length) await Promise.allSettled(restores);

    const current = latestParams.current;
    if (
      feedback.unreadRevision === revision &&
      isCurrentFeedback(chatId, feedback) &&
      current?.unreadOnly &&
      current.feedbackType === feedbackType
    ) {
      applyRowChanges(new Map([[chatId, { hidden: dataIds.length === 0 }]]));
    }
  });

  /** 同一会话的详情共用写入锁，确认的字段交给当前打开的详情。 */
  const saveDetailFeedback: LogFeedbackActions['save'] = async (
    { dataId, patch, count },
    write
  ) => {
    if (!detailLogData) return;
    const { chatId, feedbackKey } = detailLogData;
    const feedback = latestFeedbackByChat.current?.get(chatId);
    if (feedback?.key !== feedbackKey || feedback.pending.has(dataId)) return;

    const updateDetail = (confirmed?: ChatFeedbackPatch) => {
      const pendingIds = [...feedback.pending.keys()];
      setDetailLogData((current) => {
        if (current?.feedbackKey !== feedbackKey) return current;
        const changes = confirmed
          ? new Map(current.changes).set(dataId, { ...current.changes.get(dataId), ...confirmed })
          : current.changes;
        return { ...current, pendingIds, changes };
      });
    };

    const response = write();
    feedback.pending.set(dataId, patch.isFeedbackRead === false ? response : undefined);
    updateDetail();

    let confirmed: ChatFeedbackPatch | undefined;
    try {
      await response;
      confirmed = patch;
    } finally {
      feedback.pending.delete(dataId);
      if (isCurrentFeedback(chatId, feedback)) updateDetail(confirmed);
    }

    if (!isCurrentFeedback(chatId, feedback)) return;
    if (count) {
      const delta = count === 'markCount' ? 1 : -1;
      const value = Math.max(0, (feedback.counts[count] ?? 0) + delta);
      feedback.counts[count] = value;
      applyRowChanges(new Map([[chatId, { [count]: value }]]));
    }
    if (patch.isFeedbackRead !== undefined) updateUnreadRow(chatId, feedback);
  };

  const { openConfirm: openConfirmDelete, ConfirmModal: ConfirmDeleteModal } = useConfirm({
    type: 'delete'
  });

  const { runAsync: handleDelete } = useRequest(
    async (chatIds: string[]) => {
      await batchDeleteChatHistories({ appId, chatIds });
      if (latestParams.current?.appId !== appId) return;

      chatIds.forEach((chatId) => latestFeedbackByChat.current?.delete(chatId));
      applyRowChanges(new Map(chatIds.map((chatId) => [chatId, null])));
    },
    {
      successToast: t('common:delete_success')
    }
  );

  const HeaderRenderMap = useMemoEnhance(
    () => ({
      [AppLogKeysEnum.PUBLISH_SOURCE_TYPE]: (
        <Th key={AppLogKeysEnum.PUBLISH_SOURCE_TYPE}>{t('app:logs_keys_publish_source_type')}</Th>
      ),
      [AppLogKeysEnum.SOURCE]: <Th key={AppLogKeysEnum.SOURCE}>{t('app:logs_keys_source')}</Th>,
      [AppLogKeysEnum.CREATED_TIME]: (
        <Th key={AppLogKeysEnum.CREATED_TIME}>{t('app:logs_keys_createdTime')}</Th>
      ),
      [AppLogKeysEnum.LAST_CONVERSATION_TIME]: (
        <Th key={AppLogKeysEnum.LAST_CONVERSATION_TIME}>
          {t('app:logs_keys_lastConversationTime')}
        </Th>
      ),
      [AppLogKeysEnum.USER]: <Th key={AppLogKeysEnum.USER}>{t('app:logs_keys_user')}</Th>,
      [AppLogKeysEnum.AUTH_USER]: (
        <Th key={AppLogKeysEnum.AUTH_USER}>{t('app:logs_keys_auth_user')}</Th>
      ),
      [AppLogKeysEnum.REGION]: (
        <Th key={AppLogKeysEnum.REGION}>
          <UserIpTypeFilter
            userIpType={userIpType}
            setUserIpType={setUserIpType}
            menuButtonProps={{
              fontSize: '12.8px',
              fontWeight: 'medium',
              color: 'myGray.600',
              px: 0,
              _hover: {},
              _active: {}
            }}
          />
        </Th>
      ),
      [AppLogKeysEnum.TITLE]: <Th key={AppLogKeysEnum.TITLE}>{t('app:logs_title')}</Th>,
      [AppLogKeysEnum.SESSION_ID]: (
        <Th key={AppLogKeysEnum.SESSION_ID}>{t('app:logs_keys_sessionId')}</Th>
      ),
      [AppLogKeysEnum.MESSAGE_COUNT]: (
        <Th key={AppLogKeysEnum.MESSAGE_COUNT}>{t('app:logs_message_total')}</Th>
      ),
      [AppLogKeysEnum.FEEDBACK]: (
        <Th key={AppLogKeysEnum.FEEDBACK}>
          <FeedbackTypeFilter
            feedbackType={feedbackType}
            setFeedbackType={setFeedbackType}
            unreadOnly={unreadOnly}
            setUnreadOnly={setUnreadOnly}
            placement="right"
            menuButtonProps={{
              fontSize: '12.8px',
              fontWeight: 'medium',
              color: 'myGray.600',
              px: 0,
              _hover: {},
              _active: {}
            }}
          />
        </Th>
      ),
      [AppLogKeysEnum.CUSTOM_FEEDBACK]: (
        <Th key={AppLogKeysEnum.CUSTOM_FEEDBACK}>
          {t('common:core.app.feedback.Custom feedback')}
        </Th>
      ),
      [AppLogKeysEnum.ANNOTATED_COUNT]: (
        <Th key={AppLogKeysEnum.ANNOTATED_COUNT}>
          <Flex gap={1} alignItems={'center'}>
            {t('app:mark_count')}
            <QuestionTip label={t('common:core.chat.Mark Description')} />
          </Flex>
        </Th>
      ),
      [AppLogKeysEnum.RESPONSE_TIME]: (
        <Th key={AppLogKeysEnum.RESPONSE_TIME}>{t('app:logs_response_time')}</Th>
      ),
      [AppLogKeysEnum.ERROR_COUNT]: (
        <Th key={AppLogKeysEnum.ERROR_COUNT}>
          <ErrorCountFilter
            errorFilter={errorFilter}
            setErrorFilter={setErrorFilter}
            placement="right"
            menuButtonProps={{
              fontSize: '12.8px',
              fontWeight: 'medium',
              color: 'myGray.600',
              px: 0,
              _hover: {},
              _active: {}
            }}
          />
        </Th>
      ),
      [AppLogKeysEnum.POINTS]: <Th key={AppLogKeysEnum.POINTS}>{t('app:logs_points')}</Th>,
      [AppLogKeysEnum.VERSION_NAME]: (
        <Th key={AppLogKeysEnum.VERSION_NAME}>{t('app:logs_keys_versionName')}</Th>
      )
    }),
    [t, feedbackType, unreadOnly, userIpType, errorFilter]
  );

  const getCellRenderMap = useCallback(
    (item: AppLogsListItemType) => ({
      [AppLogKeysEnum.PUBLISH_SOURCE_TYPE]: (
        <Td key={AppLogKeysEnum.PUBLISH_SOURCE_TYPE}>
          {item.publishSource?.type && ChatSourceMap[item.publishSource.type]
            ? t(ChatSourceMap[item.publishSource.type].name)
            : '-'}
        </Td>
      ),
      [AppLogKeysEnum.SOURCE]: (
        <Td key={AppLogKeysEnum.SOURCE}>
          <MyTooltip
            label={
              item.publishSource?.id
                ? t('app:logs_publish_source_id', { id: item.publishSource.id })
                : undefined
            }
          >
            <Box as="span">
              {getChatPublishSourceName({
                type: getChatPublishSourceType(item),
                name: item.publishSource?.name,
                sourceName: item.sourceName
              }) ?? '-'}
            </Box>
          </MyTooltip>
        </Td>
      ),
      [AppLogKeysEnum.CREATED_TIME]: (
        <Td key={AppLogKeysEnum.CREATED_TIME}>
          {dayjs(item.createTime).format('YYYY/MM/DD HH:mm')}
        </Td>
      ),
      [AppLogKeysEnum.LAST_CONVERSATION_TIME]: (
        <Td key={AppLogKeysEnum.LAST_CONVERSATION_TIME}>
          {dayjs(item.updateTime).format('YYYY/MM/DD HH:mm')}
        </Td>
      ),
      [AppLogKeysEnum.USER]: (
        <Td key={AppLogKeysEnum.USER}>
          {getLogIdentity(item).member ? (
            <UserBox sourceMember={getLogIdentity(item).member!} />
          ) : (
            getLogIdentity(item).name
          )}
        </Td>
      ),
      [AppLogKeysEnum.AUTH_USER]: (
        <Td key={AppLogKeysEnum.AUTH_USER}>
          {item.authMember ? (
            <UserBox sourceMember={item.authMember} />
          ) : (
            getLogIdentity({ ...item, isAuthorizer: true }).name
          )}
        </Td>
      ),
      [AppLogKeysEnum.REGION]: (
        <Td key={AppLogKeysEnum.REGION}>
          {formatAppLogRegion({
            originIp: item.originIp,
            region: item.region,
            displayType: userIpType
          })}
        </Td>
      ),
      [AppLogKeysEnum.TITLE]: (
        <Td key={AppLogKeysEnum.TITLE} className="textEllipsis" maxW={'250px'}>
          {item.title || '-'}
        </Td>
      ),
      [AppLogKeysEnum.SESSION_ID]: (
        <Td key={AppLogKeysEnum.SESSION_ID} className="textEllipsis" maxW={'200px'}>
          {item.chatId || '-'}
        </Td>
      ),
      [AppLogKeysEnum.MESSAGE_COUNT]: (
        <Td key={AppLogKeysEnum.MESSAGE_COUNT}>{item.messageCount}</Td>
      ),
      [AppLogKeysEnum.FEEDBACK]: (
        <Td key={AppLogKeysEnum.FEEDBACK}>
          <Flex gap={3} px={1}>
            {!!item?.userGoodFeedbackCount && (
              <Flex alignItems={'center'}>
                <MyIcon mr={1} name={'core/chat/feedback/goodLight'} color={'myGray.400'} w={4} />
                {item.userGoodFeedbackCount}
              </Flex>
            )}
            {!!item?.userBadFeedbackCount && (
              <Flex alignItems={'center'}>
                <MyIcon mr={1} name={'core/chat/feedback/badLight'} color={'myGray.400'} w={4} />
                {item.userBadFeedbackCount}
              </Flex>
            )}
            {!item?.userGoodFeedbackCount && !item?.userBadFeedbackCount && <>-</>}
          </Flex>
        </Td>
      ),
      [AppLogKeysEnum.CUSTOM_FEEDBACK]: (
        <Td key={AppLogKeysEnum.CUSTOM_FEEDBACK}>{item.customFeedbacksCount || '-'}</Td>
      ),
      [AppLogKeysEnum.ANNOTATED_COUNT]: (
        <Td key={AppLogKeysEnum.ANNOTATED_COUNT}>{item.markCount}</Td>
      ),
      [AppLogKeysEnum.RESPONSE_TIME]: (
        <Td key={AppLogKeysEnum.RESPONSE_TIME}>
          {item.averageResponseTime ? `${item.averageResponseTime.toFixed(2)}s` : '-'}
        </Td>
      ),
      [AppLogKeysEnum.ERROR_COUNT]: (
        <Td key={AppLogKeysEnum.ERROR_COUNT}>{item.errorCount || '-'}</Td>
      ),
      [AppLogKeysEnum.POINTS]: (
        <Td key={AppLogKeysEnum.POINTS}>
          {item.totalPoints ? `${item.totalPoints.toFixed(2)}` : '-'}
        </Td>
      ),
      [AppLogKeysEnum.VERSION_NAME]: (
        <Td key={AppLogKeysEnum.VERSION_NAME}>{item.versionName || '-'}</Td>
      )
    }),
    [t, userIpType]
  );

  return (
    <Flex flexDirection={'column'} h={'full'} px={px}>
      <Flex alignItems={'center'} gap={3} flexWrap={'wrap'}>
        <DateRangePicker
          defaultDate={dateRange}
          onSuccess={setDateRange}
          formLabel={t('app:logs_date')}
        />
        {showSourceSelector && (
          <MultiSelectFilter
            title={t('app:logs_source')}
            value={sourceFilter}
            onChange={setSourceFilter}
            options={sourceOptions}
            labels={labels}
          />
        )}
        {feConfigs?.isPlus && (
          <UserFilter
            appId={appId}
            dateRange={dateRange}
            sources={toMultiSelectFilterQuery(sourceFilter)}
            value={userFilter}
            onChange={setUserFilter}
          />
        )}
        <LogSearchInput
          onSearch={setSearchQuery}
          searchType={searchType}
          setSearchType={setSearchType}
        />

        <Box flex={'1'} />
        {showSyncPopover && (
          <SyncLogKeysPopover
            appId={appId}
            logKeys={logKeys}
            setLogKeys={setLogKeys}
            teamLogKeys={teamLogKeys?.logKeys?.length ? teamLogKeys?.logKeys : DefaultAppLogKeys}
            fetchLogKeys={fetchLogKeys}
          />
        )}
        <LogKeysConfigPopover
          logKeysList={logKeys.filter((item) => {
            if (item.key === AppLogKeysEnum.SOURCE && !showSourceSelector) return false;
            return true;
          })}
          setLogKeysList={setLogKeys}
        />

        <PopoverConfirm
          Trigger={<Button size={'md'}>{t('common:Export')}</Button>}
          showCancel
          content={t('app:logs_export_confirm_tip_without_total')}
          onConfirm={exportLogs}
        />
      </Flex>

      <FixedTableContainer
        maxH="none"
        ref={virtualContainerRef}
        mt={[2, 4]}
        flex={'1 0 0'}
        footer={
          <>
            <FloatingActionBar
              pb={0}
              Controler={
                <HStack>
                  <Button
                    variant={'whiteDanger'}
                    onClick={() =>
                      openConfirmDelete({
                        onConfirm: () => handleDelete(chatIds),
                        customContent: t('app:confirm_delete_chats', {
                          n: chatIds.length
                        })
                      })()
                    }
                  >
                    {t('common:Delete')} ({chatIds.length})
                  </Button>
                </HStack>
              }
            />
          </>
        }
      >
        {/* 按内容分配列宽，避免长 UID 将成员姓名压缩；不足一屏时仍铺满容器。 */}
        <Table variant={'simple'} fontSize={'sm'} w={'max-content'} minW={'100%'}>
          <Thead>
            <Tr>
              <Th>
                <Checkbox isChecked={isSelecteAll} onChange={selectAllTrigger} />
              </Th>
              {logKeys
                .filter((logKey) => logKey.enable)
                .map((logKey) => HeaderRenderMap[logKey.key])}
              <Th>{t('common:Action')}</Th>
            </Tr>
          </Thead>
          <Tbody fontSize={'xs'}>
            {topPlaceholderHeight > 0 && (
              <Tr aria-hidden>
                <Td
                  colSpan={logKeys.filter((logKey) => logKey.enable).length + 2}
                  h={`${topPlaceholderHeight}px`}
                  p={0}
                  border={0}
                />
              </Tr>
            )}
            {virtualDataList.map(({ data: item }) => {
              const cellRenderMap = getCellRenderMap(item);
              return (
                <Tr
                  key={item._id}
                  h={`${logRowHeight}px`}
                  _hover={{ bg: 'myWhite.600' }}
                  {...getRowSelectionProps(item, {
                    onClick: () => openDetail(item)
                  })}
                >
                  <Td>
                    <HStack onClick={(e) => e.stopPropagation()}>
                      <Checkbox isChecked={isSelected(item)} onChange={() => toggleSelect(item)} />
                    </HStack>
                  </Td>
                  {logKeys
                    .filter((logKey) => logKey.enable)
                    .map((logKey) => cellRenderMap[logKey.key as AppLogKeysEnum])}
                  <Td onClick={(e) => e.stopPropagation()}>
                    <PopoverConfirm
                      content={t('app:confirm_delete_chat_content')}
                      type="delete"
                      onConfirm={() => handleDelete([item.chatId])}
                      Trigger={
                        <Flex>
                          <MyIconButton icon={'delete'} hoverColor={'red.600'} hoverBg="red.100" />
                        </Flex>
                      }
                    />
                  </Td>
                </Tr>
              );
            })}
            {bottomPlaceholderHeight > 0 && (
              <Tr aria-hidden>
                <Td
                  colSpan={logKeys.filter((logKey) => logKey.enable).length + 2}
                  h={`${bottomPlaceholderHeight}px`}
                  p={0}
                  border={0}
                />
              </Tr>
            )}
          </Tbody>
        </Table>
        {(loading || error || nextCursor || logs.length > 0) && (
          <Box mt={2} h={8} position={'relative'} fontSize={'xs'} color={'blackAlpha.500'}>
            {loading ? (
              <MyLoading fixed={false} bg={'transparent'} size={'md'} />
            ) : error || nextCursor ? (
              <Flex alignItems={'center'} justifyContent={'center'} gap={1}>
                {error && <Box>{t('common:load_failed')}</Box>}
                <Box
                  as={'button'}
                  type={'button'}
                  color={'primary.600'}
                  cursor={'pointer'}
                  onClick={() => loadSearchPage({ reset: !nextCursor })}
                >
                  {error ? t('common:refresh') : t('common:request_more')}
                </Box>
              </Flex>
            ) : (
              <Box textAlign={'center'}>{t('common:request_end')}</Box>
            )}
          </Box>
        )}
        {logs.length === 0 && !nextCursor && !loading && !error && (
          <EmptyTip text={t('app:logs_empty')}></EmptyTip>
        )}
      </FixedTableContainer>

      {detailLogData &&
        feedbackByChat.get(detailLogData.chatId)?.key === detailLogData.feedbackKey && (
          <DetailLogsModal
            key={detailLogData.chatId}
            appId={appId}
            chatId={detailLogData.chatId}
            feedbackUserName={detailLogData.feedbackUserName}
            feedbackChanges={detailLogData.changes}
            logFeedback={{ pendingIds: detailLogData.pendingIds, save: saveDetailFeedback }}
            onClose={() => setDetailLogData(undefined)}
          />
        )}

      <ConfirmDeleteModal />
    </Flex>
  );
};

export default React.memo(LogTable);
