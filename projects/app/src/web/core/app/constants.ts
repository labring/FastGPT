import { DEFAULT_OUT_LINK_QPM } from '@fastgpt/global/support/outLink/constant';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { type AppDetailType } from '@fastgpt/global/core/app/type';
import type {
  DingtalkAppType,
  FeishuAppType,
  OutLinkEditType
} from '@fastgpt/global/support/outLink/type';
import { AppPermission } from '@fastgpt/global/support/permission/app/controller';
export const defaultApp: AppDetailType = {
  _id: '',
  name: 'AI',
  type: AppTypeEnum.simple,
  avatar: '/icon/logo.svg',
  intro: '',
  updateTime: new Date(),
  nodes: [],
  chatConfig: {},
  teamId: '',
  tmbId: '',
  edges: [],
  version: 'v2',
  permission: new AppPermission(),
  inheritPermission: false
};

export const defaultOutLinkForm: Omit<OutLinkEditType, 'app'> = {
  name: '',
  showRunningStatus: true,
  showSkillReferences: false,
  showCite: false,
  showFullText: false,
  canDownloadSource: false,
  limit: {
    QPM: DEFAULT_OUT_LINK_QPM,
    maxUsagePoints: -1
  }
};

export const defaultFeishuOutLinkForm: OutLinkEditType<FeishuAppType> = {
  name: '',
  limit: {
    QPM: DEFAULT_OUT_LINK_QPM,
    maxUsagePoints: -1
  }
};

export const defaultDingtalkOutlinkForm: OutLinkEditType<DingtalkAppType> = {
  name: '',
  limit: {
    QPM: DEFAULT_OUT_LINK_QPM,
    maxUsagePoints: -1
  }
};

// 表单提交会聚焦第一个错误字段，覆盖主题默认的蓝色焦点样式，保留可见的错误和焦点指示。
export const publishFormStyles = {
  '& [aria-invalid="true"]:focus': {
    borderColor: 'red.600',
    boxShadow: '0 0 0 2.4px rgba(244, 69, 46, 0.15)'
  }
};

/** 必填文本不能只含空白，避免提交时 trim 后才被接口拒绝。 */
export const requiredTextRules = { required: true, pattern: /\S/ };

// 微信积分可清空，只有空串表示未填。纯空白不能被 Number 转成有效的 0。
const parseLimitNumber = (value: unknown) => {
  if (value === '' || value === undefined) return undefined;
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() ? Number(value) : NaN;
};

/** 必填限额将非法输入交给表单的 required 拦截，显式 0 仍由字段范围判定。 */
export const parseRequiredLimitNumber = (value: unknown) => {
  const number = parseLimitNumber(value);
  return Number.isFinite(number) ? number : undefined;
};

export const maxUsagePointsRules = {
  required: true,
  min: -1,
  max: 10000000,
  setValueAs: parseLimitNumber,
  validate: (value: unknown) => value === undefined || Number.isFinite(value)
};

export enum TTSTypeEnum {
  none = 'none',
  web = 'web',
  model = 'model'
}

export const workflowStartNodeId = 'workflowStartNodeId';
