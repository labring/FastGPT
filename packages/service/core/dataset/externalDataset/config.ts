import { ExternalDatasetSecretMaskedValue } from '@fastgpt/global/core/dataset/constants';
import type { ExternalDatasetConfigType } from '@fastgpt/global/core/dataset/type';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  decryptPluginSecrets,
  encryptPluginSecrets,
  extractPluginSecretKeys,
  hasConfiguredPluginSecretValue,
  maskPluginSecrets,
  mergePluginSecretsForUpdate
} from '../../plugin/secretUtils';

const TARGET_ENDPOINT_KEY_PATTERN = /(?:url|endpoint|host|origin|domain|server)/i;
const HTTP_URL_PREFIX_PATTERN = /^https?:\/\//i;

const isTargetEndpointField = ({
  key,
  existingValue,
  incomingValue,
  secretSchema
}: {
  key: string;
  existingValue: unknown;
  incomingValue: unknown;
  secretSchema?: unknown;
}): boolean => {
  if (TARGET_ENDPOINT_KEY_PATTERN.test(key)) return true;

  const properties =
    secretSchema && typeof secretSchema === 'object'
      ? (secretSchema as { properties?: Record<string, { format?: unknown }> }).properties
      : undefined;
  if (properties?.[key]?.format === 'uri') return true;

  return (
    (typeof existingValue === 'string' && HTTP_URL_PREFIX_PATTERN.test(existingValue.trim())) ||
    (typeof incomingValue === 'string' && HTTP_URL_PREFIX_PATTERN.test(incomingValue.trim()))
  );
};

const normalizeTargetValue = (value: unknown): string => {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim().replace(/\/+$/, '');
  return String(value);
};

/**
 * 从第三方知识库插件单层 `secretSchema` 中提取需要加密/脱敏的密钥字段名。
 */
export const getExternalDatasetSecretKeys = (secretSchema?: unknown): Set<string> =>
  extractPluginSecretKeys(secretSchema);

/** 从 `inputSchema` 中提取插件声明支持的标准检索入参名集合。 */
export const getExternalDatasetSupportedInputKeys = (inputSchema?: unknown): Set<string> => {
  if (!inputSchema || typeof inputSchema !== 'object') return new Set(['query']);
  const properties = (inputSchema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== 'object') return new Set(['query']);

  return new Set(Object.keys(properties as Record<string, unknown>));
};

/**
 * 将前端提交的配置与已保存的密文配置合并：
 * - 传入脱敏占位符 `******`：保留既有密文，不拿掩码覆盖真实密钥；
 * - 传入空值：删除该字段；
 * - 传入新值：交给 `encryptExternalDatasetSecrets` 加密。
 *
 * 安全不变量（目标地址绑定）：若修改了任一目标服务地址/端点字段（如 `baseUrl`、`endpoint`、`validateEndpoint`），
 * 严禁通过 `******` 占位符或省略字段来复用既有密文，防止协作者将解密后的旧密钥外发到攻击者服务器。
 */
export const mergeExternalDatasetSecretsForUpdate = ({
  incoming,
  existing,
  secretKeys,
  secretSchema
}: {
  incoming?: Record<string, unknown> | null;
  existing?: Record<string, unknown> | null;
  secretKeys: Set<string>;
  secretSchema?: unknown;
}): Record<string, unknown> => {
  if (incoming === null || incoming === undefined) return { ...(existing ?? {}) };

  const merged = mergePluginSecretsForUpdate({
    incoming,
    existing,
    secretKeys,
    maskedValue: ExternalDatasetSecretMaskedValue
  });

  if (existing && secretKeys.size > 0) {
    const allKeys = new Set([...Object.keys(existing), ...Object.keys(incoming)]);
    const targetEndpointChanged = [...allKeys].some((key) => {
      if (secretKeys.has(key)) return false;
      const existingValue = existing[key];
      const nextValue = merged[key];
      if (
        !isTargetEndpointField({
          key,
          existingValue,
          incomingValue: nextValue,
          secretSchema
        })
      ) {
        return false;
      }
      return normalizeTargetValue(existingValue) !== normalizeTargetValue(nextValue);
    });

    if (targetEndpointChanged) {
      // 检查是否仍有任一既有密文被沿用（无论是通过 ****** 占位符还是省略字段继承）
      const reusedExistingSecret = [...secretKeys].some((key) => {
        const existingValue = existing[key];
        if (!hasConfiguredPluginSecretValue(existingValue)) return false;
        const incomingValue = incoming[key];
        const isExplicitlyCleared =
          incomingValue === '' ||
          incomingValue === null ||
          (key in incoming && incomingValue === undefined);
        const isExplicitlyReplaced =
          typeof incomingValue === 'string' &&
          incomingValue.length > 0 &&
          incomingValue !== ExternalDatasetSecretMaskedValue;
        return !isExplicitlyCleared && !isExplicitlyReplaced;
      });

      if (reusedExistingSecret) {
        throw new UserConfigError(
          'Re-enter secret credentials when changing the external dataset target URL or endpoint',
          i18nT('dataset:external_dataset_secret_reentry_required')
        );
      }
    }
  }

  return merged;
};

/** 加密 `isSecret: true` 字段，已加密结构 `{ secret }` 跳过避免二次加密。 */
export const encryptExternalDatasetSecrets = ({
  secrets,
  secretKeys,
  encrypt
}: {
  secrets?: Record<string, unknown> | null;
  secretKeys: Set<string>;
  encrypt: (plain: string) => string;
}): Record<string, unknown> | undefined =>
  encryptPluginSecrets({
    secrets,
    secretKeys,
    encrypt
  });

/** 前端读视图脱敏：密文字段替换为占位符，非密文配置原样返回。 */
export const maskExternalDatasetSecrets = ({
  secrets,
  secretKeys
}: {
  secrets?: Record<string, unknown> | null;
  secretKeys: Set<string>;
}): Record<string, unknown> | undefined =>
  maskPluginSecrets({
    secrets,
    secretKeys,
    maskedValue: ExternalDatasetSecretMaskedValue,
    maskCipherObjectsFallback: true
  });

/** 仅在服务端发起插件调用前解开密文；不得写入日志或透传给前端。 */
export const decryptExternalDatasetSecrets = ({
  secrets,
  secretKeys,
  decrypt
}: {
  secrets?: Record<string, unknown> | null;
  secretKeys: Set<string>;
  decrypt: (cipher: string) => string;
}): Record<string, unknown> | undefined =>
  decryptPluginSecrets({
    secrets,
    secretKeys,
    decrypt,
    maskedValue: ExternalDatasetSecretMaskedValue,
    allowPlainSecretStrings: true,
    decryptCipherObjectsFallback: true
  });

/** 按插件 `secretSchema.required` 校验必填项是否齐全（有 default 的字段允许缺省）。 */
export const assertRequiredExternalDatasetSecrets = ({
  secrets,
  secretSchema
}: {
  secrets?: Record<string, unknown> | null;
  secretSchema?: unknown;
}) => {
  if (!secretSchema || typeof secretSchema !== 'object') return;
  const schema = secretSchema as {
    required?: unknown;
    properties?: Record<string, { default?: unknown }>;
  };
  if (!Array.isArray(schema.required)) return;

  const missing: string[] = [];
  for (const key of schema.required) {
    if (typeof key !== 'string') continue;
    const fieldDef = schema.properties?.[key];
    const hasDefault = fieldDef && fieldDef.default !== undefined;
    if (!hasDefault && !hasConfiguredPluginSecretValue(secrets?.[key])) {
      missing.push(key);
    }
  }

  if (missing.length > 0) {
    throw new UserConfigError(
      `Missing required external dataset configuration fields: ${missing.join(', ')}`,
      i18nT('dataset:external_dataset_missing_config')
    );
  }
};

/** 对完整 `externalDatasetConfig` 执行脱敏，用于所有返回给前端的接口。 */
export const sanitizeExternalDatasetConfigForClient = ({
  config,
  secretSchema
}: {
  config?: ExternalDatasetConfigType | null;
  secretSchema?: unknown;
}): ExternalDatasetConfigType | undefined => {
  if (!config) return undefined;
  const secretKeys = getExternalDatasetSecretKeys(secretSchema);
  return {
    ...config,
    ...(config.secrets
      ? { secrets: maskExternalDatasetSecrets({ secrets: config.secrets, secretKeys }) }
      : {})
  };
};
