import React from 'react';
import { Box, Flex, Button, Link, useDisclosure, HStack } from '@chakra-ui/react';
import { postDatasetCollection, putDatasetCollectionById } from '@/web/core/dataset/api/collection';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyInput from '@/components/MyInput';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useRouter } from 'next/router';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import MyMenu from '@fastgpt/web/components/common/MyMenu';
import { useEditTitle } from '@/web/common/hooks/useEditTitle';
import {
  DatasetCollectionTypeEnum,
  DatasetTypeEnum,
  DatasetStatusEnum,
  ImportDataSourceEnum
} from '@fastgpt/global/core/dataset/constants';
import { getDatasetTypeMeta, isApiDatasetType } from '@fastgpt/global/core/dataset/utils';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import EditFolderModal, { useEditFolder } from '../../EditFolderModal';
import { TabEnum } from '../../../../pages/dataset/detail/index';
import FolderPath from '@/components/common/folder/Path';
import dynamic from 'next/dynamic';

import { useContextSelector } from 'use-context-selector';
import { CollectionPageContext } from './Context';
import { DatasetPageContext } from '@/web/core/dataset/context/datasetPageContext';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import DatasetTagFilter from './DatasetTagFilter';
import MyBox from '@fastgpt/web/components/common/MyBox';
import MyTag from '@fastgpt/web/components/common/Tag/index';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import TagManageModal from './TagManageModal';
import { useToast } from '@fastgpt/web/hooks/useToast';

const FileSourceSelector = dynamic(() => import('../Import/components/FileSourceSelector'));
const BackupImportModal = dynamic(() => import('./BackupImportModal'));
const TemplateImportModal = dynamic(() => import('./TemplateImportModal'));

const HeaderImportButton = ({ children }: { children: React.ReactNode }) => (
  <Button
    h={'36px'}
    minH={'36px'}
    px={'14px'}
    variant={'primary'}
    leftIcon={<MyIcon name={'common/folderImport'} w={'18px'} h={'18px'} color={'white'} />}
    fontSize={'sm'}
    fontWeight={'500'}
    borderRadius={'sm'}
    whiteSpace={'nowrap'}
  >
    {children}
  </Button>
);

const Header = ({
  hasTrainingData,
  hasTrainingError,
  onOpenTrainingErrorModal
}: {
  hasTrainingData: boolean;
  hasTrainingError: boolean;
  onOpenTrainingErrorModal: () => void;
}) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const { feConfigs } = useSystemStore();
  const { isPc } = useSystem();

  const datasetDetail = useContextSelector(DatasetPageContext, (v) => v.datasetDetail);
  const permissionSwitch = useContextSelector(DatasetPageContext, (v) => v.permissionSwitch);
  const paths = useContextSelector(DatasetPageContext, (v) => v.collectionPaths);
  const collectionFolderAccessMode = useContextSelector(
    DatasetPageContext,
    (v) => v.collectionFolderAccessMode
  );
  // 导航目录没有真实权限，不展示任何创建/导入/标签管理入口
  const canWriteCurrentFolder =
    datasetDetail.permission.hasWritePer && collectionFolderAccessMode === 'read';

  const router = useRouter();
  const { parentId = '' } = router.query as { parentId: string };

  const {
    searchText,
    setSearchText,
    total,
    refreshCollections,
    onOpenWebsiteModal,
    openDatasetSyncConfirm
  } = useContextSelector(CollectionPageContext, (v) => v);

  const { editFolderData, setEditFolderData } = useEditFolder();
  const { onOpenModal: onOpenCreateVirtualFileModal, EditModal: EditCreateVirtualFileModal } =
    useEditTitle({
      title: t('common:dataset.Create manual collection'),
      tip: t('common:dataset.Manual collection Tip'),
      canEmpty: false
    });

  // Import collection
  const {
    isOpen: isOpenFileSourceSelector,
    onOpen: onOpenFileSourceSelector,
    onClose: onCloseFileSourceSelector
  } = useDisclosure();
  // Backup import modal
  const {
    isOpen: isOpenBackupImportModal,
    onOpen: onOpenBackupImportModal,
    onClose: onCloseBackupImportModal
  } = useDisclosure();
  // Template import modal
  const {
    isOpen: isOpenTemplateImportModal,
    onOpen: onOpenTemplateImportModal,
    onClose: onCloseTemplateImportModal
  } = useDisclosure();
  const {
    isOpen: isTagManageModalOpen,
    onOpen: onOpenTagManageModal,
    onClose: onCloseTagManageModal
  } = useDisclosure();

  const { runAsync: onCreateCollection } = useRequest(
    async ({
      name,
      type
    }: {
      name: string;
      type: DatasetCollectionTypeEnum.folder | DatasetCollectionTypeEnum.virtual;
    }) => {
      const id = await postDatasetCollection({
        parentId,
        datasetId: datasetDetail._id,
        name,
        type
      });
      return id;
    },
    {
      onSuccess() {
        refreshCollections();
      },
      successToast: t('common:create_success'),
      errorToast: t('common:create_failed')
    }
  );

  const isWebSite = datasetDetail?.type === DatasetTypeEnum.websiteDataset;
  const showActionButtons = hasTrainingError || canWriteCurrentFolder;
  const isIndexModelAvailable = datasetDetail.vectorModel?.isActive === true;
  const blockMissingIndexModel = (onClick?: () => void) => () => {
    if (isIndexModelAvailable) return onClick?.();
    toast({
      status: 'error',
      title: t('app:dataset.Configure_index_model_first')
    });
  };

  return (
    <MyBox display={'flex'} flexDir={['column', 'row']} alignItems={['stretch', 'center']} gap={3}>
      <Flex
        flex={[null, 1]}
        minW={0}
        flexDir={['column', 'row']}
        alignItems={['stretch', 'center']}
        gap={3}
      >
        <Box flex={'0 1 auto'} minW={0} maxW={'100%'} fontWeight={'500'} color={'myGray.900'}>
          <FolderPath
            paths={paths.map((path, i) => ({
              parentId: path.parentId,
              parentName: i === paths.length - 1 ? `${path.parentName}` : path.parentName
            }))}
            FirstPathDom={
              <Flex
                flexDir={'column'}
                justify={'center'}
                h={'100%'}
                fontSize={isWebSite ? 'sm' : 'md'}
                fontWeight={'500'}
                color={'myGray.600'}
              >
                <Flex align={'center'}>
                  {!isWebSite && (
                    <MyIcon name="common/list" mr={2} w={'20px'} color={'black'} flexShrink={0} />
                  )}
                  {t(getDatasetTypeMeta(datasetDetail.type).collectionLabel)}({total})
                </Flex>
                {/* Website sync */}
                {datasetDetail?.websiteConfig?.url && (
                  <Flex fontSize={'mini'}>
                    <Box>{t('common:core.dataset.website.Base Url')}:</Box>
                    <Link
                      className="textEllipsis"
                      maxW={'300px'}
                      href={datasetDetail.websiteConfig.url}
                      target="_blank"
                      color={'blue.700'}
                    >
                      {datasetDetail.websiteConfig.url}
                    </Link>
                  </Flex>
                )}
              </Flex>
            }
            onClick={(e) => {
              router.replace({
                query: {
                  ...router.query,
                  parentId: e
                }
              });
            }}
          />
        </Box>

        {/* search input */}
        {isPc && (
          <MyInput
            w={'204px'}
            maxW={'250px'}
            flex={'0 1 204px'}
            minW={0}
            size={'sm'}
            h={'36px'}
            placeholder={t('common:Search') || ''}
            value={searchText}
            leftIcon={
              <MyIcon
                name="common/searchLight"
                position={'absolute'}
                w={'16px'}
                color={'myGray.500'}
              />
            }
            onChange={(e) => {
              setSearchText(e.target.value);
            }}
          />
        )}

        {/* Tag */}
        {datasetDetail.type !== DatasetTypeEnum.websiteDataset &&
          datasetDetail.type !== UNKNOWN_ENUM_VALUE &&
          feConfigs?.isPlus && <DatasetTagFilter />}
      </Flex>

      {showActionButtons && (
        <Flex alignItems={'center'} flexWrap={['wrap', 'nowrap']} gap={3} flexShrink={0}>
          {hasTrainingError && (
            <Button
              variant={'whiteBase'}
              h={'36px'}
              px={'14px'}
              color={'red.400'}
              borderColor={'red.400'}
              _hover={{
                color: 'red.400',
                borderColor: 'red.400'
              }}
              onClick={onOpenTrainingErrorModal}
            >
              {t('dataset:training_error_list')}
            </Button>
          )}
          {datasetDetail.type !== DatasetTypeEnum.websiteDataset &&
            datasetDetail.type !== UNKNOWN_ENUM_VALUE &&
            canWriteCurrentFolder &&
            feConfigs?.isPlus && (
              <Button
                h={'36px'}
                px={'14px'}
                variant={'primaryOutline'}
                color={'primary.700'}
                leftIcon={<MyIcon name={'core/dataset/tag'} w={'18px'} h={'18px'} />}
                onClick={onOpenTagManageModal}
              >
                {t('dataset:tag.manage')}
              </Button>
            )}

          {/* diff collection button */}
          {canWriteCurrentFolder && !permissionSwitch && (
            <Box>
              {datasetDetail?.type === DatasetTypeEnum.dataset && (
                <MyMenu
                  offset={[0, 5]}
                  Button={
                    <HeaderImportButton>
                      {t('common:dataset.collections.Create And Import')}
                    </HeaderImportButton>
                  }
                  menuList={[
                    {
                      children: [
                        {
                          label: (
                            <Flex>
                              <MyIcon name={'common/folderFill'} w={'20px'} mr={2} />
                              {t('common:Folder')}
                            </Flex>
                          ),
                          onClick: () => setEditFolderData({})
                        },
                        {
                          label: (
                            <Flex>
                              <MyIcon name={'core/dataset/fileCollection'} mr={2} w={'20px'} />
                              {t('common:core.dataset.Text collection')}
                            </Flex>
                          ),
                          onClick: blockMissingIndexModel(onOpenFileSourceSelector)
                        },
                        ...(feConfigs?.isPlus
                          ? [
                              {
                                label: (
                                  <Flex>
                                    <MyIcon name={'image'} mr={2} w={'20px'} />
                                    {t('dataset:core.dataset.Image collection')}
                                  </Flex>
                                ),
                                onClick: blockMissingIndexModel(() =>
                                  router.replace({
                                    query: {
                                      ...router.query,
                                      currentTab: TabEnum.import,
                                      source: ImportDataSourceEnum.imageDataset
                                    }
                                  })
                                )
                              },
                              {
                                label: (
                                  <Flex>
                                    <MyIcon
                                      name={'core/dataset/audioCollection'}
                                      mr={2}
                                      w={'20px'}
                                    />
                                    {t('dataset:core.dataset.Audio collection')}
                                  </Flex>
                                ),
                                disabled:
                                  !datasetDetail.audioModel?.modelId ||
                                  datasetDetail.audioModel.isActive === false,
                                disabledTip: t('dataset:please_config_audio_model_first'),
                                onClick: blockMissingIndexModel(() =>
                                  router.replace({
                                    query: {
                                      ...router.query,
                                      currentTab: TabEnum.import,
                                      source: ImportDataSourceEnum.audioDataset
                                    }
                                  })
                                )
                              },
                              {
                                label: (
                                  <Flex>
                                    <MyIcon
                                      name={'core/dataset/videoCollection'}
                                      mr={2}
                                      w={'20px'}
                                    />
                                    {t('dataset:core.dataset.Video collection')}
                                  </Flex>
                                ),
                                disabled:
                                  !datasetDetail.videoModel?.modelId ||
                                  datasetDetail.videoModel.isActive === false,
                                disabledTip: t('dataset:please_config_video_model_first'),
                                onClick: blockMissingIndexModel(() =>
                                  router.replace({
                                    query: {
                                      ...router.query,
                                      currentTab: TabEnum.import,
                                      source: ImportDataSourceEnum.videoDataset
                                    }
                                  })
                                )
                              }
                            ]
                          : []),

                        {
                          label: (
                            <Flex>
                              <MyIcon name={'core/dataset/manualCollection'} mr={2} w={'20px'} />
                              {t('dataset:empty_collection')}
                            </Flex>
                          ),
                          onClick: blockMissingIndexModel(() => {
                            onOpenCreateVirtualFileModal({
                              defaultVal: '',
                              onSuccess: (name) =>
                                onCreateCollection({
                                  name,
                                  type: DatasetCollectionTypeEnum.virtual
                                })
                            });
                          })
                        }
                      ]
                    },
                    {
                      children: [
                        {
                          label: (
                            <Flex>
                              <MyIcon name={'common/layer'} w={'20px'} mr={2} />
                              {t('dataset:template_dataset')}
                            </Flex>
                          ),
                          onClick: blockMissingIndexModel(onOpenTemplateImportModal)
                        },
                        {
                          label: (
                            <Flex>
                              <MyIcon name={'backup'} mr={2} w={'20px'} />
                              {t('dataset:backup_dataset')}
                            </Flex>
                          ),
                          onClick: blockMissingIndexModel(onOpenBackupImportModal)
                        }
                      ]
                    }
                  ]}
                />
              )}
              {datasetDetail?.type === DatasetTypeEnum.websiteDataset && (
                <>
                  {datasetDetail?.websiteConfig?.url ? (
                    <>
                      {datasetDetail.status === DatasetStatusEnum.active && (
                        <HStack gap={2}>
                          <Button
                            onClick={onOpenWebsiteModal}
                            leftIcon={<MyIcon name="change" w={'1rem'} />}
                          >
                            {t('dataset:params_config')}
                          </Button>
                          {feConfigs?.isPlus && (
                            <Button
                              variant={'whitePrimary'}
                              onClick={openDatasetSyncConfirm}
                              leftIcon={<MyIcon name="common/confirm/restoreTip" w={'1rem'} />}
                              isDisabled={hasTrainingData}
                            >
                              {t('dataset:immediate_sync')}
                            </Button>
                          )}
                        </HStack>
                      )}
                      {datasetDetail.status === DatasetStatusEnum.syncing && (
                        <MyTag
                          colorSchema="purple"
                          showDot
                          px={3}
                          h={'36px'}
                          DotStyles={{
                            w: '8px',
                            h: '8px',
                            animation: 'zoomStopIcon 0.5s infinite alternate'
                          }}
                        >
                          {t('common:core.dataset.status.syncing')}
                        </MyTag>
                      )}
                      {datasetDetail.status === DatasetStatusEnum.waiting && (
                        <MyTag
                          colorSchema="gray"
                          showDot
                          px={3}
                          h={'36px'}
                          DotStyles={{
                            w: '8px',
                            h: '8px',
                            animation: 'zoomStopIcon 0.5s infinite alternate'
                          }}
                        >
                          {t('common:core.dataset.status.waiting')}
                        </MyTag>
                      )}
                      {datasetDetail.status === DatasetStatusEnum.error && (
                        <MyTag colorSchema="red" showDot px={3} h={'36px'}>
                          <HStack spacing={1}>
                            <Box>{t('dataset:status_error')}</Box>
                            <QuestionTip color={'red.500'} label={datasetDetail.errorMsg} />
                          </HStack>
                        </MyTag>
                      )}
                    </>
                  ) : (
                    <Button
                      onClick={onOpenWebsiteModal}
                      leftIcon={<MyIcon name="common/setting" w={'18px'} />}
                    >
                      {t('common:core.dataset.Set Website Config')}
                    </Button>
                  )}
                </>
              )}
              {datasetDetail?.type === DatasetTypeEnum.externalFile && (
                <MyMenu
                  offset={[0, 5]}
                  Button={
                    <HeaderImportButton>
                      {t('common:dataset.collections.Create And Import')}
                    </HeaderImportButton>
                  }
                  menuList={[
                    {
                      children: [
                        {
                          label: (
                            <Flex>
                              <MyIcon name={'common/folderFill'} w={'20px'} mr={2} />
                              {t('common:Folder')}
                            </Flex>
                          ),
                          onClick: () => setEditFolderData({})
                        },
                        {
                          label: (
                            <Flex>
                              <MyIcon name={'core/dataset/fileCollection'} mr={2} w={'20px'} />
                              {t('common:core.dataset.Text collection')}
                            </Flex>
                          ),
                          onClick: blockMissingIndexModel(() =>
                            router.replace({
                              query: {
                                ...router.query,
                                currentTab: TabEnum.import,
                                source: ImportDataSourceEnum.externalFile
                              }
                            })
                          )
                        }
                      ]
                    }
                  ]}
                />
              )}
              {/* apiDataset */}
              {isApiDatasetType(datasetDetail.type) && (
                <>
                  {datasetDetail.status === DatasetStatusEnum.active && (
                    <HStack gap={2}>
                      <Flex
                        px={3.5}
                        py={2}
                        borderRadius={'sm'}
                        cursor={'pointer'}
                        bg={'primary.500'}
                        overflow={'hidden'}
                        color={'white'}
                        onClick={blockMissingIndexModel(() =>
                          router.replace({
                            query: {
                              ...router.query,
                              currentTab: TabEnum.import,
                              source: ImportDataSourceEnum.apiDataset
                            }
                          })
                        )}
                      >
                        <Flex h={'20px'} alignItems={'center'}>
                          <MyIcon
                            name={'common/folderImport'}
                            mr={2}
                            w={'18px'}
                            h={'18px'}
                            color={'white'}
                          />
                        </Flex>
                        <Box h={'20px'} fontSize={'sm'} fontWeight={'500'}>
                          {t('dataset:add_file')}
                        </Box>
                      </Flex>
                      {!hasTrainingData && feConfigs?.isPlus && (
                        <Button
                          variant={'whitePrimary'}
                          onClick={openDatasetSyncConfirm}
                          leftIcon={<MyIcon name="common/confirm/restoreTip" w={'1rem'} />}
                        >
                          {t('dataset:immediate_sync')}
                        </Button>
                      )}
                    </HStack>
                  )}
                  {datasetDetail.status === DatasetStatusEnum.syncing && (
                    <MyTag
                      colorSchema="purple"
                      showDot
                      px={3}
                      h={'36px'}
                      DotStyles={{
                        w: '8px',
                        h: '8px',
                        animation: 'zoomStopIcon 0.5s infinite alternate'
                      }}
                    >
                      {t('common:core.dataset.status.syncing')}
                    </MyTag>
                  )}
                  {datasetDetail.status === DatasetStatusEnum.waiting && (
                    <MyTag
                      colorSchema="gray"
                      showDot
                      px={3}
                      h={'36px'}
                      DotStyles={{
                        w: '8px',
                        h: '8px',
                        animation: 'zoomStopIcon 0.5s infinite alternate'
                      }}
                    >
                      {t('common:core.dataset.status.waiting')}
                    </MyTag>
                  )}
                  {datasetDetail.status === DatasetStatusEnum.error && (
                    <MyTag colorSchema="red" showDot px={3} h={'36px'}>
                      <HStack spacing={1}>
                        <Box>{t('dataset:status_error')}</Box>
                        <QuestionTip color={'red.500'} label={datasetDetail.errorMsg} />
                      </HStack>
                    </MyTag>
                  )}
                </>
              )}
            </Box>
          )}
        </Flex>
      )}

      {/* modal */}
      {!!editFolderData && (
        <EditFolderModal
          onClose={() => setEditFolderData(undefined)}
          editCallback={async (name) => {
            try {
              if (editFolderData.id) {
                await putDatasetCollectionById({
                  id: editFolderData.id,
                  name
                });
                refreshCollections();
              } else {
                onCreateCollection({
                  name,
                  type: DatasetCollectionTypeEnum.folder
                });
              }
            } catch (error) {
              return Promise.reject(error);
            }
          }}
          isEdit={!!editFolderData.id}
          name={editFolderData.name}
        />
      )}
      <EditCreateVirtualFileModal closeBtnText={t('common:Cancel')} size="sm" />
      {isOpenFileSourceSelector && <FileSourceSelector onClose={onCloseFileSourceSelector} />}
      {isOpenBackupImportModal && (
        <BackupImportModal
          onFinish={() => {
            refreshCollections({ firstPage: true });
          }}
          onClose={onCloseBackupImportModal}
        />
      )}
      {isOpenTemplateImportModal && (
        <TemplateImportModal
          onFinish={() => {
            refreshCollections({ firstPage: true });
          }}
          onClose={onCloseTemplateImportModal}
        />
      )}
      {isTagManageModalOpen && (
        <TagManageModal
          onClose={() => {
            onCloseTagManageModal();
            refreshCollections({ firstPage: true });
          }}
        />
      )}
    </MyBox>
  );
};

export default Header;
