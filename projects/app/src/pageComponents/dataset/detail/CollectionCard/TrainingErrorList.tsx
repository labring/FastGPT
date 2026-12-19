import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import { Box, Button, Flex, Table, Tbody, Td, Th, Thead, Tr } from '@chakra-ui/react';
import type { DatasetCollectionTypeRead } from '@fastgpt/global/core/dataset/type';
import type {
  GetDatasetTrainingErrorBody,
  GetTrainingDataDetailResponse,
  GetTrainingErrorBody,
  TrainingErrorGroupType,
  TrainingErrorItemType,
  UpdateTrainingDataBody
} from '@fastgpt/global/openapi/core/dataset/training/api';
import type { Permission } from '@fastgpt/global/support/permission/controller';
import type { PaginationResponseType } from '@fastgpt/global/openapi/api';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import MyIconButton from '@fastgpt/web/components/common/Icon/button';
import MyBox from '@fastgpt/web/components/common/MyBox';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useScrollPagination } from '@fastgpt/web/hooks/useScrollPagination';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useMemoizedFn, useScroll, useThrottleEffect } from 'ahooks';
import { type MouseEvent, useEffect, useMemo, useRef, useState } from 'react';
import RawSourceBox from '@/components/core/dataset/RawSourceBox';
import {
  deleteTrainingData,
  getDatasetTrainingError,
  getTrainingDataDetail,
  getTrainingError,
  updateTrainingData
} from '@/web/core/dataset/api/training';
import { formatTrainingStageText } from '@/web/core/dataset/trainingStatus';
import { isKnownTrainingMode, isMediaCollectionType } from '@fastgpt/global/core/dataset/utils';
import TrainingErrorEditView from './TrainingErrorEditView';
import {
  canEditTrainingErrorItem,
  canRetryAllTrainingErrors,
  isRebuildTrainingMode
} from './trainingErrorUtils';

export type TrainingErrorScope =
  | { type: 'collection'; collectionId: string; collectionType?: DatasetCollectionTypeRead }
  | { type: 'dataset'; datasetId: string };

type TrainingErrorListItem = TrainingErrorItemType | TrainingErrorGroupType;
type TrainingErrorListParams = GetTrainingErrorBody | GetDatasetTrainingErrorBody;
type TrainingErrorListResponse = PaginationResponseType<TrainingErrorListItem>;
type TrainingErrorRequestParams =
  | Omit<GetTrainingErrorBody, 'pageNum' | 'offset' | 'pageSize'>
  | Omit<GetDatasetTrainingErrorBody, 'pageNum' | 'offset' | 'pageSize'>;
const datasetGroupItemPageSize = 5;

const ErrorMessage = ({ errorMsg }: { errorMsg?: string }) => {
  const { t } = useSafeTranslation();
  const text = errorMsg ? t(errorMsg) : '-';

  return (
    <MyTooltip shouldWrapChildren={false} placement={'bottom-start'} offset={[0, 10]} label={text}>
      <Box
        className="textEllipsis"
        display={'inline-block'}
        maxW={'100%'}
        verticalAlign={'middle'}
        color={'myGray.600'}
        fontSize={'12px'}
        lineHeight={'16px'}
      >
        {text}
      </Box>
    </MyTooltip>
  );
};

const TrainingStageText = ({ item }: { item: TrainingErrorItemType }) => {
  const { t } = useSafeTranslation();
  const text = formatTrainingStageText(item.mode, t);

  return (
    <Box
      className="textEllipsis"
      color={'myGray.900'}
      fontSize={'12px'}
      lineHeight={'16px'}
      whiteSpace={'nowrap'}
      maxW={'165px'}
    >
      {text}
    </Box>
  );
};

const ActionButtons = ({
  item,
  isMediaCollection = false,
  isRetryLoading,
  isEditLoading,
  isDeleteLoading,
  onRetry,
  onEdit,
  onDelete
}: {
  item: TrainingErrorItemType;
  isMediaCollection?: boolean;
  isRetryLoading: boolean;
  isEditLoading: boolean;
  isDeleteLoading: boolean;
  onRetry: (item: TrainingErrorItemType) => void;
  onEdit: (item: TrainingErrorItemType) => void;
  onDelete: (item: TrainingErrorItemType) => void;
}) => {
  const { t } = useSafeTranslation();
  const canOperate = isKnownTrainingMode(item.mode);

  return (
    <Flex alignItems={'center'} justifyContent={'center'} w={'100px'} gap={1}>
      {canOperate && (
        <>
          {!isMediaCollection && (
            <MyIconButton
              as="button"
              aria-label={t('dataset:dataset.ReTrain')}
              tip={t('dataset:dataset.ReTrain')}
              icon={'common/confirm/restoreTip'}
              w={7}
              h={7}
              hoverBg="primary.50"
              isLoading={isRetryLoading}
              aria-disabled={isRetryLoading}
              onClick={() => onRetry(item)}
            />
          )}
          {!isMediaCollection && canEditTrainingErrorItem(item.mode) && (
            <MyIconButton
              as="button"
              aria-label={t('dataset:dataset.Edit_Chunk')}
              tip={t('dataset:dataset.Edit_Chunk')}
              icon={'edit'}
              w={7}
              h={7}
              hoverBg="primary.50"
              isLoading={isEditLoading}
              aria-disabled={isEditLoading}
              onClick={() => onEdit(item)}
            />
          )}
          <MyIconButton
            as="button"
            aria-label={isMediaCollection ? t('common:Delete') : t('dataset:dataset.Delete_Chunk')}
            tip={isMediaCollection ? t('common:Delete') : t('dataset:dataset.Delete_Chunk')}
            icon={'delete'}
            w={7}
            h={7}
            hoverBg="red.50"
            hoverColor="red.600"
            isLoading={isDeleteLoading}
            aria-disabled={isDeleteLoading}
            onClick={() => onDelete(item)}
          />
        </>
      )}
    </Flex>
  );
};

const TrainingErrorList = ({
  scope,
  permission,
  onRefresh,
  onClose,
  showFooter = false,
  unknownErrorCount
}: {
  scope: TrainingErrorScope;
  permission: Permission;
  onRefresh?: () => void;
  onClose?: () => void;
  showFooter?: boolean;
  /** 父级（如集合训练进度弹窗）汇总的未知阶段异常计数，用于分页未拉全时提前拦截“全部重试”。 */
  unknownErrorCount?: number;
}) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const { openConfirm: openRebuildDeleteConfirm, ConfirmModal: RebuildDeleteConfirmModal } =
    useConfirm({
      type: 'delete',
      title: t('dataset:training.delete_rebuild_data_title'),
      content: t('dataset:training.delete_rebuild_data_content')
    });
  const {
    openConfirm: openMediaRebuildCancelConfirm,
    ConfirmModal: MediaRebuildCancelConfirmModal
  } = useConfirm({
    title: t('dataset:training.cancel_media_rebuild_title'),
    content: t('dataset:training.cancel_media_rebuild_content')
  });
  const [editChunk, setEditChunk] = useState<GetTrainingDataDetailResponse>();
  const collectionScrollRef = useRef<HTMLDivElement>(null);
  const collectionAutoFillOffsetRef = useRef<number>();
  const datasetScrollRef = useRef<HTMLDivElement>(null);
  const datasetAutoFillOffsetRef = useRef<number>();
  const pendingDatasetScrollTopRef = useRef<number>();
  const trainingErrorDataRef = useRef<TrainingErrorListItem[]>([]);
  const latestFetchTotalRef = useRef(0);

  const getErrorData = async (
    data: TrainingErrorListParams
  ): Promise<TrainingErrorListResponse> => {
    const res =
      scope.type === 'collection'
        ? await getTrainingError(data as GetTrainingErrorBody)
        : await getDatasetTrainingError(data as GetDatasetTrainingErrorBody);
    latestFetchTotalRef.current = res.total;
    return res;
  };
  const requestParams = useMemo(() => {
    if (scope.type === 'collection') return { collectionId: scope.collectionId };
    return { datasetId: scope.datasetId };
  }, [scope]);

  const { data, setData, setTotal, ScrollData, isLoading, isInitialLoading, total, fetchData } =
    useScrollPagination<TrainingErrorListParams, TrainingErrorListResponse>(getErrorData, {
      pageSize: 20,
      params: (scope.type === 'dataset'
        ? { ...requestParams, itemPageSize: datasetGroupItemPageSize }
        : requestParams) as TrainingErrorRequestParams,
      refreshDeps: [
        scope.type,
        scope.type === 'dataset' ? scope.datasetId : '',
        scope.type === 'collection' ? scope.collectionId : ''
      ],
      showNoMoreTip: scope.type !== 'dataset',
      EmptyTip: <EmptyTip text={t('dataset:training_error_empty')} />
    });

  useEffect(() => {
    trainingErrorDataRef.current = data;
  }, [data]);

  /**
   * 单条异常被删除、重试或编辑后都会离开异常列表，这里只修补当前列表。
   * dataset 视图保留每个 collection 已加载的 items 数量，避免“加载更多”后的内容缩回首屏数量。
   */
  const removeHandledItemFromLocalData = useMemoizedFn(
    ({ collectionId, dataId }: { collectionId?: string; dataId: string }) => {
      const targetCollectionId = collectionId ? String(collectionId) : undefined;
      const targetDataId = String(dataId);
      const currentData = trainingErrorDataRef.current;

      if (scope.type === 'collection') {
        const nextData = (currentData as TrainingErrorItemType[]).filter(
          (item) => String(item._id) !== targetDataId
        );
        const removedCount = currentData.length - nextData.length;
        if (removedCount === 0) return;

        trainingErrorDataRef.current = nextData;
        setData(nextData);
        setTotal((prev) => Math.max(prev - removedCount, 0));
        return;
      }

      let removedGroupCount = 0;
      let removedItemCount = 0;
      const nextData = (currentData as TrainingErrorGroupType[]).reduce<TrainingErrorGroupType[]>(
        (groups, group) => {
          if (
            targetCollectionId !== undefined &&
            String(group.collection.collectionId) !== targetCollectionId
          ) {
            groups.push(group);
            return groups;
          }

          const nextItems = group.items.filter((item) => String(item._id) !== targetDataId);
          const currentRemovedItemCount = group.items.length - nextItems.length;
          if (currentRemovedItemCount === 0) {
            groups.push(group);
            return groups;
          }

          removedItemCount += currentRemovedItemCount;
          const nextErrorCount = Math.max(group.errorCount - currentRemovedItemCount, 0);
          if (nextErrorCount === 0) {
            removedGroupCount += 1;
            return groups;
          }

          groups.push({
            ...group,
            items: nextItems,
            errorCount: nextErrorCount,
            hasMoreItems: nextItems.length < nextErrorCount
          });
          return groups;
        },
        []
      );

      if (removedItemCount === 0) return;

      trainingErrorDataRef.current = nextData;
      setData(nextData);
      if (removedGroupCount > 0) {
        setTotal((prev) => Math.max(prev - removedGroupCount, 0));
      }
    }
  );

  const { runAsync: getData, loading: getDataLoading } = useRequest(
    (data: { collectionId: string; dataId: string }) => {
      return getTrainingDataDetail(data);
    },
    {
      manual: true,
      onSuccess: (data) => {
        setEditChunk(data);
      }
    }
  );
  const { runAsync: deleteData, loading: deleteLoading } = useRequest(
    (data: { collectionId: string; dataId: string }) => {
      return deleteTrainingData(data);
    },
    {
      manual: true,
      onSuccess: (_, [deletedItem]) => {
        removeHandledItemFromLocalData(deletedItem);
        onRefresh?.();
      }
    }
  );
  const { runAsync: updateData, loading: updateLoading } = useRequest(
    (data: UpdateTrainingDataBody) => {
      return updateTrainingData(data);
    },
    {
      manual: true,
      onSuccess: (_, [updatedData]) => {
        if (updatedData.dataId) {
          removeHandledItemFromLocalData({
            collectionId: updatedData.collectionId,
            dataId: updatedData.dataId
          });
          onRefresh?.();
        }
        setEditChunk(undefined);
      }
    }
  );
  const { runAsync: loadMoreGroupItems, loading: loadMoreGroupItemsLoading } = useRequest(
    (group: TrainingErrorGroupType) => {
      if (scope.type !== 'dataset') return Promise.reject('scope error');

      return getDatasetTrainingError({
        datasetId: scope.datasetId,
        collectionId: String(group.collection.collectionId),
        offset: 0,
        pageSize: 1,
        itemOffset: group.items.length,
        itemPageSize: datasetGroupItemPageSize
      });
    },
    {
      manual: true,
      onSuccess: (res, [group]) => {
        const nextGroup = res.list[0] as TrainingErrorGroupType | undefined;
        if (!nextGroup || nextGroup.items.length === 0) {
          pendingDatasetScrollTopRef.current = undefined;
          return;
        }

        const targetCollectionId = String(group.collection.collectionId);
        setData((prev) => {
          const nextData = prev.map((item) => {
            if (!('items' in item)) return item;
            if (String(item.collection.collectionId) !== targetCollectionId) return item;

            const loadedItemIds = new Set(item.items.map((chunk) => String(chunk._id)));
            const appendItems = nextGroup.items.filter(
              (chunk) => !loadedItemIds.has(String(chunk._id))
            );

            return {
              ...item,
              items: [...item.items, ...appendItems],
              errorCount: nextGroup.errorCount,
              hasMoreItems: nextGroup.hasMoreItems
            };
          });
          trainingErrorDataRef.current = nextData;
          return nextData;
        });
        const scrollTop = pendingDatasetScrollTopRef.current;
        pendingDatasetScrollTopRef.current = undefined;

        if (scrollTop !== undefined) {
          requestAnimationFrame(() => {
            if (datasetScrollRef.current) {
              datasetScrollRef.current.scrollTop = scrollTop;
            }
          });
        }
      },
      onError: () => {
        pendingDatasetScrollTopRef.current = undefined;
      }
    }
  );

  const getItemCollectionId = (item: TrainingErrorItemType) => String(item.collectionId);
  const checkPermission = (hasPermission: boolean) => {
    if (hasPermission) return true;

    toast({
      title: t('common:error_un_permission'),
      status: 'warning'
    });
    return false;
  };
  const handleRetryItem = (item: TrainingErrorItemType) => {
    if (!isKnownTrainingMode(item.mode)) return;
    if (!checkPermission(permission.hasWritePer)) return;

    return updateData({
      collectionId: getItemCollectionId(item),
      dataId: String(item._id)
    });
  };
  const handleEditItem = (item: TrainingErrorItemType) => {
    if (!canEditTrainingErrorItem(item.mode)) return;
    if (!checkPermission(permission.hasWritePer)) return;

    const collectionId = getItemCollectionId(item);
    return getData({ collectionId, dataId: String(item._id) });
  };
  const handleDeleteItem = (item: TrainingErrorItemType, isMediaCollection = false) => {
    if (!isKnownTrainingMode(item.mode)) return;
    if (!checkPermission(permission.hasManagePer)) return;

    const collectionId = getItemCollectionId(item);
    const onDelete = () => deleteData({ collectionId, dataId: String(item._id) });
    if (isRebuildTrainingMode(item.mode)) {
      if (isMediaCollection) {
        return openMediaRebuildCancelConfirm({ onConfirm: onDelete })();
      }
      return openRebuildDeleteConfirm({ onConfirm: onDelete })();
    }
    return onDelete();
  };
  const datasetGroups = useMemo(() => {
    if (scope.type !== 'dataset') return [] as TrainingErrorGroupType[];

    const groupMap = new Map<string, TrainingErrorGroupType>();
    for (const group of data as TrainingErrorGroupType[]) {
      const collectionId = String(group.collection.collectionId);
      const existGroup = groupMap.get(collectionId);

      if (existGroup) {
        existGroup.items.push(...group.items);
      } else {
        groupMap.set(collectionId, {
          ...group,
          items: [...group.items]
        });
      }
    }

    return Array.from(groupMap.values());
  }, [data, scope.type]);

  const collectionItems = data as TrainingErrorItemType[];
  const canRetryAll = useMemo(
    () =>
      scope.type === 'collection'
        ? canRetryAllTrainingErrors({
            scopeType: 'collection',
            items: collectionItems,
            total,
            unknownErrorCount
          })
        : canRetryAllTrainingErrors({
            scopeType: 'dataset',
            groups: datasetGroups,
            total
          }),
    [scope.type, collectionItems, datasetGroups, total, unknownErrorCount]
  );

  const handleRetryAll = async () => {
    if (!canRetryAll) return;
    if (!checkPermission(permission.hasWritePer)) return;

    if (scope.type === 'collection') {
      await updateData({
        collectionId: scope.collectionId
      });
      collectionAutoFillOffsetRef.current = undefined;
      // 按服务端实际剩余异常刷新列表，不盲清空（避免额度受限或高版本未知异常仍滞留时展示为空）。
      await fetchData({ init: true });
      onRefresh?.();
      return;
    }

    await updateData({
      datasetId: scope.datasetId
    });
    datasetAutoFillOffsetRef.current = undefined;
    pendingDatasetScrollTopRef.current = undefined;
    await fetchData({ init: true });
    onRefresh?.();
    if (latestFetchTotalRef.current === 0) {
      onClose?.();
    }
  };
  const captureDatasetScrollTop = () => {
    if (scope.type !== 'dataset') return;

    pendingDatasetScrollTopRef.current = datasetScrollRef.current?.scrollTop;
  };
  const handleLoadMoreMouseDown = (e: MouseEvent<HTMLButtonElement>) => {
    /*
      Chakra Button 在 isLoading 时会 disabled，若按钮先获得焦点，Modal 的 FocusLock
      会在失焦后把焦点恢复到弹窗内其它按钮并带动内部滚动。鼠标点击加载更多不需要抢焦点。
    */
    e.preventDefault();
    captureDatasetScrollTop();
  };
  const handleLoadMoreGroupItems = (group: TrainingErrorGroupType) => {
    captureDatasetScrollTop();
    loadMoreGroupItems(group);
  };
  const listLoading = isLoading;
  // 操作按钮保持独立 loading，不遮罩列表；但操作进行中锁住滚动分页，避免 offset 和后端变更并发错位。
  const listRequestLocked = isLoading || updateLoading || getDataLoading || deleteLoading;
  const pageNoMore = data.length >= total;
  const collectionScroll = useScroll(collectionScrollRef);
  const loadMoreCollectionItems = useMemoizedFn(() => {
    if (scope.type !== 'collection' || listRequestLocked || pageNoMore) return;

    fetchData({ init: false, ScrollContainerRef: collectionScrollRef });
  });
  const loadMoreDatasetGroups = useMemoizedFn(() => {
    if (scope.type !== 'dataset' || listRequestLocked || pageNoMore) return;

    fetchData({ init: false, ScrollContainerRef: datasetScrollRef });
  });

  useThrottleEffect(
    () => {
      if (scope.type !== 'collection' || listRequestLocked || pageNoMore) return;

      const scrollContainer = collectionScrollRef.current;
      if (!scrollContainer || collectionItems.length === 0) return;

      const { scrollTop, scrollHeight, clientHeight } = scrollContainer;
      if (scrollTop + clientHeight >= scrollHeight - 100) {
        loadMoreCollectionItems();
      }
    },
    [collectionScroll],
    { wait: 50 }
  );

  useEffect(() => {
    if (scope.type !== 'collection') return;

    if (collectionItems.length === 0) {
      collectionAutoFillOffsetRef.current = undefined;
      return;
    }

    if (listRequestLocked || pageNoMore) return;

    const scrollContainer = collectionScrollRef.current;
    if (!scrollContainer) return;

    const { scrollHeight, clientHeight } = scrollContainer;
    if (scrollHeight > clientHeight) return;
    if (collectionAutoFillOffsetRef.current === collectionItems.length) return;

    collectionAutoFillOffsetRef.current = collectionItems.length;
    loadMoreCollectionItems();
  }, [collectionItems.length, listRequestLocked, pageNoMore, loadMoreCollectionItems, scope.type]);

  useEffect(() => {
    if (scope.type !== 'dataset') return;

    if (data.length === 0) {
      datasetAutoFillOffsetRef.current = undefined;
      return;
    }

    if (listRequestLocked || pageNoMore) return;

    const scrollContainer = datasetScrollRef.current;
    if (!scrollContainer) return;

    const { scrollHeight, clientHeight } = scrollContainer;
    if (scrollHeight > clientHeight) return;
    if (datasetAutoFillOffsetRef.current === data.length) return;

    datasetAutoFillOffsetRef.current = data.length;
    loadMoreDatasetGroups();
  }, [listRequestLocked, data.length, loadMoreDatasetGroups, pageNoMore, scope.type]);

  if (editChunk) {
    return (
      <TrainingErrorEditView
        loading={updateLoading}
        editChunk={editChunk}
        onCancel={() => setEditChunk(undefined)}
        onSave={(formData) => {
          if (!checkPermission(permission.hasWritePer)) return;

          updateData({
            collectionId: String(editChunk.collectionId),
            dataId: String(editChunk._id),
            ...formData
          });
        }}
      />
    );
  }

  return (
    <>
      {scope.type === 'collection' ? (
        <MyBox flex={'1 1 0'} minH={0} overflow={'hidden'} isLoading={isInitialLoading}>
          <FixedTableContainer
            ref={collectionScrollRef}
            h="100%"
            maxH="none"
            fontSize={'12px'}
            horizontalScroll={false}
          >
            <Table variant={'simple'}>
              <Thead>
                <Tr>
                  <Th p={3}>{t('dataset:dataset.Chunk_Number')}</Th>
                  <Th p={3}>{t('dataset:dataset.Training_Status')}</Th>
                  <Th p={3}>{t('dataset:dataset.Error_Message')}</Th>
                  <Th w={'124px'} p={3} textAlign={'center'}>
                    {t('dataset:dataset.Operation')}
                  </Th>
                </Tr>
              </Thead>
              <Tbody>
                {collectionItems.map((item) => (
                  <Tr key={String(item._id)}>
                    <Td p={3}>{item.chunkIndex + 1}</Td>
                    <Td p={3}>
                      <TrainingStageText item={item} />
                    </Td>
                    <Td maxW={50} p={3}>
                      <ErrorMessage errorMsg={item.errorMsg} />
                    </Td>
                    <Td w={'124px'} p={3}>
                      <ActionButtons
                        item={item}
                        isMediaCollection={isMediaCollectionType(scope.collectionType)}
                        isRetryLoading={updateLoading}
                        isEditLoading={getDataLoading}
                        isDeleteLoading={deleteLoading}
                        onRetry={handleRetryItem}
                        onEdit={handleEditItem}
                        onDelete={(target) =>
                          handleDeleteItem(target, isMediaCollectionType(scope.collectionType))
                        }
                      />
                    </Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
            {listLoading && collectionItems.length > 0 && (
              <Box py={2} fontSize={'xs'} color={'myGray.400'} textAlign={'center'}>
                {t('common:is_requesting')}
              </Box>
            )}
            {total === 0 && !listLoading && <EmptyTip text={t('dataset:training_error_empty')} />}
          </FixedTableContainer>
        </MyBox>
      ) : (
        <MyBox
          isLoading={isInitialLoading}
          position={'relative'}
          overflow={'hidden'}
          flex={'1 1 0'}
          minH={0}
        >
          <ScrollData h={'100%'} pr={1} ScrollContainerRef={datasetScrollRef}>
            <Flex flexDir={'column'} gap={4}>
              {datasetGroups.map((group, index) => (
                <Box key={String(group.collection.collectionId)}>
                  <Flex alignItems={'center'} gap={2} minW={0}>
                    <Box
                      color={'myGray.900'}
                      fontWeight={500}
                      fontSize={'12px'}
                      lineHeight={'16px'}
                      whiteSpace={'pre'}
                    >
                      {`${index + 1} `}
                    </Box>
                    <RawSourceBox
                      collectionId={group.collection.collectionId}
                      collectionType={group.collection.type}
                      rawSourceName={group.collection.sourceName || group.collection.name}
                      rawSourceId={group.collection.sourceId}
                      canView={false}
                      alignItems={'center'}
                      fontSize={'12px'}
                      lineHeight={'16px'}
                      color={'myGray.900'}
                      minW={0}
                    />
                  </Flex>
                  <Box pl={6} py={2.5}>
                    <Box bg={'#FBFBFC'} borderRadius={'8px'} px={4} py={4}>
                      <Flex flexDir={'column'} gap={2.5}>
                        {group.items.map((item) => (
                          <Flex
                            key={String(item._id)}
                            alignItems={'center'}
                            h={'28px'}
                            gap={'32px'}
                          >
                            <Box w={'180px'} flexShrink={0} minW={0}>
                              <TrainingStageText item={item} />
                            </Box>
                            <Box flex={'1 1 auto'} minW={0}>
                              <ErrorMessage errorMsg={item.errorMsg} />
                            </Box>
                            <Box flexShrink={0}>
                              <ActionButtons
                                item={item}
                                isMediaCollection={isMediaCollectionType(group.collection.type)}
                                isRetryLoading={updateLoading}
                                isEditLoading={getDataLoading}
                                isDeleteLoading={deleteLoading}
                                onRetry={handleRetryItem}
                                onEdit={handleEditItem}
                                onDelete={(target) =>
                                  handleDeleteItem(
                                    target,
                                    isMediaCollectionType(group.collection.type)
                                  )
                                }
                              />
                            </Box>
                          </Flex>
                        ))}
                      </Flex>
                      {group.hasMoreItems && (
                        <Button
                          variant={'ghost'}
                          display={'flex'}
                          mx={'auto'}
                          mt={2.5}
                          h={'20px'}
                          minH={'20px'}
                          px={1.5}
                          minW={0}
                          fontSize={'11px'}
                          lineHeight={'14px'}
                          color={'myGray.400'}
                          _hover={{ bg: 'transparent', color: 'myGray.500' }}
                          _active={{ bg: 'transparent' }}
                          isLoading={loadMoreGroupItemsLoading}
                          onMouseDown={handleLoadMoreMouseDown}
                          onClick={() => handleLoadMoreGroupItems(group)}
                        >
                          {t('common:request_more')}
                        </Button>
                      )}
                    </Box>
                  </Box>
                </Box>
              ))}
            </Flex>
          </ScrollData>
        </MyBox>
      )}

      <RebuildDeleteConfirmModal />
      <MediaRebuildCancelConfirmModal />
      {showFooter && (
        <Flex justifyContent={'flex-end'} gap={3} mt={6} flexShrink={0}>
          <Button variant={'whiteBase'} onClick={onClose}>
            {t('common:Cancel')}
          </Button>
          {total > 0 && (
            <Button
              variant={'primary'}
              color={'white'}
              isLoading={updateLoading}
              isDisabled={!canRetryAll}
              onClick={handleRetryAll}
            >
              {t('dataset:retry_all')}
            </Button>
          )}
        </Flex>
      )}
    </>
  );
};

export default TrainingErrorList;
