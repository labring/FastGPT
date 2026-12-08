import { SystemToolSecretMaskedValue } from '@fastgpt/global/core/app/tool/systemTool/constants';
import {
  getSecretCipherValue,
  getSecretReferenceValue,
  isSecretValueConfigured
} from '@fastgpt/global/common/secret/utils';
import { type InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import { normalizeToolInputValue } from '@fastgpt/global/core/app/tool/systemTool/codec';
import { decryptSecretValue, encryptSecretValue } from '../../../../common/secret/utils';

type SecretsVal = Record<string, unknown>;

const isMaskedValue = (value: unknown) => value === SystemToolSecretMaskedValue;

/** 管理员表单允许提交原始标量；仅在此边界包装明文，凭据识别仍由统一解析器负责。 */
const normalizeSystemToolSecret = (value: unknown) => {
  if (isMaskedValue(value)) return undefined;
  const normalized = normalizeToolInputValue({ value, inputType: 'input' });
  if (normalized && 'value' in normalized) {
    return { value: String(normalized.value) };
  }
  return normalized;
};

/** 从插件 secret schema 生成需要加密的字段集合。 */
export const getSystemToolSecretKeys = (inputList?: InputConfigType[]) =>
  new Set((inputList ?? []).filter((item) => item.inputType === 'secret').map((item) => item.key));

/** 将管理员提交的系统密钥字段加密，并保留未编辑的已有字段。 */
export const encryptSystemToolSecrets = ({
  secretsVal,
  existingSecretsVal,
  secretKeys
}: {
  secretsVal?: SecretsVal | null;
  existingSecretsVal?: SecretsVal;
  secretKeys: Set<string>;
}) => {
  if (secretsVal === null || secretsVal === undefined) return secretsVal;

  // 合并补丁后逐项处理；masked 读取旧值，每项只归一化一次，省略的历史明文也会加密。
  return Object.fromEntries(
    Object.entries({ ...existingSecretsVal, ...secretsVal }).flatMap(([key, value]) => {
      if (!secretKeys.has(key)) {
        if (
          Object.hasOwn(secretsVal, key) &&
          (value === null || value === undefined || value === '')
        ) {
          return [];
        }
        // 工具版本移除旧密文字段或 schema 缺失时，编辑页可能回传脱敏占位符；保留既有密文，避免覆写为字面量占位符。
        if (Object.hasOwn(secretsVal, key) && isMaskedValue(value)) {
          const existingValue = existingSecretsVal?.[key];
          if (existingValue === undefined || isMaskedValue(existingValue)) {
            return [];
          }
          return [[key, existingValue]];
        }
        return [[key, value]];
      }
      if (value === '' && Object.hasOwn(secretsVal, key)) return [];

      const isMasked = isMaskedValue(value);
      const secretValue = normalizeSystemToolSecret(isMasked ? existingSecretsVal?.[key] : value);
      if (!secretValue || (isMasked && !isSecretValueConfigured(secretValue))) return [];
      return [[key, encryptSecretValue(secretValue)]];
    })
  );
};

/** 管理员详情只返回已配置标记，禁止把系统密钥明文或密文回传给前端。 */
export const maskSystemToolSecrets = ({
  secretsVal,
  secretKeys
}: {
  secretsVal?: SecretsVal;
  secretKeys: Set<string>;
}) => {
  if (!secretsVal) return secretsVal;

  return Object.fromEntries(
    Object.entries(secretsVal).map(([key, value]) => {
      if (!secretKeys.has(key)) {
        // 即使 schema 加载失败或字段已被新版本移除，也绝不把持久化密文对象回传给客户端。
        if (getSecretCipherValue(value) !== undefined) {
          return [key, isSecretValueConfigured(value) ? SystemToolSecretMaskedValue : ''];
        }
        return [key, value];
      }
      const secretValue = normalizeSystemToolSecret(value);
      return [
        key,
        isSecretValueConfigured(secretValue) && !getSecretReferenceValue(secretValue)
          ? SystemToolSecretMaskedValue
          : (secretValue ?? '')
      ];
    })
  );
};

/** runtime 使用的系统密钥值，解密新格式并保留非密钥字段。 */
export const decryptSystemToolSecrets = (secretsVal?: SecretsVal) => {
  if (!secretsVal) return secretsVal;

  return Object.fromEntries(
    Object.entries(secretsVal).flatMap(([key, value]) => {
      if (isMaskedValue(value)) return [];
      try {
        return [[key, decryptSecretValue(value)]];
      } catch {
        // 系统工具保留历史容错策略；解码和协议判断仍复用通用实现。
        return [[key, '']];
      }
    })
  );
};
