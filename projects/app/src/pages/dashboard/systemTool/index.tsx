'use client';

import {
  getTeamSystemPluginList,
  getTeamToolDetail,
  getTeamToolVersions,
  deleteTeamPlugin
} from '@/web/core/plugin/team/api';
import { getPluginToolTags } from '@/web/core/plugin/toolTag/api';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import {
  Box,
  Button,
  Flex,
  Grid,
  Input,
  InputGroup,
  ModalBody,
  VStack,
  useDisclosure
} from '@chakra-ui/react';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useCallback, useMemo, useState } from 'react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyBox from '@fastgpt/web/components/common/MyBox';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import ToolCard, { type ToolCardItemType } from '@fastgpt/web/components/core/plugin/tool/ToolCard';
import ToolTagFilterBox from '@fastgpt/web/components/core/plugin/tool/TagFilterBox';
import ToolDetailDrawer from '@fastgpt/web/components/core/plugin/tool/ToolDetailDrawer';
import { useUserStore } from '../../../web/support/user/useUserStore';
import { useRouter } from 'next/router';
import { getDocPath } from '@/web/common/system/doc';
import { getWebReqUrl } from '@fastgpt/web/common/system/utils';
import type { GetTeamPluginListResponseType } from '@fastgpt/global/openapi/core/plugin/team/tool/api';
import { parseI18nString, selectPluginText } from '@fastgpt/global/common/i18n/utils';
import DashboardContainer from '@/pageComponents/dashboard/Container';
import { useSystem } from '@fastgpt/web/hooks/useSystem';
import MyModal from '@fastgpt/web/components/common/MyModal';
import { useCopyData } from '@fastgpt/web/hooks/useCopyData';
import { useToast } from '@fastgpt/web/hooks/useToast';
import {
  enablePluginDebugChannel,
  getPluginDebugChannel,
  refreshPluginDebugConnectionKey,
  revokePluginDebugChannel
} from '@/web/core/plugin/debug/api';
import type {
  EnablePluginDebugChannelResponseType,
  GetPluginDebugChannelResponseType
} from '@fastgpt/global/openapi/core/plugin/debug/api';
import { isDebugToolSource, isTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import MyMenu from '@fastgpt/web/components/common/MyMenu';
import dynamic from 'next/dynamic';

import { jsonSchema2SecretInput } from '@fastgpt/global/core/app/jsonschema';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import type { ToolSecretManageModalProps } from '@/pageComponents/app/tool/ToolSecret/ToolSecretManageModal';

const ImportPluginModal = dynamic(() => import('@/pageComponents/admin/config/ImportPluginModal'));
const ToolSecretManageModal = dynamic(
  () => import('@/pageComponents/app/tool/ToolSecret/ToolSecretManageModal')
);

type PluginDebugSessionState = Pick<
  GetPluginDebugChannelResponseType,
  'tmbId' | 'source' | 'status' | 'enabled' | 'keyId' | 'createdAt' | 'updatedAt'
> &
  Partial<Pick<EnablePluginDebugChannelResponseType, 'connectionKey' | 'connectionUrl'>>;

const ToolKitProvider = ({ MenuIcon }: { MenuIcon: JSX.Element }) => {
  const router = useRouter();
  const { t, i18n } = useSafeTranslation();
  const { feConfigs, initd, setShowProModal } = useSystemStore();
  const { isPc } = useSystem();
  const { userInfo } = useUserStore();
  const { toast } = useToast();
  const canManageTeamPlugins =
    !!userInfo?.team?.permission.hasManagePer || !!userInfo?.team?.permission.isOwner;

  const [searchText, setSearchText] = useState('');

  const [selectedTool, setSelectedTool] = useState<ToolCardItemType | null>(null);
  const [manageSecretModalData, setManageSecretModalData] = useState<Omit<
    ToolSecretManageModalProps,
    'onClose'
  > | null>(null);
  const [isSearchExpanded, setIsSearchExpanded] = useState(false);
  const {
    isOpen: isOpenImportModal,
    onOpen: onOpenImportModal,
    onClose: onCloseImportModal
  } = useDisclosure();
  const debugDisclosure = useDisclosure();
  const { ConfirmModal: ConfirmDeletePluginModal, openConfirm: openDeletePluginConfirm } =
    useConfirm({ type: 'delete' });

  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const { data: tags = [] } = useRequest(getPluginToolTags, {
    manual: false
  });

  // TODO: 把 filter 放到后端
  const [tools, setTools] = useState<GetTeamPluginListResponseType>([]);
  const [debugSession, setDebugSession] = useState<PluginDebugSessionState | null>(null);

  const loadTools = useCallback(() => getTeamSystemPluginList({}), []);
  const { loading: loadingTools, runAsync: refreshTools } = useRequest(loadTools, {
    manual: false,
    onSuccess(data) {
      setTools(data);
    }
  });

  const onOpenDebugModal = useCallback(() => {
    if (!feConfigs?.isPlus) {
      return setShowProModal(true);
    }

    if (!initd || !feConfigs?.pluginRemoteDebug) {
      return toast({
        title: t('app:toolkit_debug_remote_disabled'),
        status: 'warning'
      });
    }
    debugDisclosure.onOpen();
  }, [
    debugDisclosure,
    feConfigs?.isPlus,
    feConfigs?.pluginRemoteDebug,
    initd,
    setShowProModal,
    t,
    toast
  ]);

  useRequest(
    async () => {
      if (!initd || !feConfigs?.isPlus || !feConfigs?.pluginRemoteDebug) {
        return {
          tmbId: 'remote-debug-disabled',
          status: 'revoked',
          enabled: false,
          plugins: []
        } satisfies GetPluginDebugChannelResponseType;
      }

      return getPluginDebugChannel();
    },
    {
      manual: false,
      refreshDeps: [feConfigs?.isPlus, feConfigs?.pluginRemoteDebug, initd],
      onSuccess(data) {
        setDebugSession(isActiveDebugSession(data) ? data : null);
      }
    }
  );

  const displayTools = useMemo(() => {
    return tools
      .filter((tool) => {
        if (!searchText) return true;
        const name = selectPluginText(tool.name, i18n.language).toLowerCase();
        const intro = selectPluginText(tool.intro, i18n.language).toLowerCase();
        const search = searchText.toLowerCase();
        return name.includes(search) || intro.includes(search);
      })
      .filter((tool) => {
        if (selectedTagIds.length === 0) return true;
        return tool.tags?.some((tagId) => selectedTagIds.includes(tagId));
      })
      .map<ToolCardItemType>((tool) => ({
        id: tool.id,
        name: selectPluginText(tool.name, i18n.language),
        description: selectPluginText(tool.intro, i18n.language),
        icon: tool.avatar,
        author: tool.author,
        tags: tool.tags?.map((tagId) =>
          parseI18nString(tags.find((tag) => tag.tagId === tagId)?.tagName || '', i18n.language)
        ),
        status: tool.status,
        version: tool.version,
        installedVersion: tool.installedVersion,
        source: tool.source,
        registrySource: tool.registrySource,
        engines: tool.engines,
        compatible: tool.compatible,
        isDebug: isDebugToolSource(tool.source),
        installed: tool.teamInstallStatus === 'installed',
        teamInstallStatus: tool.teamInstallStatus
      }));
  }, [tools, searchText, selectedTagIds, tags, i18n.language]);

  const { runAsync: deleteTeamTool, loading: deletingTeamTool } = useRequest(
    async (tool: ToolCardItemType) => {
      await deleteTeamPlugin({ pluginId: tool.id });
      setSelectedTool((selected) =>
        selected && getToolListItemKey(selected) === getToolListItemKey(tool) ? null : selected
      );
      await refreshTools();
    },
    { manual: true, successToast: t('common:Success') }
  );

  const onDeleteTeamTool = (tool: ToolCardItemType) => {
    openDeletePluginConfirm({
      title: t('app:team_plugin_confirm_delete_title'),
      customContent: t('app:team_plugin_confirm_delete_content'),
      confirmText: t('app:toolkit_uninstall'),
      confirmButtonVariant: 'dangerOutline',
      inputConfirmText: selectPluginText(tool.name, i18n.language),
      onConfirm: () => deleteTeamTool(tool)
    })();
  };

  return (
    <Box h={'full'}>
      <MyBox
        bg={'white'}
        h={'full'}
        rounded={'8px'}
        position={'relative'}
        display={'flex'}
        flexDirection={'column'}
        isLoading={loadingTools && displayTools.length === 0}
      >
        {!isPc && (
          <Flex alignItems={'center'} gap={2} px={8} py={4} flexShrink={0}>
            {MenuIcon}
            <Box fontSize={'20px'} fontWeight={'medium'} color={'myGray.900'}>
              {t('app:core.module.template.System Tools')}
            </Box>
          </Flex>
        )}
        <Flex direction={'column'} flex={1} minH={0} overflowY={isPc ? 'hidden' : 'auto'}>
          <Box px={8} flexShrink={0}>
            <Flex alignItems={'center'} flexWrap={'wrap'} gap={[2, 0]}>
              {isPc && (
                <Box
                  mt={[0, 8]}
                  mb={[0, 4]}
                  fontSize={'20px'}
                  fontWeight={'medium'}
                  color={'myGray.900'}
                  flex={['1 0 calc(100% - 40px)', '1 0 0']}
                >
                  {t('app:core.module.template.System Tools')}
                </Box>
              )}
              <Flex
                w={['100%', 'auto']}
                flexWrap={'wrap'}
                gap={[2, 4]}
                mr={[0, 4]}
                sx={!isPc ? { '& > *': { flex: '1 0 calc(50% - 4px)', minWidth: 0 } } : undefined}
              >
                <Button mr={0} variant={'whiteBase'} onClick={onOpenDebugModal}>
                  {t('app:toolkit_debug_local')}
                </Button>
                {feConfigs?.docUrl && (
                  <Button
                    mr={0}
                    variant={'whiteBase'}
                    onClick={() =>
                      window.open(getDocPath('/plugin/system-tool-development'), '_blank')
                    }
                  >
                    {t('app:tool_development')}
                  </Button>
                )}
                {canManageTeamPlugins && feConfigs?.enable_team_plugin_upload !== false && (
                  <Box mr={0}>
                    <MyMenu
                      trigger={isPc ? 'hover' : 'click'}
                      buttonBoxProps={{ w: ['100%', 'auto'] }}
                      Button={
                        <Button
                          w={['100%', 'auto']}
                          leftIcon={<MyIcon name="common/addLight" w={'18px'} />}
                        >
                          {t('app:install_tool')}
                        </Button>
                      }
                      menuList={[
                        {
                          children: [
                            ...(!feConfigs?.disableMarketplace
                              ? [
                                  {
                                    label: t('app:install_from_marketplace'),
                                    onClick: () => router.push('/dashboard/tool/marketplace')
                                  }
                                ]
                              : []),
                            {
                              label: t('app:install_from_file'),
                              onClick: onOpenImportModal
                            }
                          ]
                        }
                      ]}
                    />
                  </Box>
                )}
              </Flex>
            </Flex>
            {/* Tags */}
            <Flex mt={2} mb={3} alignItems={'center'}>
              <Flex
                alignItems={'start'}
                direction={['column', 'row']}
                gap={[2, 0]}
                flex={'1 0 0'}
                w={0}
                mr={[0, 10]}
              >
                <Flex
                  alignItems={'center'}
                  transition={'all 0.3s'}
                  w={['100%', isSearchExpanded ? '320px' : 'auto']}
                  mr={[0, 4]}
                >
                  {!isPc || isSearchExpanded ? (
                    <InputGroup>
                      <MyIcon
                        position={'absolute'}
                        zIndex={10}
                        left={2.5}
                        name={'common/searchLight'}
                        w={5}
                        color={'primary.600'}
                        top={'50%'}
                        transform={'translateY(-50%)'}
                      />
                      <Input
                        px={8}
                        h={'35px'}
                        borderRadius={'md'}
                        placeholder={t('common:search_tool')}
                        value={searchText}
                        onChange={(e) => setSearchText(e.target.value)}
                        autoFocus={isPc}
                        onBlur={() => {
                          if (!searchText) {
                            setIsSearchExpanded(false);
                          }
                        }}
                      />
                      {searchText && (
                        <MyIcon
                          position={'absolute'}
                          zIndex={10}
                          right={2.5}
                          name={'common/closeLight'}
                          w={4}
                          top={'50%'}
                          transform={'translateY(-50%)'}
                          color={'myGray.500'}
                          cursor={'pointer'}
                          onClick={() => {
                            setSearchText('');
                            setIsSearchExpanded(false);
                          }}
                        />
                      )}
                    </InputGroup>
                  ) : (
                    <Flex
                      alignItems={'center'}
                      justifyContent={'center'}
                      cursor={'pointer'}
                      borderRadius={'md'}
                      _hover={{ bg: 'myGray.100' }}
                      onClick={() => setIsSearchExpanded(true)}
                      p={2}
                      h={'35px'}
                      border={'1px solid'}
                      borderColor={'myGray.200'}
                    >
                      <MyIcon name={'common/searchLight'} w={5} color={'primary.600'} mr={2} />
                      <Box fontSize={'sm'} fontWeight={'medium'} color={'myGray.500'}>
                        {t('common:Search')}
                      </Box>
                    </Flex>
                  )}
                </Flex>
                <Flex flex={'1'} maxW={'100%'} alignItems={'center'} overflow={'hidden'} mb={-1}>
                  <ToolTagFilterBox
                    tags={tags}
                    selectedTagIds={selectedTagIds}
                    onTagSelect={setSelectedTagIds}
                  />
                </Flex>
              </Flex>
            </Flex>
          </Box>

          <Box
            flex={isPc ? 1 : 'none'}
            minH={0}
            overflowY={isPc ? 'auto' : 'visible'}
            px={8}
            pb={6}
          >
            {displayTools.length > 0 ? (
              <Grid
                gridTemplateColumns={[
                  '1fr',
                  'repeat(2,1fr)',
                  'repeat(2,1fr)',
                  'repeat(3,1fr)',
                  'repeat(4,1fr)'
                ]}
                gridGap={5}
                alignItems={'stretch'}
              >
                {displayTools.map((tool) => {
                  return (
                    <ToolCard
                      key={getToolListItemKey(tool)}
                      item={tool}
                      systemTitle={feConfigs?.systemTitle}
                      mode="team"
                      onClickCard={() => setSelectedTool(tool)}
                      showActionButton={false}
                      showDeleteButton={canManageTeamPlugins}
                      showRegistrySourceBadge={feConfigs?.enable_team_plugin_upload === true}
                      onDelete={() => onDeleteTeamTool(tool)}
                      isInstallingOrDeleting={deletingTeamTool}
                    />
                  );
                })}
              </Grid>
            ) : (
              <VStack>
                {!loadingTools && (
                  <>
                    <EmptyTip pb={4} />
                    {userInfo?.username === 'root' && (
                      <Button
                        onClick={() => {
                          router.push('/admin/resources/tool');
                        }}
                        w={'160px'}
                      >
                        {t('app:click_to_config')}
                      </Button>
                    )}
                  </>
                )}
              </VStack>
            )}
          </Box>
        </Flex>
      </MyBox>

      {!!selectedTool && (
        <ToolDetailDrawer
          onClose={() => setSelectedTool(null)}
          selectedTool={selectedTool}
          showPoint={false}
          showActionButton={false}
          onDelete={
            canManageTeamPlugins && isTeamPluginSource(selectedTool.source)
              ? () => onDeleteTeamTool(selectedTool)
              : undefined
          }
          isLoading={deletingTeamTool}
          systemTitle={feConfigs.systemTitle}
          onFetchDetail={async (toolId: string, version?: string) =>
            getTeamToolDetail({
              toolId,
              version,
              source: getTeamToolQuerySource(selectedTool.source)
            })
          }
          onFetchVersions={async (toolId: string) =>
            getTeamToolVersions({
              toolId,
              source: getTeamToolQuerySource(selectedTool.source)
            })
          }
          renderActivationAction={({ parentTool, isToolSet, currentVersion }) => {
            const querySource = getTeamToolQuerySource(selectedTool.source);
            const effectiveHasSystemSecret =
              !isTeamPluginSource(querySource) && Boolean(parentTool?.hasSystemSecret);
            const secretInputList: InputConfigType[] =
              jsonSchema2SecretInput({
                jsonSchema: parentTool?.secretSchema,
                lang: i18n.language
              }) ??
              parentTool?.secretInputConfig ??
              parentTool?.inputList ??
              [];
            if (secretInputList.length === 0 && !effectiveHasSystemSecret) return null;

            return (
              <Button
                size={'sm'}
                variant={'whitePrimary'}
                leftIcon={<MyIcon name={'common/addLight'} w={'14px'} />}
                onClick={() => {
                  setManageSecretModalData({
                    toolId: selectedTool.id,
                    source: querySource,
                    version: currentVersion,
                    inputList: secretInputList,
                    hasSystemSecret: effectiveHasSystemSecret,
                    secretCost: parentTool?.systemKeyCost,
                    isFolder: isToolSet
                  });
                }}
              >
                {t('app:tool_secret_manage_btn')}
              </Button>
            );
          }}
          mode="team"
          onGoToMarketplace={
            canManageTeamPlugins &&
            isTeamPluginSource(selectedTool.source) &&
            !feConfigs?.disableMarketplace
              ? () => router.push('/dashboard/tool/marketplace')
              : undefined
          }
        />
      )}

      {!!manageSecretModalData && (
        <ToolSecretManageModal
          {...manageSecretModalData}
          onClose={() => setManageSecretModalData(null)}
        />
      )}

      {isOpenImportModal && (
        <ImportPluginModal
          mode="team"
          onClose={onCloseImportModal}
          onSuccess={refreshTools}
          tools={[]}
        />
      )}
      <ConfirmDeletePluginModal isLoading={deletingTeamTool} />

      {debugDisclosure.isOpen && (
        <PluginDebugModal
          session={debugSession}
          setSession={setDebugSession}
          clearSession={() => setDebugSession(null)}
          onRefreshTools={refreshTools}
          onClose={debugDisclosure.onClose}
        />
      )}
    </Box>
  );
};

function isActiveDebugSession(
  session?: PluginDebugSessionState | null
): session is PluginDebugSessionState {
  return (
    !!session?.source &&
    session.enabled === true &&
    (session.status === 'enabled' || session.status === 'connected')
  );
}

const terminalCommandStyle = {
  fontFamily: 'Menlo, Monaco, Consolas, monospace',
  whiteSpace: 'pre-wrap' as const,
  wordBreak: 'break-all' as const
};

function getTeamToolQuerySource(source?: string) {
  if (isDebugToolSource(source) || isTeamPluginSource(source)) return source;
  return 'system';
}

function getToolListItemKey(tool: ToolCardItemType) {
  return `${tool.source ?? 'unknown'}:${tool.id}`;
}

function buildPluginDebugConnectionLink(connectionKey?: string) {
  if (!connectionKey || typeof window === 'undefined') return '';

  const url = new URL(
    getWebReqUrl('/api/plugin/debug-channel/connection-key/exchange'),
    window.location.origin
  );
  url.searchParams.set('connectionKey', connectionKey);
  return url.toString();
}

function PluginDebugModal({
  session,
  setSession,
  clearSession,
  onRefreshTools,
  onClose
}: {
  session: PluginDebugSessionState | null;
  setSession: (session: PluginDebugSessionState) => void;
  clearSession: () => void;
  onRefreshTools: () => Promise<GetTeamPluginListResponseType>;
  onClose: () => void;
}) {
  const { t } = useSafeTranslation();
  const { copyData } = useCopyData();
  const connectionKey = session?.connectionKey ?? '';
  const connectionUrl = useMemo(
    () => session?.connectionUrl || buildPluginDebugConnectionLink(connectionKey),
    [connectionKey, session?.connectionUrl]
  );
  const hasConnectionUrl = Boolean(connectionUrl);
  const tutorialUrl = getDocPath('/plugin/system-tool-development');

  const saveDebugSession = (data: EnablePluginDebugChannelResponseType) => {
    const nextSession: PluginDebugSessionState = {
      tmbId: data.tmbId,
      source: data.source,
      status: data.status,
      enabled: data.enabled,
      keyId: data.keyId,
      connectionKey: data.connectionKey,
      connectionUrl: data.connectionUrl,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt
    };

    if (!isActiveDebugSession(nextSession)) {
      clearSession();
      return;
    }

    setSession(nextSession);
  };

  const { runAsync: createSession, loading: isCreating } = useRequest(enablePluginDebugChannel, {
    manual: true,
    onSuccess(data) {
      saveDebugSession(data);
      onRefreshTools().catch(() => undefined);
    }
  });

  const { runAsync: refreshConnectionKey, loading: isRefreshingKey } = useRequest(
    refreshPluginDebugConnectionKey,
    {
      manual: true,
      onSuccess(data) {
        saveDebugSession(data);
        onRefreshTools().catch(() => undefined);
      }
    }
  );

  const { runAsync: disconnectSession, loading: isDisconnecting } = useRequest(
    async () => {
      if (!session) return;
      return revokePluginDebugChannel();
    },
    {
      manual: true,
      errorToast: '',
      onSuccess() {
        clearSession();
        onRefreshTools().catch(() => undefined);
      },
      onError() {
        clearSession();
        onRefreshTools().catch(() => undefined);
      }
    }
  );
  const isRefreshingConnection = isCreating || isRefreshingKey;

  return (
    <MyModal
      isOpen
      onClose={onClose}
      showCloseButton={false}
      isCentered
      w={'580px'}
      maxW={['calc(100vw - 20px)', '580px']}
      borderRadius={'10px'}
      overflow={'hidden'}
    >
      <ModalBody p={8} position={'relative'}>
        <Button
          variant={'unstyled'}
          position={'absolute'}
          top={2}
          right={2}
          minW={'auto'}
          w={'36px'}
          h={'36px'}
          borderRadius={'4px'}
          color={'myGray.900'}
          onClick={onClose}
          aria-label={t('common:Close')}
        >
          <MyIcon name={'common/closeLight'} w={'20px'} />
        </Button>

        <Box fontSize={'20px'} fontWeight={'500'} color={'black'} lineHeight={'26px'}>
          {t('app:toolkit_debug_local')}
        </Box>
        <Box mt={6} color={'black'} fontSize={'14px'} lineHeight={'20px'}>
          {t('app:toolkit_debug_local_desc')}
        </Box>

        <Box mt={6}>
          <Flex
            color={'myGray.900'}
            fontSize={'14px'}
            fontWeight={'500'}
            lineHeight={'20px'}
            alignItems={'center'}
            justifyContent={'space-between'}
          >
            <Box>{t('app:toolkit_debug_connection_link')}</Box>
            {session && (
              <Button
                variant={'unstyled'}
                minW={'auto'}
                h={'20px'}
                px={1}
                display={'flex'}
                alignItems={'center'}
                justifyContent={'center'}
                gap={1}
                color={'primary.600'}
                fontSize={'14px'}
                fontWeight={'500'}
                isLoading={isRefreshingConnection}
                onClick={() => refreshConnectionKey({})}
                aria-label={t('app:toolkit_debug_refresh_link')}
              >
                <MyIcon name={'common/refresh'} w={'16px'} />
                <Box as={'span'} lineHeight={'20px'}>
                  {t('app:toolkit_debug_refresh_link')}
                </Box>
              </Button>
            )}
          </Flex>
          <Box
            mt={2}
            position={'relative'}
            minH={'36px'}
            border={'1px solid'}
            borderColor={'myGray.200'}
            borderRadius={'6px'}
            bg={'white'}
            px={3}
            py={2}
            pr={'44px'}
          >
            {session ? (
              <>
                <Box
                  color={'myGray.900'}
                  fontSize={'14px'}
                  lineHeight={'20px'}
                  sx={terminalCommandStyle}
                >
                  {connectionUrl || t('app:toolkit_debug_refresh_link_before_copy')}
                </Box>
                <Flex
                  position={'absolute'}
                  top={'8px'}
                  right={'10px'}
                  h={'18px'}
                  alignItems={'center'}
                  justifyContent={'center'}
                >
                  <Button
                    variant={'unstyled'}
                    minW={'18px'}
                    h={'18px'}
                    color={hasConnectionUrl ? 'myGray.500' : 'myGray.300'}
                    cursor={hasConnectionUrl ? 'pointer' : 'not-allowed'}
                    onClick={() => hasConnectionUrl && copyData(connectionUrl)}
                    aria-label={t('app:toolkit_debug_copy_link')}
                    isDisabled={!hasConnectionUrl}
                  >
                    <MyIcon name={'copy'} w={'18px'} />
                  </Button>
                </Flex>
              </>
            ) : (
              <>
                <Box color={'myGray.500'} fontSize={'14px'} lineHeight={'20px'}>
                  {t('app:toolkit_debug_create_link_tip')}
                </Box>
                <Button
                  variant={'unstyled'}
                  position={'absolute'}
                  top={'50%'}
                  right={'10px'}
                  transform={'translateY(-50%)'}
                  minW={'auto'}
                  h={'20px'}
                  px={1}
                  color={'primary.600'}
                  fontSize={'14px'}
                  fontWeight={'500'}
                  isLoading={isCreating}
                  onClick={() => createSession({})}
                  aria-label={t('app:toolkit_debug_create_link')}
                >
                  {t('app:toolkit_debug_create_link')}
                </Button>
              </>
            )}
          </Box>
        </Box>

        <Flex mt={6} h={'32px'} alignItems={'center'} justifyContent={'space-between'} gap={4}>
          <Button
            variant={'unstyled'}
            color={'primary.600'}
            fontSize={'14px'}
            fontWeight={'500'}
            h={'20px'}
            minW={'auto'}
            p={0}
            onClick={() => tutorialUrl && window.open(tutorialUrl, '_blank')}
          >
            {t('app:toolkit_user_guide')}
          </Button>
          {session && (
            <Button
              variant={'whiteBase'}
              h={'32px'}
              minW={'82px'}
              px={3.5}
              fontSize={'12px'}
              fontWeight={'500'}
              color={'primary.700'}
              borderColor={'primary.300'}
              isLoading={isDisconnecting}
              onClick={() => disconnectSession()}
            >
              {t('app:toolkit_debug_stop')}
            </Button>
          )}
        </Flex>
      </ModalBody>
    </MyModal>
  );
}

function ContextRender() {
  return (
    <DashboardContainer>
      {({ MenuIcon }) => <ToolKitProvider MenuIcon={MenuIcon} />}
    </DashboardContainer>
  );
}

export default ContextRender;
