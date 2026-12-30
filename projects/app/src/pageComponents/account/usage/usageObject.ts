import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { UsageListItemResponseType } from '@fastgpt/global/openapi/support/wallet/usage/api';

const objectKeys = [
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

// 旧版的三个系统对象名缺少 common 命名空间，列表、详情与导出共用同一份映射。
export const usageObjectLabels = new Map<string, string>([
  ...objectKeys.map((key) => [key, key] as const),
  ['core.app.Question Guide', i18nT('common:core.app.Question Guide')],
  ['support.wallet.usage.Whisper', i18nT('common:support.wallet.usage.Whisper')],
  ['core.dataset.training.Auto mode', i18nT('common:core.dataset.training.Auto mode')]
]);

/** 优先展示对象快照，仅翻译历史记录中已知的系统对象名。 */
export const formatUsageObject = (
  { relatedObjectName, relatedObjectType, appName }: UsageListItemResponseType,
  translate: (key: string) => string
) => {
  if (relatedObjectName) return relatedObjectName;
  if (relatedObjectType) return '—';
  const label = usageObjectLabels.get(appName);
  return label ? translate(label) : appName || '—';
};
