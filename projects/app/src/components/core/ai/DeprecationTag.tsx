import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import {
  formatDeprecationDate,
  getDeprecationDaysRemaining
} from '@fastgpt/global/core/ai/model/deprecation';
import type { MyModelItemType } from '@fastgpt/global/openapi/core/ai/model/api';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import MyTag from '@fastgpt/web/components/common/Tag';
import { useTranslation } from 'next-i18next';
import React from 'react';
import TestModeBetaTag from './TestModeBetaTag';

/** 选择器只展示预警短标签，旧预警没有对应日期时不提供时间提示。 */
const DeprecationTag = ({
  size = 'md',
  plannedDeprecationAt
}: Pick<MyModelItemType, 'plannedDeprecationAt'> & { size?: 'sm' | 'md' }) => {
  const { t } = useTranslation();
  const sizeProps = size === 'sm' ? { fontSize: '10px', px: '8px', py: '4px' } : {};

  const tag = (
    <MyTag as="span" type={'fill'} colorSchema={'lightRed'} {...sizeProps}>
      {t('common:model.upcoming_deprecation')}
    </MyTag>
  );
  if (!plannedDeprecationAt) return tag;
  return (
    <MyTooltip
      label={t('common:model.deprecation_tip', {
        date: formatDeprecationDate(plannedDeprecationAt)
      })}
    >
      {tag}
    </MyTooltip>
  );
};

/** 管理和账号列表从登记时显示日期，停用、预警和 Beta 三种标签互斥。 */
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
    if (model.isActive === false) {
      return (
        <MyTag colorSchema="gray" fontSize="10px">
          {t('config_model:replace_inactive')}
        </MyTag>
      );
    }
    if (model.plannedDeprecationAt && getDeprecationDaysRemaining(model.plannedDeprecationAt) > 0) {
      return (
        <MyTag type="fill" colorSchema="lightRed" fontSize="10px" px={2} flexShrink={0}>
          {t('common:model.deprecation_date', {
            date: formatDeprecationDate(model.plannedDeprecationAt)
          })}
        </MyTag>
      );
    }
    if (model.isUpcomingDeprecation) return <DeprecationTag size="sm" />;
  }
  return model.testMode ? <TestModeBetaTag /> : null;
};

export default React.memo(DeprecationTag);
