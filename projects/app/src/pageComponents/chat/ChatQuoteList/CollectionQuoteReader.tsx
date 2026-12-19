import { Box, Flex } from '@chakra-ui/react';
import type { SearchDataResponseQuoteListItemType } from '@fastgpt/global/core/dataset/type';
import {
  parseDatasetDataMediaMeta,
  resolveQuoteMediaType
} from '@fastgpt/global/core/dataset/utils';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MediaSegmentPlayer from '@/components/core/dataset/MediaSegmentPlayer';
import { useMediaSegmentAutoFollow } from '@/components/core/dataset/MediaSegmentPlayer/useMediaSegmentAutoFollow';
import { useMediaCollectionPlayback } from '@/components/core/dataset/MediaSegmentPlayer/useMediaCollectionPlayback';
import type { MediaSegmentItem } from '@fastgpt/global/core/dataset/mediaTimeline';
import { useRouter } from 'next/router';
import { useTranslation } from 'next-i18next';
import DownloadButton from './DownloadButton';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { downloadFetch } from '@/web/common/system/utils';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getDatasetPermission } from '@/web/core/dataset/api';
import NavButton from './NavButton';
import { useLinkedScroll } from '@fastgpt/web/hooks/useLinkedScroll';
import CollectionQuoteItem from './CollectionQuoteItem';
import { type GetCollectionQuoteDataProps } from '@/web/core/chat/context/chatItemContext';
import { useUserStore } from '@/web/support/user/useUserStore';
import { getCollectionQuote } from '@/web/core/chat/record/api';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { getCollectionSourceAndOpen } from '@/web/core/dataset/hooks/readCollectionSource';
import { useContextSelector } from 'use-context-selector';
import { ChatItemContext } from '@/web/core/chat/context/chatItemContext';
import { canAccessChatMediaSource, getChatAuthTargetInput } from '@/web/core/chat/utils';
import type { LinkedPaginationProps } from '@fastgpt/global/openapi/api';
import type { GetCollectionQuoteBodyType } from '@fastgpt/global/openapi/core/chat/record/api';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';

const CollectionReader = ({
  rawSearch,
  metadata,
  singleQuote = false,
  onClose,
  onBack
}: {
  rawSearch: SearchDataResponseQuoteListItemType[];
  metadata: GetCollectionQuoteDataProps;
  singleQuote?: boolean;
  onClose: () => void;
  onBack?: () => void;
}) => {
  const { t } = useTranslation();
  const router = useRouter();
  const { userInfo } = useUserStore();

  const canDownloadSource = useContextSelector(ChatItemContext, (v) => v.canDownloadSource);

  const { collectionId, datasetId, chatItemDataId, sourceId, sourceName, quoteId } = metadata;
  const chatAuthTarget = useMemo(() => getChatAuthTargetInput(metadata), [metadata]);
  const [selectedQuote, setSelectedQuote] = useState<{ sourceQuoteId?: string; id: string }>();
  const [selectedUncitedMedia, setSelectedUncitedMedia] = useState<{
    sourceKey: string;
    id: string;
  }>();

  // Get dataset permission
  const { data: datasetData } = useRequest(async () => await getDatasetPermission(datasetId), {
    manual: !userInfo || !datasetId,
    refreshDeps: [datasetId, userInfo]
  });

  const normalizedCollectionId = normalizeEntityId(collectionId);
  const filterResults = useMemo(() => {
    return rawSearch
      .filter((item) => normalizeEntityId(item.collectionId) === normalizedCollectionId)
      .sort((a, b) => {
        const chunkDiff = (a.chunkIndex || 0) - (b.chunkIndex || 0);
        if (chunkDiff !== 0) return chunkDiff;

        return a.id.localeCompare(b.id);
      });
  }, [normalizedCollectionId, rawSearch]);

  const quoteIndex = useMemo(() => {
    const selectedQuoteId =
      selectedQuote && selectedQuote.sourceQuoteId === quoteId ? selectedQuote.id : quoteId;
    if (!selectedQuoteId) return 0;

    const normalizedSelectedId = normalizeEntityId(selectedQuoteId);
    return Math.max(
      filterResults.findIndex((item) => normalizeEntityId(item.id) === normalizedSelectedId),
      0
    );
  }, [filterResults, quoteId, selectedQuote]);

  const setQuoteIndex = useCallback(
    (index: number) => {
      const nextQuote = filterResults[index];
      if (!nextQuote) return;

      setSelectedUncitedMedia(undefined);
      setSelectedQuote({
        sourceQuoteId: quoteId,
        id: nextQuote.id
      });
    },
    [filterResults, quoteId]
  );

  const currentQuoteItem = useMemo(() => {
    const item = filterResults[quoteIndex];
    if (item) {
      return {
        id: normalizeEntityId(item.id),
        anchor: item.chunkIndex,
        score: item.score
      };
    }
  }, [filterResults, quoteIndex]);

  const isLikelyMediaCollection = useMemo(
    () =>
      Boolean(
        resolveQuoteMediaType({
          collectionType: filterResults[0]?.collectionType,
          sourceId: metadata.sourceId,
          sourceName,
          hasMediaMeta: filterResults.some((item) =>
            Boolean(parseDatasetDataMediaMeta(item.metadata))
          )
        })
      ),
    [filterResults, metadata.sourceId, sourceName]
  );

  // Get quote list
  const params = useMemo(
    () => ({
      collectionId,
      ...chatAuthTarget,
      chatId: metadata.chatId,
      chatItemDataId
    }),
    [chatAuthTarget, chatItemDataId, collectionId, metadata.chatId]
  );

  const {
    dataList: datasetDataList,
    hasMorePrev,
    hasMoreNext,
    isLoading,
    isInitialLoading,
    ScrollData,
    itemRefs,
    loadInitData
  } = useLinkedScroll(
    (data: LinkedPaginationProps<GetCollectionQuoteBodyType, number>) => getCollectionQuote(data),
    {
      pageSize: isLikelyMediaCollection ? 30 : 20,
      params,
      currentData: currentQuoteItem,
      enablePagination: !singleQuote
    }
  );

  const currentQuoteId = currentQuoteItem?.id;

  // 长视频/音频超过首屏双向窗口（最多 61 段）时，后台补齐首尾剩余分块，保证抽屉顶部进度条完整稳定。
  const [extraMediaChunksState, setExtraMediaChunksState] = useState<{
    scopeKey: string;
    items: typeof datasetDataList;
  }>({ scopeKey: '', items: [] });
  const extraMediaVersionRef = useRef(0);
  const mediaPaginationScopeKey = `${collectionId}:${metadata.chatId ?? ''}:${chatItemDataId ?? ''}`;

  useEffect(() => {
    if (
      !isLikelyMediaCollection ||
      singleQuote ||
      isInitialLoading ||
      datasetDataList.length === 0 ||
      (!hasMorePrev && !hasMoreNext) ||
      extraMediaChunksState.scopeKey === mediaPaginationScopeKey
    ) {
      return;
    }

    const requestVersion = ++extraMediaVersionRef.current;
    const PAGE_SIZE = 30;
    const MAX_EXTRA = 600;
    const firstItem = datasetDataList[0];
    const lastItem = datasetDataList[datasetDataList.length - 1];

    const fetchRemaining = async () => {
      const collected: typeof datasetDataList = [];
      try {
        if (hasMorePrev && firstItem) {
          let cursorId: string | undefined = firstItem.id;
          let cursorAnchor = firstItem.anchor;
          while (cursorId && collected.length < MAX_EXTRA) {
            const res = await getCollectionQuote({
              ...params,
              prevId: cursorId,
              anchor: cursorAnchor,
              pageSize: PAGE_SIZE
            });
            if (requestVersion !== extraMediaVersionRef.current) return;
            const list = res.list || [];
            if (list.length === 0) break;
            collected.push(...list);
            if (!res.hasMorePrev) break;
            cursorId = list[0]?.id;
            cursorAnchor = list[0]?.anchor;
          }
        }

        if (hasMoreNext && lastItem) {
          let cursorId: string | undefined = lastItem.id;
          let cursorAnchor = lastItem.anchor;
          while (cursorId && collected.length < MAX_EXTRA) {
            const res = await getCollectionQuote({
              ...params,
              nextId: cursorId,
              anchor: cursorAnchor,
              pageSize: PAGE_SIZE
            });
            if (requestVersion !== extraMediaVersionRef.current) return;
            const list = res.list || [];
            if (list.length === 0) break;
            collected.push(...list);
            if (!res.hasMoreNext) break;
            cursorId = list[list.length - 1]?.id;
            cursorAnchor = list[list.length - 1]?.anchor;
          }
        }

        if (requestVersion !== extraMediaVersionRef.current) return;
        setExtraMediaChunksState({
          scopeKey: mediaPaginationScopeKey,
          items: collected
        });
      } catch {
        // 补齐失败时仍保留首屏窗口与命中引用，不影响抽屉主流程
      }
    };

    fetchRemaining();
    return () => {
      extraMediaVersionRef.current += 1;
    };
  }, [
    datasetDataList,
    extraMediaChunksState.scopeKey,
    hasMoreNext,
    hasMorePrev,
    isInitialLoading,
    isLikelyMediaCollection,
    mediaPaginationScopeKey,
    params,
    singleQuote
  ]);

  const isDeleted = useMemo(
    () =>
      !isLoading && !datasetDataList.find((item) => normalizeEntityId(item._id) === currentQuoteId),
    [datasetDataList, currentQuoteId, isLoading]
  );

  const formatedDataList = useMemo(() => {
    // 分块接口会同时返回锚点前后的数据，单条模式只保留当前引用对应的分块。
    const visibleDataList = singleQuote
      ? datasetDataList.filter((item) => normalizeEntityId(item._id) === currentQuoteId)
      : datasetDataList;

    return visibleDataList.map((item) => {
      const normalizedItemId = normalizeEntityId(item._id);
      const isCurrentSelected = currentQuoteId === normalizedItemId;
      const quoteIndex = filterResults.findIndex(
        (res) => normalizeEntityId(res.id) === normalizedItemId
      );

      return {
        ...item,
        isCurrentSelected,
        quoteIndex
      };
    });
  }, [currentQuoteId, datasetDataList, filterResults, singleQuote]);

  // 仅当集合存在关联源文件/链接时展示“打开原文”，空白数据集与图片集无对应原始文件。
  const hasRawSource = useMemo(
    () => Boolean(sourceId?.trim() || filterResults.some((item) => Boolean(item.sourceId?.trim()))),
    [filterResults, sourceId]
  );

  const canShowSourceActions = useMemo(
    () =>
      canAccessChatMediaSource({
        canDownloadSource,
        chatId: metadata.chatId,
        chatItemDataId,
        chatAuthTarget
      }),
    [canDownloadSource, chatAuthTarget, chatItemDataId, metadata.chatId]
  );

  const { runAsync: handleDownload } = useRequest(async () => {
    if (!canShowSourceActions) return;

    await downloadFetch({
      url: '/api/core/dataset/collection/export',
      filename: 'data.xlsx',
      body: {
        ...chatAuthTarget,
        chatId: metadata.chatId,
        chatItemDataId,
        collectionId
      }
    });
  });

  const handleRead = getCollectionSourceAndOpen({
    ...chatAuthTarget,
    chatId: metadata.chatId,
    chatItemDataId,
    collectionId
  });

  const { mediaPlayTrigger, triggerMediaPlay, isMediaPlaying, setIsMediaPlaying } =
    useMediaCollectionPlayback(collectionId);
  const mediaScrollRef = useRef<HTMLDivElement | null>(null);
  const mediaHitRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const getMediaHitElement = useCallback(
    (segmentId: string) => mediaHitRefs.current[segmentId] ?? itemRefs.current.get(segmentId),
    [itemRefs]
  );
  const mediaSourceKey = `${collectionId}:${quoteId ?? ''}`;
  const mediaSourceAuth = useMemo(
    () => ({
      ...chatAuthTarget,
      chatId: metadata.chatId,
      chatItemDataId
    }),
    [chatAuthTarget, chatItemDataId, metadata.chatId]
  );

  const isCollectionDeleted = !isLoading && datasetDataList.length === 0;

  // 合并完整集合分块（含未引用片段）与当前命中的引用片段：
  // 完整展示整个视频/音频的全部章节，已引用片段高亮、未引用片段置灰，且全部支持点击跳播。
  // 集合已删除（加载完成且无任何存活分块）时返回空数组，交由已删除空态优雅降级，避免挂载播放器再发 404。
  const allMediaChunkList = useMemo(() => {
    if (isCollectionDeleted) return [];

    const citedIndexMap = new Map<string, number>();
    filterResults.forEach((item, idx) => {
      citedIndexMap.set(item.id, idx);
    });

    const itemMap = new Map<
      string,
      {
        id: string;
        chunkIndex: number;
        quoteIndex: number;
        meta: NonNullable<ReturnType<typeof parseDatasetDataMediaMeta>>;
      }
    >();

    // 先写入完整分块列表（含未引用分块与后台补齐的首尾分块）
    const extraMediaChunks =
      extraMediaChunksState.scopeKey === mediaPaginationScopeKey ? extraMediaChunksState.items : [];
    const combinedDataList = singleQuote
      ? formatedDataList
      : [...formatedDataList, ...extraMediaChunks];

    combinedDataList.forEach((item, idx) => {
      if (itemMap.has(item._id)) return;
      const matchedQuote = filterResults.find((res) => res.id === item._id);
      const meta = parseDatasetDataMediaMeta(item.metadata ?? matchedQuote?.metadata);
      if (!meta) return;
      itemMap.set(item._id, {
        id: item._id,
        chunkIndex: typeof item.index === 'number' ? item.index : idx,
        quoteIndex: citedIndexMap.get(item._id) ?? -1,
        meta
      });
    });

    // 再补齐尚未落在当前分页窗口内的引用分块（或无原文权限时仅展示命中引用）
    filterResults.forEach((item, idx) => {
      if (singleQuote && currentQuoteItem?.id && item.id !== currentQuoteItem.id) return;
      if (itemMap.has(item.id)) return;
      const meta = parseDatasetDataMediaMeta(item.metadata);
      if (!meta) return;
      itemMap.set(item.id, {
        id: item.id,
        chunkIndex: typeof item.chunkIndex === 'number' ? item.chunkIndex : idx,
        quoteIndex: idx,
        meta
      });
    });

    return Array.from(itemMap.values()).sort(
      (a, b) =>
        a.chunkIndex - b.chunkIndex ||
        a.meta.startSeconds - b.meta.startSeconds ||
        a.id.localeCompare(b.id)
    );
  }, [
    currentQuoteItem,
    extraMediaChunksState.items,
    extraMediaChunksState.scopeKey,
    filterResults,
    formatedDataList,
    isCollectionDeleted,
    mediaPaginationScopeKey,
    singleQuote
  ]);

  const mediaSegments = useMemo<MediaSegmentItem[]>(
    () =>
      allMediaChunkList.map((item) => ({
        id: item.id,
        chunkIndex: item.chunkIndex,
        startSeconds: item.meta.startSeconds,
        endSeconds: item.meta.endSeconds,
        startTime: item.meta.startTime,
        endTime: item.meta.endTime,
        title: item.meta.title,
        muted: item.quoteIndex < 0
      })),
    [allMediaChunkList]
  );

  const mediaType = useMemo(
    () =>
      resolveQuoteMediaType({
        collectionType: filterResults[0]?.collectionType,
        sourceId: metadata.sourceId,
        sourceName,
        hasMediaMeta: allMediaChunkList.length > 0
      }),
    [allMediaChunkList.length, filterResults, metadata.sourceId, sourceName]
  );

  const activeMediaSegmentId = useMemo(() => {
    if (!mediaType || allMediaChunkList.length === 0) return undefined;
    if (
      selectedUncitedMedia &&
      selectedUncitedMedia.sourceKey === mediaSourceKey &&
      allMediaChunkList.some((item) => item.id === selectedUncitedMedia.id)
    ) {
      return selectedUncitedMedia.id;
    }
    const matchedCited = allMediaChunkList.find((item) => item.id === currentQuoteItem?.id);
    return matchedCited?.id ?? allMediaChunkList[0]?.id;
  }, [allMediaChunkList, currentQuoteItem?.id, mediaSourceKey, mediaType, selectedUncitedMedia]);

  const isMediaListVisible = Boolean(
    canShowSourceActions && mediaType && allMediaChunkList.length > 0
  );
  const { resumeFollowAndScrollToTop, resumeFollowWithoutScroll } = useMediaSegmentAutoFollow({
    scrollContainerRef: mediaScrollRef,
    getItemElement: getMediaHitElement,
    enabled: isMediaListVisible,
    isPlaying: isMediaPlaying,
    activeSegmentId: activeMediaSegmentId,
    resetKey: mediaSourceKey
  });

  const handleSelectMediaSegment = useCallback(
    (segmentId: string) => {
      const target = allMediaChunkList.find((item) => item.id === segmentId);
      if (!target) return;
      if (target.quoteIndex >= 0) {
        setQuoteIndex(target.quoteIndex);
      } else {
        setSelectedUncitedMedia({ sourceKey: mediaSourceKey, id: segmentId });
      }
      resumeFollowAndScrollToTop(segmentId);
    },
    [allMediaChunkList, mediaSourceKey, resumeFollowAndScrollToTop, setQuoteIndex]
  );

  const handleActiveMediaSegmentChange = useCallback(
    (segmentId: string) => {
      const target = allMediaChunkList.find((item) => item.id === segmentId);
      if (!target) return;
      if (target.quoteIndex >= 0) {
        setQuoteIndex(target.quoteIndex);
      } else {
        setSelectedUncitedMedia({ sourceKey: mediaSourceKey, id: segmentId });
      }
    },
    [allMediaChunkList, mediaSourceKey, setQuoteIndex]
  );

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
            <Flex
              alignItems={'center'}
              justifyContent={'center'}
              boxSize={'28px'}
              borderRadius={'6px'}
              cursor={'pointer'}
              _hover={{ bg: 'myGray.100' }}
              onClick={onBack}
            >
              <MyIcon name={'core/workflow/undo'} w={'16px'} color={'myGray.600'} />
            </Flex>
          )}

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
            {sourceName || t('common:unknow_source')}
          </Box>

          <Flex alignItems={'center'} gap={'8px'}>
            {canShowSourceActions && !isCollectionDeleted && (
              <DownloadButton
                onDownload={mediaType ? undefined : handleDownload}
                onRead={hasRawSource ? handleRead : undefined}
                onRouteToDataset={
                  !!userInfo && datasetData?.permission?.hasReadPer
                    ? () => {
                        router.push(
                          `/dataset/detail?datasetId=${datasetId}&currentTab=dataCard&collectionId=${collectionId}`
                        );
                      }
                    : undefined
                }
              />
            )}
            <Flex
              alignItems={'center'}
              justifyContent={'center'}
              boxSize={'28px'}
              borderRadius={'6px'}
              cursor={'pointer'}
              _hover={{ bg: 'myGray.100' }}
              onClick={onClose}
            >
              <MyIcon name={'common/closeLight'} color={'myGray.600'} w={'16px'} />
            </Flex>
          </Flex>
        </Flex>
      </Box>

      {/* header control */}
      {!singleQuote &&
        (datasetDataList.length > 0 ||
          (canShowSourceActions && Boolean(mediaType) && allMediaChunkList.length > 0)) && (
          <Flex
            w={'full'}
            h={'56px'}
            px={4}
            gap={3}
            alignItems={'center'}
            borderBottom={'1px solid'}
            borderColor={'myGray.150'}
          >
            {/* 引用序号 */}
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

            {isDeleted ? (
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

            {/* 检索按钮 */}
            <Flex gap={'8px'}>
              <NavButton
                direction="up"
                isDisabled={quoteIndex === 0}
                onClick={() => {
                  const nextIndex = quoteIndex - 1;
                  setQuoteIndex(nextIndex);
                  if (mediaType) {
                    const nextItem = filterResults[nextIndex];
                    if (nextItem) resumeFollowAndScrollToTop(nextItem.id);
                    triggerMediaPlay();
                  }
                }}
              />
              <NavButton
                direction="down"
                isDisabled={quoteIndex === filterResults.length - 1}
                onClick={() => {
                  const nextIndex = quoteIndex + 1;
                  setQuoteIndex(nextIndex);
                  if (mediaType) {
                    const nextItem = filterResults[nextIndex];
                    if (nextItem) resumeFollowAndScrollToTop(nextItem.id);
                    triggerMediaPlay();
                  }
                }}
              />
            </Flex>
          </Flex>
        )}

      {/* 音视频集合顶部固定完整播放器：全片进度条 + 全部分段轴（已引用蓝色高亮、未引用置灰），支持点击精准跳播 */}
      {canShowSourceActions &&
        !isInitialLoading &&
        !isCollectionDeleted &&
        mediaType &&
        activeMediaSegmentId && (
          <Box px={4} pt={3} pb={3}>
            <MediaSegmentPlayer
              key={collectionId}
              mediaType={mediaType}
              mode={'full'}
              collectionId={collectionId}
              sourceAuth={mediaSourceAuth}
              canDownloadSource={canShowSourceActions}
              segments={isInitialLoading && !singleQuote ? [] : mediaSegments}
              activeSegmentId={activeMediaSegmentId}
              onSelectSegment={handleSelectMediaSegment}
              onActiveSegmentChange={handleActiveMediaSegmentChange}
              playTrigger={mediaPlayTrigger}
              onPlayingChange={setIsMediaPlaying}
              hideHeader
            />
          </Box>
        )}

      {/* quote list */}
      {isMediaListVisible ? (
        <MyBox
          flex={'1 0 0'}
          h={0}
          minH={0}
          position={'relative'}
          overflow={'hidden'}
          isLoading={isInitialLoading}
        >
          <ScrollData ScrollContainerRef={mediaScrollRef} px={'16px'} pt={0} pb={'12px'}>
            <Flex
              flexDir={'column'}
              gap={'4px'}
              bg={'#FBFBFC'}
              borderRadius={'8px'}
              px={'12px'}
              py={'8px'}
            >
              {allMediaChunkList.map((item) => {
                const isCited = item.quoteIndex >= 0;
                const isSelected = activeMediaSegmentId === item.id;
                const textColor = isSelected ? '#2B5FD9' : isCited ? '#111824' : '#667085';
                return (
                  <Flex
                    key={item.id}
                    ref={(el: HTMLDivElement | null) => {
                      mediaHitRefs.current[item.id] = el;
                      itemRefs.current.set(item.id, el);
                    }}
                    alignItems={'center'}
                    gap={'8px'}
                    px={'12px'}
                    py={'10px'}
                    borderRadius={'8px'}
                    bg={isSelected ? '#F0F4FF' : 'transparent'}
                    cursor={'pointer'}
                    transition={'background-color 0.15s'}
                    _hover={
                      isSelected
                        ? undefined
                        : {
                            bg: 'rgba(17, 24, 36, 0.05)'
                          }
                    }
                    onClick={() => {
                      if (isCited) {
                        setQuoteIndex(item.quoteIndex);
                      } else {
                        setSelectedUncitedMedia({ sourceKey: mediaSourceKey, id: item.id });
                      }
                      resumeFollowWithoutScroll(item.id);
                      triggerMediaPlay();
                    }}
                  >
                    <Box flex={1} minW={0}>
                      <Box
                        fontSize={'14px'}
                        lineHeight={'20px'}
                        fontWeight={isSelected || isCited ? '500' : '400'}
                        color={textColor}
                        className={'textEllipsis'}
                      >
                        {item.meta.title || `${item.meta.startTime} - ${item.meta.endTime}`}
                      </Box>
                    </Box>
                    <Box
                      color={textColor}
                      fontSize={'12px'}
                      lineHeight={'16px'}
                      fontWeight={'500'}
                      letterSpacing={'0.5px'}
                      flexShrink={0}
                    >
                      {item.meta.startTime} - {item.meta.endTime}
                    </Box>
                  </Flex>
                );
              })}
            </Flex>
          </ScrollData>
        </MyBox>
      ) : isLoading || formatedDataList.length > 0 ? (
        <MyBox
          flex={'1 0 0'}
          h={0}
          minH={0}
          position={'relative'}
          overflow={'hidden'}
          isLoading={isInitialLoading}
        >
          <ScrollData p={'12px'}>
            <Flex flexDir={'column'} gap={'12px'}>
              {formatedDataList.map((item) => (
                <CollectionQuoteItem
                  key={item._id}
                  quoteRefs={itemRefs as React.MutableRefObject<Map<string, HTMLDivElement | null>>}
                  quoteIndex={item.quoteIndex}
                  setQuoteIndex={setQuoteIndex}
                  refreshList={() => loadInitData({ scrollWhenFinish: false, refresh: true })}
                  updated={item.updated}
                  isCurrentSelected={item.isCurrentSelected}
                  q={item.q}
                  a={item.a}
                  dataId={item._id}
                  collectionId={collectionId}
                  canEdit={!!userInfo && !!datasetData?.permission?.hasWritePer}
                  alwaysShowCopy={singleQuote}
                />
              ))}
            </Flex>
          </ScrollData>
        </MyBox>
      ) : (
        <Flex
          flex={'1 0 0'}
          flexDirection={'column'}
          gap={1}
          justifyContent={'center'}
          alignItems={'center'}
        >
          <Box border={'1px dashed'} borderColor={'myGray.400'} p={2} borderRadius={'full'}>
            <MyIcon name="common/fileNotFound" />
          </Box>
          <Box fontSize={'sm'} color={'myGray.500'}>
            {t('chat:chat.quote.No Data')}
          </Box>
        </Flex>
      )}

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

export default CollectionReader;
