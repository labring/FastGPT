import { ModerationSecretMaskedValue } from '@fastgpt/global/core/plugin/moderation/constants';
import {
  decryptPluginSecrets,
  encryptPluginSecrets,
  extractPluginSecretKeys,
  hasConfiguredPluginSecretValue,
  maskPluginSecrets,
  mergePluginSecretsForUpdate
} from '../secretUtils';

/**
 * 从插件声明的 JSON Schema `secretSchema` 中提取密钥字段名。
 *
 * 审查插件的配置是扁平一层（不嵌套），因此只看顶层 `properties`。
 * 带 `isSecret: true` 的字段需要加密存储和脱敏展示，其余字段（如策略 ID）按普通配置处理。
 */
export const getModerationSecretKeys = (secretSchema?: unknown): Set<string> =>
  extractPluginSecretKeys(secretSchema);

/**
 * 将前端提交的配置值与已保存的配置合并。
 *
 * 密钥字段的特殊处理：
 * - 传入脱敏占位值：保留已保存的密文，不拿掩码覆盖真实密钥
 * - 传入空值：删除该字段（用户主动清空）
 * - 传入真实值：交给调用方用 `encryptModerationSecrets` 加密
 */
export const mergeModerationSecretsForUpdate = ({
  incoming,
  existing,
  secretKeys
}: {
  incoming?: Record<string, unknown> | null;
  existing?: Record<string, unknown> | null;
  secretKeys: Set<string>;
}): Record<string, unknown> =>
  mergePluginSecretsForUpdate({
    incoming,
    existing,
    secretKeys,
    maskedValue: ModerationSecretMaskedValue
  });

/**
 * 将密钥字段加密，非密钥字段保留原值。
 *
 * 已经加密过的值（`{ secret }` 结构且 secret 非空）不再重复加密，避免二次加密。
 */
export const encryptModerationSecrets = ({
  secretsVal,
  secretKeys,
  encrypt
}: {
  secretsVal?: Record<string, unknown> | null;
  secretKeys: Set<string>;
  encrypt: (plain: string) => string;
}): Record<string, unknown> | undefined =>
  encryptPluginSecrets({
    secrets: secretsVal,
    secretKeys,
    encrypt
  });

/**
 * 管理接口的读取视图：密钥字段替换为脱敏占位值，绝不返回明文或密文。
 *
 * 非密钥字段（如策略 ID、接入点）原样返回，因为它们是用户需要看到并编辑的配置。
 */
export const maskModerationSecrets = ({
  secretsVal,
  secretKeys
}: {
  secretsVal?: Record<string, unknown> | null;
  secretKeys: Set<string>;
}): Record<string, unknown> | undefined =>
  maskPluginSecrets({
    secrets: secretsVal,
    secretKeys,
    maskedValue: ModerationSecretMaskedValue
  });

/** A saved empty configuration is valid for credential-free plugins; secret plugins still need a credential. */
export const hasConfiguredModerationSecrets = ({
  secretsVal,
  secretKeys = new Set()
}: {
  secretsVal?: Record<string, unknown> | null;
  secretKeys?: Set<string>;
}): boolean => {
  if (!secretsVal) return false;
  // 若插件声明了密钥字段，则至少包含一个有效的密钥字段
  if (secretKeys.size > 0) {
    return [...secretKeys].some((key) => hasConfiguredPluginSecretValue(secretsVal[key]));
  }
  // Credential-free plugins may intentionally use only their schema defaults.
  return true;
};

/**
 * 运行时使用的配置值：解开密钥字段的密文。
 *
 * 只在服务端内部调用（实际发起审查前），结果不得写入日志或返回给前端。
 * 解密失败时回退为空字符串，避免一个坏字段让整个插件不可用。
 */
export const decryptModerationSecrets = ({
  secretsVal,
  secretKeys,
  decrypt
}: {
  secretsVal?: Record<string, unknown> | null;
  secretKeys: Set<string>;
  decrypt: (cipher: string) => string;
}): Record<string, unknown> | undefined =>
  decryptPluginSecrets({
    secrets: secretsVal,
    secretKeys,
    decrypt,
    maskedValue: ModerationSecretMaskedValue
  });
