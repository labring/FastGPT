'use client';

import { useMemo, useState } from 'react';
import {
  Box,
  Button,
  Center,
  Flex,
  Switch,
  Table,
  Tbody,
  Td,
  Tr,
  useDisclosure
} from '@chakra-ui/react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/router';
import { useDebounce } from 'ahooks';
import MyBox from '@fastgpt/web/components/common/MyBox';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyMenu from '@fastgpt/web/components/common/MyMenu';
import SearchInput from '@fastgpt/web/components/common/Input/SearchInput';
import Avatar from '@fastgpt/web/components/common/Avatar';
import MyTag from '@fastgpt/web/components/common/Tag';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import DndDrag, { Draggable, getDraggableItemProps } from '@fastgpt/web/components/common/DndDrag';
import { FixedTableLayout } from '@fastgpt/web/components/common/FixedTable';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { selectPluginText } from '@fastgpt/global/common/i18n/utils';
import type { AdminExternalDatasetPluginItemType } from '@fastgpt/global/openapi/core/plugin/admin/externalDataset/api';
import AdminContainer from '@/pageComponents/admin/AdminContainer';
import BoxPageRoot from '@/components/admin/BoxContainer/PageRoot';
import { accountTitleTextStyles } from '@/pageComponents/account/styles';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import {
  getAdminExternalDatasetPluginList,
  postAdminDisableExternalDatasetPlugin,
  postAdminRestoreExternalDatasetPlugin,
  putAdminUpdateExternalDatasetPluginOrder
} from '@/web/core/plugin/admin/externalDataset/api';

const ImportPluginModal = dynamic(() => import('@/pageComponents/admin/config/ImportPluginModal'));

/** 按名称、简介或插件 ID 对已安装外部知识库插件执行本地过滤。 */
export const filterExternalDatasetPlugins = ({
  plugins,
  searchKey,
  language
}: {
  plugins: AdminExternalDatasetPluginItemType[];
  searchKey: string;
  language: string;
}): AdminExternalDatasetPluginItemType[] => {
  const keyword = searchKey.trim().toLowerCase();
  if (!keyword) return plugins;

  return plugins.filter((item) => {
    const name = selectPluginText(item.name, language).toLowerCase();
    const description = selectPluginText(item.description, language).toLowerCase();
    return (
      item.pluginId.toLowerCase().includes(keyword) ||
      name.includes(keyword) ||
      description.includes(keyword)
    );
  });
};

const ExternalDatasetProvider = () => {
  const { feConfigs } = useSystemStore();
  const { t, i18n } = useSafeTranslation();
  const router = useRouter();

  const [plugins, setPlugins] = useState<AdminExternalDatasetPluginItemType[]>([]);
  const [searchKey, setSearchKey] = useState('');
  const [operatingPluginId, setOperatingPluginId] = useState<string>();
  const debouncedSearchKey = useDebounce(searchKey, { wait: 200 });

  const {
    isOpen: isOpenImportModal,
    onOpen: onOpenImportModal,
    onClose: onCloseImportModal
  } = useDisclosure();

  const { ConfirmModal, openConfirm } = useConfirm({
    type: 'delete'
  });

  const { runAsync: refreshPlugins, loading: loadingPlugins } = useRequest(
    () => getAdminExternalDatasetPluginList(),
    {
      onSuccess: (data) => {
        setPlugins(data || []);
      },
      manual: false
    }
  );

  const { runAsync: disablePlugin } = useRequest(
    async (pluginId: string) => {
      setOperatingPluginId(pluginId);
      try {
        await postAdminDisableExternalDatasetPlugin({ pluginId });
        await refreshPlugins();
      } finally {
        setOperatingPluginId((current) => (current === pluginId ? undefined : current));
      }
    },
    {
      manual: true,
      successToast: t('admin:external_dataset_disable_success')
    }
  );

  const { run: restorePlugin } = useRequest(
    async (pluginId: string) => {
      setOperatingPluginId(pluginId);
      try {
        await postAdminRestoreExternalDatasetPlugin({ pluginId });
        await refreshPlugins();
      } finally {
        setOperatingPluginId((current) => (current === pluginId ? undefined : current));
      }
    },
    {
      manual: true,
      successToast: t('admin:external_dataset_restore_success')
    }
  );

  const { run: updatePluginOrder, loading: updatingOrder } = useRequest(
    async ({
      reorderedPlugins
    }: {
      reorderedPlugins: AdminExternalDatasetPluginItemType[];
      previousPlugins: AdminExternalDatasetPluginItemType[];
    }) => {
      await putAdminUpdateExternalDatasetPluginOrder({
        pluginIds: reorderedPlugins.map((item) => item.pluginId)
      });
    },
    {
      manual: true,
      onError: (_err, [params]) => {
        // 持久化失败时回滚到拖拽前顺序，避免界面展示与服务端状态失步。
        setPlugins(params.previousPlugins);
      }
    }
  );

  const displayPlugins = useMemo(
    () =>
      filterExternalDatasetPlugins({
        plugins,
        searchKey: debouncedSearchKey,
        language: i18n.language
      }),
    [debouncedSearchKey, i18n.language, plugins]
  );

  const existingPluginIds = useMemo(() => plugins.map((item) => item.pluginId), [plugins]);
  const isOperatingAny = Boolean(operatingPluginId);
  const isDragDisabled = Boolean(searchKey.trim()) || isOperatingAny || updatingOrder;

  return (
    <AdminContainer>
      <BoxPageRoot display={'flex'} flexDirection={'column'} h={['auto', '100%']} minH={0} p={0}>
        <Flex
          minH={'64px'}
          flexShrink={0}
          px={[4, 6]}
          py={3}
          alignItems={['stretch', 'center']}
          flexDirection={['column', 'row']}
          borderBottom={'1px solid'}
          borderColor={'myGray.200'}
          gap={3}
          wrap={'wrap'}
        >
          <Box as={'h1'} display={['none', 'block']} {...accountTitleTextStyles} flex={1}>
            {t('admin:menu_external_datasets')}
          </Box>
          <Flex
            ml={[0, 'auto']}
            w={['100%', 'auto']}
            alignItems={['stretch', 'center']}
            flexDirection={['column', 'row']}
            gap={3}
          >
            <Box w={['100%', 'auto']}>
              <SearchInput
                w={'100%'}
                maxW={['100%', '250px']}
                value={searchKey}
                onChange={(e) => setSearchKey(e.target.value)}
                placeholder={t('admin:external_dataset_search_placeholder')}
                bg={'white'}
                maxLength={50}
              />
            </Box>
            <MyMenu
              trigger="hover"
              Button={
                <Button
                  w={['100%', 'auto']}
                  leftIcon={<MyIcon name="common/addLight" w={'18px'} />}
                >
                  {t('admin:external_dataset_install')}
                </Button>
              }
              menuList={[
                {
                  children: [
                    ...(!feConfigs?.disableMarketplace
                      ? [
                          {
                            label: t('app:install_from_marketplace'),
                            onClick: () =>
                              router.push('/config/tool/marketplace?type=externalDataset')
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
          </Flex>
        </Flex>

        <MyBox
          flex={'1 0 0'}
          minH={['calc(100dvh - 78px)', 0]}
          py={6}
          display={'flex'}
          flexDirection={'column'}
          isLoading={loadingPlugins}
        >
          <FixedTableLayout
            scrollMode={'normal'}
            rootProps={{ flex: '1 0 0', minH: 0 }}
            headerProps={{ px: [4, 6], bg: 'myGray.100', borderRadius: 'md' }}
            bodyProps={{ px: [4, 6] }}
            renderHeader={({ headerTableWidth }) => (
              <Flex
                bg={'myGray.100'}
                w={headerTableWidth}
                minW={'900px'}
                h={'50px'}
                rounded={'md'}
                alignItems={'center'}
                fontSize={'mini'}
                fontWeight={'medium'}
                color={'myGray.600'}
              >
                <Box w={2.5 / 10} pl={8}>
                  {t('admin:name')}
                </Box>
                <Box w={4.1 / 10}>{t('admin:description')}</Box>
                <Box w={1.1 / 10}>{t('app:toolkit_status')}</Box>
                <Box w={1.3 / 10}>{t('admin:external_dataset_referenced_count')}</Box>
                <Box w={1 / 10} pl={3}>
                  {t('admin:enable')}
                </Box>
              </Flex>
            )}
            renderBody={() => (
              <Box minW={'900px'}>
                {displayPlugins.length > 0 ? (
                  <DndDrag<AdminExternalDatasetPluginItemType>
                    onDragEndCb={(list) => {
                      const visibleIds = new Set(list.map((item) => item.pluginId));
                      let visibleIndex = 0;
                      const reorderedPlugins = plugins.map((item) =>
                        visibleIds.has(item.pluginId) ? list[visibleIndex++] : item
                      );
                      const isUnchanged = reorderedPlugins.every(
                        (item, index) => item.pluginId === plugins[index]?.pluginId
                      );
                      if (isUnchanged) return;

                      const previousPlugins = plugins;
                      setPlugins(reorderedPlugins);
                      updatePluginOrder({ reorderedPlugins, previousPlugins });
                    }}
                    dataList={displayPlugins}
                  >
                    {({ provided }) => (
                      <Table
                        variant={'simple'}
                        w={'100%'}
                        minW={'900px'}
                        sx={{
                          tableLayout: 'fixed',
                          '& td': {
                            borderBottom: 'none'
                          }
                        }}
                      >
                        <colgroup>
                          <col style={{ width: '25%' }} />
                          <col style={{ width: '41%' }} />
                          <col style={{ width: '11%' }} />
                          <col style={{ width: '13%' }} />
                          <col style={{ width: '10%' }} />
                        </colgroup>
                        <Tbody {...provided.droppableProps} ref={provided.innerRef}>
                          {displayPlugins.map((item, index) => {
                            const isDisabled = item.installationStatus === 'disabled';
                            const displayName =
                              selectPluginText(item.name, i18n.language) || item.pluginId;
                            const trimmedVersion = item.version?.trim();
                            const displayVersion = trimmedVersion
                              ? /^v/i.test(trimmedVersion)
                                ? trimmedVersion
                                : `v${trimmedVersion}`
                              : '';
                            const displayDescription =
                              selectPluginText(item.description, i18n.language) || '-';

                            return (
                              <Draggable
                                key={item.pluginId}
                                draggableId={item.pluginId}
                                index={index}
                                isDragDisabled={isDragDisabled}
                              >
                                {(draggableProvided, snapshot) => {
                                  const { draggableItemProps, dragHandleProps } =
                                    getDraggableItemProps(draggableProvided, snapshot);

                                  return (
                                    <Tr
                                      {...draggableItemProps}
                                      bg={'white'}
                                      h={12}
                                      fontSize={'mini'}
                                      _hover={{ bg: 'primary.50' }}
                                      sx={{
                                        '& > td': {
                                          borderBottom: '1px solid',
                                          borderColor: 'myGray.200',
                                          py: 0,
                                          overflow: 'hidden'
                                        }
                                      }}
                                    >
                                      <Td px={2}>
                                        <Flex alignItems={'center'} minW={0} gap={1.5}>
                                          <Flex
                                            h={'full'}
                                            rounded={'xs'}
                                            mr={1}
                                            opacity={isDragDisabled ? 0.35 : 1}
                                            _hover={{ bg: 'myGray.05' }}
                                            {...dragHandleProps}
                                          >
                                            <MyIcon
                                              name="drag"
                                              w={'14px'}
                                              color={'myGray.500'}
                                              cursor={isDragDisabled ? 'not-allowed' : 'grab'}
                                            />
                                          </Flex>
                                          <Avatar
                                            src={item.avatar}
                                            borderRadius={'xs'}
                                            w={'20px'}
                                            flexShrink={0}
                                          />
                                          <MyTooltip
                                            label={displayName}
                                            showOnlyWhenOverflow
                                            shouldWrapChildren={false}
                                          >
                                            <Box minW={0} fontWeight={'medium'} isTruncated>
                                              {displayName}
                                            </Box>
                                          </MyTooltip>
                                          {displayVersion && (
                                            <MyTag
                                              colorSchema={'gray'}
                                              type={'borderFill'}
                                              px={1.5}
                                              py={0.5}
                                              fontSize={'11px'}
                                              flexShrink={0}
                                            >
                                              {displayVersion}
                                            </MyTag>
                                          )}
                                        </Flex>
                                      </Td>
                                      <Td px={0} pr={6}>
                                        <MyTooltip
                                          label={displayDescription}
                                          showOnlyWhenOverflow
                                          shouldWrapChildren={false}
                                        >
                                          <Box minW={0} isTruncated>
                                            {displayDescription}
                                          </Box>
                                        </MyTooltip>
                                      </Td>
                                      <Td px={0}>
                                        <Box
                                          as={'span'}
                                          color={isDisabled ? 'red.600' : 'green.600'}
                                          fontWeight={'medium'}
                                        >
                                          {isDisabled
                                            ? t('admin:external_dataset_status_disabled')
                                            : t('app:toolkit_status_normal')}
                                        </Box>
                                      </Td>
                                      <Td px={0}>
                                        <Box as={'span'} fontWeight={'medium'} color={'myGray.600'}>
                                          {item.referencedDatasetCount}
                                        </Box>
                                      </Td>
                                      <Td px={0} pl={3}>
                                        <Switch
                                          isChecked={!isDisabled}
                                          isDisabled={isOperatingAny || updatingOrder}
                                          aria-label={`${t('admin:enable')} ${displayName}`}
                                          onChange={(e) => {
                                            if (e.target.checked) {
                                              restorePlugin(item.pluginId);
                                              return;
                                            }
                                            openConfirm({
                                              onConfirm: () => disablePlugin(item.pluginId),
                                              customContent:
                                                item.referencedDatasetCount > 0
                                                  ? t(
                                                      'marketplace:confirm_disable_external_dataset_with_refs',
                                                      {
                                                        count: item.referencedDatasetCount
                                                      }
                                                    )
                                                  : t('admin:external_dataset_confirm_disable')
                                            })();
                                          }}
                                        />
                                      </Td>
                                    </Tr>
                                  );
                                }}
                              </Draggable>
                            );
                          })}
                        </Tbody>
                      </Table>
                    )}
                  </DndDrag>
                ) : (
                  <Center h={'full'}>
                    <EmptyTip text={t('admin:external_dataset_no_plugins')} py={2} />
                  </Center>
                )}
              </Box>
            )}
          />

          {isOpenImportModal && (
            <ImportPluginModal
              onClose={onCloseImportModal}
              onSuccess={refreshPlugins}
              existingPluginIds={existingPluginIds}
            />
          )}
          <ConfirmModal />
        </MyBox>
      </BoxPageRoot>
    </AdminContainer>
  );
};

export default ExternalDatasetProvider;
