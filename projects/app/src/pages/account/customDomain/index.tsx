import { FixedTableContainer } from '@fastgpt/web/components/common/FixedTable';
import AccountContainer from '@/pageComponents/account/AccountContainer';
import { deleteCustomDomain, listCustomDomain } from '@/web/support/customDomain/api';
import {
  Box,
  Button,
  Flex,
  Table,
  Tbody,
  Td,
  Th,
  Thead,
  Tr,
  useDisclosure
} from '@chakra-ui/react';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import dynamic from 'next/dynamic';
import { providerMap, customDomainStatusMap } from '@/web/support/customDomain/const';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import EmptyTip from '@fastgpt/web/components/common/EmptyTip';
import MyLoading from '@fastgpt/web/components/common/MyLoading';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { ProviderEnum } from '@fastgpt/global/support/customDomain/type';
import { useState, useMemo } from 'react';
import { useUserStore } from '@/web/support/user/useUserStore';
import { useRouter } from 'next/router';
import Tag from '@fastgpt/web/components/common/Tag';
import {
  accountContentScrollStyles,
  accountPageRootStyles,
  accountTitleTextStyles
} from '@/pageComponents/account/styles';

const CreateCustomDomainModal = dynamic(
  () => import('@/pageComponents/account/customDomain/createModal'),
  { ssr: false }
);

/** unimplemented */
// const DomainVerifyModal = dynamic(
//   () => import('@/pageComponents/account/customDomain/domainVerifyModal')
// );

const CustomDomain = () => {
  const { t } = useSafeTranslation();
  const router = useRouter();
  const { teamPlanStatus } = useUserStore();

  const {
    data: customDomainList,
    refreshAsync: refreshCustomDomainList,
    loading: loadingCustomDomainList
  } = useRequest(listCustomDomain, {
    manual: false
  });
  const {
    isOpen: isOpenCreateModal,
    onOpen: onOpenCreateModal,
    onClose: onCloseCreateModal
  } = useDisclosure();

  // const {
  //   isOpen: isOpenDomainVerify,
  //   onOpen: onOpenDomainVerify,
  //   onClose: onCloseDomainVerify
  // } = useDisclosure();

  const { runAsync: onDelete } = useRequest(deleteCustomDomain, {
    manual: true,
    successToast: t('common:Success'),
    onSuccess: () => refreshCustomDomainList()
  });

  const { ConfirmModal, openConfirm } = useConfirm({
    content: t('account_custom_domain:delete_confirm'),
    type: 'delete'
  });

  const [editDomain, setEditDomain] = useState<
    | {
        domain: string;
        provider: ProviderEnum;
        cnameDomain: string;
      }
    | undefined
  >(undefined);

  // 检查用户是否支持使用自定义域名
  const isSupportCustomDomain = useMemo(() => {
    const plan = teamPlanStatus?.standard;
    if (!plan) return false;

    return !!(plan.customDomain && plan.customDomain > 0);
  }, [teamPlanStatus?.standard]);

  return (
    <>
      <AccountContainer>
        <Flex {...accountPageRootStyles} flexDirection="column">
          <Flex
            h={'64px'}
            flexShrink={0}
            px={[4, 6]}
            alignItems={'center'}
            justifyContent={'space-between'}
            borderBottom={'1px solid'}
            borderColor={'myGray.200'}
          >
            <Box as={'h1'} {...accountTitleTextStyles}>
              {t('account_custom_domain:custom_domain')}
            </Box>
            {isSupportCustomDomain && (
              <Button variant="whitePrimaryOutline" onClick={onOpenCreateModal}>
                {t('common:Add')}
              </Button>
            )}
          </Flex>
          <FixedTableContainer
            maxH="none"
            {...accountContentScrollStyles}
            display="flex"
            flexDirection="column"
            position="relative"
            p={[4, 6]}
            h={['60dvh', 0]}
          >
            {loadingCustomDomainList ? <MyLoading fixed={false} /> : null}
            <Table>
              <Thead>
                <Tr>
                  <Th>{t('account_custom_domain:domain')}</Th>
                  <Th>CNAME</Th>
                  <Th>{t('account_custom_domain:provider')}</Th>
                  <Th>{t('common:Status')}</Th>
                  <Th>{t('common:Action')}</Th>
                </Tr>
              </Thead>
              <Tbody>
                {customDomainList?.map((customDomain) => {
                  const knownProvider =
                    customDomain.provider === UNKNOWN_ENUM_VALUE
                      ? undefined
                      : customDomain.provider;

                  return (
                    <Tr key={customDomain.domain}>
                      <Td>{customDomain.domain}</Td>
                      <Td>{customDomain.cnameDomain}</Td>
                      <Td>{knownProvider ? t(providerMap[knownProvider]) : t('common:UnKnow')}</Td>
                      <Td>
                        {customDomain.status === 'active' ? (
                          <Tag colorSchema="green">{t(customDomainStatusMap.active)}</Tag>
                        ) : customDomain.status === 'inactive' ? (
                          <Tag colorSchema="red">{t(customDomainStatusMap.inactive)}</Tag>
                        ) : (
                          <Tag colorSchema="gray">{t('common:UnKnow')}</Tag>
                        )}
                      </Td>
                      <Td>
                        <Flex gap="2">
                          <Button
                            variant="whiteDanger"
                            onClick={() => {
                              return openConfirm({
                                onConfirm: () => onDelete(customDomain.domain)
                              })();
                            }}
                          >
                            {t('common:Delete')}
                          </Button>
                          {customDomain.status === 'inactive' && knownProvider ? (
                            <Button
                              variant="whitePrimary"
                              onClick={() => {
                                setEditDomain({
                                  domain: customDomain.domain,
                                  provider: knownProvider,
                                  cnameDomain: customDomain.cnameDomain
                                });
                                onOpenCreateModal();
                              }}
                            >
                              {t('common:Edit')}
                            </Button>
                          ) : (
                            <></>
                            // <Button
                            //   variant="whitePrimary"
                            //   onClick={() => {
                            //     setEditDomain(customDomain);
                            //     onOpenDomainVerify();
                            //   }}
                            // >
                            //   {t('account_custom_domain:domain_verify')}
                            // </Button>
                          )}
                        </Flex>
                      </Td>
                    </Tr>
                  );
                })}
              </Tbody>
            </Table>
            {!loadingCustomDomainList && customDomainList?.length === 0 && (
              <Flex flex={'1 0 auto'} minH="400px" alignItems="center" justifyContent="center">
                <EmptyTip
                  text={
                    !isSupportCustomDomain && (
                      <Flex flexDir="column" alignItems="center">
                        <Box>{t('account_custom_domain:upgrade_to_use_custom_domain')}</Box>
                        <Button
                          mt="4"
                          variant="primary"
                          onClick={() => router.push('/price')}
                          size="md"
                        >
                          {t('account_custom_domain:upgrade_plan')}
                        </Button>
                      </Flex>
                    )
                  }
                />
              </Flex>
            )}
          </FixedTableContainer>
        </Flex>
      </AccountContainer>
      <ConfirmModal />
      {isOpenCreateModal && (
        <CreateCustomDomainModal
          onClose={() => {
            onCloseCreateModal();
            refreshCustomDomainList();
            setEditDomain(undefined);
          }}
          type={editDomain ? 'refresh' : 'create'}
          data={editDomain!}
        />
      )}
      {/*{isOpenDomainVerify && editDomain?.domain && (
        <DomainVerifyModal
          domain={editDomain?.domain}
          onClose={() => {
            onCloseDomainVerify();
            setEditDomain(undefined);
          }}
        />
      )}*/}
    </>
  );
};

export default CustomDomain;
