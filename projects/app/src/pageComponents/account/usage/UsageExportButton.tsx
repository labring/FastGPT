import React from 'react';
import { Button, type ButtonProps } from '@chakra-ui/react';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';
import { usageLabels, UsageSourceMap } from '@fastgpt/global/support/wallet/usage/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { usageObjectLabels } from './usageObject';
import type { UsageFilterController } from './useUsageFilterController';

export const usageColumns = [
  i18nT('common:user.Time'),
  i18nT('account_usage:member'),
  i18nT('account_usage:category_scene'),
  i18nT('account_usage:related_object'),
  i18nT('account_usage:token_length'),
  i18nT('account_usage:total_points')
];

const UsageExportButton = ({
  controller,
  total,
  ...props
}: { controller: UsageFilterController; total?: number } & ButtonProps) => {
  const { t } = useSafeTranslation();
  return (
    <PopoverConfirm
      Trigger={
        <Button size={'md'} isLoading={controller.exporting} {...props}>
          {t('common:Export')}
        </Button>
      }
      showCancel
      content={
        total === undefined
          ? t('account_usage:export_dashboard_confirm_tip')
          : t('account_usage:export_confirm_tip', { total })
      }
      onConfirm={() =>
        controller.exportUsage({
          appNameMap: Object.fromEntries(
            Array.from(usageObjectLabels, ([name, key]) => [name, t(key)])
          ),
          categoryMap: Object.fromEntries(
            Object.entries(usageLabels).map(([key, label]) => [key, t(label)])
          ),
          sourcesMap: Object.fromEntries(
            Object.entries(UsageSourceMap).map(([key, config]) => [key, { label: t(config.label) }])
          ),
          title: usageColumns.map((key) => t(key)).join(',')
        })
      }
    />
  );
};
export default React.memo(UsageExportButton);
