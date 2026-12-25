import React from 'react';
import { Box, Flex } from '@chakra-ui/react';
import type { useTranslation } from 'next-i18next';
import MyTooltip from '../../../../common/MyTooltip';
import type { ToolDetailVersionType } from './types';

type TranslateFn = ReturnType<typeof useTranslation>['t'];

/**
 * 生成不兼容插件版本的升级提示文案；仅当标记为不兼容且存在所需服务端范围时返回提示。
 */
export const getIncompatibleVersionTip = ({
  isIncompatible,
  requiredRange,
  t
}: {
  isIncompatible: boolean;
  requiredRange?: string;
  t: TranslateFn;
}): string | undefined => {
  if (!isIncompatible || !requiredRange) {
    return undefined;
  }

  return t('app:toolkit_incompatible_version_tip', {
    version: requiredRange
  });
};

/**
 * 判断版本列表中全局最新版本是否明确不兼容当前插件服务。
 */
export const hasIncompatibleLatestVersion = ({
  latestVersion,
  versions
}: {
  latestVersion?: string;
  versions: ToolDetailVersionType[];
}): boolean =>
  Boolean(
    latestVersion &&
      versions.some((item) => item.version === latestVersion && item.compatible === false)
  );

/**
 * 计算工具详情抽屉底部的操作按钮状态：
 * - 不兼容版本不展示「更新」按钮（未安装态保留禁用「安装」+ 升级提示，已安装态保留「卸载」与正文橙色告警）；
 * - 不提供显式历史版本切换按钮；仅在已安装且当前查看最新兼容版本、且存在可更新版本（含旧已装版本不兼容时的兼容恢复更新）时展示「更新」。
 */
export const resolveToolDetailActionState = ({
  mode,
  isInstalled,
  isCurrentVersionInstalled,
  isCurrentVersionIncompatible,
  isLatestVersionSelected,
  hasAvailableUpdate,
  showActionButton,
  hasOnUpdate,
  hasOnDelete
}: {
  mode: 'admin' | 'team' | 'marketplace';
  isInstalled: boolean;
  isCurrentVersionInstalled: boolean;
  isCurrentVersionIncompatible: boolean;
  isLatestVersionSelected: boolean;
  hasAvailableUpdate: boolean;
  showActionButton: boolean;
  hasOnUpdate: boolean;
  hasOnDelete: boolean;
}): {
  showInstallButton: boolean;
  showUpdateButton: boolean;
  showUninstallButton: boolean;
} => {
  const showUpdateButton =
    isInstalled &&
    hasOnUpdate &&
    mode !== 'marketplace' &&
    !isCurrentVersionIncompatible &&
    isLatestVersionSelected &&
    hasAvailableUpdate;

  const showInstallButton = showActionButton && !isCurrentVersionInstalled && !showUpdateButton;
  const showUninstallButton =
    (mode === 'admin' || mode === 'team') && isInstalled && hasOnDelete && !showInstallButton;

  return {
    showInstallButton,
    showUpdateButton,
    showUninstallButton
  };
};

/**
 * 构建工具版本切换菜单项，禁用不兼容版本并在版本号旁展示所需插件服务范围。
 */
export const buildToolVersionMenuItems = ({
  versions,
  activeVersion,
  disableIncompatible = true,
  t,
  onSelect
}: {
  versions: ToolDetailVersionType[];
  activeVersion?: string;
  disableIncompatible?: boolean;
  t: TranslateFn;
  onSelect: (version: string) => void;
}) =>
  versions.map((item) => {
    const itemIncompatible = disableIncompatible && item.compatible === false;
    const itemTip = getIncompatibleVersionTip({
      isIncompatible: itemIncompatible,
      requiredRange: item.engines?.pluginServer,
      t
    });

    return {
      label:
        itemIncompatible && itemTip ? (
          <Flex alignItems={'center'} justifyContent={'space-between'} gap={2} w={'full'} minW={0}>
            <MyTooltip label={item.version} showOnlyWhenOverflow>
              <Box minW={0} overflow={'hidden'} textOverflow={'ellipsis'} whiteSpace={'nowrap'}>
                {item.version}
              </Box>
            </MyTooltip>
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
      isActive: item.version === activeVersion,
      onClick: () => {
        if (itemIncompatible) return;
        onSelect(item.version);
      }
    };
  });
