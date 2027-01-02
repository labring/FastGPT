import { Box, Button, Flex } from '@chakra-ui/react';
import { getErrText } from '@fastgpt/global/common/error/utils';
import type { GetModelPresetStatusResponse } from '@fastgpt/global/openapi/core/ai/model/preset';
import MyIcon from '@fastgpt/web/components/common/Icon';
import type { IconNameType } from '@fastgpt/web/components/common/Icon/type';
import MyPopover from '@fastgpt/web/components/common/MyPopover';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type MutableRefObject
} from 'react';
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

type UseModelPresetSyncOptions = {
  enabled?: boolean;
  isBusyRef?: MutableRefObject<boolean>;
  onUpdated?: () => Promise<void> | void;
};

/** 复用模型预设状态读取与市场同步逻辑，供模型配置弹窗菜单与后台内嵌市场同步按钮共用。 */
export const useModelPresetSync = ({
  enabled = true,
  isBusyRef,
  onUpdated
}: UseModelPresetSyncOptions = {}) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const { feConfigs } = useSystemStore();

  const [status, setStatus] = useState<GetModelPresetStatusResponse | null>(null);
  const [syncing, setSyncing] = useState(false);

  const loadStatus = useCallback(async () => {
    try {
      const result = await getModelPresetStatus();
      setStatus(result);
    } catch {
      // 状态查询失败不阻塞主流程；仍可根据系统配置回退展示操作入口。
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void getModelPresetStatus()
      .then((result) => {
        if (active) setStatus(result);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [enabled]);

  const marketplaceEnabled = status ? status.marketplaceEnabled : !feConfigs?.disableMarketplace;
  const isUnreachable = marketplaceEnabled && status?.marketplaceReachable === false;

  const handleSync = useCallback(async () => {
    if (syncing || isBusyRef?.current) return;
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
  }, [isBusyRef, loadStatus, onUpdated, syncing, t, toast]);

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

  return {
    status,
    setStatus,
    syncing,
    marketplaceEnabled,
    isUnreachable,
    statusText,
    loadStatus,
    handleSync
  };
};

/** 后台内嵌市场模型预设页的在线同步操作栏：轻提示当前状态 + 单按钮直达同步，不混入离线上传。 */
export const ModelPresetSyncAction = ({
  statusText,
  isUnreachable,
  syncing,
  onSync
}: {
  statusText?: string;
  isUnreachable: boolean;
  syncing: boolean;
  onSync: () => Promise<void> | void;
}) => {
  const { t } = useSafeTranslation();

  return (
    <Flex alignItems="center" gap={3} flexShrink={0}>
      {statusText && (
        <Flex alignItems="center" gap={1.5} fontSize="12px" color="myGray.500" whiteSpace="nowrap">
          {isUnreachable && (
            <Box w="6px" h="6px" borderRadius="full" bg="orange.400" flexShrink={0} />
          )}
          <Box>{statusText}</Box>
        </Flex>
      )}
      <Button
        size="sm"
        h="32px"
        px={3}
        variant="whiteBase"
        borderColor="myGray.200"
        color="myGray.900"
        fontWeight="normal"
        isLoading={syncing}
        loadingText={t('config_model:model_preset_syncing')}
        leftIcon={<MyIcon name="common/refresh" w="14px" h="14px" color="myGray.500" />}
        onClick={() => {
          void onSync();
        }}
      >
        {isUnreachable
          ? t('config_model:model_preset_retry_sync')
          : t('config_model:model_preset_sync_action')}
      </Button>
    </Flex>
  );
};

type ModelPresetMenuProps = {
  onUpdated?: () => Promise<void> | void;
};

/**
 * 系统管理员模型预设快捷入口：
 * - 禁用市场时仅保留「上传预设包」直达按钮；
 * - 正常联网展示更新时间与模型数，提供「从插件市场同步」与「上传预设包」；
 * - 最近同步不可达时自动将「上传预设包」前置，下方保留「重试同步」。
 */
const ModelPresetMenu = ({ onUpdated }: ModelPresetMenuProps) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadingRef = useRef(false);
  const [uploading, setUploading] = useState(false);

  const {
    setStatus,
    syncing,
    marketplaceEnabled,
    isUnreachable,
    statusText,
    loadStatus,
    handleSync
  } = useModelPresetSync({
    enabled: true,
    isBusyRef: uploadingRef,
    onUpdated
  });

  const isBusy = syncing || uploading;

  const triggerFileSelect = useCallback(() => {
    if (isBusy) return;
    fileInputRef.current?.click();
  }, [isBusy]);

  const handleFileChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const selectedFiles = Array.from(event.target.files ?? []);
      event.target.value = '';
      if (selectedFiles.length === 0 || isBusy) return;

      const formData = new FormData();
      for (const file of selectedFiles) {
        formData.append('file', file, file.name);
      }

      uploadingRef.current = true;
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
        uploadingRef.current = false;
        setUploading(false);
      }
    },
    [isBusy, marketplaceEnabled, onUpdated, setStatus, t, toast]
  );

  const actionItems = useMemo<
    Array<{
      key: string;
      icon: IconNameType;
      label: string;
      onClick: () => void;
    }>
  >(() => {
    const syncAction = {
      key: 'sync',
      icon: 'common/refresh' as const,
      label: isUnreachable
        ? t('config_model:model_preset_retry_sync')
        : t('config_model:model_preset_sync_from_marketplace'),
      onClick: () => {
        void handleSync();
      }
    };
    const uploadAction = {
      key: 'upload',
      icon: 'file/uploadFile' as const,
      label: t('config_model:model_preset_upload_package'),
      onClick: triggerFileSelect
    };

    return isUnreachable ? [uploadAction, syncAction] : [syncAction, uploadAction];
  }, [handleSync, isUnreachable, t, triggerFileSelect]);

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
          px={3}
          variant="whiteBase"
          borderColor="myGray.200"
          color="myGray.900"
          fontWeight="normal"
          isLoading={uploading}
          loadingText={t('config_model:model_preset_uploading')}
          leftIcon={<MyIcon name="file/uploadFile" w="14px" h="14px" color="myGray.500" />}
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
      <MyPopover
        trigger="click"
        placement="bottom-end"
        hasArrow={false}
        offset={[0, 6]}
        closeOnBlur
        onOpenFunc={loadStatus}
        w="max-content"
        minW="180px"
        zIndex={1500}
        bg="white"
        border="1px solid"
        borderColor="myGray.200"
        borderRadius="md"
        boxShadow="0 8px 24px rgba(15, 23, 42, 0.08)"
        Trigger={
          <Button
            size="sm"
            h="36px"
            px={3}
            variant="whiteBase"
            borderColor="myGray.200"
            color="myGray.900"
            fontWeight="normal"
            isLoading={isBusy}
            loadingText={
              syncing
                ? t('config_model:model_preset_syncing')
                : t('config_model:model_preset_uploading')
            }
            rightIcon={<MyIcon name="core/chat/chevronDown" w="15px" h="15px" color="myGray.500" />}
          >
            <Flex alignItems="center" gap={1.5}>
              {isUnreachable && (
                <Box w="6px" h="6px" borderRadius="full" bg="orange.400" flexShrink={0} />
              )}
              <Box>{t('config_model:model_preset_entry')}</Box>
            </Flex>
          </Button>
        }
      >
        {({ onClose }) => (
          <Box p="6px">
            {statusText && (
              <Flex
                alignItems="center"
                gap={1.5}
                px={2.5}
                pt={1}
                pb={2}
                mb={1}
                borderBottom="1px solid"
                borderColor="myGray.100"
                color="myGray.500"
                fontSize="12px"
                lineHeight="16px"
                whiteSpace="nowrap"
              >
                {isUnreachable && (
                  <Box w="6px" h="6px" borderRadius="full" bg="orange.400" flexShrink={0} />
                )}
                <Box>{statusText}</Box>
              </Flex>
            )}
            <Flex flexDirection="column" gap="2px">
              {actionItems.map((item) => (
                <Flex
                  key={item.key}
                  as="button"
                  type="button"
                  role="group"
                  w="100%"
                  alignItems="center"
                  gap={2}
                  px={2.5}
                  py="7px"
                  borderRadius="xs"
                  fontSize="sm"
                  lineHeight="20px"
                  color="myGray.800"
                  whiteSpace="nowrap"
                  cursor={isBusy ? 'not-allowed' : 'pointer'}
                  opacity={isBusy ? 0.5 : 1}
                  disabled={isBusy}
                  transition="background 0.12s ease, color 0.12s ease"
                  _hover={isBusy ? undefined : { bg: 'primary.50', color: 'primary.600' }}
                  onClick={() => {
                    if (isBusy) return;
                    onClose();
                    item.onClick();
                  }}
                >
                  <MyIcon
                    name={item.icon}
                    w="14px"
                    h="14px"
                    flexShrink={0}
                    color="myGray.500"
                    _groupHover={isBusy ? undefined : { color: 'primary.600' }}
                  />
                  <Box>{item.label}</Box>
                </Flex>
              ))}
            </Flex>
          </Box>
        )}
      </MyPopover>
    </>
  );
};

export default ModelPresetMenu;
