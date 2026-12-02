import { Box, Button, Flex } from '@chakra-ui/react';
import FolderPath from '@/components/common/folder/Path';
import { useTranslation } from 'next-i18next';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useContextSelector } from 'use-context-selector';
import { AppContext } from '../../context';
import { getAppFolderPath } from '@/web/core/app/api/app';
import { useCallback } from 'react';
import { useRouter } from 'next/router';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { type McpToolConfigType } from '@fastgpt/global/core/app/tool/mcpTool/type';
import { postUpdateMCPTools } from '@/web/core/app/api/mcpTools';
import { type StoreSecretValueType } from '@fastgpt/global/common/secret/type';
import type { ParentIdType } from '@fastgpt/global/common/parentFolder/type';

const Header = ({
  url,
  toolList,
  headerSecret
}: {
  url: string;
  toolList: McpToolConfigType[];
  headerSecret: StoreSecretValueType;
}) => {
  const { t } = useTranslation();
  const { toast } = useToast();
  const appId = useContextSelector(AppContext, (v) => v.appId);
  const appName = useContextSelector(AppContext, (v) => v.appDetail?.name);
  const router = useRouter();

  const { lastAppListRouteType } = useSystemStore();

  const { data: paths = [] } = useRequest(
    () => getAppFolderPath({ sourceId: appId, type: 'parent' }),
    {
      manual: false,
      refreshDeps: [appId]
    }
  );

  const onClickRoute = useCallback(
    (parentId: ParentIdType) => {
      router.push({
        pathname: '/dashboard/tool',
        query: {
          parentId: parentId || '',
          type: lastAppListRouteType
        }
      });
    },
    [router, lastAppListRouteType]
  );

  const { runAsync: saveMCPTools, loading: isSavingMCPTools } = useRequest(
    async (trimmedUrl: string) => {
      return await postUpdateMCPTools({ appId, url: trimmedUrl, toolList, headerSecret });
    },
    {
      successToast: t('common:update_success')
    }
  );

  const onClickSave = () => {
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      toast({
        status: 'warning',
        title: t('app:MCP_tools_url_is_empty')
      });
      return;
    }
    void saveMCPTools(trimmedUrl);
  };

  return (
    <Box h={14}>
      {/* {!isPc && (
        <Flex justifyContent={'center'}>
          <RouteTab />
        </Flex>
      )} */}
      <Flex w={'full'} alignItems={'center'} position={'relative'} h={'full'} gap={3}>
        <Box flex={'1'} minW={0} overflow={'hidden'}>
          <FolderPath
            rootName={t('app:tools')}
            paths={paths}
            currentName={appName}
            hoverStyle={{ color: 'primary.600' }}
            onClick={onClickRoute}
            fontSize={'14px'}
          />
        </Box>
        {/* {isPc && (
          <Box position={'absolute'} left={'50%'} transform={'translateX(-50%)'}>
            <RouteTab />
          </Box>
        )} */}
        <Button
          size={'sm'}
          isDisabled={!url.trim()}
          isLoading={isSavingMCPTools}
          onClick={onClickSave}
        >
          {t('common:Save')}
        </Button>
      </Flex>
    </Box>
  );
};

export default Header;
