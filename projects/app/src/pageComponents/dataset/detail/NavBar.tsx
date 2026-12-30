import React, { useCallback } from 'react';
import { useTranslation } from 'next-i18next';
import { Box, Flex, IconButton, useTheme } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { useRouter } from 'next/router';
import { useContextSelector } from 'use-context-selector';
import { DatasetPageContext } from '@/web/core/dataset/context/datasetPageContext';
import LightRowTabs from '@fastgpt/web/components/common/Tabs/LightRowTabs';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import FolderPath from '@/components/common/folder/Path';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';

export enum TabEnum {
  dataCard = 'dataCard',
  collectionCard = 'collectionCard',
  test = 'test',
  info = 'info',
  import = 'import'
}

const NavBar = ({ currentTab }: { currentTab: TabEnum }) => {
  const theme = useTheme();
  const { t } = useTranslation();
  const router = useRouter();
  const query = router.query;
  const { isPc } = useSystem();
  const { datasetDetail, paths } = useContextSelector(DatasetPageContext, (v) => v);

  const isDetailLoaded = Boolean(datasetDetail._id && datasetDetail._id === query.datasetId);
  const isExternalDataset = datasetDetail.type === DatasetTypeEnum.externalDataset;
  const tabList = !isDetailLoaded
    ? []
    : [
        ...(!isExternalDataset
          ? [
              {
                label: t('common:core.dataset.Collection'),
                value: TabEnum.collectionCard
              }
            ]
          : []),
        { label: t('common:core.dataset.test.Search Test'), value: TabEnum.test },
        ...(datasetDetail.permission.hasManagePer && !isPc
          ? [{ label: t('common:Config'), value: TabEnum.info }]
          : [])
      ];

  const setCurrentTab = useCallback(
    (tab: TabEnum) => {
      router.replace({
        query: {
          datasetId: query.datasetId,
          currentTab: tab
        }
      });
    },
    [query, router]
  );

  return (
    <>
      {isPc ? (
        <Box
          display={'grid'}
          gridTemplateColumns={'minmax(0, 1fr) auto minmax(0, 1fr)'}
          alignItems={'center'}
          gap={3}
          pb={2}
          pt={3}
          px={4}
          borderBottom={currentTab === TabEnum.dataCard ? 'none' : theme.borders.base}
          borderColor={'myGray.200'}
        >
          {currentTab === TabEnum.dataCard ? (
            <Box justifySelf={'start'} minW={0}>
              <Flex
                alignItems={'center'}
                cursor={'pointer'}
                py={'0.38rem'}
                px={2}
                ml={0}
                borderRadius={'md'}
                _hover={{ bg: 'myGray.05' }}
                fontSize={'sm'}
                fontWeight={500}
                onClick={() => {
                  router.back();
                }}
              >
                <IconButton
                  p={2}
                  mr={2}
                  border={'1px solid'}
                  borderColor={'myGray.200'}
                  boxShadow={'1'}
                  icon={<MyIcon name={'common/arrowLeft'} w={'16px'} color={'myGray.500'} />}
                  bg={'white'}
                  size={'xsSquare'}
                  borderRadius={'50%'}
                  aria-label={''}
                  _hover={'none'}
                />
                <MyTooltip label={datasetDetail.name} showOnlyWhenOverflow>
                  <Box
                    fontWeight={500}
                    color={'myGray.600'}
                    fontSize={'sm'}
                    maxW={['45vw', '280px']}
                    className="textEllipsis"
                  >
                    {t('common:back')}
                  </Box>
                </MyTooltip>
              </Flex>
            </Box>
          ) : (
            <Flex
              py={'0.38rem'}
              px={2}
              h={10}
              ml={0.5}
              alignItems={'center'}
              minW={0}
              overflow={'hidden'}
            >
              <FolderPath
                rootName={t('common:navbar.Datasets')}
                paths={paths}
                currentName={datasetDetail.name}
                hoverStyle={{ color: 'primary.600' }}
                fontSize={'14px'}
                onClick={(e) => {
                  router.push(`/dataset/list?parentId=${e}`);
                }}
              />
            </Flex>
          )}

          <Box justifySelf={'center'}>
            <LightRowTabs<TabEnum>
              px={4}
              py={1}
              visibility={currentTab === TabEnum.dataCard ? 'hidden' : 'visible'}
              flex={1}
              mx={'auto'}
              w={'100%'}
              list={tabList}
              value={currentTab}
              activeColor="primary.700"
              onChange={setCurrentTab}
              inlineStyles={{
                fontSize: '1rem',
                lineHeight: '1.5rem',
                fontWeight: 500,
                border: 'none',
                _hover: {
                  bg: 'myGray.05'
                },
                borderRadius: '6px'
              }}
            />
          </Box>
          <Box />
        </Box>
      ) : (
        <Box mb={2}>
          <LightRowTabs<TabEnum>
            m={'auto'}
            w={'full'}
            size={'sm'}
            list={tabList}
            value={currentTab}
            onChange={setCurrentTab}
          />
        </Box>
      )}
    </>
  );
};

export default NavBar;
