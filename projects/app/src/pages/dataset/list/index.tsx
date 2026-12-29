'use client';
import React, { useCallback, useMemo, useState } from 'react';
import { Box, Flex, Button, InputGroup, InputLeftElement, Input } from '@chakra-ui/react';
import { useRouter } from 'next/router';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import FolderPath from '@/components/common/folder/Path';
import List from '@/pageComponents/dataset/list/List';
import DatasetContextProvider, {
  DatasetsContext
} from '../../../pageComponents/dataset/list/context';
import { useContextSelector } from 'use-context-selector';
import MultipleMenu from '@fastgpt/web/components/common/MyMenu/Multiple';
import { AddIcon } from '@chakra-ui/icons';
import { useUserStore } from '@/web/support/user/useUserStore';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { FolderIcon } from '@fastgpt/global/common/file/image/constants';
import { type EditFolderFormType } from '@fastgpt/web/components/common/MyModal/EditFolderModal';
import dynamic from 'next/dynamic';
import {
  postCreateDatasetFolder,
  resumeInheritPer,
  getExternalDatasetPlugins
} from '@/web/core/dataset/api';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import type { ExternalDatasetPluginReadType } from '@fastgpt/global/openapi/core/dataset/external/api';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import FolderSlideCard from '@/components/common/folder/SlideCard';
import { DatasetRoleList } from '@fastgpt/global/support/permission/dataset/constant';
import {
  postUpdateDatasetCollaborators,
  getCollaboratorList
} from '@/web/core/dataset/api/collaborator';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import { type CreateDatasetType } from '@/pageComponents/dataset/list/CreateModal';
import { resolveDatasetCreateAction } from '@/pageComponents/dataset/list/commercialDatasetTypes';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import {
  canCreateSubFolder,
  DEFAULT_MAX_FOLDER_DEPTH,
  normalizeParentId
} from '@fastgpt/global/common/parentFolder/depth';
import { ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import ProModal from '@/components/ProTip/ProModal';
import DatasetListFilters from '@/pageComponents/dataset/list/ListFilters';
import ModelIssuesBanner from '@/pageComponents/model/ModelIssuesBanner';

const EditFolderModal = dynamic(
  () => import('@fastgpt/web/components/common/MyModal/EditFolderModal')
);

const CreateModal = dynamic(() => import('@/pageComponents/dataset/list/CreateModal'));

const Dataset = () => {
  const { isPc } = useSystem();
  const { t, i18n } = useSafeTranslation();
  const router = useRouter();
  const lang = i18n?.language || 'zh-CN';
  const parentId = normalizeParentId(router.query.parentId);

  const {
    paths,
    refetchPaths,
    loadMyDatasets,
    refetchFolderDetail,
    folderDetail,
    setMoveDatasetId,
    onDelDataset,
    onUpdateDataset,
    searchKey,
    setSearchKey,
    listFilters,
    setListFilters,
    isBatchMode,
    setIsBatchMode
  } = useContextSelector(DatasetsContext, (v) => v);
  const { userInfo } = useUserStore();
  const { feConfigs } = useSystemStore();
  const maxFolderDepth = feConfigs?.limit?.maxFolderDepth ?? DEFAULT_MAX_FOLDER_DEPTH;
  const canCreateFolder = canCreateSubFolder({
    parentId,
    pathsOrLength: paths,
    maxFolderLevel: maxFolderDepth
  });
  const hasCreatePer = parentId
    ? Boolean(folderDetail?.permission.hasWritePer)
    : !!userInfo?.team?.permission.hasDatasetCreatePer;

  const [editFolderData, setEditFolderData] = useState<EditFolderFormType>();
  const [createDatasetType, setCreateDatasetType] = useState<CreateDatasetType>();
  const [selectedExternalPlugin, setSelectedExternalPlugin] =
    useState<ExternalDatasetPluginReadType>();
  const [proModalOpen, setProModalOpen] = useState(false);

  const { data: externalDatasetPlugins = [] } = useRequest(
    async () => (hasCreatePer ? getExternalDatasetPlugins() : []),
    {
      manual: false,
      refreshDeps: [hasCreatePer],
      errorToast: ''
    }
  );

  const onSelectDatasetType = useCallback(
    (type: CreateDatasetType) => {
      if (resolveDatasetCreateAction(type, feConfigs?.isPlus) === 'proModal') {
        setProModalOpen(true);
        return;
      }
      setSelectedExternalPlugin(undefined);
      setCreateDatasetType(type);
    },
    [feConfigs?.isPlus]
  );

  const onSelectExternalPlugin = useCallback((plugin: ExternalDatasetPluginReadType) => {
    setSelectedExternalPlugin(plugin);
    setCreateDatasetType(DatasetTypeEnum.externalDataset);
  }, []);

  const externalDatasetSubMenu = useMemo(() => {
    if (externalDatasetPlugins.length === 0) {
      return [
        {
          children: [
            {
              icon: 'core/dataset/pluginDatasetColor',
              label: t('dataset:external_dataset_no_plugin_short'),
              disabled: true,
              disabledTip: t('dataset:external_dataset_no_plugin_tip')
            }
          ]
        }
      ];
    }

    return [
      {
        children: externalDatasetPlugins.map((plugin) => ({
          icon: plugin.icon || 'core/dataset/pluginDatasetColor',
          iconStyle: {
            bg: 'white',
            borderRadius: '6px',
            boxShadow: '3'
          },
          label: parseI18nString(plugin.name, lang) || plugin.pluginId,
          onClick: () => onSelectExternalPlugin(plugin)
        }))
      }
    ];
  }, [externalDatasetPlugins, lang, onSelectExternalPlugin, t]);

  const RenderSearchInput = useMemo(
    () => (
      <InputGroup maxW={['auto', '250px']}>
        <InputLeftElement h={'full'} alignItems={'center'} display={'flex'}>
          <MyIcon color={'myGray.600'} name={'common/searchLight'} w={'1rem'} />
        </InputLeftElement>
        <Input
          pl={'34px'}
          value={searchKey}
          onChange={(e) => setSearchKey(e.target.value)}
          placeholder={t('common:dataset.dataset_name')}
          py={0}
          lineHeight={'34px'}
          maxLength={30}
          bg={'white'}
        />
      </InputGroup>
    ),
    [searchKey, setSearchKey, t]
  );

  return (
    <Flex flexDirection={'column'} h={'100%'}>
      <Flex gap={5} flex={'1 0 0'} h={0}>
        <Flex
          flex={'1 0 0'}
          flexDirection={'column'}
          h={'100%'}
          pr={folderDetail ? [3, 2] : [3, 6]}
          pl={6}
          pt={6}
          overflowY={'hidden'}
          overflowX={'hidden'}
        >
          <Flex alignItems={'center'} gap={3} minW={0} flexWrap={'wrap'} flexShrink={0}>
            <Box flexShrink={0}>
              <FolderPath
                rootName={t('common:navbar.Datasets')}
                paths={paths}
                hoverStyle={{ bg: 'myGray.200' }}
                FirstPathDom={
                  <Flex alignItems={'center'}>
                    <Box
                      pl={2}
                      letterSpacing={1}
                      fontSize={'1.25rem'}
                      fontWeight={'bold'}
                      color={'myGray.900'}
                    >
                      {t('common:core.dataset.My Dataset')}
                    </Box>
                  </Flex>
                }
                onClick={(e) => {
                  router.push({
                    query: {
                      parentId: e
                    }
                  });
                }}
              />
            </Box>

            {isPc && (
              <>
                <Box flexShrink={0}>{RenderSearchInput}</Box>
                <DatasetListFilters value={listFilters} onChange={setListFilters} />
              </>
            )}

            <Flex flex={1} />

            {(isPc || hasCreatePer) && (
              <Flex alignItems={'center'} gap={'12px'} pl={[0, 4]}>
                {isPc && (
                  <Button
                    variant={'primaryOutline'}
                    px={'14px'}
                    iconSpacing={'6px'}
                    {...(isBatchMode && {
                      bg: 'primary.50',
                      borderColor: 'primary.600',
                      color: 'primary.600',
                      _hover: {
                        bg: 'primary.100'
                      }
                    })}
                    leftIcon={<MyIcon name={'common/checkSquareBroken'} w={'18px'} h={'18px'} />}
                    onClick={() => setIsBatchMode((prev) => !prev)}
                  >
                    {t('common:batch_manage')}
                  </Button>
                )}
                {hasCreatePer && (
                  <MultipleMenu
                    size="md"
                    width={'300px'}
                    Trigger={
                      <Button variant={'primary'} px="0">
                        <Flex alignItems={'center'} px={5}>
                          <AddIcon mr={2} />
                          <Box>{t('common:new_create')}</Box>
                        </Flex>
                      </Button>
                    }
                    menuList={[
                      {
                        children: [
                          {
                            icon: 'core/dataset/commonDatasetColor',
                            label: t('dataset:common_dataset'),
                            description: t('dataset:common_dataset_desc'),
                            onClick: () => onSelectDatasetType(DatasetTypeEnum.dataset)
                          },
                          {
                            icon: 'core/dataset/websiteDatasetColor',
                            label: t('dataset:website_dataset'),
                            description: t('dataset:website_dataset_desc'),
                            onClick: () => onSelectDatasetType(DatasetTypeEnum.websiteDataset)
                          },
                          {
                            icon: 'core/dataset/pluginDatasetColor',
                            label: t('dataset:external_dataset'),
                            description: t('dataset:external_dataset_desc'),
                            menuList: externalDatasetSubMenu
                          },
                          {
                            icon: 'core/dataset/otherDataset',
                            label: t('dataset:other_dataset'),
                            description: t('dataset:external_other_dataset_desc'),
                            menuList: [
                              {
                                children: [
                                  {
                                    icon: 'core/dataset/externalDatasetColor',
                                    label: t('dataset:api_file'),
                                    description: t('dataset:external_file_dataset_desc'),
                                    onClick: () => onSelectDatasetType(DatasetTypeEnum.apiDataset)
                                  },
                                  ...(feConfigs?.show_dataset_feishu !== false
                                    ? [
                                        {
                                          icon: 'core/dataset/feishuDatasetColor',
                                          label: t('dataset:feishu_dataset'),
                                          description: t('dataset:feishu_dataset_desc'),
                                          onClick: () => onSelectDatasetType(DatasetTypeEnum.feishu)
                                        }
                                      ]
                                    : []),
                                  ...(feConfigs?.show_dataset_yuque !== false
                                    ? [
                                        {
                                          icon: 'core/dataset/yuqueDatasetColor',
                                          label: t('dataset:yuque_dataset'),
                                          description: t('dataset:yuque_dataset_desc'),
                                          onClick: () => onSelectDatasetType(DatasetTypeEnum.yuque)
                                        }
                                      ]
                                    : []),
                                  ...(feConfigs?.show_dataset_dingtalk !== false
                                    ? [
                                        {
                                          icon: 'core/dataset/dingtalkDatasetColor',
                                          label: t('dataset:dingtalk_dataset'),
                                          description: t('dataset:dingtalk_dataset_desc'),
                                          onClick: () =>
                                            onSelectDatasetType(DatasetTypeEnum.dingtalk)
                                        }
                                      ]
                                    : [])
                                ]
                              }
                            ]
                          }
                        ]
                      },
                      {
                        children: [
                          {
                            icon: FolderIcon,
                            label: t('common:Folder'),
                            disabled: !canCreateFolder,
                            disabledTip: t('common:folder_depth_limit_tip'),
                            onClick: () => setEditFolderData({})
                          }
                        ]
                      }
                    ]}
                  />
                )}
              </Flex>
            )}
          </Flex>

          {!isPc && <Box mt={2}>{RenderSearchInput}</Box>}

          <ModelIssuesBanner category={'dataset'} onReplaced={loadMyDatasets} />
          <MyBox flex={'1 0 0'} minH={0}>
            <List />
          </MyBox>
        </Flex>

        {!!folderDetail && isPc && (
          <Box pt={[4, 6]} pr={[4, 6]} h={'100%'} pb={4} overflow={'auto'}>
            <FolderSlideCard
              resumeInheritPermission={() => resumeInheritPer(folderDetail._id)}
              isInheritPermission={folderDetail.inheritPermission}
              hasParent={!!folderDetail.parentId}
              refetchResource={() => Promise.all([refetchFolderDetail(), loadMyDatasets()])}
              refreshDeps={[folderDetail._id, folderDetail.inheritPermission]}
              name={folderDetail.name}
              intro={folderDetail.intro}
              onEdit={() => {
                setEditFolderData({
                  id: folderDetail._id,
                  name: folderDetail.name,
                  intro: folderDetail.intro
                });
              }}
              onMove={() => setMoveDatasetId(folderDetail._id)}
              deleteTip={t('common:dataset.deleteFolderTips')}
              onDelete={() =>
                onDelDataset(folderDetail._id).then(() => {
                  router.replace({
                    query: {
                      ...router.query,
                      parentId: folderDetail.parentId
                    }
                  });
                })
              }
              managePer={{
                defaultRole: ReadRoleVal,
                permission: folderDetail.permission,
                onGetCollaboratorList: () => getCollaboratorList(folderDetail._id),
                roleList: DatasetRoleList,
                onUpdateCollaborators: (params) =>
                  postUpdateDatasetCollaborators({
                    ...params,
                    datasetId: folderDetail._id
                  }),
                refreshDeps: [folderDetail._id, folderDetail.inheritPermission]
              }}
            />
          </Box>
        )}
      </Flex>

      {!!editFolderData && (
        <EditFolderModal
          {...editFolderData}
          onClose={() => setEditFolderData(undefined)}
          onCreate={async ({ name, intro }) => {
            try {
              await postCreateDatasetFolder({
                parentId: parentId || undefined,
                name,
                intro: intro ?? ''
              });
              await Promise.all([loadMyDatasets(), refetchPaths()]);
            } catch (error) {
              return Promise.reject(error);
            }
          }}
          onEdit={async ({ name, intro, id }) => {
            try {
              await onUpdateDataset({
                id,
                name,
                intro
              });
            } catch (error) {
              return Promise.reject(error);
            }
          }}
        />
      )}
      {createDatasetType && (
        <CreateModal
          type={createDatasetType}
          externalPlugin={selectedExternalPlugin}
          onClose={() => {
            setCreateDatasetType(undefined);
            setSelectedExternalPlugin(undefined);
          }}
          parentId={parentId || undefined}
        />
      )}
      {!feConfigs?.isPlus && (
        <ProModal isOpen={proModalOpen} onClose={() => setProModalOpen(false)} />
      )}
    </Flex>
  );
};

function DatasetContextWrapper() {
  return (
    <DatasetContextProvider>
      <Dataset />
    </DatasetContextProvider>
  );
}

export default DatasetContextWrapper;
