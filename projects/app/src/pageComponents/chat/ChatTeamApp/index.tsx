import ScrollList from '@fastgpt/web/components/common/ScrollList';
import React, { useEffect, useMemo, useState } from 'react';
import { Box, Flex, Tab, TabIndicator, TabList, Tabs } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import { useContextSelector } from 'use-context-selector';
import AppListContextProvider, { AppListContext } from '@/pageComponents/dashboard/agent/context';
import FolderPath from '@/components/common/folder/Path';
import { useRouter } from 'next/router';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import List from '@/pageComponents/chat/ChatTeamApp/List';
import SearchInput from '@fastgpt/web/components/common/Input/SearchInput';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { ChatContext } from '@/web/core/chat/context/chatContext';
import NextHead from '@/components/common/NextHead';
import { ChatPageContext } from '@/web/core/chat/context/chatPageContext';
import ChatSliderMobileDrawer from '@/pageComponents/chat/slider/ChatSliderMobileDrawer';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { getWebReqUrl } from '@fastgpt/web/common/system/utils';

type MyAppsProps = {
  hideMobileHeader?: boolean;
  mobileSearchKey?: string;
};

const MyApps = ({ hideMobileHeader = false, mobileSearchKey }: MyAppsProps) => {
  const { t } = useTranslation();
  const router = useRouter();
  const { isPc } = useSystem();
  const { feConfigs } = useSystemStore();

  const { paths, myApps, isFetchingApps, scrollProps, setSearchKey } = useContextSelector(
    AppListContext,
    (v) => v
  );

  const chatSettings = useContextSelector(ChatPageContext, (v) => v.chatSettings);

  const onOpenSlider = useContextSelector(ChatContext, (v) => v.onOpenSlider);

  useEffect(() => {
    if (mobileSearchKey === undefined) return;
    setSearchKey(mobileSearchKey);
  }, [mobileSearchKey, setSearchKey]);

  const map = useMemo(
    () => ({
      all: t('common:core.module.template.all_team_app'),
      [AppTypeEnum.chatAgent]: t('app:type.Chat_Agent_v2'),
      [AppTypeEnum.simple]: t('app:type.Chat_Agent'),
      [AppTypeEnum.workflow]: t('app:type.Workflow bot'),
      [AppTypeEnum.workflowTool]: t('app:toolType_workflow'),
      [AppTypeEnum.httpPlugin]: t('app:toolType_http'),
      [AppTypeEnum.httpToolSet]: t('app:toolType_http'),
      [AppTypeEnum.folder]: t('common:Folder'),
      [AppTypeEnum.mcpToolSet]: t('app:toolType_mcp'),
      [AppTypeEnum.tool]: t('app:toolType_mcp'),
      [AppTypeEnum.hidden]: t('app:type.hidden')
    }),
    [t]
  );

  const [appType, setAppType] = useState<AppTypeEnum | 'all'>('all');
  const tabs = [
    'all' as const,
    AppTypeEnum.chatAgent,
    AppTypeEnum.simple,
    AppTypeEnum.workflow,
    AppTypeEnum.workflowTool
  ];

  return (
    <Flex flexDirection={'column'} h={'100%'}>
      <NextHead title={chatSettings?.homeTabTitle} icon={getWebReqUrl(feConfigs?.favicon)} />

      {!isPc && !hideMobileHeader && (
        <Flex
          py={4}
          px={3}
          color="myGray.900"
          gap={2}
          alignItems={'center'}
          pr={2}
          justifyContent={'space-between'}
        >
          <MyIcon
            w="20px"
            color="myGray.500"
            name="core/chat/sidebar/menu"
            onClick={onOpenSlider}
          />

          <Box w="70%">
            <SearchInput
              h="36px"
              lineHeight="36px"
              py={0}
              onChange={(e) => setSearchKey(e.target.value)}
              placeholder={t('app:search_app')}
              maxLength={30}
            />
          </Box>

          <ChatSliderMobileDrawer
            showList={false}
            showMenu={false}
            banner={chatSettings?.wideLogoUrl}
            menuConfirmButtonText={t('common:core.chat.Confirm to clear history')}
          />
        </Flex>
      )}

      {paths.length > 0 && (
        <Box pt={[4, 6]} pl={5}>
          <FolderPath
            paths={paths}
            hoverStyle={{ bg: 'myGray.200' }}
            forbidLastClick
            onClick={(parentId) => {
              router.push({
                query: {
                  ...router.query,
                  parentId
                }
              });
            }}
          />
        </Box>
      )}

      <Flex gap={5} flex={'1 0 0'} h={0}>
        <Flex
          px={isPc ? 6 : 4}
          flex={'1 0 0'}
          flexDirection={'column'}
          h={'100%'}
          overflowY={'hidden'}
          overflowX={'hidden'}
        >
          <Flex
            pt={paths.length > 0 ? 3 : isPc ? '20px' : 2}
            pb={isPc ? 0 : 2}
            alignItems={'center'}
            gap={3}
          >
            <Tabs
              variant="unstyled"
              w={['100%', 'auto']}
              onChange={(index) => setAppType(tabs[index])}
            >
              <TabList
                gap={5}
                p="4px"
                h="40px"
                overflowX="auto"
                overflowY="hidden"
                flexWrap="nowrap"
                position="relative"
                css={{
                  scrollbarWidth: 'none',
                  msOverflowStyle: 'none',
                  '&::-webkit-scrollbar': { display: 'none' }
                }}
              >
                {tabs.map((item) => (
                  <Tab
                    key={item}
                    h="32px"
                    flexShrink="0"
                    color={appType === item ? 'primary.700' : 'myGray.500'}
                    fontWeight={500}
                    px={0}
                  >
                    {map[item as keyof typeof map]}
                  </Tab>
                ))}
                <TabIndicator bottom="0" height="2px" bg="primary.600" borderRadius="1px" />
              </TabList>
            </Tabs>

            <Box flex={1} />

            {isPc && (
              <SearchInput
                maxW={['auto', '250px']}
                h="36px"
                lineHeight="36px"
                py={0}
                onChange={(e) => setSearchKey(e.target.value)}
                placeholder={t('app:search_app')}
                maxLength={30}
              />
            )}
          </Flex>

          <MyBox flex={'1 0 0'} minH={0} isLoading={myApps.length === 0 && isFetchingApps}>
            <ScrollList {...scrollProps} h={'full'} minH={0}>
              <List appType={appType} />
            </ScrollList>
          </MyBox>
        </Flex>
      </Flex>
    </Flex>
  );
};

function ContextRender(props: MyAppsProps) {
  return (
    <AppListContextProvider>
      <MyApps {...props} />
    </AppListContextProvider>
  );
}

export default ContextRender;
