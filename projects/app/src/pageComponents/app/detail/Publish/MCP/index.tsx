import CreateButton from '../components/CreateButton';
import React, { useId, useMemo, useState } from 'react';
import {
  Box,
  Button,
  Flex,
  HStack,
  IconButton,
  Input,
  Switch,
  Table,
  Tbody,
  Td,
  Textarea,
  Th,
  Thead,
  Tr
} from '@chakra-ui/react';
import { useQuery } from '@tanstack/react-query';
import { useForm, useWatch } from 'react-hook-form';
import { useContextSelector } from 'use-context-selector';
import dayjs from 'dayjs';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import UserBox from '@fastgpt/web/components/common/UserBox';
import MyIcon from '@fastgpt/web/components/common/Icon';
import ModalV2 from '@fastgpt/web/components/v2/common/MyModal';
import MyMenu from '@fastgpt/web/components/common/MyMenu';
import MyBox from '@fastgpt/web/components/common/MyBox';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import CopyBox from '@fastgpt/web/components/common/String/CopyBox';
import MyIconButton from '@fastgpt/web/components/common/Icon/button';
import LightRowTabs from '@fastgpt/web/components/common/Tabs/LightRowTabs';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { formatTimeToChatTime } from '@fastgpt/global/common/string/time';
import { stripUrlTrailingSlash } from '@fastgpt/global/common/string/url';
import { DEFAULT_OUT_LINK_QPM, PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import type { McpOutLinkAppType, OutLinkSchemaType } from '@fastgpt/global/support/outLink/type';
import {
  createShareChat,
  delShareChatById,
  getShareChatList,
  putShareChat
} from '@/web/support/outLink/api';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import {
  maxUsagePointsRules,
  parseRequiredLimitNumber,
  requiredTextRules,
  publishFormStyles
} from '@/web/core/app/constants';
import LimitNumberInput from '@/components/support/outLink/LimitNumberInput';
import { useUserStore } from '@/web/support/user/useUserStore';
import { getOutLinkMcpSseUrl, stringifyMcpClientConfig } from '@/web/support/mcp/utils';
import { AppContext } from '../../context';
import { formatOutLinkUsagePoints, qpmRules } from '../utils';

type McpOutLinkItem = OutLinkSchemaType<McpOutLinkAppType>;

type McpOutLinkFormValues = {
  _id?: string;
  name: string;
  limit: {
    expiredTime?: Date | null;
    QPM: number;
    maxUsagePoints: number;
  };
  app: McpOutLinkAppType;
};

type LinkWay = 'http' | 'sse';

const MCP = ({
  appId,
  appName,
  appIntro,
  onRefreshOutLinkCounts
}: {
  appId: string;
  appName: string;
  appIntro: string;
  onRefreshOutLinkCounts: () => Promise<unknown>;
}) => {
  const { t } = useSafeTranslation();
  const { feConfigs } = useSystemStore();
  const { toast } = useToast();
  const [editLinkData, setEditLinkData] = useState<McpOutLinkFormValues>();
  const [usageLinkData, setUsageLinkData] = useState<McpOutLinkItem>();

  const { ConfirmModal, openConfirm } = useConfirm({
    content: t('common:support.outlink.Delete link tip'),
    type: 'delete'
  });

  const {
    isFetching,
    data: mcpLinkList = [],
    refetch: refetchMcpLinkList
  } = useQuery(
    ['initMcpOutLinks', appId],
    () =>
      getShareChatList<McpOutLinkAppType>({
        appId,
        type: PublishChannelEnum.mcp
      }),
    {
      enabled: !!appId,
      onError: () => toast({ status: 'error', title: t('common:load_failed') })
    }
  );

  const { runAsync: onDelMcpLink } = useRequest(
    async (id: string) => {
      await delShareChatById(id);
      void Promise.all([refetchMcpLinkList(), onRefreshOutLinkCounts()]);
    },
    {
      successToast: t('common:delete_success'),
      errorToast: t('common:delete_failed')
    }
  );

  const defaultFormValues = useMemo<McpOutLinkFormValues>(
    () => ({
      name: '',
      limit: {
        QPM: DEFAULT_OUT_LINK_QPM,
        maxUsagePoints: -1
      },
      app: {
        toolName: appName.trim().slice(0, 100),
        description: appIntro.trim().slice(0, 2000),
        authProxy: false
      }
    }),
    [appName, appIntro]
  );

  return (
    <MyBox
      h={'100%'}
      minH={0}
      minW={0}
      display={'flex'}
      flexDirection={'column'}
      overflow={'hidden'}
      isLoading={isFetching}
      position={'relative'}
      p={6}
    >
      <Flex flexShrink={0} justifyContent={'space-between'} flexDirection="row">
        <HStack>
          <Box>
            <Flex alignItems={'center'}>
              <Box color={'myGray.900'} fontWeight={'medium'} fontSize={'lg'}>
                {t('publish:mcp_publish')}
              </Box>
            </Flex>
            <Box fontSize={'mini'} fontWeight={'normal'} color={'myGray.600'}>
              {t('publish:mcp_publish_desc')}
            </Box>
          </Box>
        </HStack>
        <CreateButton count={mcpLinkList.length} onClick={() => setEditLinkData(defaultFormValues)}>
          {t('publish:create_mcp_publish')}
        </CreateButton>
      </Flex>

      <FixedTableContainer mt={3} flex={'1 1 0'} h={0} maxH="none">
        <Table variant={'simple'} w={'100%'} fontSize={'sm'}>
          <Thead>
            <Tr>
              <Th>{t('app:list_filter.creator')}</Th>
              <Th>{t('common:Name')}</Th>
              <Th>{t('publish:mcp_tool_name')}</Th>
              <Th>{t('common:support.outlink.Usage points')}</Th>
              {feConfigs?.isPlus && <Th>{t('common:expired_time')}</Th>}
              <Th>{t('common:last_use_time')}</Th>
              <Th>{t('common:Action')}</Th>
            </Tr>
          </Thead>
          <Tbody>
            {mcpLinkList.map((item) => (
              <Tr key={item._id}>
                <Td>{item.sourceMember ? <UserBox sourceMember={item.sourceMember} /> : '-'}</Td>
                <Td>{item.name}</Td>
                <Td>{item.app?.toolName || '-'}</Td>
                <Td>
                  {formatOutLinkUsagePoints({
                    usagePoints: item.usagePoints,
                    maxUsagePoints: item.limit?.maxUsagePoints,
                    isPlus: feConfigs?.isPlus,
                    unlimitedLabel: t('common:Unlimited')
                  })}
                </Td>
                {feConfigs?.isPlus && (
                  <Td>
                    {item.limit?.expiredTime
                      ? dayjs(item.limit.expiredTime).format('YYYY-MM-DD HH:mm')
                      : '-'}
                  </Td>
                )}
                <Td>
                  {item.lastTime ? t(formatTimeToChatTime(item.lastTime)) : t('common:un_used')}
                </Td>
                <Td display={'flex'} alignItems={'center'}>
                  <Button
                    onClick={() => setUsageLinkData(item)}
                    size={'sm'}
                    mr={3}
                    variant={'whitePrimary'}
                  >
                    {t('dashboard_mcp:start_use')}
                  </Button>
                  <MyMenu
                    strategy="fixed"
                    Button={
                      <IconButton
                        icon={<MyIcon name={'more'} w={'14px'} />}
                        name={'more'}
                        variant={'whitePrimary'}
                        size={'sm'}
                        aria-label={t('common:More')}
                      />
                    }
                    menuList={[
                      {
                        children: [
                          {
                            label: t('common:Edit'),
                            icon: 'edit',
                            onClick: () =>
                              setEditLinkData({
                                _id: item._id,
                                name: item.name,
                                limit: {
                                  expiredTime: item.limit?.expiredTime,
                                  QPM: item.limit?.QPM ?? DEFAULT_OUT_LINK_QPM,
                                  maxUsagePoints: item.limit?.maxUsagePoints ?? -1
                                },
                                app: {
                                  toolName: item.app?.toolName || '',
                                  description: item.app?.description || '',
                                  authProxy: item.app?.authProxy ?? false
                                }
                              })
                          },
                          {
                            label: t('common:Delete'),
                            icon: 'delete',
                            type: 'danger',
                            onClick: () =>
                              openConfirm({
                                onConfirm: () => onDelMcpLink(item._id)
                              })()
                          }
                        ]
                      }
                    ]}
                  />
                </Td>
              </Tr>
            ))}
          </Tbody>
        </Table>
        {mcpLinkList.length === 0 && !isFetching && (
          <EmptyTip text={t('publish:mcp_publish_empty')} />
        )}
      </FixedTableContainer>

      {!!editLinkData && (
        <EditMcpModal
          appId={appId}
          defaultData={editLinkData}
          onCreate={() => {
            toast({ status: 'success', title: t('common:create_success') });
            void Promise.all([refetchMcpLinkList(), onRefreshOutLinkCounts()]);
            setEditLinkData(undefined);
          }}
          onEdit={() => {
            toast({ status: 'success', title: t('common:update_success') });
            void refetchMcpLinkList();
            setEditLinkData(undefined);
          }}
          onClose={() => setEditLinkData(undefined)}
        />
      )}

      {!!usageLinkData && (
        <McpUsageModal link={usageLinkData} onClose={() => setUsageLinkData(undefined)} />
      )}

      <ConfirmModal />
    </MyBox>
  );
};

function EditMcpModal({
  appId,
  defaultData,
  onClose,
  onCreate,
  onEdit
}: {
  appId: string;
  defaultData: McpOutLinkFormValues;
  onClose: () => void;
  onCreate: () => void;
  onEdit: () => void;
}) {
  const { feConfigs } = useSystemStore();
  const { t } = useSafeTranslation();
  const isAppOwner = useContextSelector(AppContext, (v) => v.appDetail.permission.isOwner);
  const appTeamId = useContextSelector(AppContext, (v) => v.appDetail.teamId);
  const isTeamOwner = useUserStore(
    (v) => !!v.userInfo?.permission.isOwner && v.userInfo.team?.teamId === appTeamId
  );
  const {
    register,
    setValue,
    control,
    handleSubmit,
    formState: { dirtyFields, isDirty, errors }
  } = useForm<McpOutLinkFormValues>({
    defaultValues: defaultData
  });

  const authProxy = useWatch({ control, name: 'app.authProxy' });
  const authProxyLabelId = useId();
  const outLinkId = defaultData._id;
  const title = outLinkId ? t('publish:edit_mcp_publish') : t('publish:create_mcp_publish');

  const { runAsync: onclickCreate, loading: creating } = useRequest(
    async (data: McpOutLinkFormValues) =>
      createShareChat({
        appId,
        type: PublishChannelEnum.mcp,
        name: data.name.trim(),
        limit: {
          QPM: data.limit.QPM,
          maxUsagePoints: data.limit.maxUsagePoints,
          ...(data.limit.expiredTime ? { expiredTime: data.limit.expiredTime } : {})
        },
        app: {
          toolName: data.app.toolName.trim(),
          description: data.app.description.trim(),
          authProxy: data.app.authProxy
        }
      }),
    {
      errorToast: t('common:create_failed'),
      onSuccess: onCreate
    }
  );

  const { runAsync: onclickUpdate, loading: updating } = useRequest(
    async (data: McpOutLinkFormValues & { _id: string }) =>
      putShareChat({
        _id: data._id,
        ...(dirtyFields.name ? { name: data.name.trim() } : {}),
        ...(dirtyFields.limit
          ? {
              limit: {
                ...(dirtyFields.limit.QPM ? { QPM: data.limit.QPM } : {}),
                ...(dirtyFields.limit.maxUsagePoints
                  ? { maxUsagePoints: data.limit.maxUsagePoints }
                  : {}),
                ...(dirtyFields.limit.expiredTime ? { expiredTime: data.limit.expiredTime } : {})
              }
            }
          : {}),
        ...(dirtyFields.app
          ? {
              app: {
                ...(dirtyFields.app.toolName ? { toolName: data.app.toolName.trim() } : {}),
                ...(dirtyFields.app.description
                  ? { description: data.app.description.trim() }
                  : {}),
                ...(dirtyFields.app.authProxy ? { authProxy: data.app.authProxy } : {})
              }
            }
          : {})
      }),
    {
      errorToast: t('common:update_failed'),
      onSuccess: onEdit
    }
  );

  return (
    <ModalV2
      title={title}
      aria-label={title}
      size="lg"
      onClose={onClose}
      sx={publishFormStyles}
      footer={
        <>
          <Button variant={'whiteBase'} onClick={onClose}>
            {t('common:Close')}
          </Button>
          <Button
            isLoading={creating || updating}
            isDisabled={!!outLinkId && !isDirty}
            onClick={handleSubmit((data) =>
              outLinkId ? onclickUpdate({ ...data, _id: outLinkId }) : onclickCreate(data)
            )}
          >
            {t('common:Confirm')}
          </Button>
        </>
      }
    >
      <Flex direction={['column', 'row']} gap={[6, 4]}>
        <Box pr={[0, 4]} flex={1} minW={0} borderRightWidth={[0, '1px']} borderColor={'myGray.150'}>
          <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.600'}>
            {t('publish:basic_info')}
          </Box>
          <Flex alignItems={'center'} mt={4}>
            <FormLabel flex={'0 0 90px'} required>
              {t('common:Name')}
            </FormLabel>
            <Input
              isInvalid={!!errors.name}
              placeholder={t('publish:publish_name')}
              maxLength={100}
              {...register('name', requiredTextRules)}
            />
          </Flex>
          {feConfigs?.isPlus && (
            <>
              <Flex alignItems={'center'} mt={4}>
                <FormLabel flex={'0 0 90px'} alignItems={'center'}>
                  {t('common:expired_time')}
                </FormLabel>
                <Input
                  type="datetime-local"
                  defaultValue={
                    defaultData.limit?.expiredTime
                      ? dayjs(defaultData.limit?.expiredTime).format('YYYY-MM-DDTHH:mm')
                      : ''
                  }
                  onChange={(e) => {
                    setValue(
                      'limit.expiredTime',
                      e.target.value ? new Date(e.target.value) : null,
                      { shouldDirty: true }
                    );
                  }}
                />
              </Flex>
              <Flex alignItems={'center'} mt={4}>
                <Flex flex={'0 0 90px'} alignItems={'center'}>
                  <FormLabel>QPM</FormLabel>
                  <QuestionTip ml={1} label={t('publish:qpm_tips')} />
                </Flex>
                <LimitNumberInput
                  control={control}
                  name="limit.QPM"
                  min={qpmRules.min}
                  max={1000}
                  step={1}
                  parseValue={parseRequiredLimitNumber}
                  rules={{
                    ...qpmRules,
                    max: 1000,
                    required: t('publish:qpm_is_empty')
                  }}
                />
              </Flex>
              <Flex alignItems={'center'} mt={4}>
                <Flex flex={'0 0 90px'} alignItems={'center'}>
                  <FormLabel>{t('common:support.outlink.Max usage points')}</FormLabel>
                  <QuestionTip ml={1} label={t('common:support.outlink.Max usage points tip')} />
                </Flex>
                <LimitNumberInput
                  control={control}
                  name="limit.maxUsagePoints"
                  min={-1}
                  max={10000000}
                  rules={maxUsagePointsRules}
                />
              </Flex>
            </>
          )}
          <Flex alignItems={'center'} mt={4} justify={'space-between'}>
            <Flex alignItems={'center'}>
              <FormLabel id={authProxyLabelId} mb={0}>
                {t('dashboard_mcp:auth_proxy')}
              </FormLabel>
              <QuestionTip ml={1} label={t('publish:mcp_auth_proxy_tip')} />
            </Flex>
            <Switch
              {...register('app.authProxy')}
              aria-labelledby={authProxyLabelId}
              isChecked={authProxy ?? false}
              isDisabled={!isAppOwner && !isTeamOwner && !defaultData.app.authProxy}
            />
          </Flex>
        </Box>

        <Box flex={1} minW={0}>
          <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.600'}>
            {t('publish:mcp_tool_config')}
          </Box>
          <Box mt={4}>
            <Flex alignItems={'center'} mb={1.5}>
              <FormLabel required>{t('publish:mcp_tool_name')}</FormLabel>
              <QuestionTip ml={1} label={t('dashboard_mcp:tool_name_tip')} />
            </Flex>
            <Input
              isInvalid={!!errors.app?.toolName}
              placeholder={t('publish:mcp_tool_name_placeholder')}
              maxLength={100}
              {...register('app.toolName', requiredTextRules)}
            />
          </Box>
          <Box mt={4}>
            <FormLabel required mb={1.5}>
              {t('publish:mcp_tool_description')}
            </FormLabel>
            <Textarea
              isInvalid={!!errors.app?.description}
              rows={4}
              maxLength={2000}
              placeholder={t('publish:mcp_tool_description_placeholder')}
              {...register('app.description', requiredTextRules)}
            />
          </Box>
        </Box>
      </Flex>
    </ModalV2>
  );
}

function McpUsageModal({ link, onClose }: { link: McpOutLinkItem; onClose: () => void }) {
  const { t } = useSafeTranslation();
  const title = t('publish:mcp_usage_way');
  const { feConfigs } = useSystemStore();
  const [linkWay, setLinkWay] = useState<LinkWay>('http');
  const sseBaseUrl = stripUrlTrailingSlash(feConfigs?.mcpServerProxyEndpoint);
  const currentLinkWay = linkWay === 'sse' && sseBaseUrl ? 'sse' : 'http';
  const url =
    currentLinkWay === 'sse'
      ? getOutLinkMcpSseUrl(sseBaseUrl, link.shareId).toString()
      : `${feConfigs?.customApiDomain || `${location.origin}/api`}/mcp/outLink/${link.shareId}/mcp`;
  const jsonConfig = stringifyMcpClientConfig({
    systemTitle: feConfigs?.systemTitle,
    id: link._id,
    url
  });

  return (
    <ModalV2 title={title} aria-label={title} size="md" onClose={onClose}>
      <Flex>
        <LightRowTabs<LinkWay>
          m={'auto'}
          w={'100%'}
          list={[
            { label: 'Streamable HTTP', value: 'http' },
            ...(sseBaseUrl ? [{ label: 'SSE', value: 'sse' as const }] : [])
          ]}
          value={currentLinkWay}
          onChange={setLinkWay}
        />
      </Flex>
      <Box mt={4}>
        <FormLabel>{t('dashboard_mcp:mcp_endpoints')}</FormLabel>
        <HStack mt={0.5} bg={'myGray.50'} px={2} py={1} borderRadius={'md'} fontSize={'sm'}>
          <Box userSelect={'all'} flex={'1 0 0'} whiteSpace={'pre-wrap'} wordBreak={'break-all'}>
            {url}
          </Box>
          <CopyBox value={url}>
            <MyIconButton icon="copy" />
          </CopyBox>
        </HStack>
      </Box>
      <Box mt={4}>
        <Box borderRadius={'md'} bg={'myGray.100'} overflow={'hidden'} fontSize={'sm'}>
          <Flex
            p={3}
            bg={'myWhite.500'}
            border={'base'}
            borderTopLeftRadius={'md'}
            borderTopRightRadius={'md'}
          >
            <Box flex={1}>{t('dashboard_mcp:mcp_json_config')}</Box>
            <CopyBox value={jsonConfig}>
              <MyIconButton icon="copy" />
            </CopyBox>
          </Flex>
          <Box whiteSpace={'pre-wrap'} wordBreak={'break-all'} p={3} overflowX={'auto'}>
            {jsonConfig}
          </Box>
        </Box>
      </Box>
    </ModalV2>
  );
}

export default React.memo(MCP);
