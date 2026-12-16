import React, { useEffect, useMemo, useState } from 'react';
import {
  Box,
  Button,
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerHeader,
  DrawerOverlay,
  Flex,
  Skeleton,
  SkeletonText,
  VStack
} from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import Avatar from '../../../common/Avatar';
import { selectPluginText } from '@fastgpt/global/common/i18n/utils';
import MyIconButton from '../../../common/Icon/button';
import MyIcon from '../../../common/Icon';
import MyMenu from '../../../common/MyMenu';
import MyTooltip from '../../../common/MyTooltip';
import { type ToolCardItemType } from './ToolCard';
import { useRequest } from '../../../../hooks/useRequest';
import {
  ToolDetailBody,
  useToolDetail,
  drawerScrollbarStyles,
  type ToolDetailExtendedType,
  type ToolDetailFetchResponse,
  type ToolDetailVersionType
} from './ToolDetail';
import { getInitialToolDetailVersion, isToolVersionInstalled } from './utils';

const ToolDetailHeaderSkeleton = () => (
  <Flex alignItems={'center'} gap={1.5} flex={1}>
    <Skeleton w={6} h={6} borderRadius={'md'} flexShrink={0} />
    <Skeleton w={'160px'} h={5} borderRadius={'sm'} />
    <Box flex={1} />
    <Skeleton w={'64px'} h={7} borderRadius={'md'} />
  </Flex>
);

const ToolDetailBodySkeleton = () => (
  <VStack align={'stretch'} spacing={4} pt={1}>
    <Flex gap={2}>
      <Skeleton w={'52px'} h={6} borderRadius={'6px'} />
      <Skeleton w={'68px'} h={6} borderRadius={'6px'} />
      <Skeleton w={'44px'} h={6} borderRadius={'6px'} />
    </Flex>
    <SkeletonText noOfLines={2} spacing={2} skeletonHeight={3} />
    <Skeleton w={'96px'} h={3} borderRadius={'sm'} />
    <Skeleton w={'full'} h={10} borderRadius={'sm'} />
    <Flex gap={3}>
      <Skeleton w={'80px'} h={4} borderRadius={'sm'} />
      <Skeleton w={'120px'} h={4} borderRadius={'sm'} />
    </Flex>
    <Skeleton w={'180px'} h={8} borderRadius={'sm'} />
    <SkeletonText noOfLines={6} spacing={3} skeletonHeight={3} />
  </VStack>
);

const ToolDetailDrawer = ({
  onClose,
  selectedTool,
  onToggleInstall,
  onDelete,
  onUpdate,
  isUpdating,
  systemTitle,
  onFetchDetail,
  onFetchVersions,
  onFetchInstalledVersions,
  onVersionChange,
  isLoading,
  showPoint,
  mode,
  installedVersion,
  showActionButton = true,
  renderActivationAction
}: {
  onClose: () => void;
  selectedTool: ToolCardItemType;
  onToggleInstall?: (installed: boolean, version?: string) => void | Promise<void>;
  onDelete?: () => void | Promise<void>;
  onUpdate?: (version?: string) => void | Promise<void>;
  isUpdating?: boolean;
  systemTitle?: string;
  onFetchDetail?: (toolId: string, version?: string) => Promise<ToolDetailFetchResponse>;
  onFetchVersions?: (toolId: string) => Promise<ToolDetailVersionType[]>;
  onFetchInstalledVersions?: (toolId: string) => Promise<ToolDetailVersionType[]>;
  onVersionChange?: (version: string) => void;
  isLoading?: boolean;
  showPoint: boolean;
  mode: 'admin' | 'team' | 'marketplace';
  installedVersion?: string;
  showActionButton?: boolean;
  renderActivationAction?: (params: {
    parentTool?: Partial<ToolDetailExtendedType>;
    isToolSet: boolean;
    currentVersion?: string;
  }) => React.ReactNode;
}) => {
  const { t, i18n } = useTranslation();
  const isInstalled = selectedTool.installed;
  const [versionSelection, setVersionSelection] = useState(() => ({
    toolId: selectedTool.id,
    sourceVersion: selectedTool.version,
    selectedVersion: getInitialToolDetailVersion(selectedTool)
  }));
  const selectedVersion =
    versionSelection.toolId === selectedTool.id &&
    versionSelection.sourceVersion === selectedTool.version
      ? versionSelection.selectedVersion
      : getInitialToolDetailVersion(selectedTool);

  const isDownload = useMemo(() => {
    return mode === 'marketplace';
  }, [mode]);

  const {
    data: toolVersions = [],
    loading: loadingVersions,
    run: fetchToolVersions
  } = useRequest(
    async (toolId: string) => {
      if (!onFetchVersions) return [];
      return onFetchVersions(toolId);
    },
    {
      manual: true,
      errorToast: ''
    }
  );

  useEffect(() => {
    if (selectedTool.id && onFetchVersions) {
      fetchToolVersions(selectedTool.id);
    }
  }, [fetchToolVersions, onFetchVersions, selectedTool.id]);

  const {
    data: installedToolVersions,
    loading: loadingInstalledVersions,
    runAsync: fetchInstalledToolVersions
  } = useRequest(
    async (toolId: string) => {
      if (!onFetchInstalledVersions) return [];
      return onFetchInstalledVersions(toolId);
    },
    {
      manual: true,
      errorToast: ''
    }
  );

  useEffect(() => {
    if (selectedTool.id && onFetchInstalledVersions) {
      fetchInstalledToolVersions(selectedTool.id);
    }
  }, [fetchInstalledToolVersions, onFetchInstalledVersions, selectedTool.id]);

  // 固定版本入口优先请求指定版本；未指定时由详情接口解析最新版本。
  const activeVersion = selectedVersion;

  // Use tool detail hook
  const {
    parentTool,
    isToolSet,
    subTools,
    readmeContent,
    loadingDetail,
    loadingReadme,
    detailReady,
    detailError,
    refreshDetail
  } = useToolDetail({
    toolId: selectedTool.id,
    version: activeVersion,
    tags: selectedTool.tags || undefined,
    onFetchDetail
  });

  const currentVersion =
    parentTool?.version || activeVersion || toolVersions[0]?.version || selectedTool.version;
  const contentReady = detailReady && !loadingVersions;
  const isCurrentVersionInstalled = isToolVersionInstalled({
    isInstalled: !!isInstalled,
    currentVersion,
    installedVersions: installedToolVersions?.map((item) => item.version),
    installedVersion
  });
  const isCurrentVersionIncompatible =
    !isDownload &&
    (parentTool?.compatible === false ||
      (parentTool?.compatible === undefined && selectedTool.compatible === false));
  const requiredPluginServerRange =
    parentTool?.engines?.pluginServer ?? selectedTool.engines?.pluginServer;
  const incompatibleTip = isCurrentVersionIncompatible
    ? t('app:toolkit_incompatible_version_tip', {
        version: requiredPluginServerRange || ''
      })
    : undefined;
  const latestCompatibleVersion =
    toolVersions.find((item) => item.compatible !== false)?.version ??
    toolVersions[0]?.version ??
    selectedTool.version;
  const isLatestVersionSelected = currentVersion === latestCompatibleVersion;
  const hasUpdateButton =
    !!isInstalled &&
    !!onUpdate &&
    mode !== 'marketplace' &&
    !isCurrentVersionIncompatible &&
    isLatestVersionSelected &&
    (!!selectedTool.update || (!!installedVersion && installedVersion !== currentVersion));
  const showInstallButton = showActionButton && !isCurrentVersionInstalled && !hasUpdateButton;
  const showUninstallButton =
    (mode === 'admin' || mode === 'team') && !!isInstalled && !!onDelete && !showInstallButton;

  return (
    <Drawer isOpen={true} onClose={onClose} placement="right" blockScrollOnMount={false}>
      <DrawerOverlay />
      <DrawerContent maxW="480px" borderLeftRadius="md">
        <DrawerHeader pt={6} pb={1}>
          <Flex gap={1.5}>
            {!contentReady && !detailError ? (
              <ToolDetailHeaderSkeleton />
            ) : (
              <>
                <Avatar src={parentTool?.icon || ''} borderRadius={'md'} w={6} />
                <Box fontSize={'16px'} fontWeight={500} color={'myGray.900'}>
                  {selectPluginText(parentTool?.name, i18n.language)}
                </Box>
                <Box flex={1} />
                {toolVersions.length > 0 && (
                  <MyMenu
                    trigger="click"
                    placement="bottom-end"
                    menuListProps={{ maxH: '60vh', overflowY: 'auto' }}
                    Button={
                      <Flex
                        alignItems={'center'}
                        gap={1}
                        px={2}
                        h={7}
                        border={'1px solid'}
                        borderColor={'myGray.200'}
                        borderRadius={'md'}
                        cursor={'pointer'}
                        color={'myGray.700'}
                      >
                        <Box fontSize={'12px'}>{currentVersion || t('common:Version')}</Box>
                        <MyIcon name="core/chat/chevronDown" w={4} />
                      </Flex>
                    }
                    menuList={[
                      {
                        children: toolVersions.map((item) => {
                          const itemIncompatible = !isDownload && item.compatible === false;
                          const itemTip =
                            itemIncompatible && item.engines?.pluginServer
                              ? t('app:toolkit_incompatible_version_tip', {
                                  version: item.engines.pluginServer
                                })
                              : undefined;
                          return {
                            label:
                              itemIncompatible && itemTip ? (
                                <Flex alignItems={'center'} justifyContent={'space-between'} gap={2}>
                                  <Box>{item.version}</Box>
                                  <Box fontSize={'11px'} color={'myGray.500'} flexShrink={0}>
                                    {itemTip}
                                  </Box>
                                </Flex>
                              ) : (
                                item.version
                              ),
                            description:
                              !itemIncompatible && item.engines?.pluginServer
                                ? `${t('app:toolkit_plugin_server_requirement')} ${item.engines.pluginServer}`
                                : undefined,
                            disabled: itemIncompatible,
                            disabledTip: itemTip,
                            isActive: item.version === currentVersion,
                            onClick: () => {
                              if (itemIncompatible) return;
                              setVersionSelection({
                                toolId: selectedTool.id,
                                sourceVersion: selectedTool.version,
                                selectedVersion: item.version
                              });
                              onVersionChange?.(item.version);
                            }
                          };
                        })
                      }
                    ]}
                  />
                )}
                {loadingVersions && currentVersion && (
                  <Box fontSize={'12px'} color={'myGray.500'}>
                    {currentVersion}
                  </Box>
                )}
              </>
            )}
            <MyIconButton icon={'common/closeLight'} onClick={onClose} />
          </Flex>
        </DrawerHeader>

        <DrawerBody position="relative" sx={drawerScrollbarStyles}>
          {detailError ? (
            <VStack h={'full'} justify={'center'} spacing={4} pb={20}>
              <Box color={'myGray.500'}>{t('common:load_failed')}</Box>
              <Button variant={'whitePrimary'} onClick={refreshDetail}>
                {t('common:refresh')}
              </Button>
            </VStack>
          ) : !contentReady ? (
            <ToolDetailBodySkeleton />
          ) : (
            <ToolDetailBody
              parentTool={parentTool}
              pluginType={selectedTool.type ?? parentTool?.type}
              isToolSet={isToolSet}
              subTools={subTools}
              readmeContent={readmeContent}
              loadingReadme={loadingReadme}
              showPoint={showPoint}
              showNewerVersionUpgradeTip={
                !isDownload &&
                Boolean(
                  parentTool?.latestVersion &&
                    toolVersions.some(
                      (item) =>
                        item.version === parentTool.latestVersion && item.compatible === false
                    )
                )
              }
              systemTitle={systemTitle}
              activationAction={renderActivationAction?.({
                parentTool,
                isToolSet,
                currentVersion
              })}
              actions={
                (showInstallButton || showUninstallButton || hasUpdateButton) && (
                  <Flex gap={2}>
                    {showInstallButton && (
                      <MyTooltip label={!isCurrentVersionInstalled ? incompatibleTip : undefined}>
                        <Button
                          flex={'1 1 0'}
                          minW={0}
                          variant={isCurrentVersionInstalled ? 'primaryOutline' : 'primary'}
                          isLoading={isLoading || loadingDetail || loadingInstalledVersions}
                          isDisabled={
                            isUpdating ||
                            (!isCurrentVersionInstalled && isCurrentVersionIncompatible)
                          }
                          onClick={async () => {
                            if (!isCurrentVersionInstalled && isCurrentVersionIncompatible) return;
                            await onToggleInstall?.(!isCurrentVersionInstalled, currentVersion);
                            if (onFetchInstalledVersions) {
                              await fetchInstalledToolVersions(selectedTool.id);
                            }
                          }}
                        >
                          {isDownload
                            ? t('common:Download')
                            : isCurrentVersionInstalled
                              ? t('app:toolkit_uninstall')
                              : t('app:toolkit_install')}
                        </Button>
                      </MyTooltip>
                    )}
                    {hasUpdateButton && (
                      <Button
                        variant="primary"
                        flex={'1 1 0'}
                        minW={0}
                        isLoading={isUpdating || loadingDetail}
                        onClick={async () => {
                          await onUpdate?.(currentVersion);
                          if (onFetchInstalledVersions) {
                            await fetchInstalledToolVersions(selectedTool.id);
                          }
                        }}
                      >
                        {t('app:custom_plugin_update')}
                      </Button>
                    )}
                    {showUninstallButton && (
                      <Button
                        flex={hasUpdateButton ? '0 0 62px' : '1 1 0'}
                        minW={0}
                        variant="dangerOutline"
                        isLoading={isLoading || loadingDetail}
                        onClick={() => onDelete?.()}
                      >
                        {t('app:toolkit_uninstall')}
                      </Button>
                    )}
                  </Flex>
                )
              }
            />
          )}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
};

export default React.memo(ToolDetailDrawer);
