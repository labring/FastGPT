import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type {
  OpsPerfEventReasonRead,
  OpsPerfEventStatusRead
} from '@fastgpt/global/common/opsPerf/type';
import type { ColorSchemaType } from '@fastgpt/web/components/common/Tag';

export type OpsPerfEventReasonMeta = {
  labelKey: string;
  color: ColorSchemaType;
};

export type OpsPerfEventStatusMeta = {
  labelKey: string;
  colorSchema: ColorSchemaType;
  durationColor: string;
};

/** 单处收敛单点事件留痕原因展示元数据，跨版本未知值安全回退为「未知」灰色标签。 */
export const getOpsPerfEventReasonMeta = (
  reason: OpsPerfEventReasonRead
): OpsPerfEventReasonMeta => {
  switch (reason) {
    case 'error':
      return { labelKey: i18nT('admin:ops_perf_reason_error'), color: 'red' };
    case 'degraded':
      return { labelKey: i18nT('admin:ops_perf_reason_degraded'), color: 'yellow' };
    case 'sample':
      return { labelKey: i18nT('admin:ops_perf_reason_sample'), color: 'blue' };
    case 'unknown':
    default:
      return { labelKey: i18nT('common:UnKnow'), color: 'gray' };
  }
};

/** 单处收敛单次检索执行状态展示元数据，跨版本未知状态安全回退为灰色「未知」避免误标绿色正常。 */
export const getOpsPerfEventStatusMeta = (
  status: OpsPerfEventStatusRead
): OpsPerfEventStatusMeta => {
  switch (status) {
    case 'error':
      return {
        labelKey: i18nT('admin:ops_perf_status_error'),
        colorSchema: 'red',
        durationColor: 'red.600'
      };
    case 'degraded':
      return {
        labelKey: i18nT('admin:ops_perf_status_degraded'),
        colorSchema: 'yellow',
        durationColor: 'orange.600'
      };
    case 'ok':
      return {
        labelKey: i18nT('admin:ops_perf_status_ok'),
        colorSchema: 'green',
        durationColor: 'myGray.900'
      };
    case 'unknown':
    default:
      return {
        labelKey: i18nT('common:UnKnow'),
        colorSchema: 'gray',
        durationColor: 'myGray.900'
      };
  }
};
