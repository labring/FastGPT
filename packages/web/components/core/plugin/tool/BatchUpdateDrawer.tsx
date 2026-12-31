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
  Text,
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
  isOperating?: boolean;
  refreshAlertText?: string;
  onRefresh?: () => void;
  isRefreshing?: boolean;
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
  isOperating = false,
  refreshAlertText,
  onRefresh,
  isRefreshing = false,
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
  const isSubmittingRef = useRef(false);
  const isDetailViewRef = useRef(false);
  const updatableToolIdSetRef = useRef<Set<string>>(new Set());
  const visibleSelectedIdsRef = useRef<string[]>([]);
  const failureReasonsRef = useRef<Record<string, string>>({});

  const isSubmitting =
    isBatchUpdating || isOperating || isUpdatingSingle || retryingToolIds.size > 0;

  // Use table multiple select hook
  const { selectedItems, isSelecteAll, isSelected, getRowSelectionProps, setSelectedItems } =
    useTableMultipleSelect<ToolCardItemType>({
      list: updatableTools,
      getItemId: (tool: ToolCardItemType) => tool.id
    });

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const updatableToolIdSet = useMemo(
    () => new Set(updatableTools.map((tool) => tool.id)),
    [updatableTools]
  );

  const visibleSelectedItems = useMemo(
    () => selectedItems.filter((tool) => updatableToolIdSet.has(tool.id)),
    [selectedItems, updatableToolIdSet]
  );

  const handleToggleSelect = useCallback(
    (tool: ToolCardItemType) => {
      if (isSubmitting) return;
      const exists = selectedItems.some((item) => item.id === tool.id);
      setSelectedItems(
        exists ? selectedItems.filter((item) => item.id !== tool.id) : [...selectedItems, tool]
      );
    },
    [isSubmitting, selectedItems, setSelectedItems]
  );

  const handleSelectAll = useCallback(() => {
    if (isSubmitting) return;
    setSelectedItems(isSelecteAll ? [] : [...updatableTools]);
  }, [isSelecteAll, isSubmitting, setSelectedItems, updatableTools]);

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
  const canDeleteSelectedTool = selectedToolForDetail
    ? (canDeleteTool?.(selectedToolForDetail) ?? true)
    : false;
  const isDetailView =
    viewMode === 'detail' &&
    Boolean(selectedToolForDetail && updatableToolIdSet.has(selectedToolForDetail.id));

  useEffect(() => {
    isDetailViewRef.current = isDetailView;
  }, [isDetailView]);
  useEffect(() => {
    updatableToolIdSetRef.current = updatableToolIdSet;
  }, [updatableToolIdSet]);
  useEffect(() => {
    visibleSelectedIdsRef.current = visibleSelectedItems.map((tool) => tool.id);
  }, [visibleSelectedItems]);
  useEffect(() => {
    failureReasonsRef.current = failureReasons;
  }, [failureReasons]);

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
    isSubmittingRef.current = false;
    failureReasonsRef.current = {};
    visibleSelectedIdsRef.current = [];
    setViewMode('list');
    setSelectedToolForDetail(null);
    setSelectedVersion(undefined);
    setSelectedItems([]);
    setFailureReasons({});
    setRetryingToolIds(new Set());
    onClose();
  }, [onClose, setSelectedItems]);

  const handleViewDetail = useCallback((tool: ToolCardItemType) => {
    setSelectedVersion(undefined);
    setSelectedToolForDetail(tool);
    setViewMode('detail');
  }, []);

  const handleBack = useCallback(() => {
    setViewMode('list');
    setSelectedToolForDetail(null);
    setSelectedVersion(undefined);
  }, []);

  /** 单通道执行选中或单行重试更新；关闭/重开后的过期响应直接忽略。 */
  const handleUpdateTools = useCallback(
    async (toolIds: string[]) => {
      if (isSubmitting || isSubmittingRef.current) return [];
      const targetToolIds = toolIds.filter((toolId) => updatableToolIdSet.has(toolId));
      if (targetToolIds.length === 0) return [];

      const submitSessionId = drawerSessionIdRef.current;
      const failedTargetIds = targetToolIds.filter((toolId) =>
        Boolean(failureReasonsRef.current[toolId])
      );
      isSubmittingRef.current = true;
      if (failedTargetIds.length > 0) {
        setRetryingToolIds(new Set(failedTargetIds));
      }

      const clearedReasons = { ...failureReasonsRef.current };
      targetToolIds.forEach((toolId) => delete clearedReasons[toolId]);
      failureReasonsRef.current = clearedReasons;
      setFailureReasons(clearedReasons);

      try {
        const rawResult = await onBatchUpdate(targetToolIds);
        const { failures, allSucceeded } = Array.isArray(rawResult)
          ? { failures: rawResult, allSucceeded: rawResult.length === 0 }
          : rawResult;

        if (!isMountedRef.current || submitSessionId !== drawerSessionIdRef.current) {
          return failures;
        }

        const failedToolIds = new Set(failures.map((failure) => failure.toolId));
        const nextFailureReasons = { ...failureReasonsRef.current };
        targetToolIds.forEach((toolId) => delete nextFailureReasons[toolId]);
        failures.forEach((failure) => {
          nextFailureReasons[failure.toolId] = failure.reason;
        });
        failureReasonsRef.current = nextFailureReasons;
        setFailureReasons(nextFailureReasons);
        setRetryingToolIds(new Set());

        const targetIdSet = new Set(targetToolIds);
        const liveUpdatableSet = updatableToolIdSetRef.current;
        const remainingVisibleSelectedIds = visibleSelectedIdsRef.current.filter(
          (id) => liveUpdatableSet.has(id) && (!targetIdSet.has(id) || failedToolIds.has(id))
        );
        setSelectedItems((prev) =>
          prev.filter(
            (tool) =>
              liveUpdatableSet.has(tool.id) &&
              (!targetIdSet.has(tool.id) || failedToolIds.has(tool.id))
          )
        );
        visibleSelectedIdsRef.current = remainingVisibleSelectedIds;

        const hasRemainingVisibleFailures = Object.keys(nextFailureReasons).some((id) =>
          liveUpdatableSet.has(id)
        );

        if (
          allSucceeded &&
          failures.length === 0 &&
          !hasRemainingVisibleFailures &&
          remainingVisibleSelectedIds.length === 0 &&
          !isDetailViewRef.current
        ) {
          handleClose();
        }
        return failures;
      } catch (error) {
        const reason = getErrText(error, t('app:toolkit_update_failed'));
        const failures = targetToolIds.map((toolId) => ({ toolId, reason }));

        if (!isMountedRef.current || submitSessionId !== drawerSessionIdRef.current) {
          return failures;
        }

        const nextFailureReasons = {
          ...failureReasonsRef.current,
          ...Object.fromEntries(failures.map((failure) => [failure.toolId, failure.reason]))
        };
        failureReasonsRef.current = nextFailureReasons;
        setFailureReasons(nextFailureReasons);
        setRetryingToolIds(new Set());
        return failures;
      } finally {
        if (submitSessionId === drawerSessionIdRef.current) {
          isSubmittingRef.current = false;
        }
      }
    },
    [handleClose, isSubmitting, onBatchUpdate, setSelectedItems, t, updatableToolIdSet]
  );

  const handleUpdateSingle = useCallback(async () => {
    if (!selectedToolForDetail || isSubmitting || isSubmittingRef.current) return;

    const targetId = selectedToolForDetail.id;
    const submitSessionId = drawerSessionIdRef.current;
    isSubmittingRef.current = true;
    setIsUpdatingSingle(true);
    try {
      await onUpdate(selectedToolForDetail, activeVersion);
      if (!isMountedRef.current || submitSessionId !== drawerSessionIdRef.current) return;
      const nextReasons = { ...failureReasonsRef.current };
      delete nextReasons[targetId];
      failureReasonsRef.current = nextReasons;
      setFailureReasons(nextReasons);
    } catch (error) {
      const reason = getErrText(error, t('app:toolkit_update_failed'));
      if (isMountedRef.current && submitSessionId === drawerSessionIdRef.current) {
        const nextReasons = {
          ...failureReasonsRef.current,
          [targetId]: reason
        };
        failureReasonsRef.current = nextReasons;
        setFailureReasons(nextReasons);
      }
      toast({
        title: reason,
        status: 'error'
      });
    } finally {
      if (submitSessionId === drawerSessionIdRef.current) {
        isSubmittingRef.current = false;
      }
      if (isMountedRef.current) {
        setIsUpdatingSingle(false);
      }
    }
  }, [activeVersion, isSubmitting, onUpdate, selectedToolForDetail, t, toast]);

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
              {loadingVersions && <Spinner size="xs" color="primary.500" alignSelf="center" />}
              <MyIconButton icon={'common/backFill'} onClick={handleBack} />
            </Flex>
          )}
        </DrawerHeader>

        <DrawerBody pt={3} pb={6} overflowY="auto" sx={drawerScrollbarStyles}>
          {!isDetailView ? (
            <VStack align="stretch" spacing={0} pb={20}>
              {refreshAlertText && (
                <Flex
                  mb={3}
                  px={3}
                  py={2}
                  borderRadius="md"
                  bg="orange.50"
                  border="1px solid"
                  borderColor="orange.200"
                  alignItems="center"
                  justifyContent="space-between"
                  gap={2}
                >
                  <Text fontSize="xs" color="orange.700">
                    {refreshAlertText}
                  </Text>
                  {onRefresh && (
                    <Button
                      size="xs"
                      variant="whiteBase"
                      flexShrink={0}
                      isLoading={isRefreshing}
                      onClick={onRefresh}
                    >
                      {t('common:refresh')}
                    </Button>
                  )}
                </Flex>
              )}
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
                const isRetryingFailed = retryingToolIds.has(tool.id);
                const showRetryButton = Boolean(failureReason) || isRetryingFailed;

                return (
                  <Grid
                    key={tool.id}
                    gridTemplateColumns="48px minmax(0, 1fr) 108px"
                    minH={12}
                    alignItems="center"
                    borderBottom="1px solid"
                    borderColor="myGray.200"
                    {...getRowSelectionProps(tool, { isDisabled: isSubmitting })}
                  >
                    <Flex px={3} align="center">
                      <Checkbox
                        size="sm"
                        isChecked={isSelected(tool)}
                        isDisabled={isSubmitting}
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
                      {!isRetryingFailed && failureReason && (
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
                      {!isRetryingFailed && failureReason && (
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
                            cursor={isSubmitting ? 'not-allowed' : 'pointer'}
                            aria-disabled={isSubmitting}
                            _hover={
                              isSubmitting ? undefined : { bg: 'myGray.05', color: 'primary.600' }
                            }
                            _focusVisible={{
                              outline: '2px solid',
                              outlineColor: 'primary.600',
                              outlineOffset: '2px'
                            }}
                            aria-label={t('app:toolkit_retry_update')}
                            onClick={(event) => {
                              event.stopPropagation();
                              if (isSubmitting) return;
                              void handleUpdateTools([tool.id]);
                            }}
                          >
                            {isRetryingFailed ? (
                              <Spinner size="xs" color="primary.500" />
                            ) : (
                              <MyIcon name="common/refreshLight" w="12px" h="12px" />
                            )}
                          </Button>
                        </MyTooltip>
                      )}
                      {isSubmitting && !showRetryButton && (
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
                      {!isSubmitting && !showRetryButton && (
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
                    isDisabled={isSubmitting || updatableTools.length === 0}
                    onChange={handleSelectAll}
                  />
                  <Box fontSize="sm" color="myGray.700">
                    {t('common:Select_all')}
                  </Box>
                </Flex>
                <Button
                  variant="primary"
                  isLoading={isBatchUpdating}
                  isDisabled={isSubmitting || visibleSelectedItems.length === 0}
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
                    isLoading={isSubmitting || loadingDetail}
                    isDisabled={isSubmitting}
                    onClick={handleUpdateSingle}
                  >
                    {t('app:custom_plugin_update')}
                  </Button>
                  {canDeleteSelectedTool && (
                    <Button
                      flex="0 0 62px"
                      minW={0}
                      variant="dangerOutline"
                      isDisabled={isSubmitting}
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
