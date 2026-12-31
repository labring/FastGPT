import { i18nT } from '../../../common/i18n/utils';
export const usageObjectKeys = [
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

const systemNames = new Set<string>(usageObjectKeys);

/** 仅翻译标记过的系统名称，用户快照即使与系统键同名也按原文展示。 */
export const formatUsageObject = (
  {
    relatedObjectName,
    relatedObjectNameIsKey
  }: {
    relatedObjectName?: string;
    relatedObjectNameIsKey?: boolean;
  },
  translate: (key: string) => string
) => {
  if (!relatedObjectName) return '—';
  return relatedObjectNameIsKey && systemNames.has(relatedObjectName)
    ? translate(relatedObjectName)
    : relatedObjectName;
};

export const usageObjectSnapshot = (name: string) => ({
  relatedObjectName: name,
  ...(systemNames.has(name) ? { relatedObjectNameIsKey: true } : {})
});
