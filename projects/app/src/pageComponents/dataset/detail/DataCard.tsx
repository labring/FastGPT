import React, { useState, useMemo, useCallback, useRef } from 'react';
import { Box, Card, IconButton, Flex, Button, Skeleton, SkeletonText } from '@chakra-ui/react';
import { getDatasetCollectionById } from '@/web/core/dataset/api/collection';
import {
  getDatasetCollectionMediaTimeline,
  getDatasetDataList,
  delOneDatasetDataById
} from '@/web/core/dataset/api/data';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useRouter } from 'next/router';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyInput from '@/components/MyInput';
import InputDataModal from './components/InputDataModal';
import {
  formatMediaTimeRange,
  isMediaCollectionType,
  parseDatasetDataMediaMeta
} from '@fastgpt/global/core/dataset/utils';
import { MAX_DATASET_MEDIA_TIMELINE_SEGMENTS } from '@fastgpt/global/openapi/core/dataset/data/api';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MediaSegmentPlayer from '@/components/core/dataset/MediaSegmentPlayer';
import { pauseAllMediaPlayers } from '@/components/core/dataset/MediaSegmentPlayer/audioStore';
import { useMediaSegmentAutoFollow } from '@/components/core/dataset/MediaSegmentPlayer/useMediaSegmentAutoFollow';
import { useMediaCollectionPlayback } from '@/components/core/dataset/MediaSegmentPlayer/useMediaCollectionPlayback';
import type { MediaSegmentItem } from '@fastgpt/global/core/dataset/mediaTimeline';
import RawSourceBox from '@/components/core/dataset/RawSourceBox';
import { getCollectionSourceData } from '@fastgpt/global/core/dataset/collection/utils';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import { DatasetPageContext } from '@/web/core/dataset/context/datasetPageContext';
import { useContextSelector } from 'use-context-selector';
import MyTag from '@fastgpt/web/components/common/Tag/index';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import TagsPopOver from './CollectionCard/TagsPopOver';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import MyDivider from '@fastgpt/web/components/common/MyDivider';
import Markdown from '@/components/Markdown';
import { useBoolean, useMemoizedFn } from 'ahooks';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { TabEnum } from './NavBar';
import {
  DatasetCollectionTypeEnum,
  ImportDataSourceEnum
} from '@fastgpt/global/core/dataset/constants';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import TrainingStates from './CollectionCard/TrainingStates';
import { getTextValidLength } from '@fastgpt/global/common/string/utils';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';
import { formatFileSize } from '@fastgpt/global/common/file/tools';
import MyImage from '@fastgpt/web/components/common/Image/MyImage';
import dynamic from 'next/dynamic';
import { downloadFetch } from '@/web/common/system/utils';
import {
  canOpenCollectionTrainingStates,
  getCollectionTrainingStatusColorSchema,
  getCollectionTrainingStatusText
} from '@/web/core/dataset/trainingStatus';
import { getDatasetDataIndexStatusMapData } from '@fastgpt/global/core/dataset/data/constants';
import { useIndexingDataRefresh } from '@/web/core/dataset/hooks/useIndexingDataRefresh';
import {
  isDatasetDataEditableStatus,
  isDatasetDataProcessing
} from '@fastgpt/global/core/dataset/data/utils';

const InsertImagesModal = dynamic(() => import('./data/InsertImageModal'), {
  ssr: false
});

const DataCard = () => {
  const router = useRouter();
  const { isPc } = useSystem();
  const { feConfigs } = useSystemStore();

  const { collectionId = '' } = router.query as {
    collectionId: string;
    datasetId: string;
  };
  const datasetDetail = useContextSelector(DatasetPageContext, (v) => v.datasetDetail);
  const datasetId = useContextSelector(DatasetPageContext, (v) => v.datasetId);

  const { t } = useSafeTranslation();
  const [searchText, setSearchText] = useState('');
  const [errorModalId, setErrorModalId] = useState('');
  const { toast } = useToast();

  const scrollParams = useMemo(
    () => ({
      collectionId,
      searchText
    }),
    [collectionId, searchText]
  );
  const EmptyTipDom = useMemo(
    () => <EmptyTip text={t('common:core.dataset.data.Empty Tip')} />,
    [t]
  );
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const loadDataList = useCallback(async (...args: Parameters<typeof getDatasetDataList>) => {
    try {
      return await getDatasetDataList(...args);
    } finally {
      setIsInitialLoading(false);
    }
  }, []);
  const {
    data: datasetDataList,
    isLoading,
    ScrollData,
    total,
    setTotal,
    fetchData,
    refreshList,
    setData: setDatasetDataList
  } = useScrollPagination(loadDataList, {
    pageSize: 20,
    params: scrollParams,
    refreshDeps: [searchText, collectionId],
    EmptyTip: EmptyTipDom
  });
  const showSkeleton = isInitialLoading || (isLoading && datasetDataList.length === 0);
  useIndexingDataRefresh({
    collectionId,
    searchText,
    data: datasetDataList,
    setData: setDatasetDataList,
    setTotal
  });

  const [editDataId, setEditDataId] = useState<string>();
  const hasModalDataUpdatedRef = useRef(false);

  // Get collection info
  const { data: collection, runAsync: reloadCollection } = useRequest(
    () => getDatasetCollectionById(collectionId),
    {
      refreshDeps: [collectionId],
      manual: false,
      onError: () => {
        router.replace({
          query: {
            datasetId
          }
        });
      }
    }
  );

  const canWrite = useMemo(() => datasetDetail.permission.hasWritePer, [datasetDetail]);
  const collectionTrainingStatus = useMemo(() => {
    if (!collection) return;
    return {
      text: getCollectionTrainingStatusText(collection),
      colorSchema: getCollectionTrainingStatusColorSchema(collection),
      canOpen: canOpenCollectionTrainingStates(collection)
    };
  }, [collection]);

  const [
    isInsertImagesModalOpen,
    { setTrue: openInsertImagesModal, setFalse: closeInsertImagesModal }
  ] = useBoolean();
  const isImageCollection = collection?.type === DatasetCollectionTypeEnum.images;
  const isVideoCollection = collection?.type === DatasetCollectionTypeEnum.video;
  const isAudioCollection = collection?.type === DatasetCollectionTypeEnum.audio;
  const isMediaCollection = isMediaCollectionType(collection?.type);
  const [activeMediaSegmentState, setActiveMediaSegmentState] = useState<{
    collectionId: string;
    segmentId?: string;
  }>({ collectionId });
  const activeMediaSegmentId =
    activeMediaSegmentState.collectionId === collectionId
      ? activeMediaSegmentState.segmentId
      : undefined;
  const setActiveMediaSegmentId = useCallback(
    (segmentId?: string) => {
      setActiveMediaSegmentState({ collectionId, segmentId });
    },
    [collectionId]
  );
  const {
    mediaPlayTrigger,
    triggerMediaPlay,
    mediaPauseTrigger,
    triggerMediaPause,
    isMediaPlaying,
    setIsMediaPlaying
  } = useMediaCollectionPlayback(collectionId);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const chunkScrollRef = useRef<HTMLDivElement>(null);
  const getChunkCardElement = useCallback((segmentId: string) => cardRefs.current[segmentId], []);

  const [mediaTimelineState, setMediaTimelineState] = useState<{
    collectionId: string;
    segments: MediaSegmentItem[];
    total: number;
    truncated: boolean;
    status: 'idle' | 'loaded' | 'error';
  }>({ collectionId: '', segments: [], total: 0, truncated: false, status: 'idle' });
  const mediaTimelineVersionRef = useRef(0);

  const toMediaSegmentItem = useCallback(
    (
      item: { _id: string; chunkIndex?: number; metadata?: Record<string, any> },
      fallbackIdx: number
    ): MediaSegmentItem | null => {
      const meta = parseDatasetDataMediaMeta(item.metadata);
      if (!meta) return null;
      return {
        id: item._id,
        chunkIndex: typeof item.chunkIndex === 'number' ? item.chunkIndex : fallbackIdx,
        startSeconds: meta.startSeconds,
        endSeconds: meta.endSeconds,
        title: meta.title
      };
    },
    []
  );

  const timelineSyncCount =
    isMediaCollection &&
    !searchText &&
    mediaTimelineState.collectionId === collection?._id &&
    mediaTimelineState.status === 'loaded' &&
    total > mediaTimelineState.total
      ? total
      : 0;

  // 单次轻量时间轴投影请求（仅 _id / chunkIndex / metadata），独立于下方正文分页与搜索过滤，
  // 避免长文件反复翻页拉取完整正文与索引；超限时返回 total/truncated 并在页面明确提示。
  const { runAsync: reloadMediaTimeline } = useRequest(
    async () => {
      if (!isMediaCollection || !collection?._id) return null;
      const targetCollectionId = collection._id;
      const requestVersion = ++mediaTimelineVersionRef.current;

      const res = await getDatasetCollectionMediaTimeline({
        collectionId: targetCollectionId
      });
      if (requestVersion !== mediaTimelineVersionRef.current) return null;

      const segments = (res.list || [])
        .map((item, idx) => toMediaSegmentItem(item, idx))
        .filter((item): item is MediaSegmentItem => item !== null);
      return {
        collectionId: targetCollectionId,
        segments,
        total: res.total,
        truncated: res.truncated
      };
    },
    {
      manual: false,
      ready: Boolean(isMediaCollection && collection?._id),
      refreshDeps: [collection?._id, isMediaCollection, timelineSyncCount],
      errorToast: '',
      onSuccess: (result) => {
        if (!result) return;
        setMediaTimelineState({
          collectionId: result.collectionId,
          segments: result.segments,
          total: result.total,
          truncated: result.truncated,
          status: 'loaded'
        });
      },
      onError: () => {
        if (!collection?._id) return;
        setMediaTimelineState({
          collectionId: collection._id,
          segments: [],
          total: 0,
          truncated: false,
          status: 'error'
        });
      }
    }
  );

  const mediaSegments = useMemo<MediaSegmentItem[]>(() => {
    if (!isMediaCollection) return [];
    if (
      mediaTimelineState.collectionId === collectionId &&
      mediaTimelineState.status === 'loaded'
    ) {
      return mediaTimelineState.segments;
    }
    if (mediaTimelineState.collectionId === collectionId && mediaTimelineState.status === 'error') {
      return datasetDataList
        .map((item, idx) => toMediaSegmentItem(item, idx))
        .filter((item): item is MediaSegmentItem => item !== null);
    }
    return [];
  }, [collectionId, datasetDataList, isMediaCollection, mediaTimelineState, toMediaSegmentItem]);

  const effectiveActiveMediaSegmentId = activeMediaSegmentId ?? mediaSegments[0]?.id;

  const ensureMediaSegmentLoaded = useCallback(
    (segmentId: string) => {
      if (!isMediaCollection || searchText.trim()) return;
      if (datasetDataList.some((item) => item._id === segmentId)) return;
      if (datasetDataList.length >= total) return;
      if (!mediaSegments.some((seg) => seg.id === segmentId)) return;
      void fetchData({ init: false });
    },
    [datasetDataList, fetchData, isMediaCollection, mediaSegments, searchText, total]
  );

  const { resumeFollowAndScrollToTop, resumeFollowWithoutScroll } = useMediaSegmentAutoFollow({
    scrollContainerRef: chunkScrollRef,
    getItemElement: getChunkCardElement,
    enabled: isMediaCollection,
    isPlaying: isMediaPlaying,
    activeSegmentId: effectiveActiveMediaSegmentId,
    resetKey: collectionId,
    ensureSegmentLoaded: ensureMediaSegmentLoaded,
    loadedItemCount: datasetDataList.length
  });

  const handleToggleChunkPlay = useCallback(
    (segmentId: string) => {
      if (isMediaPlaying && effectiveActiveMediaSegmentId === segmentId) {
        triggerMediaPause();
        return;
      }
      setActiveMediaSegmentId(segmentId);
      resumeFollowWithoutScroll(segmentId);
      triggerMediaPlay();
    },
    [
      effectiveActiveMediaSegmentId,
      isMediaPlaying,
      resumeFollowWithoutScroll,
      setActiveMediaSegmentId,
      triggerMediaPause,
      triggerMediaPlay
    ]
  );

  const handleSelectMediaSegment = useCallback(
    (segmentId: string) => {
      setActiveMediaSegmentId(segmentId);
      resumeFollowAndScrollToTop(segmentId);
    },
    [resumeFollowAndScrollToTop, setActiveMediaSegmentId]
  );

  const onDeleteOneData = useMemoizedFn(async (dataId: string) => {
    try {
      await delOneDatasetDataById(dataId);
      setDatasetDataList((prev) => {
        return prev.filter((data) => data._id !== dataId);
      });
      setMediaTimelineState((prev) =>
        prev.collectionId === collectionId
          ? {
              ...prev,
              segments: prev.segments.filter((seg) => seg.id !== dataId)
            }
          : prev
      );
      toast({
        title: t('common:delete_success'),
        status: 'success'
      });
    } catch (error) {
      toast({
        title: getErrText(error),
        status: 'error'
      });
    }
  });

  const { runAsync: onExportAllChunks, loading: isExportChunksLoading } = useRequest(
    async (collectionId: string) => {
      await downloadFetch({
        url: '/api/core/dataset/collection/export',
        filename: `${collection?.name}.xlsx`,
        body: {
          collectionId
        }
      });
    },
    {
      manual: true
    }
  );

  const chunkListNode = (
    <ScrollData
      ScrollContainerRef={chunkScrollRef}
      flex={isVideoCollection ? undefined : '1 0 0'}
      h={isVideoCollection ? { base: 'auto', md: '100%' } : undefined}
      minH={0}
      px={isVideoCollection ? 0 : isAudioCollection ? 6 : 5}
      pb={isVideoCollection ? 0 : 5}
      showPaginationTip={!showSkeleton}
    >
      <Flex flexDir={'column'} gap={isMediaCollection ? '12px' : 2}>
        {showSkeleton &&
          Array.from({ length: 3 }, (_, index) => (
            <Card
              key={index}
              p={3}
              boxShadow="none"
              bg={isMediaCollection ? '#F7F8FA' : index % 2 === 1 ? 'myGray.50' : 'blue.50'}
              border={isMediaCollection ? '1px solid #E8EBF0' : 'sm'}
              borderRadius={isMediaCollection ? '8px' : undefined}
              aria-hidden="true"
            >
              <Flex justifyContent="space-between" mb={4}>
                <Skeleton w={16} h={4} borderRadius="sm" />
                <Skeleton w={20} h={5} borderRadius="sm" />
              </Flex>
              <SkeletonText noOfLines={3} spacing={3} skeletonHeight={3} />
            </Card>
          ))}
        {datasetDataList.map((item, index) => {
          // 索引中、待重建、重建中和高版本未知状态的数据只读，避免与 worker 写入竞争；失败数据可编辑和删除。
          const isIndexing = isDatasetDataProcessing(item.indexStatus);
          const canModify = isDatasetDataEditableStatus(item.indexStatus);
          const indexStatusInfo = getDatasetDataIndexStatusMapData(item.indexStatus);
          const indexStatusLabel = t(indexStatusInfo.label);
          // collection 元数据首帧尚未返回时，允许按分块自身媒体 metadata 渲染，避免短暂闪出原始时间戳文本。
          const mediaMeta =
            !collection || isMediaCollection ? parseDatasetDataMediaMeta(item.metadata) : undefined;
          const isChunkPlaying =
            isMediaCollection && isMediaPlaying && effectiveActiveMediaSegmentId === item._id;
          // 音视频分块与原文件时间轴强绑定，按设计不允许删除单个分块。
          const canDeleteChunk = canWrite && canModify && !isMediaCollection && !mediaMeta;

          return (
            <Card
              key={item._id}
              ref={(el: HTMLDivElement | null) => {
                cardRefs.current[item._id] = el;
              }}
              cursor={canModify ? 'pointer' : 'default'}
              p={3}
              userSelect={'none'}
              boxShadow={'none'}
              bg={mediaMeta ? '#F7F8FA' : index % 2 === 1 ? 'myGray.50' : 'blue.50'}
              border={mediaMeta ? '1px solid #E8EBF0' : 'sm'}
              borderRadius={mediaMeta ? '8px' : undefined}
              position={'relative'}
              overflow={'hidden'}
              _hover={{
                borderColor: canModify ? 'blue.600' : undefined,
                boxShadow: canModify ? 'lg' : 'none',
                '& .header': { visibility: 'visible' },
                '& .footer': { visibility: 'visible' },
                bg: mediaMeta ? '#F0F2F5' : index % 2 === 1 ? 'myGray.200' : 'blue.100'
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (isIndexing) {
                  toast({
                    title: t('dataset:data_indexing_cannot_modify'),
                    status: 'warning'
                  });
                  return;
                }
                if (!canModify) return;
                if (isMediaCollection) {
                  pauseAllMediaPlayers();
                }
                setEditDataId(item._id);
              }}
            >
              {mediaMeta && (
                <Flex alignItems={'center'} gap={'8px'} mb={2}>
                  <Box
                    as={'button'}
                    type={'button'}
                    display={'inline-flex'}
                    alignItems={'center'}
                    h={'20px'}
                    gap={'4px'}
                    px={'8px'}
                    py={'2px'}
                    borderRadius={'4px'}
                    bg={isChunkPlaying ? '#3370FF' : '#F0F4FF'}
                    color={isChunkPlaying ? 'white' : '#2B5FD9'}
                    fontSize={'12px'}
                    fontWeight={'500'}
                    lineHeight={'16px'}
                    letterSpacing={'0.5px'}
                    flexShrink={0}
                    transition={'background-color 0.15s ease, color 0.15s ease'}
                    _hover={{ bg: '#3370FF', color: 'white' }}
                    onClick={(e: React.MouseEvent) => {
                      e.stopPropagation();
                      handleToggleChunkPlay(item._id);
                    }}
                  >
                    <Flex
                      w={'16px'}
                      h={'16px'}
                      alignItems={'center'}
                      justifyContent={'center'}
                      flexShrink={0}
                    >
                      <MyIcon
                        name={
                          isChunkPlaying ? 'core/dataset/media/pause' : 'core/dataset/media/play'
                        }
                        w={isChunkPlaying ? '14px' : '16px'}
                        h={isChunkPlaying ? '14px' : '16px'}
                      />
                    </Flex>
                    <Box as={'span'} whiteSpace={'nowrap'}>
                      {isChunkPlaying ? t('common:media_pause') : t('common:media_play')}
                    </Box>
                    <Box
                      as={'span'}
                      whiteSpace={'nowrap'}
                      sx={{ fontVariantNumeric: 'tabular-nums' }}
                    >
                      {formatMediaTimeRange({
                        startSeconds: mediaMeta.startSeconds,
                        endSeconds: mediaMeta.endSeconds
                      })}
                    </Box>
                  </Box>
                  {mediaMeta.title && (
                    <MyTooltip
                      label={mediaMeta.title}
                      showOnlyWhenOverflow
                      shouldWrapChildren={false}
                    >
                      <Box
                        flex={1}
                        minW={0}
                        fontSize={'14px'}
                        fontWeight={'500'}
                        lineHeight={'20px'}
                        color={'#111824'}
                        noOfLines={1}
                      >
                        {mediaMeta.title}
                      </Box>
                    </MyTooltip>
                  )}
                  <MyTag
                    ml={'auto'}
                    flexShrink={0}
                    px={2}
                    type="fill"
                    borderRadius={'sm'}
                    colorSchema={indexStatusInfo.colorSchema}
                  >
                    {indexStatusLabel}
                  </MyTag>
                </Flex>
              )}
              {/* Data tag（音视频分块已在上方行内展示播放按钮、标题与索引状态，避免绝对定位错位与遮挡） */}
              {!mediaMeta && (
                <>
                  <Flex
                    position={'absolute'}
                    zIndex={1}
                    alignItems={'center'}
                    visibility={'hidden'}
                    className="header"
                  >
                    <MyTag
                      px={2}
                      type="borderFill"
                      borderRadius={'sm'}
                      border={'1px'}
                      color={'myGray.200'}
                      bg={'white'}
                      fontWeight={'500'}
                    >
                      <Box color={'blue.600'}>
                        #{typeof item.chunkIndex === 'number' ? item.chunkIndex + 1 : '-'}
                      </Box>
                      <Box
                        ml={1.5}
                        className={'textEllipsis'}
                        fontSize={'mini'}
                        textAlign={'right'}
                        color={'myGray.500'}
                      >
                        ID:{item._id}
                      </Box>
                    </MyTag>
                  </Flex>

                  {/* Index status */}
                  <Flex position={'absolute'} zIndex={1} top={2} right={2}>
                    <MyTag
                      px={2}
                      type="fill"
                      borderRadius={'sm'}
                      colorSchema={indexStatusInfo.colorSchema}
                    >
                      {indexStatusLabel}
                    </MyTag>
                  </Flex>
                </>
              )}

              {/* Data content */}
              {item.imagePreviewUrl ? (
                <Box display={['block', 'flex']} alignItems={'center'} gap={[3, 6]}>
                  <Box flex="1 0 0">
                    <MyImage
                      src={item.imagePreviewUrl}
                      alt={''}
                      w={'100%'}
                      h="100%"
                      maxH={'300px'}
                      objectFit="contain"
                    />
                  </Box>
                  <Box flex="1 0 0" maxH={'300px'} overflow={'hidden'} fontSize="sm">
                    <Markdown source={item.q} isDisabled />
                  </Box>
                </Box>
              ) : (
                <Box wordBreak={'break-all'} fontSize={'sm'}>
                  <Markdown source={item.q} isDisabled />
                  {!!item.a && (
                    <>
                      <MyDivider />
                      <Markdown source={item.a} isDisabled />
                    </>
                  )}
                </Box>
              )}

              {/* Footer */}
              <Flex
                className="footer"
                position={'absolute'}
                bottom={2}
                right={2}
                zIndex={2}
                overflow={'hidden'}
                alignItems={'flex-end'}
                visibility={'hidden'}
                fontSize={'mini'}
              >
                <Flex
                  alignItems={'center'}
                  bg={'white'}
                  color={'myGray.600'}
                  borderRadius={'sm'}
                  border={'1px'}
                  borderColor={'myGray.200'}
                  h={'24px'}
                  px={2}
                  fontSize={'mini'}
                  boxShadow={'1'}
                  py={1}
                  mr={canDeleteChunk ? 2 : 0}
                >
                  {item.imageSize ? (
                    <>{formatFileSize(item.imageSize)}</>
                  ) : (
                    <>
                      <MyIcon
                        bg={'white'}
                        color={'myGray.600'}
                        borderRadius={'sm'}
                        border={'1px'}
                        borderColor={'myGray.200'}
                        name="common/text/t"
                        w={'14px'}
                        mr={1}
                      />
                      {getTextValidLength((item?.q || '') + (item?.a || ''))}
                    </>
                  )}
                </Flex>

                {/* 原始文件页码：与字符数 chip 同款样式；无值不渲染 */}
                {item.pageStart !== null &&
                  item.pageStart !== undefined &&
                  item.pageEnd !== null &&
                  item.pageEnd !== undefined && (
                    <Flex
                      alignItems={'center'}
                      bg={'white'}
                      color={'myGray.600'}
                      borderRadius={'sm'}
                      border={'1px'}
                      borderColor={'myGray.200'}
                      h={'24px'}
                      px={2}
                      fontSize={'mini'}
                      boxShadow={'1'}
                      py={1}
                      mr={2}
                    >
                      {item.pageStart === item.pageEnd
                        ? t('dataset:chunk_page', {
                            pageStart: item.pageStart,
                            pageEnd: item.pageEnd
                          })
                        : t('dataset:chunk_page_range', {
                            pageStart: item.pageStart,
                            pageEnd: item.pageEnd
                          })}
                    </Flex>
                  )}

                {canDeleteChunk && (
                  <PopoverConfirm
                    Trigger={
                      <IconButton
                        display={'flex'}
                        p={1}
                        boxShadow={'1'}
                        icon={<MyIcon name={'common/trash'} w={'14px'} />}
                        variant={'whiteDanger'}
                        size={'xsSquare'}
                        aria-label={''}
                        onClick={(e) => {
                          e.stopPropagation();
                        }}
                      />
                    }
                    content={t('common:dataset.Confirm to delete the data')}
                    type="delete"
                    onConfirm={() => onDeleteOneData(item._id)}
                  />
                )}
              </Flex>
            </Card>
          );
        })}
      </Flex>
    </ScrollData>
  );

  return (
    <MyBox py={[1, 0]} h={'100%'}>
      <Flex flexDirection={'column'} h={'100%'}>
        {/* Header */}
        <Flex alignItems={'center'} px={6}>
          <Box flex={'1 0 0'} mr={[3, 5]} alignItems={'center'}>
            <Box
              className="textEllipsis"
              alignItems={'center'}
              gap={2}
              display={isPc ? 'flex' : ''}
            >
              {collection?._id && (
                <RawSourceBox
                  collectionType={collection.type}
                  collectionId={collection._id}
                  rawSourceId={getCollectionSourceData(collection).sourceId}
                  rawSourceName={getCollectionSourceData(collection).sourceName}
                  fontSize={['sm', 'md']}
                  color={'black'}
                  textDecoration={'none'}
                />
              )}
            </Box>
            {feConfigs?.isPlus && !!collection?.tags?.length && (
              <Box mt={'6px'} w={'100%'} minW={0}>
                <TagsPopOver currentCollection={collection} />
              </Box>
            )}
          </Box>

          {!!collection && !isMediaCollection && (
            <Button
              variant={'whitePrimary'}
              size={['sm', 'md']}
              isLoading={isExportChunksLoading}
              onClick={() => {
                onExportAllChunks(collection._id);
              }}
            >
              {t('dataset:collection.export_all_chunks')}
            </Button>
          )}

          {!!collection &&
            !isMediaCollection &&
            datasetDetail.type !== 'websiteDataset' &&
            !!collection.chunkSize &&
            collection.permission?.hasWritePer && (
              <Button
                ml={2}
                variant={'whitePrimary'}
                size={['sm', 'md']}
                onClick={() => {
                  router.push({
                    query: {
                      datasetId,
                      currentTab: TabEnum.import,
                      source: ImportDataSourceEnum.reTraining,
                      collectionId
                    }
                  });
                }}
              >
                {t('dataset:retain_collection')}
              </Button>
            )}
          {!!collection && canWrite && !isImageCollection && !isMediaCollection && (
            <Button
              ml={2}
              variant={'whitePrimary'}
              size={['sm', 'md']}
              onClick={() => {
                setEditDataId('');
              }}
            >
              {t('common:dataset.Insert Data')}
            </Button>
          )}
          {!!collection && canWrite && isImageCollection && (
            <Button
              ml={2}
              variant={'whitePrimary'}
              size={['sm', 'md']}
              onClick={openInsertImagesModal}
            >
              {t('dataset:insert_images')}
            </Button>
          )}
        </Flex>
        <Box justifyContent={'center'} px={6} pos={'relative'} w={'100%'}>
          <MyDivider my={'17px'} w={'100%'} />
        </Box>
        <Flex
          alignItems={'center'}
          px={6}
          pb={4}
          gap={isVideoCollection ? { base: 2, md: '16px' } : 0}
        >
          <Flex
            alignItems={'center'}
            color={'myGray.500'}
            flex={isVideoCollection ? '1 0 0' : undefined}
            minW={0}
          >
            <MyIcon name="common/list" mr={2} w={'18px'} flexShrink={0} />
            <Box as={'span'} fontSize={['sm', '14px']} fontWeight={'500'} noOfLines={1}>
              {t('dataset:data_amount', {
                dataAmount: total,
                indexAmount: collection?.indexAmount ?? '-'
              })}
            </Box>
            {!!collectionTrainingStatus && (
              <MyTag
                type={'fill'}
                cursor={collectionTrainingStatus.canOpen ? 'pointer' : 'default'}
                rounded={'full'}
                ml={2}
                flexShrink={0}
                colorSchema={collectionTrainingStatus.colorSchema}
                onClick={() => {
                  if (!collectionTrainingStatus.canOpen) return;
                  setErrorModalId(collection?._id || '');
                }}
              >
                <Flex fontWeight={'medium'} alignItems={'center'} gap={1}>
                  {t(collectionTrainingStatus.text)}
                  {collectionTrainingStatus.canOpen && (
                    <MyIcon name={'common/maximize'} w={'11px'} />
                  )}
                </Flex>
              </MyTag>
            )}
          </Flex>
          {!isVideoCollection && <Box flex={1} mr={1} />}
          <Box
            flex={isVideoCollection ? { base: 'none', md: '1 0 0' } : undefined}
            w={isVideoCollection ? { base: '200px', sm: '300px', md: 'auto' } : ['200px', '300px']}
            minW={0}
          >
            <MyInput
              leftIcon={
                <MyIcon
                  name="common/searchLight"
                  position={'absolute'}
                  w={'14px'}
                  color={'myGray.600'}
                />
              }
              bg={'myGray.25'}
              borderColor={'myGray.200'}
              color={'myGray.500'}
              w={'100%'}
              placeholder={t('common:core.dataset.data.Search data placeholder')}
              value={searchText}
              onChange={(e) => {
                setSearchText(e.target.value);
              }}
            />
          </Box>
        </Flex>
        {isVideoCollection && collection?._id ? (
          <Flex
            flexDir={{ base: 'column', md: 'row' }}
            gap={'16px'}
            px={6}
            pb={5}
            flex={'1 0 0'}
            minH={0}
            overflowY={{ base: 'auto', md: 'hidden' }}
          >
            <Box
              flex={{ base: 'none', md: '1 0 0' }}
              minW={0}
              alignSelf={{ base: 'stretch', md: 'flex-start' }}
              overflow={'visible'}
            >
              <MediaSegmentPlayer
                key={collection._id}
                mediaType={'video'}
                mode={'full'}
                hideHeader
                adaptiveAspectRatio
                maxPortraitHeight={'calc(100vh - 270px)'}
                collectionId={collection._id}
                sourceName={getCollectionSourceData(collection).sourceName}
                segments={mediaSegments}
                activeSegmentId={effectiveActiveMediaSegmentId}
                onSelectSegment={handleSelectMediaSegment}
                onActiveSegmentChange={setActiveMediaSegmentId}
                playTrigger={mediaPlayTrigger}
                pauseTrigger={mediaPauseTrigger}
                onPlayingChange={setIsMediaPlaying}
              />
              {mediaTimelineState.collectionId === collection._id &&
                mediaTimelineState.truncated && (
                  <Flex
                    mt={2}
                    px={3}
                    py={1.5}
                    borderRadius={'6px'}
                    bg={'myGray.50'}
                    border={'1px solid'}
                    borderColor={'myGray.200'}
                    alignItems={'center'}
                    gap={1.5}
                    fontSize={'12px'}
                    color={'myGray.600'}
                  >
                    <MyIcon name={'common/info'} w={'14px'} color={'myGray.500'} flexShrink={0} />
                    <Box>
                      {t('dataset:media_timeline_truncated_tip', {
                        total: mediaTimelineState.total,
                        limit: MAX_DATASET_MEDIA_TIMELINE_SEGMENTS
                      })}
                    </Box>
                  </Flex>
                )}
            </Box>
            <Box
              flex={{ base: 'none', md: '1 0 0' }}
              minW={0}
              minH={{ base: '360px', md: 0 }}
              h={{ base: 'auto', md: '100%' }}
            >
              {chunkListNode}
            </Box>
          </Flex>
        ) : (
          <>
            {isAudioCollection && collection?._id && (
              <Box px={6} pb={4} flexShrink={0}>
                <MediaSegmentPlayer
                  key={collection._id}
                  mediaType={'audio'}
                  mode={'full'}
                  hideHeader
                  collectionId={collection._id}
                  sourceName={getCollectionSourceData(collection).sourceName}
                  segments={mediaSegments}
                  activeSegmentId={effectiveActiveMediaSegmentId}
                  onSelectSegment={handleSelectMediaSegment}
                  onActiveSegmentChange={setActiveMediaSegmentId}
                  playTrigger={mediaPlayTrigger}
                  pauseTrigger={mediaPauseTrigger}
                  onPlayingChange={setIsMediaPlaying}
                />
                {mediaTimelineState.collectionId === collection._id &&
                  mediaTimelineState.truncated && (
                    <Flex
                      mt={2}
                      px={3}
                      py={1.5}
                      borderRadius={'6px'}
                      bg={'myGray.50'}
                      border={'1px solid'}
                      borderColor={'myGray.200'}
                      alignItems={'center'}
                      gap={1.5}
                      fontSize={'12px'}
                      color={'myGray.600'}
                    >
                      <MyIcon name={'common/info'} w={'14px'} color={'myGray.500'} flexShrink={0} />
                      <Box>
                        {t('dataset:media_timeline_truncated_tip', {
                          total: mediaTimelineState.total,
                          limit: MAX_DATASET_MEDIA_TIMELINE_SEGMENTS
                        })}
                      </Box>
                    </Flex>
                  )}
              </Box>
            )}
            {chunkListNode}
          </>
        )}
      </Flex>

      {editDataId !== undefined && collection && (
        <InputDataModal
          collectionId={collection._id}
          dataId={editDataId}
          onClose={() => {
            setEditDataId(undefined);
            if (hasModalDataUpdatedRef.current) {
              hasModalDataUpdatedRef.current = false;
              reloadCollection();
            }
          }}
          onSuccess={(data: any) => {
            hasModalDataUpdatedRef.current = true;
            if (editDataId === '') {
              refreshList();
              if (isMediaCollection && collection?._id) {
                reloadMediaTimeline();
              }
              return;
            }
            setDatasetDataList((prev) => {
              return prev.map((item) => {
                if (item._id === editDataId) {
                  return {
                    ...item,
                    ...data
                  };
                }
                return item;
              });
            });
            if (data?.metadata) {
              setMediaTimelineState((prev) => {
                if (prev.collectionId !== collectionId) return prev;
                return {
                  ...prev,
                  segments: prev.segments.map((seg) => {
                    if (seg.id !== editDataId) return seg;
                    const updated = toMediaSegmentItem(
                      { _id: seg.id, chunkIndex: seg.chunkIndex, metadata: data.metadata },
                      seg.chunkIndex
                    );
                    return updated ?? seg;
                  })
                };
              });
            }
          }}
        />
      )}
      {errorModalId && collection && (
        <TrainingStates
          defaultTab={collection?.hasError ? 'errors' : 'states'}
          collectionId={errorModalId}
          collectionType={collection.type}
          permission={collection.permission}
          onClose={() => {
            setErrorModalId('');
            refreshList();
            reloadCollection();
            if (isMediaCollection && collection?._id) {
              reloadMediaTimeline();
            }
          }}
        />
      )}
      {isInsertImagesModalOpen && (
        <InsertImagesModal collectionId={collectionId} onClose={closeInsertImagesModal} />
      )}
    </MyBox>
  );
};

export default React.memo(DataCard);
