import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import UserBox from '@fastgpt/web/components/common/UserBox';
import React, { useState } from 'react';
import {
  Box,
  Button,
  IconButton,
  Flex,
  Link,
  Table,
  Tbody,
  Td,
  Th,
  Thead,
  Tr
} from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useLoading } from '@fastgpt/web/hooks/useLoading';
import { getShareChatList, delShareChatById } from '@/web/support/outLink/api';
import { formatTimeToChatTime } from '@fastgpt/global/common/string/time';
import { defaultOutLinkForm } from '@/web/core/app/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type {
  OutLinkEditType,
  WechatConnectionErrorType
} from '@fastgpt/global/support/outLink/type';
import type { WechatOutLinkListItemType } from '@fastgpt/global/openapi/support/outLink/api';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import dynamic from 'next/dynamic';
import MyMenu from '@fastgpt/web/components/common/MyMenu';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { getDocPath } from '@/web/common/system/doc';
import { POST } from '@/web/common/api/request';
import type { ColorSchemaType } from '@fastgpt/web/components/common/Tag/index';
import MyTag from '@fastgpt/web/components/common/Tag/index';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';

const WechatEditModal = dynamic(() => import('./WechatEditModal'));
const QRLoginModal = dynamic(() => import('./QRLoginModal'));

const Wechat = ({
  appId,
  onRefreshOutLinkCounts
}: {
  appId: string;
  onRefreshOutLinkCounts: () => Promise<unknown>;
}) => {
  const { t } = useSafeTranslation();
  const { Loading, setIsLoading } = useLoading();
  const { feConfigs } = useSystemStore();
  const [editData, setEditData] = useState<Omit<OutLinkEditType, 'app'>>();
  const [isEdit, setIsEdit] = useState(false);
  const [loginOutLinkId, setLoginOutLinkId] = useState<string>();

  const {
    data: shareChatList = [],
    loading: isFetching,
    runAsync: refetch
  } = useRequest(() => getShareChatList({ appId, type: PublishChannelEnum.wechat }), {
    manual: false,
    refreshDeps: [appId]
  });

  const { runAsync: onDelShareChat, loading: isDeleting } = useRequest(
    async (id: string) => {
      await delShareChatById(id);
      void Promise.all([refetch(), onRefreshOutLinkCounts()]);
    },
    {
      successToast: t('common:delete_success'),
      errorToast: t('common:delete_failed')
    }
  );

  const connectionErrors: Record<WechatConnectionErrorType, string> = {
    invalid_url: t('publish:wechat.error.invalid_url'),
    private_address: t('publish:wechat.error.private_address'),
    request_failed: t('publish:wechat.error.request_failed'),
    session_expired: t('publish:wechat.error.session_expired')
  };

  const renderStatus = (app: WechatOutLinkListItemType['app']) => {
    const map: Record<typeof app.status, { colorSchema: ColorSchemaType; label: string }> = {
      online: { colorSchema: 'green', label: t('publish:wechat.status.online') },
      offline: { colorSchema: 'gray', label: t('publish:wechat.status.offline') },
      error: { colorSchema: 'red', label: t('publish:wechat.status.error') },
      [UNKNOWN_ENUM_VALUE]: { colorSchema: 'gray', label: t('common:UnKnow') }
    };
    const cfg = map[app.status] ?? map[UNKNOWN_ENUM_VALUE];
    const errorTip = app.errorReason ? connectionErrors[app.errorReason] : undefined;

    if (!errorTip) {
      return <MyTag colorSchema={cfg.colorSchema}>{cfg.label}</MyTag>;
    }

    return (
      <MyTooltip label={errorTip}>
        <MyTag colorSchema={cfg.colorSchema} cursor={'pointer'}>
          {cfg.label}
          <MyIcon name={'help'} w={'13px'} ml={1} />
        </MyTag>
      </MyTooltip>
    );
  };

  return (
    <Box
      h={'100%'}
      minH={0}
      minW={0}
      display={'flex'}
      flexDirection={'column'}
      overflow={'hidden'}
      position={'relative'}
      p={6}
    >
      <Flex flexShrink={0} justifyContent={'space-between'}>
        <Flex alignItems={'center'}>
          <Box color={'myGray.900'} fontWeight={'medium'} fontSize={'lg'}>
            {t('publish:wechat.title')}
          </Box>
          {feConfigs?.docUrl && (
            <Link
              href={getDocPath('/guide/build/publish/wechat')}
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
        <Button
          variant={'primary'}
          size={['sm', 'md']}
          leftIcon={<MyIcon name={'common/addLight'} w="1.25rem" color="white" />}
          {...(shareChatList.length >= 10
            ? { isDisabled: true, title: t('common:core.app.share.Amount limit tip') }
            : {})}
          onClick={() => {
            setEditData(defaultOutLinkForm as any);
            setIsEdit(false);
          }}
        >
          {t('common:add_new')}
        </Button>
      </Flex>

      <FixedTableContainer mt={3} flex={'1 1 0'} h={0} maxH="none">
        <Table variant={'simple'} w={'100%'} fontSize={'sm'}>
          <Thead>
            <Tr>
              <Th>{t('app:list_filter.creator')}</Th>
              <Th>{t('common:Name')}</Th>
              <Th>{t('publish:wechat.status')}</Th>
              <Th>{t('common:support.outlink.Usage points')}</Th>
              <Th>{t('common:last_use_time')}</Th>
              <Th>{t('common:Action')}</Th>
            </Tr>
          </Thead>
          <Tbody>
            {shareChatList.map((item) => (
              <Tr key={item._id}>
                <Td>{item.sourceMember ? <UserBox sourceMember={item.sourceMember} /> : '-'}</Td>
                <Td>{item.name}</Td>
                <Td>{renderStatus(item.app)}</Td>
                <Td>{Math.round(item.usagePoints)}</Td>
                <Td>
                  {item.lastTime ? t(formatTimeToChatTime(item.lastTime)) : t('common:un_used')}
                </Td>
                <Td display={'flex'} alignItems={'center'}>
                  {item.app.status === UNKNOWN_ENUM_VALUE ? null : item.app.isBound &&
                    item.app.status === 'online' ? (
                    <Button
                      size={'sm'}
                      mr={3}
                      variant={'whiteBase'}
                      onClick={async () => {
                        setIsLoading(true);
                        try {
                          await POST({
                            url: '/support/outLink/wechat/logout',
                            data: {
                              outLinkId: item._id
                            }
                          });
                          refetch();
                        } finally {
                          setIsLoading(false);
                        }
                      }}
                    >
                      {t('publish:wechat.logout')}
                    </Button>
                  ) : (
                    <Button
                      size={'sm'}
                      mr={3}
                      {...(item.app.isBound
                        ? { variant: 'whitePrimary' }
                        : { colorScheme: 'green' })}
                      onClick={() => {
                        setLoginOutLinkId(item._id);
                      }}
                    >
                      {item.app.isBound ? t('publish:wechat.relogin') : t('publish:wechat.login')}
                    </Button>
                  )}
                  <MyMenu
                    strategy="fixed"
                    Button={
                      <IconButton
                        icon={<MyIcon name={'more'} w={'14px'} />}
                        name={'more'}
                        variant={'whitePrimary'}
                        size={'sm'}
                        aria-label={'more'}
                      />
                    }
                    menuList={[
                      {
                        children: [
                          {
                            label: t('common:Edit'),
                            icon: 'edit',
                            onClick: () => {
                              setEditData({
                                _id: item._id,
                                name: item.name,
                                limit: item.limit,
                                defaultResponse: item.defaultResponse,
                                immediateResponse: item.immediateResponse
                              });
                              setIsEdit(true);
                            }
                          },
                          {
                            label: t('common:Delete'),
                            icon: 'delete',
                            onClick: () => onDelShareChat(item._id)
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

      {editData && (
        <WechatEditModal
          appId={appId}
          defaultData={editData}
          isEdit={isEdit}
          onCreate={() => Promise.all([refetch(), onRefreshOutLinkCounts()])}
          onEdit={() => refetch()}
          onClose={() => setEditData(undefined)}
        />
      )}

      {loginOutLinkId && (
        <QRLoginModal
          outLinkId={loginOutLinkId}
          onSuccess={() => {
            refetch();
            setLoginOutLinkId(undefined);
          }}
          onClose={() => setLoginOutLinkId(undefined)}
        />
      )}

      <Loading loading={isFetching || isDeleting} fixed={false} />
    </Box>
  );
};

export default React.memo(Wechat);
