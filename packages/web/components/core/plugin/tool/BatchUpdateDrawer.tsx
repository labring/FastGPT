import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Box,
  Button,
  Checkbox,
  Drawer,
  DrawerBody,
  DrawerContent,
  DrawerHeader,
  DrawerOverlay,
  Flex,
  Grid,
  Spinner,
  VStack
} from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import Avatar from '../../../common/Avatar';
import { selectPluginText } from '@fastgpt/global/common/i18n/utils';
import MyIconButton from '../../../common/Icon/button';
import { type ToolCardItemType } from './ToolCard';
import MyIcon from '../../../common/Icon';
import MyTooltip from '../../../common/MyTooltip';
import MyMenu from '../../../common/MyMenu';
import { useTableMultipleSelect } from '../../../../hooks/useTableMultipleSelect';
import { useRequest } from '../../../../hooks/useRequest';
import { useToast } from '../../../../hooks/useToast';
import { getErrText } from '@fastgpt/global/common/error/utils';
import {
  ToolDetailBody,
  useToolDetail,
  drawerScrollbarStyles,
  type ToolDetailFetchResponse,
  type ToolDetailVersionType
} from './ToolDetail';

type ViewMode = 'list' | 'detail';

export type BatchUpdateFailure = {
  toolId: string;
  reason: string;
};

export type BatchUpdateResult =
  | BatchUpdateFailure[]
  | {
      failures: BatchUpdateFailure[];
      allSucceeded: boolean;
    };

type BatchUpdateDrawerProps = {
  isOpen: boolean;
  onClose: () => void;
  updatableTools: ToolCardItemType[];
  onBatchUpdate: (toolIds: string[]) => Promise<BatchUpdateResult>;
  onUpdate: (tool: ToolCardItemType, version?: string) => Promise<void>;
  onDelete: (tool: ToolCardItemType) => void | Promise<void>;
  isBatchUpdating: boolean;
  singleUpdatingToolIds?: ReadonlySet<string>;
  deletingToolIds?: ReadonlySet<string>;
  canDeleteTool?: (tool: ToolCardItemType) => boolean;
  onFetchDetail?: (toolId: string, version?: string) => Promise<ToolDetailFetchResponse>;
  onFetchVersions?: (toolId: string) => Promise<ToolDetailVersionType[]>;
};

const BatchUpdateDrawer: React.FC<BatchUpdateDrawerProps> = ({
  isOpen,
  onClose,
  updatableTools,
  onBatchUpdate,
  onUpdate,
  onDelete,
  isBatchUpdating,
  singleUpdatingToolIds,
  deletingToolIds,
  canDeleteTool,
  onFetchDetail,
  onFetchVersions
}) => {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [selectedToolForDetail, setSelectedToolForDetail] = useState<ToolCardItemType | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<string>();
  const [isUpdatingSingle, setIsUpdatingSingle] = useState(false);
  const [failureReasons, setFailureReasons] = useState<Record<string, string>>({});
  const [retryingToolIds, setRetryingToolIds] = useState<ReadonlySet<string>>(() => new Set());
  const isMountedRef = useRef(true);
  const drawerSessionIdRef = useRef(0);
  const pendingBatchCountRef = useRef(0);
  const pendingAutoCloseRef = useRef(false);
  const failureReasonsRef = useRef<Record<string, string>>({});
  const selectedItemsRef = useRef<ToolCardItemType[]>([]);
  const busyToolIdsRef = useRef<Set<string>>(new Set());
  const updatableToolIdsRef = useRef<Set<string>>(new Set());
  const viewModeRef = useRef<ViewMode>(viewMode);
  const selectedToolForDetailRef = useRef<ToolCardItemType | null>(selectedToolForDetail);

  const isToolBusy = useCallback(
    (toolId: string) => Boolean(singleUpdatingToolIds?.has(toolId) || deletingToolIds?.has(toolId)),
    [deletingToolIds, singleUpdatingToolIds]
  );

  // 仅允许当前不在途的可更新项参与勾选与全选，同时在列表中保留在途项以便展示进度和查看详情。
  const selectableUpdatableTools = useMemo(
    () => updatableTools.filter((tool) => !isToolBusy(tool.id)),
    [isToolBusy, updatableTools]
  );
  const selectableToolIdSet = useMemo(
    () => new Set(selectableUpdatableTools.map((tool) => tool.id)),
    [selectableUpdatableTools]
  );

  // Use table multiple select hook
  const { selectedItems, isSelecteAll, isSelected, getRowSelectionProps, setSelectedItems } =
    useTableMultipleSelect<ToolCardItemType>({
      list: selectableUpdatableTools,
      getItemId: (tool: ToolCardItemType) => tool.id
    });

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    selectedItemsRef.current = selectedItems;
  }, [selectedItems]);

  useEffect(() => {
    const nextBusy = new Set<string>();
    singleUpdatingToolIds?.forEach((id) => nextBusy.add(id));
    deletingToolIds?.forEach((id) => nextBusy.add(id));
    busyToolIdsRef.current = nextBusy;
  }, [deletingToolIds, singleUpdatingToolIds]);

  useEffect(() => {
    updatableToolIdsRef.current = new Set(updatableTools.map((tool) => tool.id));
  }, [updatableTools]);

  useEffect(() => {
    viewModeRef.current = viewMode;
    selectedToolForDetailRef.current = selectedToolForDetail;
  }, [selectedToolForDetail, viewMode]);

  const visibleSelectedItems = useMemo(
    () => selectedItems.filter((tool) => selectableToolIdSet.has(tool.id)),
    [selectableToolIdSet, selectedItems]
  );

  const handleToggleSelect = useCallback(
    (tool: ToolCardItemType) => {
      if (isToolBusy(tool.id)) return;
      pendingAutoCloseRef.current = false;
      const exists = selectedItemsRef.current.some((item) => item.id === tool.id);
      const next = exists
        ? selectedItemsRef.current.filter((item) => item.id !== tool.id)
        : [...selectedItemsRef.current, tool];
      selectedItemsRef.current = next;
      setSelectedItems(next);
    },
    [isToolBusy, setSelectedItems]
  );

  const handleSelectAll = useCallback(() => {
    pendingAutoCloseRef.current = false;
    if (isSelecteAll) {
      const next = selectedItemsRef.current.filter((tool) => !selectableToolIdSet.has(tool.id));
      selectedItemsRef.current = next;
      setSelectedItems(next);
      return;
    }
    const existingIds = new Set(selectedItemsRef.current.map((tool) => tool.id));
    const next = [
      ...selectedItemsRef.current,
      ...selectableUpdatableTools.filter((tool) => !existingIds.has(tool.id))
    ];
    selectedItemsRef.current = next;
    setSelectedItems(next);
  }, [isSelecteAll, selectableToolIdSet, selectableUpdatableTools, setSelectedItems]);

  const {
    data: toolVersionsResult,
    loading: loadingVersions,
    run: fetchToolVersions
  } = useRequest(
    async (toolId: string) => {
      if (!onFetchVersions) return { toolId, versions: [] };
      return { toolId, versions: await onFetchVersions(toolId) };
    },
    {
      manual: true,
      errorToast: ''
    }
  );

  useEffect(() => {
    if (!selectedToolForDetail?.id || !onFetchVersions) return;

    fetchToolVersions(selectedToolForDetail.id);
  }, [fetchToolVersions, onFetchVersions, selectedToolForDetail?.id]);

  const toolVersions =
    toolVersionsResult?.toolId === selectedToolForDetail?.id
      ? (toolVersionsResult?.versions ?? [])
      : [];
  const activeVersion =
    selectedVersion ?? toolVersions[0]?.version ?? selectedToolForDetail?.version;
  const isSelectedToolUpdating = selectedToolForDetail
    ? (singleUpdatingToolIds?.has(selectedToolForDetail.id) ?? false)
    : false;
  const isSelectedToolDeleting = selectedToolForDetail
    ? (deletingToolIds?.has(selectedToolForDetail.id) ?? false)
    : false;
  const isSelectedToolBusy = isSelectedToolUpdating || isSelectedToolDeleting || isUpdatingSingle;
  const canDeleteSelectedTool = selectedToolForDetail
    ? (canDeleteTool?.(selectedToolForDetail) ?? true)
    : false;
  const isDetailView =
    viewMode === 'detail' &&
    Boolean(
      selectedToolForDetail && updatableTools.some((tool) => tool.id === selectedToolForDetail.id)
    );

  // Use tool detail hook
  const { parentTool, isToolSet, subTools, readmeContent, loadingDetail } = useToolDetail({
    toolId: selectedToolForDetail?.id,
    version: activeVersion,
    tags: selectedToolForDetail?.tags ?? undefined,
    onFetchDetail,
    autoFetch: isDetailView
  });

  const handleClose = useCallback(() => {
    drawerSessionIdRef.current += 1;
    pendingBatchCountRef.current = 0;
    pendingAutoCloseRef.current = false;
    failureReasonsRef.current = {};
    selectedItemsRef.current = [];
    setViewMode('list');
    setSelectedToolForDetail(null);
    setSelectedVersion(undefined);
    setSelectedItems([]);
    setFailureReasons({});
    setRetryingToolIds(new Set());
    onClose();
  }, [onClose, setSelectedItems]);

  const handleViewDetail = useCallback((tool: ToolCardItemType) => {
    pendingAutoCloseRef.current = false;
    setSelectedVersion(undefined);
    setSelectedToolForDetail(tool);
    setViewMode('detail');
  }, []);

  useEffect(() => {
    if (!isOpen || !pendingAutoCloseRef.current || pendingBatchCountRef.current > 0) return;

    if (Object.keys(failureReasons).length > 0 || visibleSelectedItems.length > 0) {
      pendingAutoCloseRef.current = false;
      return;
    }

    const hasBusyUpdatable = updatableTools.some(
      (tool) => singleUpdatingToolIds?.has(tool.id) || deletingToolIds?.has(tool.id)
    );
    if (hasBusyUpdatable) return;

    const isViewingDetail =
      viewMode === 'detail' &&
      Boolean(
        selectedToolForDetail && updatableTools.some((tool) => tool.id === selectedToolForDetail.id)
      );
    if (isViewingDetail) return;

    if (updatableTools.length === 0) {
      let cancelled = false;
      queueMicrotask(() => {
        if (
          cancelled ||
          !isMountedRef.current ||
          !pendingAutoCloseRef.current ||
          pendingBatchCountRef.current > 0
        ) {
          return;
        }
        pendingAutoCloseRef.current = false;
        handleClose();
      });
      return () => {
        cancelled = true;
      };
    }
  }, [
    deletingToolIds,
    failureReasons,
    handleClose,
    isOpen,
    selectedToolForDetail,
    singleUpdatingToolIds,
    updatableTools,
    viewMode,
    visibleSelectedItems.length
  ]);

  const handleBack = useCallback(() => {
    setViewMode('list');
    setSelectedToolForDetail(null);
    setSelectedVersion(undefined);
  }, []);

  /** 执行选中插件更新，按本批 ID 合并失败原因与勾选态，仅在当前抽屉会话全部清空时自动关闭。 */
  const handleUpdateTools = useCallback(
    async (toolIds: string[]) => {
      const targetToolIds = toolIds.filter((toolId) => selectableToolIdSet.has(toolId));
      if (targetToolIds.length === 0) return [];

      const targetIdSet = new Set(targetToolIds);
      const failedTargetIds = targetToolIds.filter((toolId) =>
        Boolean(failureReasonsRef.current[toolId])
      );
      const submitSessionId = drawerSessionIdRef.current;
      pendingBatchCountRef.current += 1;

      if (failedTargetIds.length > 0) {
        setRetryingToolIds((prev) => {
          const next = new Set(prev);
          failedTargetIds.forEach((toolId) => next.add(toolId));
          return next;
        });
      }

      const clearedReasons = { ...failureReasonsRef.current };
      targetToolIds.forEach((toolId) => delete clearedReasons[toolId]);
      failureReasonsRef.current = clearedReasons;
      setFailureReasons(clearedReasons);

      const clearRetryingTargetIds = () => {
        if (failedTargetIds.length === 0) return;
        setRetryingToolIds((prev) => {
          const next = new Set(prev);
          failedTargetIds.forEach((toolId) => next.delete(toolId));
          return next;
        });
      };

      try {
        const rawResult = await onBatchUpdate(targetToolIds);
        const { failures, allSucceeded } = Array.isArray(rawResult)
          ? { failures: rawResult, allSucceeded: rawResult.length === 0 }
          : rawResult;

        if (!isMountedRef.current || submitSessionId !== drawerSessionIdRef.current) {
          return failures;
        }

        pendingBatchCountRef.current = Math.max(0, pendingBatchCountRef.current - 1);
        const failedToolIds = new Set(failures.map((failure) => failure.toolId));

        const nextFailureReasons = { ...failureReasonsRef.current };
        targetToolIds.forEach((toolId) => delete nextFailureReasons[toolId]);
        failures.forEach((failure) => {
          nextFailureReasons[failure.toolId] = failure.reason;
        });
        failureReasonsRef.current = nextFailureReasons;
        setFailureReasons(nextFailureReasons);
        clearRetryingTargetIds();

        const nextSelectedItems = selectedItemsRef.current.filter(
          (tool) => !targetIdSet.has(tool.id) || failedToolIds.has(tool.id)
        );
        selectedItemsRef.current = nextSelectedItems;
        setSelectedItems(nextSelectedItems);

        const hasOtherPendingBatch = pendingBatchCountRef.current > 0;
        const hasOtherBusyTool = Array.from(busyToolIdsRef.current).some(
          (id) => !targetIdSet.has(id) && updatableToolIdsRef.current.has(id)
        );
        const hasRemainingFailures = Object.keys(nextFailureReasons).length > 0;
        const hasRemainingSelections = nextSelectedItems.some((tool) =>
          updatableToolIdsRef.current.has(tool.id)
        );
        const isViewingOtherDetail =
          viewModeRef.current === 'detail' &&
          Boolean(
            selectedToolForDetailRef.current &&
            !targetIdSet.has(selectedToolForDetailRef.current.id)
          );

        if (
          allSucceeded &&
          !hasOtherPendingBatch &&
          !hasRemainingFailures &&
          !hasRemainingSelections &&
          !isViewingOtherDetail
        ) {
          if (!hasOtherBusyTool) {
            pendingAutoCloseRef.current = false;
            handleClose();
          } else {
            pendingAutoCloseRef.current = true;
          }
        } else {
          pendingAutoCloseRef.current = false;
        }

        return failures;
      } catch (error) {
        const reason = getErrText(error, t('app:toolkit_update_failed'));
        const failures = targetToolIds.map((toolId) => ({ toolId, reason }));

        if (!isMountedRef.current || submitSessionId !== drawerSessionIdRef.current) {
          return failures;
        }

        pendingAutoCloseRef.current = false;
        pendingBatchCountRef.current = Math.max(0, pendingBatchCountRef.current - 1);
        const nextFailureReasons = {
          ...failureReasonsRef.current,
          ...Object.fromEntries(failures.map((failure) => [failure.toolId, failure.reason]))
        };
        failureReasonsRef.current = nextFailureReasons;
        setFailureReasons(nextFailureReasons);
        clearRetryingTargetIds();
        return failures;
      }
    },
    [handleClose, onBatchUpdate, selectableToolIdSet, setSelectedItems, t]
  );

  const handleUpdateSingle = useCallback(async () => {
    if (!selectedToolForDetail || isSelectedToolBusy) return;

    const targetId = selectedToolForDetail.id;
    const submitSessionId = drawerSessionIdRef.current;
    setIsUpdatingSingle(true);
    try {
      await onUpdate(selectedToolForDetail, activeVersion);
      if (!isMountedRef.current || submitSessionId !== drawerSessionIdRef.current) return;
      const nextFailureReasons = { ...failureReasonsRef.current };
      delete nextFailureReasons[targetId];
      failureReasonsRef.current = nextFailureReasons;
      setFailureReasons(nextFailureReasons);
    } catch (error) {
      const reason = getErrText(error, t('app:toolkit_update_failed'));
      if (isMountedRef.current && submitSessionId === drawerSessionIdRef.current) {
        const nextFailureReasons = {
          ...failureReasonsRef.current,
          [targetId]: reason
        };
        failureReasonsRef.current = nextFailureReasons;
        setFailureReasons(nextFailureReasons);
      }
      toast({
        title: reason,
        status: 'error'
      });
    } finally {
      if (isMountedRef.current) {
        setIsUpdatingSingle(false);
      }
    }
  }, [activeVersion, isSelectedToolBusy, onUpdate, selectedToolForDetail, t, toast]);

  return (
    <Drawer isOpen={isOpen} onClose={handleClose} placement="right">
      <DrawerOverlay />
      <DrawerContent maxW="480px" borderLeftRadius="md">
        <DrawerHeader pt={6} pb={1}>
          {!isDetailView ? (
            <Flex gap={1.5} alignItems="center">
              <Box fontSize={'16px'} fontWeight={500} color={'myGray.900'}>
                {t('app:toolkit_plugin_update')}
              </Box>
              <Box flex={1} />
              <MyIconButton icon={'common/closeLight'} onClick={handleClose} />
            </Flex>
          ) : (
            <Flex gap={1.5}>
              <Avatar src={parentTool?.icon ?? ''} borderRadius={'md'} w={6} />
              <Box fontSize={'16px'} fontWeight={500} color={'myGray.900'}>
                {selectPluginText(parentTool?.name, i18n.language)}
              </Box>
              <Box flex={1} />
              {toolVersions.length > 0 && (
                <MyMenu
                  trigger="hover"
                  placement="bottom-end"
                  Button={
                    <Flex
                      alignItems="center"
                      gap={1}
                      px={2}
                      h={7}
                      border="1px solid"
                      borderColor="myGray.200"
                      borderRadius="md"
                      cursor="pointer"
                      color="myGray.700"
                    >
                      <Box fontSize="12px">{activeVersion ?? t('common:Version')}</Box>
                      <MyIcon name="core/chat/chevronDown" w={4} />
                    </Flex>
                  }
                  menuList={[
                    {
                      children: toolVersions.map((item) => ({
                        label: item.version,
                        isActive: item.version === activeVersion,
                        onClick: () => setSelectedVersion(item.version)
                      }))
                    }
                  ]}
                />
              )}
              {loadingVersions && activeVersion && (
                <Box fontSize="12px" color="myGray.500">
                  {activeVersion}
                </Box>
              )}
              <MyIconButton icon={'common/backFill'} onClick={handleBack} />
            </Flex>
          )}
        </DrawerHeader>

        <DrawerBody position="relative" sx={drawerScrollbarStyles}>
          {!isDetailView ? (
            <VStack align="stretch" spacing={0} pb={20}>
              <Grid
                gridTemplateColumns="48px minmax(0, 1fr) 108px"
                h={10}
                alignItems="center"
                bg="myGray.100"
                borderRadius="md"
                color="myGray.600"
                fontSize="12px"
              >
                <Box px={3}>{t('app:toolkit_select')}</Box>
                <Box px={3}>{t('common:Name')}</Box>
                <Box px={3}>{t('common:Status')}</Box>
              </Grid>

              {updatableTools.map((tool) => {
                const failureReason = failureReasons[tool.id];
                const isBusy = isToolBusy(tool.id);
                const isRetryingFailed = retryingToolIds.has(tool.id);
                const isRetryButtonBusy = isBusy || isRetryingFailed;
                const showRetryButton = Boolean(failureReason) || isRetryingFailed;

                return (
                  <Grid
                    key={tool.id}
                    gridTemplateColumns="48px minmax(0, 1fr) 108px"
                    minH={12}
                    alignItems="center"
                    borderBottom="1px solid"
                    borderColor="myGray.200"
                    {...getRowSelectionProps(tool, { isDisabled: isBusy })}
                  >
                    <Flex px={3} align="center">
                      <Checkbox
                        size="sm"
                        isChecked={!isBusy && isSelected(tool)}
                        isDisabled={isBusy}
                        onChange={() => handleToggleSelect(tool)}
                      />
                    </Flex>
                    <Flex
                      as="button"
                      role="group"
                      minW={0}
                      px={3}
                      align="center"
                      gap={2}
                      textAlign="left"
                      cursor="pointer"
                      onClick={() => handleViewDetail(tool)}
                    >
                      <Avatar src={tool.icon} w={5} h={5} borderRadius="md" flexShrink={0} />
                      <Box
                        minW={0}
                        overflow="hidden"
                        textOverflow="ellipsis"
                        whiteSpace="nowrap"
                        fontSize="sm"
                        fontWeight="medium"
                        color="myGray.900"
                        _groupHover={{
                          color: 'primary.600',
                          textDecoration: 'underline'
                        }}
                      >
                        {selectPluginText(tool.name, i18n.language)}
                      </Box>
                    </Flex>
                    <Flex px={3} align="center" gap={1} minW={0}>
                      {!isRetryButtonBusy && failureReason && (
                        <Box
                          key="failed-label"
                          color="red.600"
                          fontSize="xs"
                          lineHeight="16px"
                          whiteSpace="nowrap"
                        >
                          {t('app:toolkit_update_failed')}
                        </Box>
                      )}
                      {!isRetryButtonBusy && failureReason && (
                        <MyTooltip
                          key="failed-info"
                          label={failureReason}
                          maxW="240px"
                          shouldWrapChildren={false}
                        >
                          <Box w={3} h={3} display="flex" alignItems="center">
                            <MyIcon name="infoRounded" w={3} h={3} color="red.600" />
                          </Box>
                        </MyTooltip>
                      )}
                      {showRetryButton && (
                        <MyTooltip
                          key="retry-button"
                          label={t('app:toolkit_retry_update')}
                          shouldWrapChildren={false}
                        >
                          <Button
                            type="button"
                            variant="unstyled"
                            display="inline-flex"
                            alignItems="center"
                            justifyContent="center"
                            w="16px"
                            h="16px"
                            minW="16px"
                            p={0}
                            borderRadius="sm"
                            color="myGray.500"
                            cursor={isRetryButtonBusy ? 'not-allowed' : 'pointer'}
                            aria-disabled={isRetryButtonBusy}
                            _hover={
                              isRetryButtonBusy
                                ? undefined
                                : { bg: 'myGray.05', color: 'primary.600' }
                            }
                            _focusVisible={{
                              outline: '2px solid',
                              outlineColor: 'primary.600',
                              outlineOffset: '2px'
                            }}
                            aria-label={t('app:toolkit_retry_update')}
                            onClick={(event) => {
                              event.stopPropagation();
                              if (isRetryButtonBusy) return;
                              void handleUpdateTools([tool.id]);
                            }}
                          >
                            {isRetryButtonBusy ? (
                              <Spinner size="xs" color="primary.500" />
                            ) : (
                              <MyIcon name="common/refreshLight" w="12px" h="12px" />
                            )}
                          </Button>
                        </MyTooltip>
                      )}
                      {isBusy && !showRetryButton && (
                        <Flex
                          key="busy-spinner"
                          align="center"
                          gap={1}
                          color="myGray.600"
                          fontSize="xs"
                        >
                          <Spinner size="xs" color="primary.500" />
                        </Flex>
                      )}
                      {!isBusy && !showRetryButton && (
                        <Flex
                          key="pending-label"
                          align="center"
                          gap={1}
                          color="myGray.600"
                          fontSize="xs"
                        >
                          <Box whiteSpace="nowrap">{t('app:toolkit_update_pending')}</Box>
                        </Flex>
                      )}
                    </Flex>
                  </Grid>
                );
              })}

              <Flex
                position="fixed"
                bottom={0}
                right={0}
                w="min(480px, 100vw)"
                px={6}
                py={3}
                alignItems="center"
                justifyContent="space-between"
                borderLeftRadius="md"
                backgroundColor="white"
                borderTop="1px solid"
                borderColor="myGray.100"
              >
                <Flex alignItems="center" gap={2}>
                  <Checkbox
                    size="sm"
                    isChecked={isSelecteAll}
                    isDisabled={selectableUpdatableTools.length === 0}
                    onChange={handleSelectAll}
                  />
                  <Box fontSize="sm" color="myGray.700">
                    {t('common:Select_all')}
                  </Box>
                </Flex>
                <Button
                  variant="primary"
                  isLoading={isBatchUpdating && selectableUpdatableTools.length === 0}
                  isDisabled={visibleSelectedItems.length === 0}
                  onClick={() =>
                    handleUpdateTools(visibleSelectedItems.map((tool: ToolCardItemType) => tool.id))
                  }
                >
                  {t('app:toolkit_update_selected', { count: visibleSelectedItems.length })}
                </Button>
              </Flex>
            </VStack>
          ) : (
            <ToolDetailBody
              parentTool={parentTool}
              isToolSet={isToolSet}
              subTools={subTools}
              readmeContent={readmeContent}
              actions={
                <Flex gap={2}>
                  <Button
                    flex="1 1 0"
                    minW={0}
                    variant="primary"
                    isLoading={isUpdatingSingle || isSelectedToolUpdating || loadingDetail}
                    isDisabled={isSelectedToolBusy}
                    onClick={handleUpdateSingle}
                  >
                    {t('app:custom_plugin_update')}
                  </Button>
                  {canDeleteSelectedTool && (
                    <Button
                      flex="0 0 62px"
                      minW={0}
                      variant="dangerOutline"
                      isLoading={isSelectedToolDeleting}
                      isDisabled={isUpdatingSingle || isSelectedToolUpdating}
                      onClick={() => selectedToolForDetail && onDelete(selectedToolForDetail)}
                    >
                      {t('app:toolkit_uninstall')}
                    </Button>
                  )}
                </Flex>
              }
            />
          )}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
};

export default React.memo(BatchUpdateDrawer);
