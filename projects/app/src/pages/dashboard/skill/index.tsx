'use client';
import React, { useState } from 'react';
import { Box, Button, Flex } from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useContextSelector } from 'use-context-selector';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import MyBox from '@fastgpt/web/components/common/MyBox';
import SearchInput from '@fastgpt/web/components/common/Input/SearchInput';
import MyIcon from '@fastgpt/web/components/common/Icon';
import DashboardContainer from '@/pageComponents/dashboard/Container';
import SkillListContextProvider, {
  SkillListContext
} from '@/pageComponents/dashboard/skill/context';
import List from '@/pageComponents/dashboard/skill/List';
import { useUserStore } from '@/web/support/user/useUserStore';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import {
  canCreateSubFolder,
  DEFAULT_MAX_FOLDER_DEPTH
} from '@fastgpt/global/common/parentFolder/depth';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { postCreateSkillFolder } from '@/web/core/skill/api';
import dynamic from 'next/dynamic';
import type { EditFolderFormType } from '@fastgpt/web/components/common/MyModal/EditFolderModal';
import FolderPath from '@/components/common/folder/Path';
import { useRouter } from 'next/router';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';
import { useSkillSandboxOperationGuard } from '@/components/core/skill/useSkillSandboxOperationGuard';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import ResourceListFilters from '@/pageComponents/dashboard/agent/filters/ResourceListFilters';

const EditFolderModal = dynamic(
  () => import('@fastgpt/web/components/common/MyModal/EditFolderModal')
);
const CreateSkillModal = dynamic(() => import('@/pageComponents/dashboard/skill/CreateSkillModal'));
const ImportSkillModal = dynamic(() => import('@/pageComponents/dashboard/skill/ImportSkillModal'));

const SkillPageContent = ({ MenuIcon }: { MenuIcon: JSX.Element }) => {
  const { t } = useSafeTranslation();
  const router = useRouter();
  const { isPc } = useSystem();
  const { userInfo } = useUserStore();
  const { feConfigs } = useSystemStore();
  const [editFolder, setEditFolder] = useState<EditFolderFormType>();
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showImportModal, setShowImportModal] = useState(false);
  const { guardSkillSandboxOperation, SkillSandboxOperationGuardModal } =
    useSkillSandboxOperationGuard();

  const {
    refreshSkills,
    searchKey,
    setSearchKey,
    parentId,
    paths,
    folderDetail,
    listFilters,
    setListFilters,
    isBatchMode,
    setIsBatchMode
  } = useContextSelector(SkillListContext, (v) => v);
  const maxFolderDepth = feConfigs?.limit?.maxFolderDepth ?? DEFAULT_MAX_FOLDER_DEPTH;
  const canCreateFolder = canCreateSubFolder({
    parentId,
    pathsOrLength: paths,
    maxFolderLevel: maxFolderDepth
  });
  const folderDepthLimitTip = t('common:folder_depth_limit_tip');

  const { runAsync: onCreateFolder } = useRequest(postCreateSkillFolder, {
    onSuccess() {
      refreshSkills();
    },
    errorToast: 'common:Error'
  });

  const onNavigate = (targetParentId: ParentIdType) => {
    setSearchKey('');
    router.push({
      query: {
        ...router.query,
        parentId: targetParentId ?? undefined
      }
    });
  };

  // 进入目录后只认目录自身的写权限，不能把根目录的团队创建权限继承进来。
  const hasCreatePer = parentId
    ? Boolean(folderDetail?.permission.hasWritePer)
    : Boolean(userInfo?.team.permission.hasSkillCreatePer);

  return (
    <Flex flexDirection={'column'} h={'100%'}>
      <Flex gap={5} flex={'1 0 0'} h={0}>
        <Flex
          flex={'1 0 0'}
          flexDirection={'column'}
          h={'100%'}
          pr={[3, 6]}
          pl={[3, 6]}
          pt={6}
          overflowY={'hidden'}
          overflowX={'hidden'}
        >
          <Flex alignItems={'center'} gap={3} minW={0} flexWrap={'wrap'} flexShrink={0}>
            {!isPc && MenuIcon}
            {isPc && paths.length > 0 ? (
              <Box>
                <FolderPath
                  rootName={t('common:navbar.Skill')}
                  paths={paths}
                  hoverStyle={{ bg: 'myGray.200' }}
                  forbidLastClick
                  onClick={onNavigate}
                />
              </Box>
            ) : (
              <Box color={'myGray.900'} fontSize={'20px'} fontWeight={'medium'}>
                {t('common:navbar.Skill')}
              </Box>
            )}
            {isPc && (
              <>
                <Box flexShrink={0} maxW={'250px'}>
                  <SearchInput
                    maxW={'250px'}
                    value={searchKey}
                    bg={'white'}
                    onChange={(e) => setSearchKey(e.target.value)}
                    placeholder={t('skill:search_skill')}
                    maxLength={30}
                  />
                </Box>
                <ResourceListFilters value={listFilters} onChange={setListFilters} />
              </>
            )}
            <Flex flex={1} />
            {(isPc || hasCreatePer) && (
              <Flex alignItems={'center'} gap={[2, '12px']}>
                {isPc && (
                  <Button
                    variant={'grayBase'}
                    px={'14px'}
                    iconSpacing={'6px'}
                    {...(isBatchMode && {
                      color: 'primary.600',
                      bg: 'primary.50',
                      _hover: {
                        color: 'primary.600',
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
                  <>
                    <MyTooltip label={canCreateFolder ? '' : folderDepthLimitTip}>
                      <Button
                        variant={'grayBase'}
                        px={['12px', '14px']}
                        iconSpacing={'6px'}
                        leftIcon={<MyIcon name={'common/add2'} w={'18px'} h={'18px'} />}
                        onClick={() => setEditFolder({})}
                        isDisabled={!canCreateFolder}
                      >
                        {t('common:Folder')}
                      </Button>
                    </MyTooltip>
                    <Button
                      variant={'grayBase'}
                      px={['12px', '14px']}
                      iconSpacing={'6px'}
                      leftIcon={<MyIcon name={'common/importLight'} w={'18px'} h={'18px'} />}
                      onClick={() => {
                        if (guardSkillSandboxOperation()) {
                          setShowImportModal(true);
                        }
                      }}
                    >
                      {t('common:Import')}
                    </Button>
                  </>
                )}
              </Flex>
            )}
          </Flex>

          {!isPc && (
            <Flex mt={3} direction={'column'} gap={3}>
              {paths.length > 0 && (
                <Box overflowX={'auto'}>
                  <FolderPath
                    rootName={t('common:navbar.Skill')}
                    paths={paths}
                    forbidLastClick
                    onClick={onNavigate}
                  />
                </Box>
              )}
              <SearchInput
                value={searchKey}
                onChange={(e) => setSearchKey(e.target.value)}
                placeholder={t('skill:search_skill')}
                maxLength={30}
              />
              <ResourceListFilters value={listFilters} onChange={setListFilters} />
            </Flex>
          )}

          <MyBox flex={'1 0 0'} minH={0}>
            <List
              onClickCreate={
                hasCreatePer
                  ? () => {
                      if (guardSkillSandboxOperation()) {
                        setShowCreateModal(true);
                      }
                    }
                  : undefined
              }
              onClickImport={
                hasCreatePer
                  ? () => {
                      if (guardSkillSandboxOperation()) {
                        setShowImportModal(true);
                      }
                    }
                  : undefined
              }
              guardSkillSandboxOperation={guardSkillSandboxOperation}
            />
          </MyBox>
        </Flex>
      </Flex>

      {!!editFolder && (
        <EditFolderModal
          {...editFolder}
          onClose={() => setEditFolder(undefined)}
          onCreate={({ name, intro }) => onCreateFolder({ name, description: intro, parentId })}
          onEdit={() => Promise.resolve()}
        />
      )}

      {showCreateModal && (
        <CreateSkillModal
          parentId={parentId}
          onClose={() => setShowCreateModal(false)}
          onSuccess={() => refreshSkills()}
        />
      )}

      {showImportModal && (
        <ImportSkillModal
          parentId={parentId}
          onClose={() => setShowImportModal(false)}
          onSuccess={() => refreshSkills()}
        />
      )}

      {SkillSandboxOperationGuardModal}
    </Flex>
  );
};

function ContextRender() {
  return (
    <DashboardContainer>
      {({ MenuIcon }) => (
        <SkillListContextProvider>
          <SkillPageContent MenuIcon={MenuIcon} />
        </SkillListContextProvider>
      )}
    </DashboardContainer>
  );
}

export default ContextRender;
