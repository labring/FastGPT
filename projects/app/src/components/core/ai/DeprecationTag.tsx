import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { formatDeprecationDate } from '@fastgpt/global/core/ai/model/deprecation';
import type { MyModelItemType } from '@fastgpt/global/openapi/core/ai/model/api';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyTag from '@fastgpt/web/components/common/Tag';
import { useTranslation } from 'next-i18next';
import React from 'react';
import TestModeBetaTag from './TestModeBetaTag';

/** 菜单项键盘聚焦时显示下架日，旧预警沿用短标签。 */
const DeprecationTag = ({
  size = 'md',
  plannedDeprecationAt
}: Pick<MyModelItemType, 'plannedDeprecationAt'> & { size?: 'sm' | 'md' }) => {
  const { t } = useTranslation();
  const tagProps = {
    as: 'span',
    type: 'fill',
    colorSchema: 'lightRed',
    ...(size === 'sm' ? { fontSize: '10px', px: '8px', py: '4px' } : {})
  } as const;
  const warning = t('common:model.upcoming_deprecation');
  if (!plannedDeprecationAt) return <MyTag {...tagProps}>{warning}</MyTag>;

  const date = formatDeprecationDate(plannedDeprecationAt);
  return (
    <MyTooltip label={t('common:model.deprecation_tip', { date })}>
      <MyTag
        {...tagProps}
        sx={{
          '& > time': { display: 'none' },
          // 焦点由外层菜单项接收。两段文案占用同一格，方向键切换时菜单宽度不变。
          '[role="menuitem"] &': {
            display: 'inline-grid',
            justifyItems: 'center',
            '& > *': { gridArea: '1 / 1' },
            '& > time': { display: 'block', visibility: 'hidden' }
          },
          '[role="menuitem"]:focus-visible & > span': { visibility: 'hidden' },
          '[role="menuitem"]:focus-visible & > time': { visibility: 'visible' }
        }}
      >
        <span>{warning}</span>
        <time dateTime={date}>{t('common:model.deprecation_date', { date })}</time>
      </MyTag>
    </MyTooltip>
  );
};

/** 列表沿用模型开关，日期只决定预警文案。 */
export const ModelTableStatusTag = ({
  model
}: {
  model: Partial<
    Pick<
      MyModelItemType,
      'scope' | 'isActive' | 'isUpcomingDeprecation' | 'plannedDeprecationAt' | 'testMode'
    >
  >;
}) => {
  const { t } = useTranslation();
  if (model.scope === ModelScopeEnum.system) {
    if (!model.isActive) {
      return (
        <MyTag colorSchema="gray" fontSize="10px">
          {t('config_model:replace_inactive')}
        </MyTag>
      );
    }
    if (model.isUpcomingDeprecation) {
      if (!model.plannedDeprecationAt) return <DeprecationTag size="sm" />;
      return (
        <MyTag type="fill" colorSchema="lightRed" fontSize="10px" px={2} flexShrink={0}>
          {t('common:model.deprecation_date', {
            date: formatDeprecationDate(model.plannedDeprecationAt)
          })}
        </MyTag>
      );
    }
  }
  return model.testMode ? <TestModeBetaTag /> : null;
};

export default React.memo(DeprecationTag);
