import React, { useMemo, useState, useCallback } from 'react';
import {
  Flex,
  Box,
  Button,
  ModalBody,
  ModalFooter,
  Grid,
  Checkbox,
  VStack,
  HStack,
  Spacer,
  useDisclosure,
  IconButton
} from '@chakra-ui/react';
import { ChevronRightIcon, CloseIcon } from '@chakra-ui/icons';
import Avatar from '@fastgpt/web/components/common/Avatar';
import type { SelectedDatasetType } from '@fastgpt/global/core/workflow/type/io';
import type { DatasetListItemType } from '@fastgpt/global/core/dataset/type';
import type {
  ParentIdType,
  ParentTreePathItemType
} from '@fastgpt/global/common/parentFolder/type';
import { useToast } from '@fastgpt/web/hooks/useToast';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import type { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  hasMultipleDatasetEmbeddingModels,
  type AutoRerankStatus
} from '@fastgpt/global/core/dataset/search/utils';
import { isAutoDatasetReRank } from '@/web/core/dataset/search';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { useTranslation } from 'next-i18next';
import MyModal from '@fastgpt/web/components/common/MyModal';
import SearchInput from '@fastgpt/web/components/common/Input/SearchInput';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import FolderPath from '@/components/common/folder/Path';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import QuickCreateDatasetModal from '@/pageComponents/app/detail/components/QuickCreateDatasetModal';
import { useUserStore } from '@/web/support/user/useUserStore';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { getAllDatasets, getDatasetPaths } from '@/web/core/dataset/api';
import { getAutoRerankStatus, peekAutoRerankStatus } from '@/web/core/ai/model/modelData';
import { useModelQuery } from '@/web/core/ai/model/useModelQuery';

const isExternalDatasetItem = (item: Pick<DatasetListItemType, 'type'>) =>
  item.type === DatasetTypeEnum.externalDataset;

const isSelectableDataset = (item: DatasetListItemType): boolean =>
  item.type !== DatasetTypeEnum.folder &&
  item.type !== UNKNOWN_ENUM_VALUE &&
  (isExternalDatasetItem(item) || item.vectorModel?.isActive === true);

// Dataset selection modal component
export const DatasetSelectModal = ({
  defaultSelectedDatasets = [],
  searchMode,
  usingReRank = false,
  onChange,
  onClose
}: {
  defaultSelectedDatasets: SelectedDatasetType[];
  searchMode?: `${DatasetSearchModeEnum}`;
  usingReRank?: boolean;
  onChange: (e: SelectedDatasetType[]) => void;
  onClose: () => void;
}) => {
  // Translation function
  const { t, i18n } = useTranslation();
  const lang = i18n?.language || 'zh-CN';
  // Current selected datasets, initialized with defaultSelectedDatasets
  const [selectedDatasets, setSelectedDatasets] =
    useState<SelectedDatasetType[]>(defaultSelectedDatasets);
  // 异常/删除知识库只在弹窗确认时被写回移除；关闭弹窗不影响外部配置。
  const availableSelectedDatasets = useMemo(
    () => selectedDatasets.filter((dataset) => !dataset.error),
    [selectedDatasets]
  );
  const hasDeletedSelectedDatasets = availableSelectedDatasets.length !== selectedDatasets.length;
  const { toast } = useToast();
  const { userInfo } = useUserStore();

  const [parentId, setParentId] = useState<ParentIdType>('');
  const [searchKey, setSearchKey] = useState('');
  const [cachedDatasetMap, setCachedDatasetMap] = useState<Map<string, DatasetListItemType>>(
    () => new Map()
  );
  const {
    data = {
      datasets: [],
      paths: []
    },
    loading: isFetching,
    runAsync: loadDatasets
  } = useRequest(
    async () => {
      const result = await Promise.all([
        getAllDatasets({ parentId, searchKey }),
        searchKey.trim()
          ? Promise.resolve([])
          : getDatasetPaths({ sourceId: parentId, type: 'current' })
      ]);
      return {
        datasets: result[0],
        paths: result[1]
      };
    },
    {
      manual: false,
      refreshDeps: [parentId, searchKey],
      onSuccess: ({ datasets: loaded }) => {
        if (loaded.length === 0) return;
        setCachedDatasetMap((prev) => {
          let changed = false;
          const next = new Map(prev);
          for (const item of loaded) {
            if (item.type === DatasetTypeEnum.folder || item.type === UNKNOWN_ENUM_VALUE) {
              continue;
            }
            const existing = next.get(item._id);
            if (
              !existing ||
              existing.type !== item.type ||
              existing.vectorModel?.modelId !== item.vectorModel?.modelId ||
              existing.vectorModel?.model !== item.vectorModel?.model ||
              existing.vectorModel?.name !== item.vectorModel?.name
            ) {
              next.set(item._id, item);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    }
  );
  const { datasets, paths } = data;

  // 合并历史目录/搜索缓存与当前列表，切换目录或搜索后仍保留已选原生/外部知识库的 type 与 vectorModel 回填信息。
  const loadedDatasetMap = useMemo(() => {
    const merged = new Map(cachedDatasetMap);
    datasets.forEach((item) => {
      if (item.type !== DatasetTypeEnum.folder && item.type !== UNKNOWN_ENUM_VALUE) {
        merged.set(item._id, item);
      }
    });
    return merged;
  }, [cachedDatasetMap, datasets]);
  // 从已加载缓存中按 _id 回填缺失的 type 与 vectorModel，兼容无 vectorModel 的外部库及历史未存 modelId 的原生库。
  const enrichDatasets = useCallback(
    (items: SelectedDatasetType[]) =>
      items.map((selected) => {
        const loaded = loadedDatasetMap.get(selected.datasetId);
        if (!loaded) return selected;
        const nextType =
          selected.type ?? (loaded.type === UNKNOWN_ENUM_VALUE ? undefined : loaded.type);
        const nextVectorModel =
          selected.vectorModel?.modelId && selected.vectorModel?.model
            ? selected.vectorModel
            : (loaded.vectorModel ?? selected.vectorModel);
        if (nextType === selected.type && nextVectorModel === selected.vectorModel) {
          return selected;
        }
        return {
          ...selected,
          ...(nextType ? { type: nextType } : {}),
          ...(nextVectorModel ? { vectorModel: nextVectorModel } : {})
        };
      }),
    [loadedDatasetMap]
  );
  const enrichedSelectedDatasets = useMemo(
    () => enrichDatasets(availableSelectedDatasets),
    [availableSelectedDatasets, enrichDatasets]
  );
  // 轻量识别弹窗打开前是否原本已是多模型绑定：用于协作者编辑已继承 R1 快照的应用时不对 unauthorized 过度拦截
  // （无快照时由后端发布接口兜底拒绝；系统未配置默认重排 unconfigured 仍始终阻断）。
  const initiallyHasMultiEmbeddingModels = useMemo(
    () =>
      hasMultipleDatasetEmbeddingModels(
        enrichDatasets(defaultSelectedDatasets.filter((dataset) => !dataset.error))
      ),
    [defaultSelectedDatasets, enrichDatasets]
  );

  const hasMultiEmbeddingModels = useMemo(
    () => hasMultipleDatasetEmbeddingModels(enrichedSelectedDatasets),
    [enrichedSelectedDatasets]
  );

  // Check if a dataset is selected
  const isDatasetSelected = useCallback(
    (datasetId: string) => {
      return availableSelectedDatasets.some((dataset) => dataset.datasetId === datasetId);
    },
    [availableSelectedDatasets]
  );

  // 仅禁用文件夹、未知类型或索引模型缺失/停用的知识库，允许自由多选不同 Embedding 模型的原生知识库与外部知识库。
  const isDatasetDisabled = (item: DatasetListItemType) => !isSelectableDataset(item);

  // 当前列表内全部可选知识库。
  const selectableDatasets = useMemo(() => datasets.filter(isSelectableDataset), [datasets]);

  // Check if all selectable datasets in current view are selected
  const isAllSelected = useMemo(() => {
    if (selectableDatasets.length === 0) {
      return false;
    }

    const selectedDatasetIds = new Set(
      availableSelectedDatasets.map((dataset) => dataset.datasetId)
    );
    return selectableDatasets.every((item: DatasetListItemType) =>
      selectedDatasetIds.has(item._id)
    );
  }, [availableSelectedDatasets, selectableDatasets]);

  const onSelect = (item: DatasetListItemType, checked: boolean) => {
    if (item.type === UNKNOWN_ENUM_VALUE) {
      return;
    }
    const datasetType = item.type;
    if (checked) {
      if (!isSelectableDataset(item)) {
        return toast({
          status: 'error',
          title: t('app:dataset.Missing_index_model_select_tip')
        });
      }

      setSelectedDatasets((prev) => [
        ...prev,
        {
          datasetId: item._id,
          avatar: item.avatar,
          name: item.name,
          type: datasetType,
          vectorModel: item.vectorModel ?? { model: '' }
        }
      ]);
    } else {
      setSelectedDatasets((prev) => prev.filter((dataset) => dataset.datasetId !== item._id));
    }
  };

  const {
    isOpen: isQuickCreateOpen,
    onOpen: onOpenQuickCreate,
    onClose: onCloseQuickCreate
  } = useDisclosure();
  const isRootEmpty = useMemo(() => {
    return datasets.length === 0 && paths.length === 0 && !searchKey && !isFetching;
  }, [datasets.length, isFetching, paths.length, searchKey]);
  const hasExternalDataset = useMemo(
    () =>
      enrichedSelectedDatasets.some((dataset) => dataset.type === DatasetTypeEnum.externalDataset),
    [enrichedSelectedDatasets]
  );
  const isAutoRerankCandidate =
    !isRootEmpty &&
    isAutoDatasetReRank({
      usingReRank,
      hasMultiEmbeddingModels,
      hasExternalDataset,
      searchMode
    });
  const { data: queriedAutoRerankStatus, error: autoRerankQueryError } = useModelQuery({
    enabled: isAutoRerankCandidate,
    queryKey: 'autoRerankStatus',
    read: getAutoRerankStatus
  });
  const autoRerankStatus: AutoRerankStatus | undefined = !autoRerankQueryError
    ? (queriedAutoRerankStatus ?? (isAutoRerankCandidate ? peekAutoRerankStatus() : undefined))
    : undefined;
  const resolveAutoRerankBlockReason = (
    status: AutoRerankStatus | undefined
  ): Exclude<AutoRerankStatus, 'available'> | undefined => {
    if (!isAutoRerankCandidate) return undefined;
    if (status === 'unconfigured') return 'unconfigured';
    if (status === 'unauthorized' && !initiallyHasMultiEmbeddingModels) return 'unauthorized';
    return undefined;
  };
  const autoRerankBlockReason = resolveAutoRerankBlockReason(autoRerankStatus);
  const showAutoRerankTip =
    isAutoRerankCandidate &&
    (autoRerankStatus === 'available' ||
      (autoRerankStatus === 'unauthorized' && initiallyHasMultiEmbeddingModels));

  const handleConfirm = async () => {
    if (isAutoRerankCandidate) {
      const effectiveStatus =
        autoRerankStatus ?? (await getAutoRerankStatus().catch(() => undefined));
      const blockReason = resolveAutoRerankBlockReason(effectiveStatus);
      if (blockReason === 'unconfigured') {
        toast({
          status: 'warning',
          title: t('common:core.dataset.search.multi_embedding_select_rerank_unconfigured_toast')
        });
        return;
      }
      if (blockReason === 'unauthorized') {
        toast({
          status: 'warning',
          title: t('common:core.dataset.search.multi_embedding_select_rerank_unauthorized_toast')
        });
        return;
      }
    }
    // Close modal and return selected datasets
    onClose();
    onChange(enrichedSelectedDatasets);
  };

  // Render component
  return (
    <MyModal
      iconSrc="/imgs/workflow/db.png"
      title={t('common:core.chat.Select dataset')}
      isOpen={true}
      onClose={onClose}
      minW="800px"
      maxW={'800px'}
      maxH={'90vh'}
      h={'100%'}
      minH={'496px'}
      isCentered
      isLoading={isFetching}
    >
      {/* Main vertical layout */}
      <Flex h="100%" direction="column" flex={1} overflow="hidden" minH={0}>
        <ModalBody flex={1} h={0} overflow="hidden">
          {isRootEmpty ? (
            <VStack h={'full'} justifyContent={'center'}>
              <EmptyTip
                text={
                  userInfo?.team?.permission.hasDatasetCreatePer
                    ? t('app:dataset_empty_tips')
                    : t('app:dataset_empty_tips_no_permission')
                }
                py={4}
              />
              {userInfo?.team?.permission.hasDatasetCreatePer && (
                <Button onClick={onOpenQuickCreate}>{t('common:Create')}</Button>
              )}
            </VStack>
          ) : (
            <>
              {/* Two-column layout */}
              <Grid
                border="1px solid"
                borderColor="myGray.200"
                borderRadius="md"
                gridTemplateColumns="1fr 1fr"
                h="100%"
                overflow="hidden"
              >
                {/* Left: search and dataset list */}
                <Flex
                  h="100%"
                  direction="column"
                  borderRight="1px solid"
                  borderColor="myGray.200"
                  py={4}
                  overflow="hidden"
                >
                  {/* Search box */}
                  <Box mb={2} px={4}>
                    <SearchInput
                      placeholder={t('app:Search_dataset')}
                      value={searchKey}
                      onChange={(e) => setSearchKey(e.target.value?.trim())}
                      size="md"
                    />
                  </Box>
                  {/* Path display area - always occupies space, content changes based on search state */}
                  <Box
                    mb={2}
                    py={1}
                    px={4}
                    fontSize="sm"
                    minH={8}
                    display="flex"
                    alignItems="center"
                  >
                    {searchKey && (
                      <Box
                        w="100%"
                        minH={6}
                        display="flex"
                        alignItems="center"
                        fontSize="sm"
                        color="myGray.500"
                      >
                        {t('chat:search_results')}
                      </Box>
                    )}
                    {!searchKey && paths.length === 0 && datasets.length > 0 && (
                      // Root directory path
                      <Flex flex={1} alignItems="center">
                        <Box
                          fontSize={['xs', 'sm']}
                          py={0.5}
                          px={1.5}
                          borderRadius="sm"
                          maxW={['45vw', '250px']}
                          className="textEllipsis"
                          color="myGray.700"
                          fontWeight="bold"
                          cursor="pointer"
                          _hover={{ bg: 'myGray.100' }}
                          onClick={() => setParentId('')}
                        >
                          {t('common:root_folder')}
                        </Box>
                        <MyIcon name="common/line" color="myGray.500" mx={1} w="5px" />
                      </Flex>
                    )}
                    {!searchKey && paths.length > 0 && (
                      // Subdirectory path
                      <FolderPath
                        paths={paths.map((path: ParentTreePathItemType) => ({
                          parentId: path.parentId,
                          parentName: path.parentName
                        }))}
                        FirstPathDom={t('common:root_folder')}
                        onClick={(e) => setParentId(e)}
                      />
                    )}
                  </Box>
                  {/* Dataset list */}
                  <VStack
                    align="stretch"
                    spacing={1.5}
                    flex={1}
                    px={4}
                    overflowY="auto"
                    h={0}
                    minH={0}
                  >
                    {datasets.length === 0 && !isFetching && (
                      <EmptyTip text={t('common:folder.empty')} />
                    )}
                    {datasets.map((item: DatasetListItemType) => (
                      <Box key={item._id} userSelect="none">
                        <Flex
                          align="center"
                          pr={2}
                          pl={4}
                          py={1.5}
                          borderRadius="md"
                          _hover={{ bg: 'myGray.50' }}
                          cursor="pointer"
                          onClick={() => {
                            if (item.type === DatasetTypeEnum.folder) {
                              if (searchKey) {
                                setSearchKey('');
                              }
                              setParentId(item._id);
                            } else if (item.type !== UNKNOWN_ENUM_VALUE) {
                              onSelect(item, !isDatasetSelected(item._id));
                            }
                          }}
                        >
                          <Box
                            w={'5'}
                            onClick={(e) => e.stopPropagation()} // Prevent parent click when clicking checkbox
                          >
                            {item.type !== DatasetTypeEnum.folder && (
                              <Checkbox
                                isChecked={isDatasetSelected(item._id)}
                                isDisabled={isDatasetDisabled(item)}
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  onSelect(item, checked);
                                }}
                                colorScheme="blue"
                                size="sm"
                              />
                            )}
                          </Box>

                          {/* Avatar */}
                          <Avatar
                            src={item.avatar}
                            w={7}
                            h={7}
                            borderRadius="sm"
                            ml={3}
                            mr={2.5}
                            flexShrink={0}
                          />

                          {/* Name and type */}
                          <Box flex={1} minW={0}>
                            <MyTooltip label={item.name} showOnlyWhenOverflow>
                              <Box
                                fontSize="sm"
                                color={'myGray.900'}
                                lineHeight={1.2}
                                className="textEllipsis"
                              >
                                {item.name}
                              </Box>
                            </MyTooltip>
                            <Box
                              fontSize="xs"
                              color={
                                item.type !== DatasetTypeEnum.folder &&
                                item.type !== UNKNOWN_ENUM_VALUE &&
                                !isSelectableDataset(item)
                                  ? 'red.500'
                                  : 'myGray.500'
                              }
                              className="textEllipsis"
                            >
                              {item.type === DatasetTypeEnum.folder ? (
                                <>{t('common:Folder')}</>
                              ) : item.type === UNKNOWN_ENUM_VALUE ? (
                                <>{t('common:UnKnow')}</>
                              ) : item.type === DatasetTypeEnum.externalDataset ? (
                                <>
                                  {(item.externalDatasetPluginName
                                    ? parseI18nString(item.externalDatasetPluginName, lang)
                                    : undefined) || t('dataset:external_dataset')}
                                </>
                              ) : (
                                <>
                                  {t('app:Index')}:{' '}
                                  {isSelectableDataset(item) && item.vectorModel ? (
                                    item.vectorModel.name
                                  ) : (
                                    <Box as="span" color="red.500" fontWeight="500">
                                      {t('app:dataset.Missing_index_model')}
                                    </Box>
                                  )}
                                </>
                              )}
                            </Box>
                          </Box>

                          {/* Folder expand arrow */}
                          {item.type === DatasetTypeEnum.folder && (
                            <Box mr={10}>
                              <ChevronRightIcon w={5} h={5} color="myGray.500" strokeWidth="1px" />
                            </Box>
                          )}
                        </Flex>
                      </Box>
                    ))}
                  </VStack>

                  {/* Select all / Deselect all */}
                  {datasets.length > 0 && (
                    <Flex mt={3} px={4} justify="space-between" align="center">
                      <Checkbox
                        isChecked={isAllSelected}
                        isDisabled={selectableDatasets.length === 0}
                        onChange={(e) => {
                          if (e.target.checked) {
                            const unselectedDatasets = selectableDatasets.filter(
                              (dataset) => !isDatasetSelected(dataset._id)
                            );
                            const newSelections = unselectedDatasets.map((item) => ({
                              datasetId: item._id,
                              avatar: item.avatar,
                              name: item.name,
                              type: item.type === UNKNOWN_ENUM_VALUE ? undefined : item.type,
                              vectorModel: item.vectorModel ?? { model: '' }
                            }));
                            setSelectedDatasets((prev) => [...prev, ...newSelections]);
                          } else {
                            const datasetIdsToRemove = selectableDatasets.map((item) => item._id);
                            setSelectedDatasets((prev) =>
                              prev.filter(
                                (dataset) => !datasetIdsToRemove.includes(dataset.datasetId)
                              )
                            );
                          }
                        }}
                        colorScheme="blue"
                        size="sm"
                      >
                        <Box fontSize="sm">{t('common:Select_all')}</Box>
                      </Checkbox>
                    </Flex>
                  )}
                </Flex>

                {/* Right: selected datasets display */}
                <Flex h="100%" py={4} direction="column" overflow="hidden" minH={0}>
                  {!isRootEmpty && (
                    <>
                      {/* Selected count display */}
                      <Box mb={3} px={4} fontSize="sm" color="myGray.600">
                        {t('app:Selected')}: {availableSelectedDatasets.length} {t('app:dataset')}
                      </Box>
                      {/* Selected dataset list */}
                      <VStack
                        align={'stretch'}
                        overflowY={'auto'}
                        spacing={1}
                        flex={1}
                        px={4}
                        h={0}
                        minH={0}
                      >
                        {availableSelectedDatasets.length === 0 && !isFetching && (
                          <EmptyTip text={t('app:No_selected_dataset')} />
                        )}
                        {enrichedSelectedDatasets.map((item) => {
                          const loadedItem = loadedDatasetMap.get(item.datasetId);
                          const isExternal =
                            loadedItem?.type === DatasetTypeEnum.externalDataset ||
                            item.type === DatasetTypeEnum.externalDataset;
                          const externalPluginLabel = isExternal
                            ? (loadedItem?.externalDatasetPluginName
                                ? parseI18nString(loadedItem.externalDatasetPluginName, lang)
                                : undefined) || t('dataset:external_dataset')
                            : undefined;
                          const loadedVectorModel = loadedItem?.vectorModel;
                          const vectorModelLabel = !isExternal
                            ? loadedVectorModel?.name ||
                              (item.vectorModel &&
                              'name' in item.vectorModel &&
                              typeof item.vectorModel.name === 'string'
                                ? item.vectorModel.name
                                : undefined) ||
                              item.vectorModel?.model
                            : undefined;
                          return (
                            <Flex
                              key={item.datasetId}
                              px={2}
                              py={1.5}
                              borderRadius="md"
                              _hover={{ bg: 'myGray.50' }}
                              cursor="pointer"
                              alignItems="center"
                            >
                              <Avatar
                                src={item.avatar}
                                w={6}
                                h={6}
                                borderRadius="sm"
                                mr={3}
                                flexShrink={0}
                              />
                              <Box flex={1} minW={0} mr={2}>
                                <MyTooltip label={item.name} showOnlyWhenOverflow>
                                  <Box fontSize="sm" className="textEllipsis" lineHeight={1.2}>
                                    {item.name}
                                  </Box>
                                </MyTooltip>
                                {externalPluginLabel ? (
                                  <MyTooltip label={externalPluginLabel} showOnlyWhenOverflow>
                                    <Box
                                      fontSize="xs"
                                      color="myGray.500"
                                      className="textEllipsis"
                                      lineHeight={1.2}
                                      mt={0.5}
                                    >
                                      {externalPluginLabel}
                                    </Box>
                                  </MyTooltip>
                                ) : (
                                  vectorModelLabel && (
                                    <MyTooltip label={vectorModelLabel} showOnlyWhenOverflow>
                                      <Box
                                        fontSize="xs"
                                        color="myGray.500"
                                        className="textEllipsis"
                                        lineHeight={1.2}
                                        mt={0.5}
                                      >
                                        {t('app:Index')}: {vectorModelLabel}
                                      </Box>
                                    </MyTooltip>
                                  )
                                )}
                              </Box>
                              <IconButton
                                aria-label="Remove"
                                icon={<CloseIcon w={2.5} h={2.5} />}
                                size="xs"
                                variant="ghost"
                                color="black"
                                flexShrink={0}
                                _hover={{ bg: 'myGray.200' }}
                                onClick={() =>
                                  setSelectedDatasets((prev) =>
                                    prev.filter((dataset) => dataset.datasetId !== item.datasetId)
                                  )
                                }
                              />
                            </Flex>
                          );
                        })}
                      </VStack>
                    </>
                  )}
                </Flex>
              </Grid>
            </>
          )}
        </ModalBody>

        {/* Modal footer button area */}
        <ModalFooter>
          <HStack spacing={4} w="full" align="center">
            {!isRootEmpty && userInfo?.team?.permission.hasDatasetCreatePer && (
              <Button
                leftIcon={<MyIcon name="common/addLight" w={4} />}
                variant={'transparentBase'}
                color={'primary.700'}
                fontSize={'mini'}
                onClick={onOpenQuickCreate}
              >
                {t('common:new_create')}
              </Button>
            )}
            <Spacer />
            {isRootEmpty && !hasDeletedSelectedDatasets ? (
              <Button
                px={3.5}
                maxH={8}
                fontSize={'mini'}
                variant={'grayBase'}
                onClick={() => {
                  onClose();
                }}
              >
                {t('common:Cancel')}
              </Button>
            ) : (
              <HStack spacing={3} align="center">
                {showAutoRerankTip && (
                  <Flex
                    px={3}
                    py={1.5}
                    borderRadius={'sm'}
                    bg={'primary.50'}
                    alignItems={'center'}
                    fontSize={'11px'}
                    color={'primary.600'}
                    gap={1}
                  >
                    <MyIcon name={'common/info'} w={3.5} flexShrink={0} />
                    {t('common:core.dataset.search.multi_embedding_auto_rerank_tip')}
                  </Flex>
                )}
                {autoRerankBlockReason && (
                  <Flex
                    px={3}
                    py={1.5}
                    borderRadius={'sm'}
                    bg={'red.50'}
                    alignItems={'center'}
                    fontSize={'11px'}
                    color={'red.600'}
                    gap={1}
                  >
                    <MyIcon name={'common/info'} w={3.5} flexShrink={0} />
                    {autoRerankBlockReason === 'unauthorized'
                      ? t('common:core.dataset.search.multi_embedding_rerank_unauthorized_tip')
                      : t('common:core.dataset.search.multi_embedding_rerank_unconfigured_tip')}
                  </Flex>
                )}
                <Button
                  px={3.5}
                  maxH={8}
                  flexShrink={0}
                  fontSize={'mini'}
                  onClick={() => handleConfirm()}
                >
                  {t('common:Confirm')}
                </Button>
              </HStack>
            )}
          </HStack>
        </ModalFooter>
      </Flex>

      {isQuickCreateOpen && (
        <QuickCreateDatasetModal
          parentId={parentId}
          onClose={onCloseQuickCreate}
          onSuccess={(newDataset) => {
            setSelectedDatasets((prev) => [...prev, newDataset]);
            loadDatasets();
          }}
        />
      )}
    </MyModal>
  );
};

export default DatasetSelectModal;
