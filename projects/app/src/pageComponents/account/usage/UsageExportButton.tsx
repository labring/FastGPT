import React from 'react';
import { Button, type ButtonProps } from '@chakra-ui/react';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';
import { usageLabels, UsageSourceMap } from '@fastgpt/global/support/wallet/usage/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import type { UsageFilterController } from './useUsageFilterController';

export const usageColumns = [
  i18nT('common:user.Time'),
  i18nT('account_usage:member'),
  i18nT('account_usage:user_type'),
  i18nT('account_usage:related_object'),
  i18nT('account_usage:token_length'),
  i18nT('account_usage:total_points')
];

const projectNameKeys = [
  i18nT('common:core.app.Question Guide'),
  i18nT('common:support.wallet.usage.Audio Speech'),
  i18nT('common:support.wallet.usage.Whisper'),
  i18nT('common:support.wallet.usage.Optimize Prompt'),
  i18nT('common:support.wallet.usage.Code Copilot'),
  i18nT('account_usage:pdf_enhanced_parse'),
  i18nT('account_usage:embedding_index'),
  i18nT('account_usage:qa'),
  i18nT('account_usage:dataset_search'),
  i18nT('account_usage:search_test'),
  i18nT('common:core.dataset.training.Auto mode'),
  i18nT('common:core.module.template.ai_chat')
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
          appNameMap: {
            ...Object.fromEntries(projectNameKeys.map((key) => [key, t(key)])),
            // 历史记录中的这三个项目名没有 common 命名空间。
            'core.app.Question Guide': t('common:core.app.Question Guide'),
            'support.wallet.usage.Whisper': t('common:support.wallet.usage.Whisper'),
            'core.dataset.training.Auto mode': t('common:core.dataset.training.Auto mode')
          },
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
