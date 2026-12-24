import { createHash } from 'node:crypto';
import { ExternalDatasetSecretMaskedValue } from '@fastgpt/global/core/dataset/constants';
import type { ExternalDatasetConfigType } from '@fastgpt/global/core/dataset/type';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { isHttpUrl } from '@fastgpt/global/common/string/url';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import {
  decryptPluginSecrets,
  encryptPluginSecrets,
  extractPluginSecretKeys,
  hasConfiguredPluginSecretValue,
  isPluginSecretCipherObject,
  maskPluginSecrets,
  mergePluginSecretsForUpdate
} from '../../plugin/secretUtils';

const TARGET_ENDPOINT_KEY_PATTERN = /(?:url|endpoint|host|origin|domain|server)/i;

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

  const properties = isPlainRecord(secretSchema)
    ? (secretSchema.properties as Record<string, { format?: unknown }> | undefined)
    : undefined;
  if (properties?.[key]?.format === 'uri') return true;

  return (
    (typeof existingValue === 'string' && isHttpUrl(existingValue)) ||
    (typeof incomingValue === 'string' && isHttpUrl(incomingValue))
  );
};

const canonicalizeNonSecretValue = (value: unknown, isEndpoint: boolean): unknown => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || trimmed === ExternalDatasetSecretMaskedValue) return undefined;
    return isEndpoint ? trimmed.replace(/\/+$/, '') : trimmed;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => canonicalizeNonSecretValue(item, false))
      .filter((item) => item !== undefined);
  }
  if (isPlainRecord(value)) {
    if (isPluginSecretCipherObject(value)) return undefined;
    const sortedEntries = Object.keys(value)
      .sort()
      .map((k) => [k, canonicalizeNonSecretValue(value[k], false)])
      .filter(([, v]) => v !== undefined);
    return sortedEntries.length > 0 ? Object.fromEntries(sortedEntries) : undefined;
  }
  return undefined;
};

/**
 * 基于外部知识库的非敏感目标身份（`pluginId`、`source`、`remoteDatasetId` 与剔除全部密钥后的连接目标配置）
 * 计算确定性 SHA-256 指纹，用于绑定历史引用快照并在 `getExternalQuoteSource` 代理前防止管理员改绑目标后的跨目标错读。
 * 严禁将任何明文凭据、密文对象或脱敏占位符纳入指纹计算。
 */
export const buildExternalDatasetTargetFingerprint = ({
  config,
  secretSchema
}: {
  config?: ExternalDatasetConfigType | null;
  secretSchema?: unknown;
}): string => {
  const pluginId = config?.pluginId?.trim() || '';
  const source = config?.source?.trim() || 'system';
  const remoteDatasetId = config?.remoteDatasetId?.trim() || '';
  const secretKeys = getExternalDatasetSecretKeys(secretSchema);

  const nonSecretConfig: Record<string, unknown> = {};
  if (config?.secrets && typeof config.secrets === 'object') {
    for (const key of Object.keys(config.secrets).sort()) {
      if (secretKeys.has(key)) continue;
      const rawValue = config.secrets[key];
      if (isPluginSecretCipherObject(rawValue)) continue;
      const normalized = canonicalizeNonSecretValue(
        rawValue,
        isTargetEndpointField({
          key,
          existingValue: rawValue,
          incomingValue: rawValue,
          secretSchema
        })
      );
      if (normalized !== undefined) {
        nonSecretConfig[key] = normalized;
      }
    }
  }

  const canonicalPayload = JSON.stringify({
    v: 1,
    pluginId,
    source,
    remoteDatasetId,
    nonSecretConfig
  });
  return `v1:${createHash('sha256').update(canonicalPayload).digest('hex').slice(0, 32)}`;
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
export const getExternalDatasetSupportedInputKeys = (inputSchema?: unknown): Set<string> =>
  isPlainRecord(inputSchema) && isPlainRecord(inputSchema.properties)
    ? new Set(Object.keys(inputSchema.properties))
    : new Set(['query']);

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

/** 按插件 `secretSchema.required` 校验必填项是否齐全。 */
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
  };
  if (!Array.isArray(schema.required)) return;

  const missing: string[] = [];
  for (const key of schema.required) {
    if (typeof key !== 'string') continue;
    if (!hasConfiguredPluginSecretValue(secrets?.[key])) {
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
