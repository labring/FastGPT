import { decryptSecret, encryptSecret } from './aes256gcm';
import {
  isMaskedSecretValue,
  isRawSecretCipherValue,
  isSecretValueConfigured,
  parseSecretValue,
  type SecretValueReferenceResolver
} from '@fastgpt/global/common/secret/utils';
import type { SecretValueType, StoreSecretValueType } from '@fastgpt/global/common/secret/type';
import { HeaderSecretTypeEnum, SecretMaskedValue } from '@fastgpt/global/common/secret/constants';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';

const CLIENT_SECRET_CIPHERTEXT_ERROR =
  'Encrypted secret ciphertext is not accepted from client requests';
export const UNRESOLVED_MASKED_SECRET_ERROR = i18nT('app:saved_secret_unavailable_reenter');

/** 将历史或持久化凭据归一化为可复用的加密结构，确保旧明文不会原样泄露或重用为明文。 */
const toPersistedSecretValue = (previousValue: unknown): SecretValueType | undefined => {
  const previous = parseSecretValue(previousValue);
  if (!previous || 'ref' in previous || !isSecretValueConfigured(previous)) {
    return undefined;
  }
  if ('secret' in previous) {
    return previous.secret === SecretMaskedValue ? undefined : { secret: previous.secret };
  }
  return { secret: encryptSecret(previous.value) };
};

/**
 * 解析客户端提交的单个凭据：
 * - 拒绝非占位的真实密文；
 * - 收到占位标记时仅从服务端已有记录回填真密文，找不到时按策略清空或报错；
 * - 明文与引用保留原语义。
 */
export const resolveClientSecretValue = ({
  value,
  previousValue,
  onUnresolvedMask = 'clear'
}: {
  value: unknown;
  previousValue?: unknown;
  onUnresolvedMask?: 'clear' | 'throw';
}): { resolved: unknown; usedStoredSecret: boolean } => {
  const secretValue = parseSecretValue(value);
  if (!secretValue) {
    return { resolved: value, usedStoredSecret: false };
  }
  if ('ref' in secretValue) {
    return { resolved: secretValue, usedStoredSecret: false };
  }
  if (isRawSecretCipherValue(secretValue)) {
    throw new UserConfigError(CLIENT_SECRET_CIPHERTEXT_ERROR);
  }
  if (isMaskedSecretValue(secretValue)) {
    const persisted = toPersistedSecretValue(previousValue);
    if (persisted) {
      return { resolved: persisted, usedStoredSecret: true };
    }
    if (onUnresolvedMask === 'throw') {
      throw new UserConfigError(UNRESOLVED_MASKED_SECRET_ERROR);
    }
    return { resolved: { value: '' }, usedStoredSecret: false };
  }
  if ('secret' in secretValue) {
    return { resolved: { value: '' }, usedStoredSecret: false };
  }
  return { resolved: secretValue, usedStoredSecret: false };
};

/**
 * 解析客户端提交的凭据表（如 headerSecret）：
 * - 拒绝任意真实密文；
 * - 占位项逐 key 从服务端已有凭据表回填；
 * - 返回是否复用了服务端已存凭据，供调用方做目标地址绑定校验。
 */
export const resolveClientStoreSecretValue = ({
  storeSecret,
  previousStoreSecret,
  onUnresolvedMask = 'clear'
}: {
  storeSecret?: StoreSecretValueType;
  previousStoreSecret?: StoreSecretValueType;
  onUnresolvedMask?: 'clear' | 'throw';
}): { resolved: StoreSecretValueType; usedStoredSecret: boolean } => {
  if (!storeSecret) {
    return { resolved: {}, usedStoredSecret: false };
  }

  let usedStoredSecret = false;
  const resolvedEntries: [string, SecretValueType][] = [];

  for (const [key, rawValue] of Object.entries(storeSecret)) {
    const { resolved, usedStoredSecret: entryUsedStored } = resolveClientSecretValue({
      value: rawValue,
      previousValue: previousStoreSecret?.[key],
      onUnresolvedMask
    });
    if (entryUsedStored) {
      usedStoredSecret = true;
    }
    const parsed = parseSecretValue(resolved);
    if (!parsed) continue;
    // 复制节点等场景下找不到对应历史密文时，清空该请求头条目而不是保留空占位。
    if (isMaskedSecretValue(rawValue) && !entryUsedStored) {
      continue;
    }
    resolvedEntries.push([key, parsed]);
  }

  return {
    resolved: Object.fromEntries(resolvedEntries),
    usedStoredSecret
  };
};

/** 解码静态凭据；引用保留为规范 wrapper，普通标量和业务对象原样透传。 */
export const decryptSecretValue = (value: unknown) => {
  const secretValue = parseSecretValue(value);
  if (!secretValue) return value;
  if ('value' in secretValue) return secretValue.value;
  if ('secret' in secretValue) {
    return secretValue.secret === SecretMaskedValue ? '' : decryptSecret(secretValue.secret);
  }
  return secretValue;
};

/** 读取静态 wrapper 或工作流 ref；ref 缺少工作流上下文时显式失败。 */
export const resolveSecretValue = ({
  value,
  resolveReference
}: {
  value: unknown;
  resolveReference?: SecretValueReferenceResolver;
}) => {
  const secretValue = parseSecretValue(value);
  if (secretValue && 'ref' in secretValue) {
    if (!resolveReference) {
      throw new Error('Secret reference requires workflow context');
    }
    const resolvedValue = resolveReference(secretValue.ref);
    if (resolvedValue === undefined) {
      throw new Error(`Secret reference ${JSON.stringify(secretValue.ref)} resolved to undefined`);
    }
    return resolvedValue;
  }

  return decryptSecretValue(secretValue ?? value);
};

/** 静态明文统一在这里加密；空值保持未配置，密文和引用均不重复加密，禁止持久化脱敏占位符。 */
export const encryptSecretValue = (value: SecretValueType): SecretValueType => {
  const secretValue = parseSecretValue(value);
  if (!secretValue) return value;
  if (isMaskedSecretValue(secretValue)) {
    throw new UserConfigError(UNRESOLVED_MASKED_SECRET_ERROR);
  }
  if (!('value' in secretValue) || secretValue.value === '') return secretValue;
  return { secret: encryptSecret(secretValue.value) };
};

/** 保存已确认的凭据表；每项共用明文加密、密文保留及引用保留规则。 */
export const storeSecretValue = (storeSecret: StoreSecretValueType = {}): StoreSecretValueType => {
  return Object.fromEntries(
    Object.entries(storeSecret).map(([key, value]) => {
      return [key, encryptSecretValue(value)];
    })
  );
};

/** 解析鉴权凭据表，忽略非法或空项；引用须提供工作流上下文并解析为字符串。 */
export const getSecretValue = ({
  storeSecret,
  resolveReference
}: {
  storeSecret?: StoreSecretValueType;
  resolveReference?: SecretValueReferenceResolver;
}): Record<string, string> => {
  if (!storeSecret) return {};

  return Object.entries(storeSecret).reduce((acc: Record<string, string>, [key, val]) => {
    const secretValue = parseSecretValue(val);
    if (!secretValue) return acc;
    const actualValue = resolveSecretValue({ value: secretValue, resolveReference });

    if (typeof actualValue !== 'string') {
      throw new Error(`Secret header ${key || '<empty>'} must resolve to a string`);
    }

    // Filter out empty values to avoid invalid headers
    if (!actualValue || !key) {
      return acc;
    }

    if (key === HeaderSecretTypeEnum.Bearer) {
      acc['Authorization'] = `Bearer ${actualValue}`;
    } else if (key === HeaderSecretTypeEnum.Basic) {
      acc['Authorization'] = `Basic ${actualValue}`;
    } else {
      acc[key] = actualValue;
    }

    return acc;
  }, {});
};
