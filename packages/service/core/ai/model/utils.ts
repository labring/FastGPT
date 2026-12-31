import {
  AI_MODEL_CLEARABLE_CONFIG_FIELDS,
  type AIModelClearableConfigField,
  type AIModelConfigPatch
} from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { SystemErrEnum } from '@fastgpt/global/common/error/code/system';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { AIModelDocumentDataType } from '@fastgpt/global/core/ai/model/schema';
import { isProVersion } from '../../../common/system/constants';
import { checkUrlSafety } from '../../../common/system/utils';

export type EditableModelData = Omit<AIModelDocumentDataType, 'model'> & {
  model?: string;
};

/**
 * 生成数据库无关的模型配置替换补丁，清除缺失的可选字段并保护类型、归属和展示顺序。
 * sortOrder 仅由排序接口维护，配置更新即使显式携带该字段也不修改或清除已有 rank。
 */
export const getModelConfigUpdate = (modelData: EditableModelData): AIModelConfigPatch => {
  const {
    type: _type,
    scope: _scope,
    tmbId: _tmbId,
    teamId: _teamId,
    sortOrder: _sortOrder,
    model,
    provider,
    name,
    isActive,
    isUpcomingDeprecation,
    plannedDeprecationAt,
    requestUrl,
    requestAuth,
    testMode,
    pricing,
    config
  } = modelData;

  const set: AIModelConfigPatch['set'] = {
    provider,
    name,
    config
  };

  if (typeof model === 'string') {
    const trimmed = model.trim();
    if (trimmed.length > 0) {
      set.model = trimmed;
    }
  }
  if (isActive !== undefined) {
    set.isActive = isActive;
  }
  if (isUpcomingDeprecation !== undefined) {
    set.isUpcomingDeprecation = isUpcomingDeprecation;
  }
  if (plannedDeprecationAt !== undefined) {
    set.plannedDeprecationAt = plannedDeprecationAt;
  }

  const clearableValues: Record<AIModelClearableConfigField, unknown> = {
    requestUrl,
    requestAuth,
    testMode,
    pricing
  };

  const unset: AIModelClearableConfigField[] = [];
  for (const field of AI_MODEL_CLEARABLE_CONFIG_FIELDS) {
    const value = clearableValues[field];
    const isEmptyRequestConfig =
      (field === 'requestUrl' || field === 'requestAuth') &&
      typeof value === 'string' &&
      value.trim().length === 0;

    if (!(field in modelData) || value === undefined || isEmptyRequestConfig) {
      unset.push(field);
    } else if (field === 'requestUrl') {
      set.requestUrl = requestUrl;
    } else if (field === 'requestAuth') {
      set.requestAuth = requestAuth;
    } else if (field === 'testMode') {
      set.testMode = testMode;
    } else if (field === 'pricing') {
      set.pricing = pricing;
    }
  }

  return {
    set,
    unset
  };
};

/**
 * 团队私有模型不允许配置测试模式、下架预警等运营字段；
 * 自定义请求地址与鉴权 (requestUrl/requestAuth) 作为升级过渡期能力保留。
 * 返回剔除这些字段后的新对象，不修改入参。
 */
export const sanitizeTeamModelData = <
  T extends Pick<
    AIModelDocumentDataType,
    'testMode' | 'tmbId' | 'teamId' | 'isUpcomingDeprecation' | 'plannedDeprecationAt'
  >
>(
  modelData: T
) => {
  const { testMode, tmbId, teamId, isUpcomingDeprecation, plannedDeprecationAt, ...rest } =
    modelData;
  return rest;
};

/** 团队私有模型与渠道是商业版功能；停用时拒绝管理入口，系统模型不受此开关限制。 */
export const assertTeamModelEnabled = async () => {
  if (!isProVersion()) throw SystemErrEnum.commercialFeature;
  if (getSystemInstanceConfig().feature.enableTeamModel === false)
    throw ModelErrEnum.teamModelDisabled;
};

/**
 * 团队模型自定义端点的写入前校验。
 * 空值表示不配置端点，直接放行；其余情况复用统一的 URL 安全检查
 * （合法 URL、http/https、命中内网/云元数据时拒绝）。
 */
export const assertTeamModelRequestUrlSafe = async (modelData: {
  requestUrl?: unknown;
}): Promise<void> => {
  if (typeof modelData.requestUrl !== 'string') return;
  const requestUrl = modelData.requestUrl.trim();
  if (!requestUrl) return;

  try {
    await checkUrlSafety(requestUrl, 'requestUrl');
  } catch (error) {
    throw new UserError(error instanceof Error ? error.message : String(error));
  }
};
