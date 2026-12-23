'use client';
import { getLocalDateRange } from '@fastgpt/global/common/time/dateRange';
import React, { useEffect, useMemo, useState } from 'react';
import { useMemoizedFn } from 'ahooks';
import { Flex, Box, Button, useDisclosure } from '@chakra-ui/react';
import {
  teamUsageCategories,
  usageSubcategories,
  usageLabels
} from '@fastgpt/global/support/wallet/usage/constants';
import type { UsageFilterParams } from '@/pageComponents/account/usage/type';
import DateRangePicker, {
  type DateRangeType
} from '@fastgpt/web/components/common/DateRangePicker';
import { addDays } from 'date-fns';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useUserStore } from '@/web/support/user/useUserStore';
import AccountContainer from '@/pageComponents/account/AccountContainer';
import FillRowTabs from '@fastgpt/web/components/common/Tabs/FillRowTabs';
import {
  MultiSelectFilter,
  createMultiSelectFilter,
  SingleSelectFilter,
  useCommonFilterLabels
} from '@fastgpt/web/components/common/TagFilter';
import { useRouter } from 'next/router';
import dynamic from 'next/dynamic';
import {
  accountContentScrollStyles,
  accountPageRootStyles,
  accountTitleTextStyles
} from '@/pageComponents/account/styles';

import UsageTableList from '@/pageComponents/account/usage/UsageTable';
import { type UnitType } from '@/pageComponents/account/usage/type';
import UsageRechargeModal from '@/pageComponents/account/usage/UsageRechargeModal';
import UsageSubjectFilter from '@/pageComponents/account/usage/UsageSubjectFilter';
import { useUsageFilterController } from '@/pageComponents/account/usage/useUsageFilterController';
const UsageDashboard = dynamic(() => import('@/pageComponents/account/usage/Dashboard'));

export enum UsageTabEnum {
  detail = 'detail',
  dashboard = 'dashboard'
}

const UsageTable = () => {
  const { t } = useSafeTranslation();
  const labels = useCommonFilterLabels();
  const { userInfo } = useUserStore();
  const router = useRouter();
  const { usageTab = UsageTabEnum.detail } = router.query as { usageTab: `${UsageTabEnum}` };
  const {
    isOpen: isOpenUsageRecharge,
    onOpen: onOpenUsageRecharge,
    onClose: onCloseUsageRecharge
  } = useDisclosure();

  const [unit] = useState<UnitType>('day');
  const [dateRange, setDateRange] = useState<DateRangeType>(() =>
    getLocalDateRange(addDays(new Date(), -7), new Date())
  );
  const [usageCategory, setUsageCategory] = useState<UsageFilterParams['usageCategory']>();
  const [sourceFilter, setSourceFilter] =
    useState<UsageFilterParams['sourceFilter']>(createMultiSelectFilter());
  const sourceOptions = useMemo(
    () =>
      usageCategory
        ? usageSubcategories[usageCategory].map((value) => ({
            value,
            label: t(usageLabels[value])
          }))
        : [],
    [t, usageCategory]
  );

  const [projectName, setProjectName] = useState<string>('');
  const [inputValue] = useState('');
  const filterParams = useMemo(
    () => ({ dateRange, usageCategory, sourceFilter, projectName, unit }),
    [dateRange, projectName, usageCategory, sourceFilter, unit]
  );
  const controller = useUsageFilterController({
    teamId: userInfo?.team.teamId,
    canManage: userInfo?.team.permission.hasManagePer ?? false,
    filters: filterParams
  });

  const hasActiveSubjectFilter =
    controller.canManageMembers && controller.subjectFilter.ids.length > 0;
  const hasActiveSourceFilter = Boolean(usageCategory);
  const hasActiveFilters = hasActiveSubjectFilter || hasActiveSourceFilter;

  // 仅清空主体与来源筛选项，保留用户当前选择的时间范围。
  const clearFilters = useMemoizedFn(() => {
    if (hasActiveSubjectFilter) {
      controller.clear();
    }
    if (hasActiveSourceFilter) {
      setUsageCategory(undefined);
      setSourceFilter(createMultiSelectFilter());
    }
  });

  const Tabs = useMemo(
    () => (
      <FillRowTabs
        w={['100%', 'auto']}
        size={'sm'}
        scrollPositionKey={'account-usage-tabs'}
        list={[
          { label: t('account_usage:usage_detail'), value: 'detail' },
          { label: t('account_usage:dashboard'), value: 'dashboard' }
        ]}
        value={usageTab}
        onChange={(e) => {
          router.replace({
            query: {
              ...router.query,
              usageTab: e
            }
          });
        }}
      />
    ),
    [router, t, usageTab]
  );

  const Selectors = useMemo(
    () => (
      <Flex
        flexDir={['column', 'row']}
        alignItems={['stretch', 'flex-start']}
        flexWrap="wrap"
        justifyContent={['flex-start', 'flex-end']}
        gap={3}
      >
        <DateRangePicker
          formLabel={t('common:user.Time')}
          w={['100%', 'fit-content']}
          flexShrink={0}
          defaultDate={dateRange}
          dateRange={dateRange}
          onSuccess={setDateRange}
        />
        <UsageSubjectFilter controller={controller} />
        <SingleSelectFilter<UsageFilterParams['usageCategory']>
          title={t('account_usage:source')}
          value={usageCategory}
          options={[
            { value: undefined, label: t('common:All') },
            ...teamUsageCategories.map((value) => ({ value, label: t(usageLabels[value]) }))
          ]}
          onChange={(value) => {
            setUsageCategory(value);
            setSourceFilter(createMultiSelectFilter());
          }}
        />
        {sourceOptions.length > 0 && (
          <MultiSelectFilter
            title={t('account_usage:subcategory')}
            value={sourceFilter}
            onChange={setSourceFilter}
            options={sourceOptions}
            labels={labels}
          />
        )}
      </Flex>
    ),
    [t, dateRange, controller, usageCategory, sourceFilter, sourceOptions, labels]
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      setProjectName(inputValue);
    }, 300);

    return () => clearTimeout(timer);
  }, [inputValue]);

  return (
    <AccountContainer>
      <Flex {...accountPageRootStyles} flexDirection={'column'}>
        <Flex
          display={['none', 'flex']}
          h={'64px'}
          flexShrink={0}
          px={[3, 6]}
          alignItems={'center'}
          borderBottom={'1px solid'}
          borderColor={'myGray.200'}
        >
          <Box as={'h1'} {...accountTitleTextStyles}>
            {t('account:usage_records')}
          </Box>
          <Box flex={1} />
          <Button variant={'whitePrimaryOutline'} onClick={onOpenUsageRecharge}>
            {t('account_usage:plan_usage_status')}
          </Button>
        </Flex>
        <Box
          py={[3, 6]}
          pt={[4, 6]}
          {...accountContentScrollStyles}
          overflowX={['clip', 'hidden']}
          display={'flex'}
          flexDirection={'column'}
        >
          {usageTab === UsageTabEnum.detail && (
            <UsageTableList
              controller={controller}
              Tabs={Tabs}
              Selectors={Selectors}
              onClearFilters={hasActiveFilters ? clearFilters : undefined}
            />
          )}
          {usageTab === UsageTabEnum.dashboard && (
            <UsageDashboard controller={controller} Tabs={Tabs} Selectors={Selectors} />
          )}
        </Box>
        {isOpenUsageRecharge && (
          <UsageRechargeModal
            onClose={onCloseUsageRecharge}
            onPaySuccess={onCloseUsageRecharge}
            title={t('account_usage:plan_usage_status')}
          />
        )}
      </Flex>
    </AccountContainer>
  );
};

export default React.memo(UsageTable);
