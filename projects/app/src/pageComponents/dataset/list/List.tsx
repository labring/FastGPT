import React, { useMemo, useRef, useState } from 'react';
import { postChangeOwner, resumeInheritPer } from '@/web/core/dataset/api';
import ReferencedAppsPopover from '@/pageComponents/dashboard/ReferencedAppsPopover';
import { Box, Flex, Grid, HStack, Checkbox } from '@chakra-ui/react';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getDatasetTypeMeta } from '@fastgpt/global/core/dataset/utils';
import { canBatchOperateDataset, isDatasetItemOperable } from './utils';
import MyMenu from '@fastgpt/web/components/common/MyMenu';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useRouter } from 'next/router';
import PermissionIconText from '@/components/support/permission/IconText';
import Avatar from '@fastgpt/web/components/common/Avatar';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useUserStore } from '@/web/support/user/useUserStore';
import { checkTeamExportDatasetLimit } from '@/web/support/user/team/api';
import { downloadFetch } from '@/web/common/system/utils';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import dynamic from 'next/dynamic';
import { useContextSelector } from 'use-context-selector';
import { DatasetsContext } from './context';
import { DatasetRoleList } from '@fastgpt/global/support/permission/dataset/constant';
import ConfigPerModal from '@/components/support/permission/ConfigPerModal';
import {
  getCollaboratorList,
  postUpdateDatasetCollaborators
} from '@/web/core/dataset/api/collaborator';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import { useFolderDrag } from '@/components/common/folder/useFolderDrag';
import ResourceListCard from '@/pageComponents/dashboard/ResourceListCard';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import SideTag from './SideTag';
import UserBox from '@fastgpt/web/components/common/UserBox';
import { ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { useVirtualGridList } from '@fastgpt/web/hooks/useVirtualGridList';
import { formatTimeToChatTime } from '@fastgpt/global/common/string/time';
import {
  getResourceListDisplayTime,
  hasResourceListActiveFilter
} from '@/pageComponents/dashboard/agent/filters/utils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import ResourceCardSkeleton from '@/pageComponents/dashboard/ResourceCardSkeleton';

const EditResourceModal = dynamic(() => import('@/components/common/Modal/EditResourceModal'));

function List() {
  const { setLoading } = useSystemStore();
  const { isPc } = useSystem();
  const { t } = useSafeTranslation();
  const {
    loadMyDatasets,
    setMoveDatasetId,
    refetchPaths,
    editedDataset,
    setEditedDataset,
    onDelDataset,
    onUpdateDataset,
    myDatasets,
    ScrollData,
    isFetchingDatasets,
    isEmpty,
    folderDetail,
    searchKey,
    setSearchKey,
    listFilters,
    columnCount,
    pageSize,
    isBatchMode,
    selectedDatasetIds,
    onToggleSelectDataset
  } = useContextSelector(DatasetsContext, (v) => v);
  const { userInfo } = useUserStore();
  const router = useRouter();
  const { parentId = null } = router.query as { parentId?: string | null };
  const canCreateDataset = parentId
    ? Boolean(folderDetail?.permission.hasWritePer)
    : !!userInfo?.team?.permission.hasDatasetCreatePer;
  const [editPerDatasetId, setEditPerDatasetId] = useState<string>();
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const formatDatasets = useMemo(
    () =>
      myDatasets.map((item) => {
        const typeMeta = getDatasetTypeMeta(item.type);
        return {
          ...item,
          label: typeMeta.label,
          icon: typeMeta.icon
        };
      }),
    [myDatasets]
  );
  const hasActiveFilter = hasResourceListActiveFilter({
    searchKey,
    type: listFilters.type,
    creatorMode: listFilters.creator.mode,
    applyToolbarFilters: isPc
  });
  const isInitialLoading = !isEmpty && formatDatasets.length === 0 && isFetchingDatasets;

  const { gridRef, renderVirtualGridItems } = useVirtualGridList({
    list: formatDatasets,
    listKey: `${router.pathname}-${parentId || ''}-${searchKey}-${listFilters.type}-${listFilters.creator.mode}-${listFilters.creator.tmbIds.join(',')}-${listFilters.sort}-${columnCount}-${pageSize}-${isInitialLoading}-${isBatchMode}`,
    scrollContainerRef,
    estimatedRowHeight: 160,
    estimatedRowGap: 20,
    loadingItemCount: isInitialLoading ? pageSize : 0,
    renderLoadingItem: () => <ResourceCardSkeleton />
  });

  const parentDataset = useMemo(
    () => myDatasets.find((item) => item._id === parentId),
    [parentId, myDatasets]
  );

  const { openConfirm: openMoveConfirm, ConfirmModal: MoveConfirmModal } = useConfirm({
    type: 'common',
    title: t('common:move.confirm'),
    content: t('dataset:move.hint')
  });

  const { runAsync: updateDataset } = useRequest(onUpdateDataset);

  const { getBoxProps } = useFolderDrag({
    activeStyles: {
      borderColor: 'primary.600'
    },
    onDrop: (dragId: string, targetId: string) => {
      const dragDataset = myDatasets.find((item) => item._id === dragId);
      const targetDataset = myDatasets.find((item) => item._id === targetId);
      if (
        !dragDataset ||
        !isDatasetItemOperable(dragDataset) ||
        !targetDataset ||
        !isDatasetItemOperable(targetDataset) ||
        targetDataset.type !== DatasetTypeEnum.folder
      ) {
        return;
      }
      openMoveConfirm({
        onConfirm: () =>
          updateDataset({
            id: dragId,
            parentId: targetId
          })
      })();
    }
  });

  const editPerDataset = useMemo(
    () => myDatasets.find((item) => item._id === editPerDatasetId),
    [editPerDatasetId, myDatasets]
  );

  const { runAsync: exportDataset } = useRequest(
    async ({ _id, name }: { _id: string; name: string }) => {
      await checkTeamExportDatasetLimit(_id);

      await downloadFetch({
        url: `/api/core/dataset/exportAll?datasetId=${_id}`,
        filename: `${name}.xlsx`
      });
    },
    {
      manual: true,
      onBefore: () => {
        setLoading(true);
      },
      onFinally() {
        setLoading(false);
      },
      successToast: t('common:core.dataset.Start export'),
      errorToast: t('common:dataset.Export Dataset Limit Error')
    }
  );

  const { openConfirm, ConfirmModal } = useConfirm({
    type: 'delete'
  });

  const renderDatasetCard = (dataset: (typeof formatDatasets)[number]) => {
    const displayTime = getResourceListDisplayTime({
      sort: listFilters.sort,
      createTime: dataset.createTime,
      updateTime: dataset.updateTime
    });
    const isSelected = selectedDatasetIds.includes(dataset._id);
    const isNavigableItem = dataset.folderAccessMode === 'navigate';
    const isOperable = isDatasetItemOperable(dataset);
    const canBatchOperate = canBatchOperateDataset(dataset);

    return (
      <ResourceListCard
        key={dataset._id}
        lineHeight={1.5}
        h="100%"
        pt={5}
        pb={3}
        px={5}
        borderWidth={1.5}
        border={'base'}
        boxShadow={'2'}
        borderRadius={'lg'}
        minH={'150px'}
        cursor={!isBatchMode && !isOperable ? 'default' : undefined}
        isBatchMode={isBatchMode}
        isSelected={isSelected}
        canSelect={canBatchOperate}
        dragProps={getBoxProps({
          dataId: dataset._id,
          isFolder: dataset.type === DatasetTypeEnum.folder,
          isDisabled: isNavigableItem || !isOperable
        })}
        onClick={() => {
          if (isBatchMode) {
            if (canBatchOperate) {
              onToggleSelectDataset(dataset._id);
            }
            return;
          }
          if (!isOperable) {
            return;
          }
          if (dataset.type === DatasetTypeEnum.folder) {
            setSearchKey('');
            router.push({
              pathname: '/dataset/list',
              query: {
                parentId: dataset._id
              }
            });
          } else {
            router.push({
              pathname: '/dataset/detail',
              query: {
                datasetId: dataset._id,
                ...(dataset.type === DatasetTypeEnum.externalDataset ? { currentTab: 'test' } : {})
              }
            });
          }
        }}
      >
        <Flex w="100%">
          <Avatar src={dataset.avatar} borderRadius={6} w={'28px'} flexShrink={0} />
          <Box width="0" flex="1" className="textEllipsis" color={'myGray.900'} ml={2}>
            <MyTooltip label={dataset.name} showOnlyWhenOverflow>
              <Box className="textEllipsis">{dataset.name}</Box>
            </MyTooltip>
          </Box>

          {isBatchMode ? (
            canBatchOperate ? (
              <Checkbox size={'sm'} isChecked={isSelected} pointerEvents={'none'} />
            ) : (
              <MyTooltip label={t('common:read_only_no_batch_permission')}>
                <Box
                  w={'16px'}
                  h={'16px'}
                  borderRadius={'xs'}
                  border={'1px solid'}
                  borderColor={'#CECECE'}
                  bg={'#F9F9F9'}
                  cursor={'not-allowed'}
                />
              </MyTooltip>
            )
          ) : (
            dataset.type !== DatasetTypeEnum.folder && (
              <Box flexShrink={0} mr={-5}>
                <SideTag
                  type={dataset.type}
                  label={
                    dataset.type === DatasetTypeEnum.externalDataset
                      ? dataset.externalDatasetPluginName
                      : undefined
                  }
                  iconSrc={
                    dataset.type === DatasetTypeEnum.externalDataset
                      ? dataset.externalDatasetPluginAvatar
                      : undefined
                  }
                  py={0.5}
                  px={2}
                  borderLeftRadius={'sm'}
                  borderRightRadius={0}
                />
              </Box>
            )
          )}
        </Flex>

        <MyTooltip
          label={
            isNavigableItem
              ? t('common:no_intro')
              : dataset.intro ||
                (dataset.type === DatasetTypeEnum.folder
                  ? t('common:core.dataset.Folder placeholder')
                  : t('common:core.dataset.Intro Placeholder'))
          }
          showOnlyWhenOverflow
        >
          <Box
            flex={1}
            className={'textEllipsis3'}
            whiteSpace={'pre-wrap'}
            py={3}
            fontSize={'xs'}
            color={'myGray.500'}
          >
            {isNavigableItem
              ? t('common:no_intro')
              : dataset.intro ||
                (dataset.type === DatasetTypeEnum.folder
                  ? t('common:core.dataset.Folder placeholder')
                  : t('common:core.dataset.Intro Placeholder'))}
          </Box>
        </MyTooltip>

        <Flex
          h={'24px'}
          alignItems={'center'}
          justifyContent={'space-between'}
          fontSize={'sm'}
          fontWeight={500}
          color={'myGray.500'}
          display={isNavigableItem ? 'none' : 'flex'}
        >
          <HStack spacing={3.5}>
            <UserBox
              sourceMember={dataset.sourceMember}
              fontSize="xs"
              avatarSize="1rem"
              spacing={0.5}
            />
            <PermissionIconText
              flexShrink={0}
              private={dataset.private}
              iconColor="myGray.400"
              color={'myGray.500'}
            />
            {typeof dataset.appCount === 'number' && (
              <ReferencedAppsPopover
                resourceId={dataset._id}
                resourceType="dataset"
                count={dataset.appCount}
                trigger={'hover'}
              />
            )}
          </HStack>

          <HStack>
            {isPc && (
              <HStack spacing={0.5} className="time">
                <MyIcon name={'history'} w={'0.85rem'} color={'myGray.400'} />
                <Box color={'myGray.500'}>{t(formatTimeToChatTime(displayTime))}</Box>
              </HStack>
            )}
            {!isBatchMode &&
              isOperable &&
              (dataset.type === DatasetTypeEnum.folder
                ? dataset.permission.hasManagePer
                : dataset.permission.hasWritePer) && (
                <Box
                  className="more"
                  display={['', 'none']}
                  borderRadius={'md'}
                  _hover={{
                    '& .icon': {
                      bg: 'myGray.100'
                    }
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                  }}
                >
                  <MyMenu
                    Button={
                      <Box w={'22px'} h={'22px'}>
                        <MyIcon
                          className="icon"
                          name={'more'}
                          h={'16px'}
                          w={'16px'}
                          px={1}
                          py={1}
                          borderRadius={'md'}
                          cursor={'pointer'}
                        />
                      </Box>
                    }
                    menuList={[
                      {
                        children: [
                          {
                            icon: 'edit',
                            label: t('common:dataset.Edit Info'),
                            onClick: () =>
                              setEditedDataset({
                                id: dataset._id,
                                name: dataset.name,
                                intro: dataset.intro,
                                avatar: dataset.avatar
                              })
                          },
                          ...((parentDataset ? parentDataset : dataset)?.permission.hasManagePer
                            ? [
                                {
                                  icon: 'common/file/move',
                                  label: t('common:Move'),
                                  onClick: () => {
                                    setMoveDatasetId(dataset._id);
                                  }
                                }
                              ]
                            : []),
                          ...(dataset.permission.hasManagePer
                            ? [
                                {
                                  icon: 'key',
                                  label: t('common:permission.Permission'),
                                  onClick: () => setEditPerDatasetId(dataset._id)
                                }
                              ]
                            : [])
                        ]
                      },
                      ...(dataset.type !== DatasetTypeEnum.folder &&
                      dataset.type !== DatasetTypeEnum.externalDataset
                        ? [
                            {
                              children: [
                                {
                                  icon: 'export',
                                  label: t('common:Export'),
                                  onClick: () => {
                                    exportDataset(dataset);
                                  }
                                }
                              ]
                            }
                          ]
                        : []),
                      ...(dataset.permission.isOwner
                        ? [
                            {
                              children: [
                                {
                                  icon: 'delete',
                                  label: t('common:Delete'),
                                  type: 'danger' as const,
                                  onClick: () =>
                                    openConfirm({
                                      onConfirm: () =>
                                        onDelDataset(dataset._id).then(() => {
                                          refetchPaths();
                                          loadMyDatasets();
                                        }),
                                      customContent:
                                        dataset.type === DatasetTypeEnum.folder
                                          ? t('common:dataset.deleteFolderTips')
                                          : t('common:core.dataset.Delete Confirm'),
                                      inputConfirmText: dataset.name
                                    })()
                                }
                              ]
                            }
                          ]
                        : [])
                    ]}
                  />
                </Box>
              )}
          </HStack>
        </Flex>
      </ResourceListCard>
    );
  };

  return (
    <ScrollData
      ScrollContainerRef={scrollContainerRef}
      h={'full'}
      minH={0}
      pr={folderDetail ? [3, 2] : [3, 6]}
      mr={folderDetail ? [-3, -2] : [-3, -6]}
    >
      <>
        {isInitialLoading ? (
          <Grid
            ref={gridRef}
            pb={4}
            gridTemplateColumns={
              parentId
                ? ['1fr', 'repeat(2,1fr)', 'repeat(2,1fr)', 'repeat(3,1fr)']
                : ['1fr', 'repeat(2,1fr)', 'repeat(3,1fr)', 'repeat(3,1fr)', 'repeat(4,1fr)']
            }
            gridGap={5}
            alignItems={'stretch'}
          >
            {renderVirtualGridItems(renderDatasetCard)}
          </Grid>
        ) : (
          formatDatasets.length > 0 && (
            <Grid
              ref={gridRef}
              pb={4}
              gridTemplateColumns={
                parentId
                  ? ['1fr', 'repeat(2,1fr)', 'repeat(2,1fr)', 'repeat(3,1fr)']
                  : ['1fr', 'repeat(2,1fr)', 'repeat(3,1fr)', 'repeat(3,1fr)', 'repeat(4,1fr)']
              }
              gridGap={5}
              alignItems={'stretch'}
            >
              {renderVirtualGridItems(renderDatasetCard)}
            </Grid>
          )
        )}
        {isEmpty && (
          <EmptyTip
            pt={'35vh'}
            text={
              hasActiveFilter
                ? undefined
                : canCreateDataset
                  ? t('common:core.dataset.Empty Dataset Tips')
                  : t('common:core.dataset.Empty Dataset Tips No Permission')
            }
            flexGrow="1"
          />
        )}

        {editedDataset && (
          <EditResourceModal
            {...editedDataset}
            title={t('common:dataset.Edit Info')}
            onClose={() => setEditedDataset(undefined)}
            onEdit={async (data) => {
              await onUpdateDataset({
                id: editedDataset.id,
                name: data.name,
                intro: data.intro,
                avatar: data.avatar
              });
            }}
          />
        )}

        {!!editPerDataset && (
          <ConfigPerModal
            onChangeOwner={(tmbId: string) =>
              postChangeOwner({
                datasetId: editPerDataset._id,
                ownerId: tmbId
              }).then(() => loadMyDatasets({ silent: true, resourceId: editPerDataset._id }))
            }
            hasParent={!!parentId}
            refetchResource={() => loadMyDatasets({ silent: true, resourceId: editPerDataset._id })}
            isInheritPermission={editPerDataset.inheritPermission}
            resumeInheritPermission={() =>
              resumeInheritPer(editPerDataset._id).then(() =>
                loadMyDatasets({ silent: true, resourceId: editPerDataset._id })
              )
            }
            avatar={editPerDataset.avatar}
            name={editPerDataset.name}
            managePer={{
              defaultRole: ReadRoleVal,
              permission: editPerDataset.permission,
              onGetCollaboratorList: () => getCollaboratorList(editPerDataset._id),
              roleList: DatasetRoleList,
              onUpdateCollaborators: (props) =>
                postUpdateDatasetCollaborators({
                  ...props,
                  datasetId: editPerDataset._id
                }),
              refreshDeps: [editPerDataset._id, editPerDataset.inheritPermission]
            }}
            onClose={() => setEditPerDatasetId(undefined)}
          />
        )}
        <ConfirmModal />
        <MoveConfirmModal />
      </>
    </ScrollData>
  );
}

export default List;
