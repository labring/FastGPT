import React, { useState, useMemo, useCallback } from 'react';
import { Box, Card, IconButton, Flex, Button, Skeleton, SkeletonText } from '@chakra-ui/react';
import { getDatasetCollectionById } from '@/web/core/dataset/api/collection';
import { getDatasetDataList, delOneDatasetDataById } from '@/web/core/dataset/api/data';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useRouter } from 'next/router';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyInput from '@/components/MyInput';
import InputDataModal from './components/InputDataModal';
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

  const onDeleteOneData = useMemoizedFn(async (dataId: string) => {
    try {
      await delOneDatasetDataById(dataId);
      setDatasetDataList((prev) => {
        return prev.filter((data) => data._id !== dataId);
      });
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

          <Button
            variant={'whitePrimary'}
            size={['sm', 'md']}
            isDisabled={!collection}
            isLoading={isExportChunksLoading}
            onClick={() => {
              if (!collection?._id) return;
              onExportAllChunks(collection._id);
            }}
          >
            {t('dataset:collection.export_all_chunks')}
          </Button>

          {datasetDetail.type !== 'websiteDataset' &&
            !!collection?.chunkSize &&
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
          {canWrite && !isImageCollection && (
            <Button
              ml={2}
              variant={'whitePrimary'}
              size={['sm', 'md']}
              isDisabled={!collection}
              onClick={() => {
                setEditDataId('');
              }}
            >
              {t('common:dataset.Insert Data')}
            </Button>
          )}
          {canWrite && isImageCollection && (
            <Button
              ml={2}
              variant={'whitePrimary'}
              size={['sm', 'md']}
              isDisabled={!collection}
              onClick={openInsertImagesModal}
            >
              {t('dataset:insert_images')}
            </Button>
          )}
        </Flex>
        <Box justifyContent={'center'} px={6} pos={'relative'} w={'100%'}>
          <MyDivider my={'17px'} w={'100%'} />
        </Box>
        <Flex alignItems={'center'} px={6} pb={4}>
          <Flex alignItems={'center'} color={'myGray.500'}>
            <MyIcon name="common/list" mr={2} w={'18px'} />
            <Box as={'span'} fontSize={['sm', '14px']} fontWeight={'500'}>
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
          <Box flex={1} mr={1} />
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
            w={['200px', '300px']}
            placeholder={t('common:core.dataset.data.Search data placeholder')}
            value={searchText}
            onChange={(e) => {
              setSearchText(e.target.value);
            }}
          />
        </Flex>
        {/* data */}
        <ScrollData px={5} pb={5} showPaginationTip={!showSkeleton}>
          <Flex flexDir={'column'} gap={2}>
            {showSkeleton &&
              Array.from({ length: 3 }, (_, index) => (
                <Card
                  key={index}
                  p={3}
                  boxShadow="none"
                  bg={index % 2 === 1 ? 'myGray.50' : 'blue.50'}
                  border="sm"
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

              return (
                <Card
                  key={item._id}
                  cursor={canModify ? 'pointer' : 'default'}
                  p={3}
                  userSelect={'none'}
                  boxShadow={'none'}
                  bg={index % 2 === 1 ? 'myGray.50' : 'blue.50'}
                  border={'sm'}
                  position={'relative'}
                  overflow={'hidden'}
                  _hover={{
                    borderColor: canModify ? 'blue.600' : undefined,
                    boxShadow: canModify ? 'lg' : 'none',
                    '& .header': { visibility: 'visible' },
                    '& .footer': { visibility: 'visible' },
                    bg: index % 2 === 1 ? 'myGray.200' : 'blue.100'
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
                    setEditDataId(item._id);
                  }}
                >
                  {/* Data tag */}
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
                      mr={2}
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

                    {canWrite && canModify && (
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
      </Flex>

      {editDataId !== undefined && collection && (
        <InputDataModal
          collectionId={collection._id}
          dataId={editDataId}
          onClose={() => setEditDataId(undefined)}
          onSuccess={(data: any) => {
            if (editDataId === '') {
              refreshList();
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
          }}
        />
      )}
      {errorModalId && collection && (
        <TrainingStates
          defaultTab={collection?.hasError ? 'errors' : 'states'}
          collectionId={errorModalId}
          permission={collection.permission}
          onClose={() => {
            setErrorModalId('');
            refreshList();
            reloadCollection();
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
