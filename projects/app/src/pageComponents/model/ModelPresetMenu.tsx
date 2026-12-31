import { Box, Button, Flex } from '@chakra-ui/react';
import { getErrText } from '@fastgpt/global/common/error/utils';
import type { GetModelPresetStatusResponse } from '@fastgpt/global/openapi/core/ai/model/preset';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyMenu, { type MenuItemData } from '@fastgpt/web/components/common/MyMenu';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import {
  getModelPresetStatus,
  postSyncModelPresets,
  postUploadModelPresets
} from '@/web/core/ai/model/api';

const formatPresetUpdatedTime = (iso?: string): string | undefined => {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return undefined;

  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;

  const isSameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (isSameDay) return hhmm;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hhmm}`;
};

type ModelPresetMenuProps = {
  onUpdated?: () => Promise<void> | void;
};

/**
 * 系统管理员模型预设快捷入口：
 * - 禁用市场时仅保留「上传预设包」直达按钮；
 * - 正常联网展示更新时间与模型数，提供「从插件市场同步」与「上传预设包 (.zip / .pkg)」；
 * - 最近同步不可达时自动将「上传预设包」前置，下方保留「重试同步」。
 */
const ModelPresetMenu = ({ onUpdated }: ModelPresetMenuProps) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const { feConfigs } = useSystemStore();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [status, setStatus] = useState<GetModelPresetStatusResponse | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [uploading, setUploading] = useState(false);

  const loadStatus = useCallback(async () => {
    try {
      const result = await getModelPresetStatus();
      setStatus(result);
    } catch {
      // 状态查询失败不阻塞主流程；仍可根据系统配置回退展示操作入口。
    }
  }, []);

  useEffect(() => {
    let active = true;
    void getModelPresetStatus()
      .then((result) => {
        if (active) setStatus(result);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const marketplaceEnabled = status ? status.marketplaceEnabled : !feConfigs?.disableMarketplace;
  const isUnreachable = marketplaceEnabled && status?.marketplaceReachable === false;
  const isBusy = syncing || uploading;

  const triggerFileSelect = useCallback(() => {
    if (isBusy) return;
    fileInputRef.current?.click();
  }, [isBusy]);

  const handleSync = useCallback(async () => {
    if (isBusy) return;
    setSyncing(true);
    try {
      const res = await postSyncModelPresets();
      setStatus((prev) => ({
        updatedAt: res.updatedAt ?? prev?.updatedAt,
        modelCount: res.modelCount,
        providerCount: res.providerCount,
        marketplaceEnabled: true,
        marketplaceReachable: true
      }));

      if (res.status === 'updated') {
        toast({
          status: 'success',
          title: t('config_model:model_preset_sync_updated', {
            providerCount: res.updatedProviders.length,
            modelCount: res.modelCount
          })
        });
        await onUpdated?.();
      } else {
        toast({
          status: 'info',
          title: t('config_model:model_preset_sync_not_modified')
        });
      }
    } catch (error) {
      setStatus((prev) =>
        prev
          ? {
              ...prev,
              marketplaceReachable: false
            }
          : prev
      );
      void loadStatus();
      toast({
        status: 'error',
        title: getErrText(error, t('config_model:model_preset_sync_failed'))
      });
    } finally {
      setSyncing(false);
    }
  }, [isBusy, loadStatus, onUpdated, t, toast]);

  const handleFileChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const selectedFiles = Array.from(event.target.files ?? []);
      event.target.value = '';
      if (selectedFiles.length === 0 || isBusy) return;

      const formData = new FormData();
      for (const file of selectedFiles) {
        formData.append('file', file, file.name);
      }

      setUploading(true);
      try {
        const res = await postUploadModelPresets(formData);
        setStatus((prev) => ({
          updatedAt: res.updatedAt ?? prev?.updatedAt,
          modelCount: res.modelCount,
          providerCount: res.providerCount,
          marketplaceEnabled: prev?.marketplaceEnabled ?? marketplaceEnabled,
          marketplaceReachable: prev?.marketplaceReachable ?? null
        }));
        toast({
          status: 'success',
          title: t('config_model:model_preset_upload_success', {
            providerCount: res.updatedProviders.length,
            modelCount: res.modelCount
          })
        });
        await onUpdated?.();
      } catch (error) {
        toast({
          status: 'error',
          title: getErrText(error, t('config_model:model_preset_upload_failed'))
        });
      } finally {
        setUploading(false);
      }
    },
    [isBusy, marketplaceEnabled, onUpdated, t, toast]
  );

  const statusText = useMemo(() => {
    if (isUnreachable) {
      return t('config_model:model_preset_marketplace_unreachable');
    }
    if (!status) return undefined;
    const formattedTime = formatPresetUpdatedTime(status.updatedAt);
    if (formattedTime) {
      return t('config_model:model_preset_updated_at', {
        time: formattedTime,
        count: status.modelCount
      });
    }
    return t('config_model:model_preset_builtin_status', {
      count: status.modelCount
    });
  }, [isUnreachable, status, t]);

  const menuList = useMemo<MenuItemData[]>(() => {
    const syncAction = {
      icon: 'common/refreshLight',
      label: isUnreachable
        ? t('config_model:model_preset_retry_sync')
        : t('config_model:model_preset_sync_from_marketplace'),
      disabled: isBusy,
      onClick: () => {
        void handleSync();
      }
    };
    const uploadAction = {
      icon: 'upload',
      label: t('config_model:model_preset_upload_package'),
      disabled: isBusy,
      onClick: triggerFileSelect
    };

    const actions = isUnreachable ? [uploadAction, syncAction] : [syncAction, uploadAction];

    if (!statusText) {
      return [{ children: actions }];
    }

    return [
      {
        children: [
          {
            disabled: true,
            label: (
              <Flex alignItems="center" gap={1.5} color="myGray.500" fontSize="xs" fontWeight="400">
                {isUnreachable && (
                  <Box w="6px" h="6px" borderRadius="full" bg="orange.400" flexShrink={0} />
                )}
                <Box>{statusText}</Box>
              </Flex>
            ),
            menuItemStyles: {
              py: 1.5,
              px: 3,
              cursor: 'default',
              opacity: 1,
              bg: 'transparent',
              _hover: { bg: 'transparent' },
              _disabled: { opacity: 1, cursor: 'default' }
            }
          }
        ]
      },
      {
        children: actions
      }
    ];
  }, [handleSync, isBusy, isUnreachable, statusText, t, triggerFileSelect]);

  const hiddenInput = (
    <input
      ref={fileInputRef}
      type="file"
      accept=".zip,.pkg"
      multiple
      style={{ display: 'none' }}
      onChange={handleFileChange}
    />
  );

  if (!marketplaceEnabled) {
    return (
      <>
        {hiddenInput}
        <Button
          size="sm"
          h="36px"
          variant="whiteBase"
          isLoading={uploading}
          loadingText={t('config_model:model_preset_uploading')}
          leftIcon={<MyIcon name="upload" w="14px" />}
          onClick={triggerFileSelect}
        >
          {t('config_model:model_preset_upload_short')}
        </Button>
      </>
    );
  }

  return (
    <>
      {hiddenInput}
      <MyMenu
        trigger="click"
        placement="bottom-end"
        size="sm"
        width={220}
        Button={
          <Button
            size="sm"
            h="36px"
            variant="whiteBase"
            isLoading={isBusy}
            loadingText={
              syncing
                ? t('config_model:model_preset_syncing')
                : t('config_model:model_preset_uploading')
            }
            leftIcon={<MyIcon name="common/refreshLight" w="14px" />}
            rightIcon={<MyIcon name="core/chat/chevronDown" w="14px" />}
          >
            <Flex alignItems="center" gap={1.5}>
              {isUnreachable && (
                <Box w="6px" h="6px" borderRadius="full" bg="orange.400" flexShrink={0} />
              )}
              <Box>{t('config_model:model_preset_entry')}</Box>
            </Flex>
          </Button>
        }
        menuList={menuList}
      />
    </>
  );
};

export default ModelPresetMenu;
