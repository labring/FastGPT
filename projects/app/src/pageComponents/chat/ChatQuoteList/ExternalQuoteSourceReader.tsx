import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Flex, IconButton, Link } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import MyBox from '@fastgpt/web/components/common/MyBox';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import ScrollList from '@fastgpt/web/components/common/ScrollList';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import type { GetExternalQuoteSourceResponseType } from '@fastgpt/global/openapi/core/chat/record/api';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import { useContextSelector } from 'use-context-selector';
import {
  ChatItemContext,
  type GetExternalQuoteSourceDataProps
} from '@/web/core/chat/context/chatItemContext';
import { getExternalQuoteSource } from '@/web/core/chat/record/api';
import { getChatAuthTargetInput } from '@/web/core/chat/utils';
import { downloadFetch } from '@/web/common/system/utils';
import CollectionQuoteItem from './CollectionQuoteItem';
import NavButton from './NavButton';

const PAGE_SIZE = 20;
const MAX_AUTO_SEEK_PAGES = 10;

type ExternalDocumentChunkItem = Extract<
  GetExternalQuoteSourceResponseType,
  { kind: 'chunks' }
>['chunks'][number];

const HEADER_ICON_BTN_PROPS = {
  variant: 'transparentBase' as const,
  boxSize: '28px',
  minW: '28px',
  borderRadius: '6px',
  _hover: { bg: 'myGray.100' },
  _focusVisible: { boxShadow: 'outline' }
};

const getRemoteChunkId = (item?: SearchDataResponseQuoteListItemType) => {
  const meta =
    item?.metadata && typeof item.metadata === 'object'
      ? (item.metadata as Record<string, unknown>)
      : undefined;
  return typeof meta?.remoteChunkId === 'string' && meta.remoteChunkId.trim()
    ? meta.remoteChunkId.trim()
    : undefined;
};

const getChunkDedupeKey = (chunk: ExternalDocumentChunkItem, fallbackIndex: number) => {
  if (chunk.id) return `id:${chunk.id}`;
  if (typeof chunk.chunkIndex === 'number') return `idx:${chunk.chunkIndex}`;
  return `pos:${fallbackIndex}`;
};

const matchChunkQuoteIndex = (
  chunk: ExternalDocumentChunkItem,
  quotes: SearchDataResponseQuoteListItemType[]
) => {
  if (chunk.id) {
    const byId = quotes.findIndex((item) => getRemoteChunkId(item) === chunk.id);
    if (byId >= 0) return byId;
  }
  if (typeof chunk.chunkIndex === 'number') {
    const byIndex = quotes.findIndex((item) => {
      const remoteId = getRemoteChunkId(item);
      return (!chunk.id || !remoteId) && item.chunkIndex === chunk.chunkIndex;
    });
    if (byIndex >= 0) return byIndex;
  }
  return -1;
};

const formatChunkMarkdown = (chunk: ExternalDocumentChunkItem) => {
  const title = chunk.title?.trim();
  const content = chunk.content ?? '';
  if (!title) return content;
  const trimmedContent = content.trimStart();
  if (trimmedContent.startsWith(title) || trimmedContent.startsWith('#')) {
    return content;
  }
  return `**${title}**\n\n${content}`;
};

/**
 * 外部知识库引用原文按需阅读器：
 * - 复用原生 CollectionQuoteReader 的整体布局、引用上下导航、CollectionQuoteItem 只读分块样式与 ScrollList 无限滚动；
 * - 按插件返回形态自适应渲染 `chunks`（无限滚动 + 引用高亮跳转）、`text`（Markdown）与 `url`（安全外链）；
 * - 右上角提供「打开原文」操作：支持 `downloadDocument` 时直接代理下载原始文件，存在安全外链时新窗口打开，否则置灰并悬浮提示不支持；
 * - 若上游插件已停用或请求失败，展示错误态与重试按钮（不再回退本地内容快照）。
 */
const ExternalQuoteSourceReader = ({
  rawSearch,
  metadata,
  singleQuote = false,
  onClose,
  onBack
}: {
  rawSearch: SearchDataResponseQuoteListItemType[];
  metadata: GetExternalQuoteSourceDataProps;
  singleQuote?: boolean;
  onClose: () => void;
  onBack?: () => void;
}) => {
  const { t } = useTranslation();
  const canDownloadSource = useContextSelector(ChatItemContext, (v) => v.canDownloadSource);
  const chatAuthTarget = useMemo(() => getChatAuthTargetInput(metadata), [metadata]);

  const [selectedQuote, setSelectedQuote] = useState<{ sourceQuoteId?: string; id: string }>();
  const [appendedPages, setAppendedPages] = useState<{
    scopeKey: string;
    chunks: ExternalDocumentChunkItem[];
    loadedPage: number;
    hasMore: boolean;
  }>({
    scopeKey: '',
    chunks: [],
    loadedPage: 1,
    hasMore: false
  });

  const itemRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const requestSeqRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const autoSeekCountRef = useRef(0);
  const lastScrolledTargetRef = useRef<string>();

  const scopeKey = useMemo(
    () =>
      JSON.stringify({
        chatAuthTarget,
        chatId: metadata.chatId,
        chatItemDataId: metadata.chatItemDataId,
        datasetId: metadata.datasetId,
        remoteDocumentId: metadata.remoteDocumentId,
        quoteId: metadata.quoteId
      }),
    [
      chatAuthTarget,
      metadata.chatId,
      metadata.chatItemDataId,
      metadata.datasetId,
      metadata.quoteId,
      metadata.remoteDocumentId
    ]
  );

  const filterResults = useMemo(() => {
    const normalizedDatasetId = normalizeEntityId(metadata.datasetId);
    return rawSearch
      .filter(
        (item) =>
          item.isExternalDataset &&
          normalizeEntityId(item.datasetId) === normalizedDatasetId &&
          (item.remoteDocumentId === metadata.remoteDocumentId ||
            item.collectionId === metadata.collectionId)
      )
      .sort((a, b) => {
        const chunkDiff = (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0);
        if (chunkDiff !== 0) return chunkDiff;
        return a.id.localeCompare(b.id);
      });
  }, [metadata.collectionId, metadata.datasetId, metadata.remoteDocumentId, rawSearch]);

  const quoteIndex = useMemo(() => {
    const selectedQuoteId =
      selectedQuote && selectedQuote.sourceQuoteId === metadata.quoteId
        ? selectedQuote.id
        : metadata.quoteId;
    if (!selectedQuoteId) return 0;

    const normalizedSelectedId = normalizeEntityId(selectedQuoteId);
    return Math.max(
      filterResults.findIndex((item) => normalizeEntityId(item.id) === normalizedSelectedId),
      0
    );
  }, [filterResults, metadata.quoteId, selectedQuote]);

  const setQuoteIndex = useCallback(
    (index: number) => {
      const nextQuote = filterResults[index];
      if (!nextQuote) return;

      autoSeekCountRef.current = 0;
      lastScrolledTargetRef.current = undefined;
      setSelectedQuote({
        sourceQuoteId: metadata.quoteId,
        id: nextQuote.id
      });
    },
    [filterResults, metadata.quoteId]
  );

  const {
    data: initialSourceData,
    loading: isInitialLoading,
    error: initialError,
    runAsync: reloadInitial
  } = useRequest(
    async () => {
      const seq = ++requestSeqRef.current;
      loadingMoreRef.current = false;
      autoSeekCountRef.current = 0;
      lastScrolledTargetRef.current = undefined;
      const res = await getExternalQuoteSource({
        ...chatAuthTarget,
        chatId: metadata.chatId,
        chatItemDataId: metadata.chatItemDataId,
        datasetId: metadata.datasetId,
        documentId: metadata.remoteDocumentId,
        ...(metadata.quoteId ? { quoteId: metadata.quoteId } : {}),
        page: 1,
        pageSize: PAGE_SIZE
      });
      if (seq === requestSeqRef.current) {
        setAppendedPages({
          scopeKey,
          chunks: [],
          loadedPage: 1,
          hasMore: res.kind === 'chunks' && Boolean(res.hasMore) && res.chunks.length > 0
        });
      }
      return res;
    },
    {
      refreshDeps: [scopeKey],
      manual: false,
      errorToast: t('chat:external_source_load_failed')
    }
  );

  const chunks = useMemo(() => {
    if (initialSourceData?.kind !== 'chunks') return [];
    const baseChunks = initialSourceData.chunks;
    if (appendedPages.scopeKey !== scopeKey || appendedPages.chunks.length === 0) {
      return baseChunks;
    }
    const seen = new Set(baseChunks.map((chunk, idx) => getChunkDedupeKey(chunk, idx)));
    const merged = [...baseChunks];
    appendedPages.chunks.forEach((chunk, idx) => {
      const key = getChunkDedupeKey(chunk, baseChunks.length + idx);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(chunk);
      }
    });
    return merged;
  }, [appendedPages.chunks, appendedPages.scopeKey, initialSourceData, scopeKey]);

  const chunksRef = useRef<ExternalDocumentChunkItem[]>(chunks);
  useEffect(() => {
    chunksRef.current = chunks;
  }, [chunks]);

  const activeLoadedPage = appendedPages.scopeKey === scopeKey ? appendedPages.loadedPage : 1;
  const hasMore =
    initialSourceData?.kind === 'chunks' &&
    (appendedPages.scopeKey === scopeKey
      ? appendedPages.hasMore
      : Boolean(initialSourceData.hasMore) && initialSourceData.chunks.length > 0);

  const {
    loading: isLoadingMore,
    error: rawLoadMoreError,
    runAsync: runLoadMore
  } = useRequest(
    async (targetPage: number, requestScopeKey: string, seq: number) => {
      try {
        const res = await getExternalQuoteSource({
          ...chatAuthTarget,
          chatId: metadata.chatId,
          chatItemDataId: metadata.chatItemDataId,
          datasetId: metadata.datasetId,
          documentId: metadata.remoteDocumentId,
          ...(metadata.quoteId ? { quoteId: metadata.quoteId } : {}),
          page: targetPage,
          pageSize: PAGE_SIZE
        });
        if (seq !== requestSeqRef.current) return res;
        if (res.kind === 'chunks') {
          const existingKeys = new Set(
            chunksRef.current.map((chunk, idx) => getChunkDedupeKey(chunk, idx))
          );
          const freshChunks = res.chunks.filter((chunk, idx) => {
            const key = getChunkDedupeKey(chunk, chunksRef.current.length + idx);
            if (existingKeys.has(key)) return false;
            existingKeys.add(key);
            return true;
          });
          setAppendedPages((prev) => ({
            scopeKey: requestScopeKey,
            chunks:
              prev.scopeKey === requestScopeKey ? [...prev.chunks, ...freshChunks] : freshChunks,
            loadedPage: targetPage,
            hasMore: Boolean(res.hasMore) && freshChunks.length > 0
          }));
        } else {
          setAppendedPages((prev) => ({
            scopeKey: requestScopeKey,
            chunks: prev.scopeKey === requestScopeKey ? prev.chunks : [],
            loadedPage: targetPage,
            hasMore: false
          }));
        }
        return res;
      } finally {
        if (seq === requestSeqRef.current) {
          loadingMoreRef.current = false;
        }
      }
    },
    { manual: true }
  );

  const loadMoreError = useMemo(
    () =>
      rawLoadMoreError instanceof Error
        ? rawLoadMoreError
        : rawLoadMoreError
          ? new Error(String(rawLoadMoreError))
          : null,
    [rawLoadMoreError]
  );

  const handleLoadMore = useCallback(() => {
    if (!hasMore || isInitialLoading || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    void runLoadMore(activeLoadedPage + 1, scopeKey, requestSeqRef.current).catch(() => {});
  }, [activeLoadedPage, hasMore, isInitialLoading, runLoadMore, scopeKey]);

  const formatedChunks = useMemo(() => {
    return chunks.map((chunk, idx) => {
      const matchedQuoteIdx = matchChunkQuoteIndex(chunk, filterResults);
      return {
        key: getChunkDedupeKey(chunk, idx),
        quoteIndex: matchedQuoteIdx,
        isCurrentSelected: matchedQuoteIdx >= 0 && matchedQuoteIdx === quoteIndex,
        q: formatChunkMarkdown(chunk)
      };
    });
  }, [chunks, filterResults, quoteIndex]);

  const selectedChunkItem = useMemo(
    () => formatedChunks.find((item) => item.isCurrentSelected),
    [formatedChunks]
  );

  const visibleChunks = useMemo(() => {
    if (!singleQuote) return formatedChunks;
    return selectedChunkItem ? [selectedChunkItem] : formatedChunks;
  }, [formatedChunks, selectedChunkItem, singleQuote]);

  // 选中引用落在后续未加载页时自动顺序补拉，定位到目标分块后平滑滚动进入视野。
  useEffect(() => {
    if (initialSourceData?.kind !== 'chunks' || filterResults.length === 0) return;
    if (selectedChunkItem) {
      const targetSignature = `${quoteIndex}:${selectedChunkItem.key}`;
      if (lastScrolledTargetRef.current !== targetSignature) {
        const el = itemRefs.current.get(selectedChunkItem.key);
        if (el && typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          lastScrolledTargetRef.current = targetSignature;
        }
      }
      return;
    }

    if (
      hasMore &&
      !isInitialLoading &&
      !isLoadingMore &&
      !loadMoreError &&
      autoSeekCountRef.current < MAX_AUTO_SEEK_PAGES
    ) {
      autoSeekCountRef.current += 1;
      handleLoadMore();
    }
  }, [
    filterResults.length,
    handleLoadMore,
    hasMore,
    initialSourceData?.kind,
    isInitialLoading,
    isLoadingMore,
    loadMoreError,
    quoteIndex,
    selectedChunkItem
  ]);

  const isSelectedQuoteMissing =
    initialSourceData?.kind === 'chunks' &&
    filterResults.length > 0 &&
    !isInitialLoading &&
    !isLoadingMore &&
    !hasMore &&
    !selectedChunkItem;

  const headerTitle = initialSourceData?.title || metadata.sourceName || t('common:unknow_source');
  const externalLinkUrl =
    (initialSourceData?.kind === 'url'
      ? initialSourceData.url
      : initialSourceData && 'sourceUrl' in initialSourceData
        ? initialSourceData.sourceUrl
        : undefined) || metadata.sourceUrl;
  const hasDownloadSupport = Boolean(
    metadata.canDownloadExternalSource ||
    filterResults.some((item) => item.canDownloadExternalSource)
  );
  const hasValidExternalLink = Boolean(externalLinkUrl && isValidHttpUrl(externalLinkUrl));

  const { runAsync: handleDownloadOriginal, loading: downloading } = useRequest(
    () =>
      downloadFetch({
        url: '/api/core/chat/record/downloadExternalQuoteSource',
        fallbackFilename: headerTitle,
        body: {
          ...chatAuthTarget,
          chatId: metadata.chatId,
          chatItemDataId: metadata.chatItemDataId,
          datasetId: metadata.datasetId,
          documentId: metadata.remoteDocumentId,
          ...(metadata.quoteId ? { quoteId: metadata.quoteId } : {})
        }
      }),
    {
      manual: true,
      errorToast: t('chat:external_source_download_failed')
    }
  );

  const renderEmptyState = () => (
    <Flex
      flex={'1 0 0'}
      h={'full'}
      flexDirection={'column'}
      gap={1}
      justifyContent={'center'}
      alignItems={'center'}
    >
      <Box border={'1px dashed'} borderColor={'myGray.400'} p={2} borderRadius={'full'}>
        <MyIcon name={'common/fileNotFound'} />
      </Box>
      <Box fontSize={'sm'} color={'myGray.500'}>
        {t('chat:chat.quote.No Data')}
      </Box>
    </Flex>
  );

  const renderBody = () => {
    if (initialError) {
      return (
        <Flex
          flex={'1 0 0'}
          h={'full'}
          flexDirection={'column'}
          gap={2}
          justifyContent={'center'}
          alignItems={'center'}
        >
          <Box border={'1px dashed'} borderColor={'myGray.400'} p={2} borderRadius={'full'}>
            <MyIcon name={'common/fileNotFound'} />
          </Box>
          <Box fontSize={'sm'} color={'myGray.500'}>
            {t('chat:external_source_load_failed')}
          </Box>
          <Button
            size={'xs'}
            variant={'whiteBase'}
            onClick={() => {
              void reloadInitial();
            }}
          >
            {t('chat:external_source_retry')}
          </Button>
        </Flex>
      );
    }

    if (initialSourceData?.kind === 'text') {
      return (
        <MyBox
          flex={'1 0 0'}
          h={0}
          minH={0}
          overflow={'auto'}
          p={'12px'}
          isLoading={isInitialLoading}
        >
          <CollectionQuoteItem
            quoteRefs={itemRefs}
            quoteIndex={-1}
            setQuoteIndex={setQuoteIndex}
            refreshList={() => void reloadInitial()}
            isCurrentSelected={false}
            q={initialSourceData.content}
            dataId={metadata.remoteDocumentId}
            collectionId={metadata.collectionId}
            canEdit={false}
            alwaysShowCopy={singleQuote}
          />
        </MyBox>
      );
    }

    if (initialSourceData?.kind === 'url') {
      return (
        <Flex
          flex={'1 0 0'}
          h={'full'}
          flexDirection={'column'}
          gap={3}
          justifyContent={'center'}
          alignItems={'center'}
          px={4}
          textAlign={'center'}
        >
          <Box fontSize={'sm'} color={'myGray.700'}>
            {headerTitle}
          </Box>
          <Button
            as={Link}
            href={initialSourceData.url}
            isExternal
            rel={'noopener noreferrer'}
            size={'sm'}
            rightIcon={<MyIcon name={'common/link'} w={'14px'} />}
          >
            {t('chat:external_source_open_link')}
          </Button>
        </Flex>
      );
    }

    if (!isInitialLoading && visibleChunks.length === 0) {
      return renderEmptyState();
    }

    return (
      <MyBox
        flex={'1 0 0'}
        h={0}
        minH={0}
        position={'relative'}
        overflow={'hidden'}
        isLoading={isInitialLoading}
      >
        <ScrollList
          p={'12px'}
          isInitialLoading={isInitialLoading}
          isLoadingMore={isLoadingMore}
          hasMore={!singleQuote && hasMore}
          error={loadMoreError}
          loadMore={handleLoadMore}
          retry={handleLoadMore}
          showNoMoreTip={false}
          showPaginationTip={!singleQuote && (hasMore || isLoadingMore || Boolean(loadMoreError))}
        >
          <Flex flexDir={'column'} gap={'12px'}>
            {visibleChunks.map((item) => (
              <CollectionQuoteItem
                key={item.key}
                quoteRefs={itemRefs}
                quoteIndex={item.quoteIndex}
                setQuoteIndex={setQuoteIndex}
                refreshList={() => void reloadInitial()}
                isCurrentSelected={item.isCurrentSelected}
                q={item.q}
                dataId={item.key}
                collectionId={metadata.collectionId}
                canEdit={false}
                alwaysShowCopy={singleQuote}
              />
            ))}
          </Flex>
        </ScrollList>
      </MyBox>
    );
  };

  return (
    <MyBox display={'flex'} flexDirection={'column'} minH={'full'} h={'full'}>
      {/* title */}
      <Box>
        <Flex
          alignItems={'center'}
          h={'56px'}
          px={4}
          borderBottom={'1px solid'}
          borderColor={'myGray.150'}
        >
          {onBack && (
            <IconButton
              aria-label={t('common:back')}
              {...HEADER_ICON_BTN_PROPS}
              icon={<MyIcon name={'core/workflow/undo'} w={'16px'} color={'myGray.600'} />}
              onClick={onBack}
            />
          )}

          <MyTooltip label={headerTitle} showOnlyWhenOverflow>
            <Box
              flex={1}
              minW={0}
              mx={3}
              textAlign={'center'}
              className={'textEllipsis'}
              wordBreak={'break-all'}
              fontSize={'16px'}
              lineHeight={'24px'}
              color={'myGray.900'}
              fontWeight={500}
            >
              {headerTitle}
            </Box>
          </MyTooltip>

          <Flex alignItems={'center'} gap={'8px'} flexShrink={0}>
            {canDownloadSource &&
              (hasDownloadSupport ? (
                <Button
                  type={'button'}
                  size={'xs'}
                  variant={'whiteBase'}
                  h={'28px'}
                  px={'8px'}
                  fontSize={'12px'}
                  fontWeight={500}
                  flexShrink={0}
                  isLoading={downloading}
                  leftIcon={<MyIcon name={'common/link'} w={'13px'} />}
                  onClick={() => {
                    void handleDownloadOriginal();
                  }}
                >
                  {t('chat:read_raw_source')}
                </Button>
              ) : hasValidExternalLink && externalLinkUrl ? (
                <Button
                  as={Link}
                  href={externalLinkUrl.trim()}
                  isExternal
                  rel={'noopener noreferrer'}
                  size={'xs'}
                  variant={'whiteBase'}
                  h={'28px'}
                  px={'8px'}
                  fontSize={'12px'}
                  fontWeight={500}
                  flexShrink={0}
                  _hover={{ textDecoration: 'none', bg: 'myGray.100' }}
                  leftIcon={<MyIcon name={'common/link'} w={'13px'} />}
                >
                  {t('chat:read_raw_source')}
                </Button>
              ) : (
                <MyTooltip label={t('chat:external_source_open_raw_unsupported')}>
                  <Button
                    type={'button'}
                    size={'xs'}
                    variant={'whiteBase'}
                    h={'28px'}
                    px={'8px'}
                    fontSize={'12px'}
                    fontWeight={500}
                    flexShrink={0}
                    isDisabled
                    bg={'myGray.100'}
                    color={'myGray.400'}
                    borderColor={'myGray.200'}
                    _disabled={{
                      opacity: 1,
                      bg: 'myGray.100',
                      color: 'myGray.400',
                      borderColor: 'myGray.200',
                      cursor: 'not-allowed'
                    }}
                    leftIcon={<MyIcon name={'common/link'} w={'13px'} color={'myGray.400'} />}
                  >
                    {t('chat:read_raw_source')}
                  </Button>
                </MyTooltip>
              ))}
            <IconButton
              aria-label={t('common:Close')}
              {...HEADER_ICON_BTN_PROPS}
              icon={<MyIcon name={'common/closeLight'} color={'myGray.600'} w={'16px'} />}
              onClick={onClose}
            />
          </Flex>
        </Flex>
      </Box>

      {/* header control: 与原生 CollectionQuoteReader 一致的引用上下切换条 */}
      {!singleQuote &&
        initialSourceData?.kind === 'chunks' &&
        filterResults.length > 0 &&
        chunks.length > 0 && (
          <Flex
            w={'full'}
            h={'56px'}
            px={4}
            gap={3}
            alignItems={'center'}
            borderBottom={'1px solid'}
            borderColor={'myGray.150'}
          >
            <Flex fontSize={'16px'} lineHeight={'24px'} alignItems={'center'} gap={1}>
              <Box as={'span'} color={'myGray.900'}>
                {t('common:core.chat.Quote')} {quoteIndex + 1}
              </Box>
              <Box as={'span'} color={'myGray.500'}>
                /
              </Box>
              <Box as={'span'} color={'myGray.500'}>
                {filterResults.length}
              </Box>
            </Flex>

            {isSelectedQuoteMissing ? (
              <Flex
                gap={1}
                borderRadius={'sm'}
                py={1}
                px={2}
                color={'red.600'}
                bg={'red.50'}
                alignItems={'center'}
                fontSize={'11px'}
              >
                <MyIcon name="common/info" w={'14px'} color={'red.600'} />
                {t('chat:chat.quote.deleted')}
              </Flex>
            ) : null}

            <Box flex={1} />

            <Flex gap={'8px'}>
              <NavButton
                direction="up"
                isDisabled={quoteIndex === 0}
                onClick={() => setQuoteIndex(quoteIndex - 1)}
              />
              <NavButton
                direction="down"
                isDisabled={quoteIndex === filterResults.length - 1}
                onClick={() => setQuoteIndex(quoteIndex + 1)}
              />
            </Flex>
          </Flex>
        )}

      {/* body */}
      {renderBody()}

      {!singleQuote && (
        <Box px={5} py={3}>
          <Flex fontSize={'mini'} justifyContent={'center'} color={'myGray.500'}>
            {t('chat:quote_result_notice')}
          </Flex>
        </Box>
      )}
    </MyBox>
  );
};

export default ExternalQuoteSourceReader;
