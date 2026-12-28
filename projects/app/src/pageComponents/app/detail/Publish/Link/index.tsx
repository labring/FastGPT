import CreateButton from '../components/CreateButton';
import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import UserBox from '@fastgpt/web/components/common/UserBox';
import React, { useMemo, useState } from 'react';
import {
  Flex,
  Box,
  Button,
  Table,
  Thead,
  Tr,
  Th,
  Td,
  Tbody,
  Input,
  Switch,
  Link,
  IconButton,
  HStack
} from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { delShareChatById, createShareChat, updateShareChat } from '@/web/support/outLink/api';
import { formatTimeToChatTime } from '@fastgpt/global/common/string/time';
import { useCopyData } from '@fastgpt/web/hooks/useCopyData';
import { useForm, useWatch } from 'react-hook-form';
import {
  defaultOutLinkForm,
  maxUsagePointsRules,
  requiredTextRules,
  publishFormStyles
} from '@/web/core/app/constants';
import LimitNumberInput from '@/components/support/outLink/LimitNumberInput';
import type { OutLinkEditType } from '@fastgpt/global/support/outLink/type';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { formatOutLinkUsagePoints, qpmRules } from '../utils';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import dayjs from 'dayjs';
import { getDocPath } from '@/web/common/system/doc';
import dynamic from 'next/dynamic';
import MyMenu from '@fastgpt/web/components/common/MyMenu';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import QuestionTip from '@fastgpt/web/components/common/MyTooltip/QuestionTip';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import MyBox from '@fastgpt/web/components/common/MyBox';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useShareLinkSelection } from './useShareLinkSelection';
import { useContextSelector } from 'use-context-selector';
import { AppContext } from '../../context';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { getAgentDatasetParams } from '@fastgpt/global/common/workflow/model/parse';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';

const SelectUsingWayModal = dynamic(() => import('./SelectUsingWayModal'));

const hasAuthTmbIdInNodes = (nodes?: StoreNodeItemType[]): boolean =>
  Boolean(
    nodes?.some((node) => {
      const agentDatasetParams = getAgentDatasetParams(node);
      if (agentDatasetParams) {
        return agentDatasetParams[NodeInputKeyEnum.authTmbId] === true;
      }
      return node.inputs?.some(
        (input) => input.key === NodeInputKeyEnum.authTmbId && input.value === true
      );
    })
  );

const Share = ({
  appId,
  onRefreshOutLinkCounts
}: {
  appId: string;
  type: PublishChannelEnum;
  onRefreshOutLinkCounts: () => Promise<unknown>;
}) => {
  const { t } = useSafeTranslation();
  const { feConfigs } = useSystemStore();
  const { copyData } = useCopyData();
  const [editLinkData, setEditLinkData] = useState<OutLinkEditType>();
  const { toast } = useToast();
  const publishedNodes = useContextSelector(AppContext, (v) => v?.appLatestVersion?.nodes);
  const hasAuthTmbId = useMemo(() => hasAuthTmbIdInNodes(publishedNodes), [publishedNodes]);
  const { ConfirmModal, openConfirm } = useConfirm({
    content: t('common:support.outlink.Delete link tip'),
    type: 'delete'
  });

  const {
    isFetching,
    shareChatList,
    refetchShareChatList,
    selectedLinkData,
    openLink,
    closeLink,
    onBrandSaved
  } = useShareLinkSelection({
    appId,
    onLoadError: () => toast({ status: 'error', title: t('common:load_failed') })
  });

  const { runAsync: onDelShareChat } = useRequest(
    async (id: string) => {
      await delShareChatById(id);
      void Promise.all([refetchShareChatList(), onRefreshOutLinkCounts()]);
    },
    {
      successToast: t('common:delete_success'),
      errorToast: t('common:delete_failed')
    }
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
                {t('common:share_link')}
              </Box>
              {feConfigs?.docUrl && (
                <Link
                  href={getDocPath('/guide/build/publish/link')}
                  target={'_blank'}
                  ml={2}
                  color={'primary.500'}
                  fontSize={'sm'}
                >
                  <Flex alignItems={'center'}>
                    <MyIcon name="book" w={'17px'} h={'17px'} mr="1" />
                    {t('common:read_doc')}
                  </Flex>
                </Link>
              )}
            </Flex>
            <Box fontSize={'mini'} fontWeight={'normal'} color={'myGray.600'}>
              {t('common:core.app.Share link desc detail')}
            </Box>
          </Box>
        </HStack>
        <CreateButton
          count={shareChatList.length}
          onClick={() => setEditLinkData(defaultOutLinkForm)}
        >
          {t('common:core.app.share.Create link')}
        </CreateButton>
      </Flex>
      <FixedTableContainer mt={3} flex={'1 1 0'} h={0} maxH="none">
        <Table variant={'simple'} w={'100%'} fontSize={'sm'}>
          <Thead>
            <Tr>
              <Th>{t('app:list_filter.creator')}</Th>
              <Th>{t('common:Name')}</Th>
              <Th>{t('common:support.outlink.Usage points')}</Th>
              {feConfigs?.isPlus && <Th>{t('common:expired_time')}</Th>}
              <Th>{t('common:last_use_time')}</Th>
              <Th>{t('common:Action')}</Th>
            </Tr>
          </Thead>
          <Tbody>
            {shareChatList.map((item) => (
              <Tr key={item._id}>
                <Td>{item.sourceMember ? <UserBox sourceMember={item.sourceMember} /> : '-'}</Td>
                <Td>{item.name}</Td>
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
                    onClick={() => void openLink(item._id)}
                    size={'sm'}
                    mr={3}
                    variant={'whitePrimary'}
                  >
                    {t('common:core.app.outLink.Select Mode')}
                  </Button>
                  <MyMenu
                    strategy="fixed"
                    Button={
                      <IconButton
                        icon={<MyIcon name={'more'} w={'14px'} />}
                        name={'more'}
                        variant={'whitePrimary'}
                        size={'sm'}
                        aria-label={''}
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
                                allowAnonymous: item.allowAnonymous !== false,
                                showCite: item.showCite,
                                canDownloadSource: item.canDownloadSource,
                                showFullText: item.showFullText,
                                showRunningStatus: item.showRunningStatus,
                                showSkillReferences: item.showSkillReferences,
                                limit: item.limit
                              })
                          },
                          {
                            label: t('common:Delete'),
                            icon: 'delete',
                            type: 'danger',
                            onClick: () =>
                              openConfirm({
                                onConfirm: () => onDelShareChat(item._id)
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
        {shareChatList.length === 0 && !isFetching && (
          <EmptyTip text={t('common:core.app.share.Not share link')} />
        )}
      </FixedTableContainer>

      {!!editLinkData && (
        <EditLinkModal
          appId={appId}
          type={PublishChannelEnum.share}
          defaultData={editLinkData}
          hasAuthTmbId={hasAuthTmbId}
          onCreate={(id) => {
            const url = `${location.origin}/chat/share?shareId=${id}`;
            copyData(url, t('common:core.app.share.Create link tip'));
            void Promise.all([refetchShareChatList(), onRefreshOutLinkCounts()]);
            setEditLinkData(undefined);
          }}
          onEdit={() => {
            toast({
              status: 'success',
              title: t('common:update_success')
            });
            refetchShareChatList();
            setEditLinkData(undefined);
          }}
          onClose={() => setEditLinkData(undefined)}
        />
      )}
      {!!selectedLinkData && (
        <SelectUsingWayModal
          share={selectedLinkData}
          onBrandSaved={onBrandSaved}
          onClose={closeLink}
        />
      )}
      <ConfirmModal />
    </MyBox>
  );
};

// edit link modal
export function EditLinkModal({
  appId,
  type,
  defaultData,
  hasAuthTmbId = false,
  onClose,
  onCreate,
  onEdit
}: {
  appId: string;
  type: PublishChannelEnum.share;
  defaultData: OutLinkEditType;
  hasAuthTmbId?: boolean;
  onClose: () => void;
  onCreate: (id: string) => void;
  onEdit: () => void;
}) {
  const { feConfigs } = useSystemStore();
  const { t } = useSafeTranslation();
  const initialAllowAnonymous = defaultData.allowAnonymous !== false;
  const {
    register,
    setValue,
    control,
    formState: { errors },
    handleSubmit: submitShareChat
  } = useForm<OutLinkEditType>({
    defaultValues: {
      ...defaultData,
      allowAnonymous: initialAllowAnonymous
    }
  });

  const [allowAnonymous, showCite, showFullText, canDownloadSource] = useWatch({
    control,
    name: ['allowAnonymous', 'showCite', 'showFullText', 'canDownloadSource']
  });

  const isEdit = useMemo(() => !!defaultData._id, [defaultData]);

  const { runAsync: onclickCreate, loading: creating } = useRequest(
    async (e: OutLinkEditType) =>
      createShareChat({
        ...e,
        appId,
        type
      }),
    {
      errorToast: t('common:create_failed'),
      onSuccess: onCreate
    }
  );
  const { runAsync: onclickUpdate, loading: updating } = useRequest(
    (data: OutLinkEditType & { _id: string }) => updateShareChat(data, defaultData.limit),
    {
      errorToast: t('common:update_failed'),
      onSuccess: onEdit
    }
  );

  return (
    <MyModal
      onClose={onClose}
      size="lg"
      title={isEdit ? t('publish:edit_link') : t('publish:create_link')}
      sx={publishFormStyles}
      footer={
        <>
          <Button variant={'whiteBase'} onClick={onClose}>
            {t('common:Close')}
          </Button>
          <Button
            isLoading={creating || updating}
            onClick={submitShareChat((data) => {
              if (isEdit && data._id) {
                const currentAllowAnonymous = data.allowAnonymous !== false;
                const { allowAnonymous: _allowAnonymous, ...rest } = data;
                return onclickUpdate({
                  ...rest,
                  _id: data._id,
                  ...(currentAllowAnonymous !== initialAllowAnonymous
                    ? { allowAnonymous: currentAllowAnonymous }
                    : {})
                });
              }
              return onclickCreate({
                ...data,
                allowAnonymous: data.allowAnonymous !== false
              });
            })}
          >
            {t('common:Confirm')}
          </Button>
        </>
      }
    >
      <Flex direction={['column', 'row']} gap={4}>
        <Box pr={[0, 4]} flex={1} borderRight={['0px', '1px']} borderColor={['', 'myGray.150']}>
          <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.600'}>
            {t('publish:basic_info')}
          </Box>
          <Flex alignItems={'center'} mt={4}>
            <FormLabel flex={'0 0 90px'} required>
              {t('common:Name')}
            </FormLabel>
            <Input
              isInvalid={!!errors.name}
              placeholder={t('publish:link_name')}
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
                    setValue('limit.expiredTime', new Date(e.target.value));
                  }}
                />
              </Flex>
              <Flex alignItems={'center'} mt={4}>
                <Flex flex={'0 0 90px'} alignItems={'center'}>
                  <FormLabel>QPM</FormLabel>
                  <QuestionTip ml={1} label={t('publish:qpm_tips')}></QuestionTip>
                </Flex>
                <LimitNumberInput
                  control={control}
                  name="limit.QPM"
                  rules={{
                    ...qpmRules,
                    required: t('publish:qpm_is_empty')
                  }}
                />
              </Flex>
              <Flex alignItems={'center'} mt={4}>
                <Flex flex={'0 0 90px'} alignItems={'center'}>
                  <FormLabel>{t('common:support.outlink.Max usage points')}</FormLabel>
                  <QuestionTip
                    ml={1}
                    label={t('common:support.outlink.Max usage points tip')}
                  ></QuestionTip>
                </Flex>
                <LimitNumberInput
                  control={control}
                  name="limit.maxUsagePoints"
                  rules={maxUsagePointsRules}
                />
              </Flex>

              <Flex alignItems={'center'} mt={4}>
                <Flex flex={'0 0 90px'} alignItems={'center'}>
                  <FormLabel>{t('publish:token_auth')}</FormLabel>
                  <QuestionTip ml={1} label={t('publish:token_auth_tips')}></QuestionTip>
                </Flex>
                <Input
                  placeholder={t('publish:token_auth_tips')}
                  fontSize={'sm'}
                  {...register('limit.hookUrl')}
                />
              </Flex>
              <Link
                href={getDocPath('/guide/build/publish/link')}
                target={'_blank'}
                fontSize={'xs'}
                color={'myGray.500'}
              >
                {t('publish:token_auth_use_cases')}
              </Link>
            </>
          )}
        </Box>
        <Box flex={1} pt={[6, 0]}>
          <Box fontSize={'sm'} fontWeight={'500'} color={'myGray.600'}>
            {t('publish:private_config')}
          </Box>
          <Flex alignItems={'center'} mt={4} justify={'space-between'} height={'36px'}>
            <Flex alignItems={'center'}>
              <FormLabel>{t('publish:allow_anonymous')}</FormLabel>
              <QuestionTip ml={1} label={t('publish:allow_anonymous_tips')} />
            </Flex>
            <Switch {...register('allowAnonymous')} isChecked={allowAnonymous !== false} />
          </Flex>
          {hasAuthTmbId && allowAnonymous !== false && (
            <Box
              mt={2}
              px={3}
              py={2}
              fontSize={'xs'}
              color={'yellow.700'}
              bg={'yellow.50'}
              borderRadius={'md'}
              border={'1px solid'}
              borderColor={'yellow.200'}
            >
              {t('publish:allow_anonymous_auth_tmb_warning')}
            </Box>
          )}
          <Flex alignItems={'center'} mt={4} justify={'space-between'} height={'36px'}>
            <FormLabel>{t('publish:show_node')}</FormLabel>
            <Switch {...register('showRunningStatus')} />
          </Flex>
          <Flex alignItems={'center'} mt={4} justify={'space-between'} height={'36px'}>
            <Flex alignItems={'center'}>
              <FormLabel>{t('common:support.outlink.share.Response Quote')}</FormLabel>
              <QuestionTip
                ml={1}
                label={t('common:support.outlink.share.Response Quote tips')}
              ></QuestionTip>
            </Flex>
            <Switch
              {...register('showCite', {
                onChange(e) {
                  if (!e.target.checked) {
                    setValue('showFullText', false);
                    setValue('canDownloadSource', false);
                  }
                }
              })}
              isChecked={showCite}
            />
          </Flex>
          <Flex alignItems={'center'} mt={4} justify={'space-between'} height={'36px'}>
            <Flex alignItems={'center'}>
              <FormLabel>{t('common:core.app.share.Show full text')}</FormLabel>
              <QuestionTip
                ml={1}
                label={t('common:support.outlink.share.Show full text tips')}
              ></QuestionTip>
            </Flex>
            <Switch
              {...register('showFullText', {
                onChange(e) {
                  if (!e.target.checked) {
                    setValue('canDownloadSource', false);
                  } else {
                    setValue('showCite', true);
                  }
                }
              })}
              isChecked={showFullText}
            />
          </Flex>
          <Flex alignItems={'center'} mt={4} justify={'space-between'} height={'36px'}>
            <Flex alignItems={'center'}>
              <FormLabel>{t('common:core.app.share.Download source')}</FormLabel>
              <QuestionTip
                ml={1}
                label={t('common:support.outlink.share.Download source tips')}
              ></QuestionTip>
            </Flex>
            <Switch
              {...register('canDownloadSource', {
                onChange(e) {
                  if (e.target.checked) {
                    setValue('showFullText', true);
                    setValue('showCite', true);
                  }
                }
              })}
              isChecked={canDownloadSource}
            />
          </Flex>
        </Box>
      </Flex>
    </MyModal>
  );
}

export default React.memo(Share);
