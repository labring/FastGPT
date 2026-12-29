import type { SystemInstanceConfigScopeKey } from '@fastgpt/global/common/system/config/schema';
import { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';
import { get } from 'lodash-es';

const uploadPaths = {
  resource: ['uploadFileMaxSize', 'uploadFileMaxAmount'],
  commercial: Object.values(StandardSubLevelEnum).flatMap((level) => [
    `subPlans.standard.${level}.maxUploadFileSize`,
    `subPlans.standard.${level}.maxUploadFileCount`
  ])
};

/** 仅兼容库内历史配置。读取保留无法修复的值供管理员处理，迁移时按路径报告错误。 */
export const getStoredUploadLimitPatch = ({
  domain,
  overrides,
  strict = false
}: {
  domain: SystemInstanceConfigScopeKey;
  overrides: unknown;
  strict?: boolean;
}) => {
  const patch: Record<string, number> = {};
  if (domain !== 'resource' && domain !== 'commercial') return patch;

  for (const path of uploadPaths[domain]) {
    const value: unknown = get(overrides, path);
    if (value === undefined || (domain === 'commercial' && value === null)) continue;
    if (typeof value !== 'number' || value < 0 || !Number.isSafeInteger(Math.round(value))) {
      if (strict) throw new Error(`Invalid system_instance_configs.${domain}.${path}`);
      continue;
    }
    // 系统配置必须为正整数，不能让小于 0.5 的限制回退到默认的 1000。套餐的 0 则表示继承。
    const rounded = Math.max(domain === 'resource' ? 1 : 0, Math.round(value));
    if (rounded !== value) patch[path] = rounded;
  }
  return patch;
};
