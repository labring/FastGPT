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

const SEMVER_PART_REGEX = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const compareToolSemver = (versionA: string, versionB: string): number | undefined => {
  const matchA = SEMVER_PART_REGEX.exec(versionA.trim());
  const matchB = SEMVER_PART_REGEX.exec(versionB.trim());
  if (!matchA || !matchB) return undefined;

  for (let idx = 1; idx <= 3; idx++) {
    const diff = Number(matchA[idx]) - Number(matchB[idx]);
    if (diff !== 0) return diff;
  }

  const preA = matchA[4] ? matchA[4].split('.') : [];
  const preB = matchB[4] ? matchB[4].split('.') : [];
  if (preA.length === 0 && preB.length === 0) return 0;
  if (preA.length === 0) return 1;
  if (preB.length === 0) return -1;

  const length = Math.max(preA.length, preB.length);
  for (let i = 0; i < length; i++) {
    const idA = preA[i];
    const idB = preB[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) return Number(idA) - Number(idB);
    if (numA !== numB) return numA ? -1 : 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
};

/**
 * 计算工具详情抽屉底部的操作按钮状态：
 * - 不兼容版本不展示「更新」按钮（未安装态保留禁用「安装」+ 升级提示，已安装态保留「卸载」与正文橙色告警）；
 * - 已安装且当前查看版本兼容但与已装版本不同时，允许一键更新或切回兼容旧版（例如服务降级回退）。
 */
export const resolveToolDetailActionState = ({
  mode,
  isInstalled,
  isCurrentVersionInstalled,
  isCurrentVersionIncompatible,
  isLatestVersionSelected,
  hasAvailableUpdate,
  installedVersion,
  currentVersion,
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
  installedVersion?: string;
  currentVersion?: string;
  showActionButton: boolean;
  hasOnUpdate: boolean;
  hasOnDelete: boolean;
}): {
  showInstallButton: boolean;
  showUpdateButton: boolean;
  updateButtonKind: 'update' | 'switch';
  showUninstallButton: boolean;
} => {
  const isDifferentVersion = Boolean(
    installedVersion && currentVersion && installedVersion !== currentVersion
  );
  const showUpdateButton =
    isInstalled &&
    hasOnUpdate &&
    mode !== 'marketplace' &&
    !isCurrentVersionIncompatible &&
    (isDifferentVersion || (isLatestVersionSelected && hasAvailableUpdate));

  let updateButtonKind: 'update' | 'switch' = 'update';
  if (showUpdateButton && isDifferentVersion && currentVersion && installedVersion) {
    const diff = compareToolSemver(currentVersion, installedVersion);
    if (diff !== undefined && diff < 0) {
      updateButtonKind = 'switch';
    }
  }

  const showInstallButton = showActionButton && !isCurrentVersionInstalled && !showUpdateButton;
  const showUninstallButton =
    (mode === 'admin' || mode === 'team') && isInstalled && hasOnDelete && !showInstallButton;

  return {
    showInstallButton,
    showUpdateButton,
    updateButtonKind,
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
