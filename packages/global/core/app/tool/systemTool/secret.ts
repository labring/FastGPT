import { getSecretReferenceValue } from '../../../../common/secret/utils';
import { SystemToolSecretInputTypeEnum } from './constants';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 构造新的显式未激活系统工具凭据配置（每次返回独立对象，避免调用方原地修改共享空表）。
 * 持久化为 `{ type: 'manual', value: {} }`，不引入新枚举值也不附加额外顶层字段：
 * - 新版通过 `isUnconfiguredSystemToolInputConfig` 识别为空手动配置（显式未激活态），区别于历史缺省 `undefined`；
 * - 旧版（v4.18.1）在同库滚动升级或回滚期间，执行器落入 `manual` 分支且 `value` 为空（不回退平台密钥、不计系统密钥费），
 *   同时旧版 `workflow-core` 的 `additionalProperties: false` 画布校验器也能正常通过试运行与发布。
 */
export const createUnconfiguredSystemToolInputConfig = () => ({
  type: SystemToolSecretInputTypeEnum.manual,
  value: {} as Record<string, unknown>
});

/**
 * 判断 system_input_config 是否为显式未激活态。
 * 识别 `{ type: 'manual', value: {} }`（v4.18.1 运行时与画布校验双兼容写法），并防御性兼容历史过渡写法。
 */
export const isUnconfiguredSystemToolInputConfig = (value: unknown): boolean => {
  if (!isRecord(value)) return false;
  if (value.type === 'unconfigured') return true;
  if (value.type !== SystemToolSecretInputTypeEnum.manual) return false;
  if (value.unconfigured === true) return true;
  return isRecord(value.value) && Object.keys(value.value).length === 0;
};

/**
 * 统一导出脱敏系统工具凭据配置（简易应用与工作流共用同一契约）：
 * - `system`：保留平台系统密钥模式，清理历史残留的多余 `value`/`secretId`；
 * - `team` / 显式未激活态 / 未知结构：重置为显式未激活态，防止泄露 `secretId` 或导入后回退平台密钥；
 * - `manual`：清除明文与密文值，仅通过 `getSecretReferenceValue` 将合法引用重建为 `{ ref }` 保留。
 */
export const sanitizeSystemToolInputConfigForExport = (
  value: unknown,
  inputList?: Array<{ key: string; inputType?: string }>
): Record<string, unknown> => {
  if (!isRecord(value)) {
    return createUnconfiguredSystemToolInputConfig();
  }
  if (isUnconfiguredSystemToolInputConfig(value)) {
    return createUnconfiguredSystemToolInputConfig();
  }
  if (value.type === SystemToolSecretInputTypeEnum.system) {
    return { type: SystemToolSecretInputTypeEnum.system };
  }
  if (value.type === SystemToolSecretInputTypeEnum.team) {
    return createUnconfiguredSystemToolInputConfig();
  }
  if (value.type === SystemToolSecretInputTypeEnum.manual) {
    const configValue = value.value;
    if (!isRecord(configValue)) {
      return createUnconfiguredSystemToolInputConfig();
    }
    const secretKeys = new Set(
      (inputList ?? []).filter((item) => item.inputType === 'secret').map((item) => item.key)
    );
    const sanitizedEntries = Object.entries(configValue).flatMap(([key, fieldVal]) => {
      if (!secretKeys.has(key)) return [];
      const ref = getSecretReferenceValue(fieldVal);
      return ref ? [[key, { ref }] as const] : [];
    });
    return {
      type: SystemToolSecretInputTypeEnum.manual,
      value: Object.fromEntries(sanitizedEntries)
    };
  }
  return createUnconfiguredSystemToolInputConfig();
};
