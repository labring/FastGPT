import {
  channelListItemToChannelInfo,
  deleteChannel,
  getAffectedModels,
  getChannelPageList,
  getChannelProviders,
  postBatchDeleteChannels,
  postBatchUpdateChannelStatus,
  putChannel,
  putChannelStatus
} from '@/web/core/ai/model/channel';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import React, { useCallback, useState } from 'react';
import {
  Table,
  Thead,
  Tbody,
  Tr,
  Th,
  Td,
  Box,
  Button,
  HStack,
  Flex,
  Spinner,
  Switch,
  Checkbox
} from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyBox from '@fastgpt/web/components/common/MyBox';
import MyIconButton from '@fastgpt/web/components/common/Icon/button';
import { useUserStore } from '@/web/support/user/useUserStore';
import {
  type ChannelInfoType,
  ChannelStatusEnum,
  defaultChannel
} from '@fastgpt/global/core/ai/model/channel';
import dynamic from 'next/dynamic';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import MyNumberInput from '@fastgpt/web/components/common/Input/NumberInput';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { parseI18nString } from '@fastgpt/global/common/i18n/utils';
import { getErrText } from '@fastgpt/global/common/error/utils';
import Avatar from '@fastgpt/web/components/common/Avatar';
import ModelTabHeader from '@/components/core/ai/ModelTabHeader';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import { FixedTableLayout } from '@fastgpt/web/components/common/FixedTable';
import { useLockFn, useSet } from 'ahooks';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { usePagination } from '@fastgpt/web/hooks/usePagination';
import { toOffsetParams } from '@/web/common/api/pagination';
import { useTableMultipleSelect } from '@fastgpt/web/hooks/useTableMultipleSelect';
import SearchInput from '@fastgpt/web/components/common/Input/SearchInput';
import type { ChannelListItem } from '@fastgpt/global/openapi/core/ai/model/channel/api';
import type { ChannelType } from '@fastgpt/global/core/ai/model/scope';
import ChannelStatusTag from '../ChannelStatusTag';

const EditChannelModal = dynamic(() => import('./EditChannelModal'), { ssr: false });
const ModelTest = dynamic(() => import('./ModelTest'), { ssr: false });

const isActionableChannelStatus = (item: ChannelListItem) =>
  item.status !== ChannelStatusEnum.ChannelStatusUnknown;

/** 单趟按最新列表行同步已选渠道状态，保留当前搜索或分页外已选项的最新观测状态。 */
const syncSelectedChannels = (selectedItems: ChannelListItem[], channelList: ChannelListItem[]) => {
  const latestById = new Map(channelList.map((item) => [item.id, item]));
  let hasChanged = false;
  const syncedItems = selectedItems.map((item) => {
    const latest = latestById.get(item.id);
    if (latest && latest.status !== item.status) {
      hasChanged = true;
      return latest;
    }
    return item;
  });
  return { syncedItems, hasChanged };
};

const ChannelTable = ({ Tab, channelType }: { Tab: React.ReactNode; channelType: ChannelType }) => {
  const { t, i18n } = useSafeTranslation();
  const { toast } = useToast();
  const { userInfo } = useUserStore();

  const isRoot = userInfo?.username === 'root';
  const [search, setSearch] = useState('');

  const {
    data: channelList = [],
    isLoading: loadingChannelList,
    total,
    pageSize,
    Pagination,
    refresh
  } = usePagination((params) => getChannelPageList(toOffsetParams(params)), {
    defaultPageSize: 20,
    params: {
      channelType,
      search: search.trim() || undefined
    },
    refreshDeps: [channelType, search]
  });

  const refreshChannelList = useCallback(() => {
    refresh();
  }, [refresh]);

  const { data: channelProviders = {}, loading: loadingChannelProviders } = useRequest(
    getChannelProviders,
    {
      manual: false
    }
  );

  const [editChannel, setEditChannel] = useState<ChannelInfoType>();
  const [channelMutationLoading, setChannelMutationLoading] = useState(false);
  const runChannelMutation = useLockFn(async (operation: () => Promise<unknown>) => {
    setChannelMutationLoading(true);
    try {
      return await operation();
    } finally {
      setChannelMutationLoading(false);
    }
  });

  // Table row multi-selection
  const getChannelId = useCallback((item: ChannelListItem) => item.id, []);
  const {
    selectedItems,
    setSelectedItems,
    toggleSelect,
    isSelected,
    FloatingActionBar,
    isSelecteAll,
    selectAllTrigger
  } = useTableMultipleSelect({
    list: channelList,
    getItemId: getChannelId
  });

  const { runAsync: updateChannelRequest, loading: loadingUpdateChannel } = useRequest(
    (data: Parameters<typeof putChannel>[0]) => putChannel({ ...data, channelType }),
    {
      manual: true,
      onSuccess: () => {
        refreshChannelList();
      }
    }
  );
  const updateChannel = (data: Parameters<typeof putChannel>[0]) =>
    runChannelMutation(() => updateChannelRequest(data));

  const [updatingChannelIds, updatingChannelIdsDispatch] = useSet<number>();
  const { runAsync: updateChannelStatusRequest } = useRequest(
    async ({
      channelId,
      channelName,
      status
    }: {
      channelId: number;
      channelName: string;
      status: 1 | 2;
    }) => {
      updatingChannelIdsDispatch.add(channelId);
      try {
        await putChannelStatus({ id: channelId, status, channelType });
        toast({
          status: 'success',
          title:
            status === ChannelStatusEnum.ChannelStatusEnabled
              ? t('config_model:status_enabled', { name: channelName })
              : t('config_model:status_disabled', { name: channelName })
        });
        refreshChannelList();
      } finally {
        updatingChannelIdsDispatch.remove(channelId);
      }
    }
  );
  const updateChannelStatus = (data: Parameters<typeof updateChannelStatusRequest>[0]) =>
    runChannelMutation(() => updateChannelStatusRequest(data));

  const { openConfirm, ConfirmModal } = useConfirm({
    type: 'delete'
  });

  const { runAsync: deleteChannelRequest } = useRequest(
    (channelId: number) => deleteChannel(channelId, channelType),
    {
      manual: true,
      onSuccess: (_res, [channelId]) => {
        setSelectedItems((prev) => prev.filter((item) => item.id !== channelId));
        refreshChannelList();
      }
    }
  );

  /** 删除前预检独占受影响模型，预检失败不阻断确认弹窗。 */
  const getDeleteAffectedWarning = async (ids: number[]) => {
    try {
      const res = await getAffectedModels({ ids, channelType });
      if (res?.affectedModels && res.affectedModels.length > 0) {
        const names = res.affectedModels.map((m) => m.name || m.model).join(', ');
        return t('config_model:channel.delete_affected_models_warning', {
          models: names
        });
      }
    } catch (_error) {
      // 预检失败不阻断删除弹窗
    }
    return '';
  };

  // Delete preflight checking for affected models
  const handleDeleteChannel = async (item: ChannelListItem) => {
    const affectedWarning = await getDeleteAffectedWarning([item.id]);

    openConfirm({
      onConfirm: () => deleteChannelRequest(item.id),
      customContent:
        affectedWarning ||
        t('config_model:confirm_delete_channel', {
          name: item.name
        })
    })();
  };

  // Batch operations
  const [batchOperating, setBatchOperating] = useState(false);
  const { syncedItems: syncedSelectedItems, hasChanged: hasStaleSelectedStatus } =
    syncSelectedChannels(selectedItems, channelList);
  if (hasStaleSelectedStatus) {
    setSelectedItems(syncedSelectedItems);
  }
  const actionableSelectedItems = syncedSelectedItems.filter(isActionableChannelStatus);
  const handleBatchStatus = async (status: 1 | 2) => {
    // 批量启停与单行开关共用同一状态门槛，跳过未知跨版本渠道防止覆盖原状态。
    const targetIds = actionableSelectedItems.map((c) => c.id);
    if (targetIds.length === 0) return;
    setBatchOperating(true);
    try {
      await postBatchUpdateChannelStatus({
        ids: targetIds,
        status,
        channelType
      });
      toast({
        status: 'success',
        title:
          status === 1
            ? t('config_model:channel.batch_status_enabled', { count: targetIds.length })
            : t('config_model:channel.batch_status_disabled', { count: targetIds.length })
      });
      setSelectedItems([]);
      refreshChannelList();
    } catch (err: unknown) {
      toast({
        status: 'error',
        title: getErrText(err, 'Batch update status failed')
      });
    } finally {
      setBatchOperating(false);
    }
  };

  const handleBatchDelete = async () => {
    if (selectedItems.length === 0) return;
    const selectedIds = selectedItems.map((c) => c.id);
    const affectedWarning = await getDeleteAffectedWarning(selectedIds);

    openConfirm({
      onConfirm: async () => {
        try {
          await postBatchDeleteChannels({
            ids: selectedIds,
            channelType
          });
          toast({
            status: 'success',
            title: t('common:delete_success')
          });
          setSelectedItems([]);
          refreshChannelList();
        } catch (err: unknown) {
          toast({
            status: 'error',
            title: getErrText(err, 'Batch delete failed')
          });
        }
      },
      customContent:
        affectedWarning ||
        t('config_model:channel.batch_delete_confirm', {
          count: selectedItems.length
        })
    })();
  };

  const [modelTestData, setTestModelData] = useState<{
    channelId: number;
    models: string[];
    modelMapping?: Record<string, string>;
  }>();

  // 删除操作由 ConfirmModal 确认按钮单独承载 loading，避免外层列表同步遮罩。
  const isLoading =
    loadingChannelList ||
    loadingChannelProviders ||
    loadingUpdateChannel ||
    channelMutationLoading ||
    batchOperating;

  const canCreateChannel = isRoot || Boolean(userInfo?.team?.permission?.hasModelCreatePer);

  return (
    <>
      <ModelTabHeader Tab={Tab}>
        <HStack spacing={2} w={['100%', 'auto']}>
          <SearchInput
            w={['100%', '240px']}
            placeholder={t('config_model:channel.search_placeholder')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {canCreateChannel && (
            <Button
              variant={'primary'}
              flexShrink={0}
              isDisabled={channelMutationLoading}
              onClick={() => setEditChannel(defaultChannel)}
            >
              {t('config_model:create_channel')}
            </Button>
          )}
        </HStack>
      </ModelTabHeader>
      <MyBox
        flex={'1 0 0'}
        h={0}
        minH={0}
        display="flex"
        flexDirection="column"
        bg={'white'}
        borderRadius={'md'}
        isLoading={isLoading}
      >
        <FixedTableLayout
          scrollMode="normal"
          rootProps={{ flex: '1 0 0', h: 0 }}
          headerProps={{ px: 6 }}
          bodyProps={{
            h: 0,
            flex: '1 1 0',
            overflowY: 'auto',
            px: 6,
            fontSize: 'sm'
          }}
          renderHeader={({ headerTableWidth }) => (
            <Table
              sx={{
                tableLayout: 'fixed',
                width: `${headerTableWidth} !important`
              }}
            >
              <colgroup>
                <col style={{ width: '48px' }} />
                <col />
                <col />
                <col style={{ width: '120px' }} />
                <col style={{ width: '120px' }} />
                <col style={{ width: '140px' }} />
                <col style={{ width: '120px' }} />
              </colgroup>
              <Thead>
                <Tr>
                  <Th px={3}>
                    <Checkbox
                      isChecked={isSelecteAll}
                      isIndeterminate={selectedItems.length > 0 && !isSelecteAll}
                      onChange={selectAllTrigger}
                    />
                  </Th>
                  <Th>{t('common:Name')}</Th>
                  <Th>{t('config_model:channel_type')}</Th>
                  <Th>{t('config_model:model_count')}</Th>
                  <Th>{t('config_model:model.active')}</Th>
                  <Th>
                    <HStack spacing={1} alignItems="center">
                      <Box>{t('config_model:channel_priority')}</Box>
                      <QuestionTip label={t('config_model:channel_priority_tip')} />
                    </HStack>
                  </Th>
                  <Th>{t('common:Operation')}</Th>
                </Tr>
              </Thead>
            </Table>
          )}
          renderBody={() => (
            <Table sx={{ tableLayout: 'fixed' }}>
              <colgroup>
                <col style={{ width: '48px' }} />
                <col />
                <col />
                <col style={{ width: '120px' }} />
                <col style={{ width: '120px' }} />
                <col style={{ width: '140px' }} />
                <col style={{ width: '120px' }} />
              </colgroup>
              <Tbody>
                {!loadingChannelList && channelList.length === 0 && (
                  <Tr>
                    <Td colSpan={7} borderBottom={0}>
                      <EmptyTip text={t('config_model:channel_list_empty')} />
                    </Td>
                  </Tr>
                )}
                {channelList.map((item) => {
                  const providerData = channelProviders[item.type];
                  return (
                    <Tr key={item.id} _hover={{ bg: 'myGray.100' }}>
                      <Td px={3}>
                        <Checkbox
                          isChecked={isSelected(item)}
                          onChange={() => toggleSelect(item)}
                        />
                      </Td>
                      <Td>{item.name}</Td>
                      <Td>
                        <HStack>
                          <Avatar src={providerData?.avatar ?? 'model/huggingface'} w={'1rem'} />
                          <Box>
                            {parseI18nString(
                              providerData?.displayName ?? providerData?.name ?? 'Invalid provider',
                              i18n.language
                            )}
                          </Box>
                        </HStack>
                      </Td>
                      <Td>{item.models.length}</Td>
                      <Td>
                        {!isActionableChannelStatus(item) ? (
                          <ChannelStatusTag status={item.status} />
                        ) : (
                          <Flex w={'32px'} justifyContent={'center'}>
                            {updatingChannelIds.has(item.id) ? (
                              <Spinner size={'sm'} color={'primary.600'} />
                            ) : (
                              <Switch
                                size={'sm'}
                                cursor={'pointer'}
                                isDisabled={channelMutationLoading}
                                isChecked={item.status === ChannelStatusEnum.ChannelStatusEnabled}
                                onChange={(e) =>
                                  updateChannelStatus({
                                    channelId: item.id,
                                    channelName: item.name,
                                    status: e.target.checked
                                      ? ChannelStatusEnum.ChannelStatusEnabled
                                      : ChannelStatusEnum.ChannelStatusDisabled
                                  })
                                }
                                colorScheme={'myBlue'}
                              />
                            )}
                          </Flex>
                        )}
                      </Td>
                      <Td>
                        <MyNumberInput
                          defaultValue={item.priority || 1}
                          min={1}
                          max={100}
                          h={'32px'}
                          w={'80px'}
                          isDisabled={channelMutationLoading}
                          onBlur={(e) => {
                            const val = (() => {
                              if (!e) return 1;
                              return e;
                            })();
                            updateChannel({
                              id: item.id,
                              channelType,
                              priority: val
                            });
                          }}
                        />
                      </Td>
                      <Td>
                        <HStack spacing={2} justifyContent={'flex-end'}>
                          <MyIconButton
                            icon={'core/chat/sendLight'}
                            tip={t('config_model:model_test')}
                            onClick={() =>
                              setTestModelData({
                                channelId: item.id,
                                models: item.models,
                                modelMapping: item.model_mapping
                              })
                            }
                          />
                          <MyIconButton
                            icon={'common/settingLight'}
                            tip={t('config_model:edit')}
                            pointerEvents={channelMutationLoading ? 'none' : undefined}
                            opacity={channelMutationLoading ? 0.5 : 1}
                            onClick={() => setEditChannel(channelListItemToChannelInfo(item))}
                          />
                          <MyIconButton
                            icon={'delete'}
                            tip={t('common:Delete')}
                            hoverColor={'red.500'}
                            hoverBg={'red.50'}
                            pointerEvents={channelMutationLoading ? 'none' : undefined}
                            opacity={channelMutationLoading ? 0.5 : 1}
                            onClick={() => handleDeleteChannel(item)}
                          />
                        </HStack>
                      </Td>
                    </Tr>
                  );
                })}
              </Tbody>
            </Table>
          )}
          footer={
            selectedItems.length > 0 ? (
              <FloatingActionBar
                borderTopWidth="1px"
                borderColor="myGray.100"
                px={3}
                Controler={
                  <HStack spacing={2}>
                    <Button
                      size="sm"
                      variant="whiteBase"
                      isDisabled={actionableSelectedItems.length === 0}
                      isLoading={batchOperating}
                      onClick={() => handleBatchStatus(1)}
                    >
                      {t('config_model:channel.batch_enable')}
                    </Button>
                    <Button
                      size="sm"
                      variant="whiteBase"
                      isDisabled={actionableSelectedItems.length === 0}
                      isLoading={batchOperating}
                      onClick={() => handleBatchStatus(2)}
                    >
                      {t('config_model:channel.batch_disable')}
                    </Button>
                    <Button
                      size="sm"
                      variant="whiteBase"
                      color="red.600"
                      isLoading={batchOperating || channelMutationLoading}
                      onClick={handleBatchDelete}
                    >
                      {t('config_model:channel.batch_delete')}
                    </Button>
                  </HStack>
                }
              />
            ) : total > pageSize ? (
              <Flex flexShrink={0} mt={3} px={6} justifyContent={'center'}>
                <Pagination />
              </Flex>
            ) : undefined
          }
        />
      </MyBox>
      <ConfirmModal />
      {editChannel && (
        <EditChannelModal
          defaultConfig={editChannel}
          channelType={channelType}
          onClose={() => setEditChannel(undefined)}
          onSuccess={refreshChannelList}
        />
      )}
      {modelTestData && (
        <ModelTest
          channelId={modelTestData.channelId}
          models={modelTestData.models}
          modelMapping={modelTestData.modelMapping}
          channelType={channelType}
          onClose={() => setTestModelData(undefined)}
        />
      )}
    </>
  );
};

export default ChannelTable;
