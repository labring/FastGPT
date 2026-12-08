import React, { useCallback, useMemo } from 'react';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useRouter } from 'next/router';
import { useUserStore } from '@/web/support/user/useUserStore';
import { useConfirm } from '@fastgpt/web/hooks/useConfirm';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import SecondaryNavigationContainer, {
  type SecondaryNavigationTab
} from '@/pageComponents/common/SecondaryNavigationContainer';
import { usePendingLeaveCount } from '@/web/support/user/team/usePendingLeaveCount';
import { clearToken } from '@/web/support/user/auth';

export enum TabEnum {
  'info' = 'info',
  'usage' = 'usage',
  'bill' = 'bill',
  'inform' = 'inform',
  'setting' = 'setting',
  'thirdParty' = 'thirdParty',
  'individuation' = 'individuation',
  'apikey' = 'apikey',
  'loginout' = 'loginout',
  'team' = 'team',
  'model' = 'model',
  'customDomain' = 'customDomain'
}

const AccountContainer = ({
  children,
  isLoading
}: {
  children: React.ReactNode;
  isLoading?: boolean;
}) => {
  const { t } = useSafeTranslation();
  const { userInfo, setUserInfo } = useUserStore();
  const { feConfigs } = useSystemStore();
  const router = useRouter();
  const pendingLeaveCount = usePendingLeaveCount();

  const showThirdPartyTab =
    feConfigs?.show_openai_account === true ||
    feConfigs?.externalProviderWorkflowVariables?.some((item) => item.isOpen) === true;
  const showModelProviderTab = feConfigs.isPlus;

  const currentTab = useMemo(() => {
    return router.pathname.split('/').pop() as TabEnum;
  }, [router.pathname]);

  const primaryTabs: SecondaryNavigationTab<TabEnum>[] = [
    {
      icon: 'support/user/userLight',
      label: t('account:personal_information'),
      value: TabEnum.info
    },
    ...(feConfigs?.isPlus
      ? [
          {
            icon: 'support/user/usersLight',
            label: t('account:team'),
            value: TabEnum.team,
            showDot: pendingLeaveCount > 0
          },
          {
            icon: 'support/usage/usageRecordLight',
            label: t('account:usage_records'),
            value: TabEnum.usage
          }
        ]
      : []),
    ...(feConfigs?.show_pay && userInfo?.team?.permission.hasManagePer
      ? [
          {
            icon: 'support/bill/payRecordLight',
            label: t('account:bills_and_invoices'),
            value: TabEnum.bill
          }
        ]
      : []),
    ...(showThirdPartyTab
      ? [
          {
            icon: 'common/thirdParty',
            label: t('account:third_party'),
            value: TabEnum.thirdParty
          }
        ]
      : []),
    ...(feConfigs.isPlus && feConfigs.customDomain?.enable
      ? [
          {
            icon: 'common/globalLine',
            label: t('account:custom_domain'),
            value: TabEnum.customDomain
          }
        ]
      : []),
    ...(showModelProviderTab
      ? [
          {
            icon: 'common/model',
            label: t('common:model.provider_title'),
            value: TabEnum.model
          }
        ]
      : []),
    ...(userInfo?.team?.permission.hasApikeyCreatePer
      ? [
          {
            icon: 'key',
            label: t('account:api_key'),
            value: TabEnum.apikey
          }
        ]
      : [])
  ];

  const secondaryTabs: SecondaryNavigationTab<TabEnum>[] = [
    ...(feConfigs.isPlus
      ? [
          {
            icon: 'support/user/informLight',
            label: t('account:notifications'),
            value: TabEnum.inform
          }
        ]
      : []),
    {
      icon: 'support/usage/usageRecordLight',
      label: t('account:language'),
      value: TabEnum.setting
    },
    {
      icon: 'support/account/loginoutLight',
      label: t('account:logout'),
      value: TabEnum.loginout
    }
  ];

  const tabList: SecondaryNavigationTab<TabEnum>[] = [
    ...primaryTabs.map((item, index) =>
      index === primaryTabs.length - 1 ? { ...item, dividerAfter: true } : item
    ),
    ...secondaryTabs
  ];

  const { openConfirm, ConfirmModal } = useConfirm({
    content: t('account:confirm_logout')
  });

  const setCurrentTab = useCallback(
    (tab: string) => {
      if (tab === TabEnum.loginout) {
        openConfirm({
          onConfirm: async () => {
            setUserInfo(null);
            await clearToken({ revoke: true })?.catch(() => {});
            router.replace('/login');
          }
        })();
      } else {
        router.replace('/account/' + tab);
      }
    },
    [openConfirm, router, setUserInfo]
  );

  return (
    <SecondaryNavigationContainer
      isLoading={isLoading}
      tabs={tabList}
      value={currentTab}
      onChange={setCurrentTab}
      mobileScrollPositionKey={'account-mobile-navigation'}
    >
      {children}
      <ConfirmModal />
    </SecondaryNavigationContainer>
  );
};

export default AccountContainer;
