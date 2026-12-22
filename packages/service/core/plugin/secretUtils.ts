/**
 * 插件扁平单层 `secretSchema` 密钥配置的共享加解密、脱敏与合并工具。
 * 供内容审查插件（moderation）与第三方知识库插件（externalDataset）复用，确保密钥语义一致。
 */

export const PLUGIN_SECRET_MASKED_VALUE = '******';

/** 从插件单层 JSON Schema `secretSchema` 中提取 `isSecret: true` 的字段名集合。 */
export const extractPluginSecretKeys = (secretSchema?: unknown): Set<string> => {
  if (!secretSchema || typeof secretSchema !== 'object') return new Set();

  const properties = (secretSchema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== 'object') return new Set();

  return new Set(
    Object.entries(properties as Record<string, unknown>).flatMap(([key, field]) => {
      if (!field || typeof field !== 'object') return [];
      return (field as { isSecret?: unknown }).isSecret === true ? [key] : [];
    })
  );
};

/** 校验配置字段是否已有有效值（兼容加密对象 `{ secret }` 结构）。 */
export const hasConfiguredPluginSecretValue = (value: unknown): boolean => {
  if (value === undefined || value === null || value === '') return false;

  if (typeof value === 'object' && 'secret' in (value as object)) {
    const secret = (value as { secret?: unknown }).secret;
    return typeof secret === 'string' && secret.length > 0;
  }

  return true;
};

/**
 * 将前端提交的配置与既有配置合并：
 * - 密钥字段传入脱敏占位值：保留既有密文，不拿掩码覆盖真实密钥；
 * - 传入空值（`undefined` / `null` / `''`）：删除该字段；
 * - 传入新值：交给后续加密步骤处理。
 */
export const mergePluginSecretsForUpdate = ({
  incoming,
  existing,
  secretKeys,
  maskedValue = PLUGIN_SECRET_MASKED_VALUE
}: {
  incoming?: Record<string, unknown> | null;
  existing?: Record<string, unknown> | null;
  secretKeys: Set<string>;
  maskedValue?: string;
}): Record<string, unknown> => {
  if (incoming === null || incoming === undefined) return { ...(existing ?? {}) };

  const result: Record<string, unknown> = { ...(existing ?? {}) };

  Object.entries(incoming).forEach(([key, value]) => {
    if (secretKeys.has(key) && value === maskedValue) {
      const existingValue = existing?.[key];
      if (hasConfiguredPluginSecretValue(existingValue)) {
        result[key] = existingValue;
      } else {
        delete result[key];
      }
      return;
    }

    if (value === undefined || value === null || value === '') {
      delete result[key];
      return;
    }

    result[key] = value;
  });

  return result;
};

/** 加密 `secretKeys` 中标记的字段，已加密 `{ secret }` 结构直接透传避免二次加密。 */
export const encryptPluginSecrets = ({
  secrets,
  secretKeys,
  encrypt
}: {
  secrets?: Record<string, unknown> | null;
  secretKeys: Set<string>;
  encrypt: (plain: string) => string;
}): Record<string, unknown> | undefined => {
  if (!secrets) return undefined;

  return Object.fromEntries(
    Object.entries(secrets).flatMap(([key, value]) => {
      if (!secretKeys.has(key)) return [[key, value]];
      if (value === undefined || value === null || value === '') return [];

      if (typeof value === 'object' && 'secret' in (value as object)) {
        const secret = (value as { secret?: unknown }).secret;
        if (typeof secret === 'string' && secret.length > 0) return [[key, value]];
        return [];
      }

      return [[key, { secret: encrypt(String(value)) }]];
    })
  );
};

/**
 * 面向前端读取视图的脱敏处理：密钥字段替换为占位符，非密钥字段原样保留。
 * 当 `maskCipherObjectsFallback` 为 true 时，即便 schema 缺失也会脱敏 `{ secret }` 密文结构。
 */
export const maskPluginSecrets = ({
  secrets,
  secretKeys,
  maskedValue = PLUGIN_SECRET_MASKED_VALUE,
  maskCipherObjectsFallback = false
}: {
  secrets?: Record<string, unknown> | null;
  secretKeys: Set<string>;
  maskedValue?: string;
  maskCipherObjectsFallback?: boolean;
}): Record<string, unknown> | undefined => {
  if (!secrets) return undefined;

  return Object.fromEntries(
    Object.entries(secrets).map(([key, value]) => {
      const isSecretBySchema = secretKeys.has(key) && hasConfiguredPluginSecretValue(value);
      const isSecretCipherObject =
        maskCipherObjectsFallback &&
        typeof value === 'object' &&
        value !== null &&
        'secret' in value;

      return [key, isSecretBySchema || isSecretCipherObject ? maskedValue : value];
    })
  );
};

/**
 * 服务端调用插件前解开密文；不得写入日志或透传给前端。
 * - `allowPlainSecretStrings`: 允许未落库前的临时明文直接透传（如新建前的 validate / listDatasets）；
 * - `decryptCipherObjectsFallback`: schema 变更或缺失时也尝试解开 `{ secret }` 结构，避免透传密文对象。
 */
export const decryptPluginSecrets = ({
  secrets,
  secretKeys,
  decrypt,
  maskedValue = PLUGIN_SECRET_MASKED_VALUE,
  allowPlainSecretStrings = false,
  decryptCipherObjectsFallback = false
}: {
  secrets?: Record<string, unknown> | null;
  secretKeys: Set<string>;
  decrypt: (cipher: string) => string;
  maskedValue?: string;
  allowPlainSecretStrings?: boolean;
  decryptCipherObjectsFallback?: boolean;
}): Record<string, unknown> | undefined => {
  if (!secrets) return undefined;

  return Object.fromEntries(
    Object.entries(secrets).flatMap(([key, value]) => {
      if (!secretKeys.has(key)) {
        if (
          decryptCipherObjectsFallback &&
          typeof value === 'object' &&
          value !== null &&
          'secret' in value
        ) {
          const cipher = (value as { secret?: unknown }).secret;
          if (typeof cipher === 'string' && cipher.length > 0) {
            try {
              return [[key, decrypt(cipher)]];
            } catch {
              return [];
            }
          }
          return [];
        }
        return [[key, value]];
      }

      if (value === maskedValue) return [];
      if (allowPlainSecretStrings && typeof value === 'string') return [[key, value]];
      if (typeof value !== 'object' || value === null || !('secret' in value)) return [];

      const secret = (value as { secret?: unknown }).secret;
      if (typeof secret !== 'string' || secret.length === 0) return [];

      try {
        return [[key, decrypt(secret)]];
      } catch {
        return [];
      }
    })
  );
};
