import { describe, expect, it } from 'vitest';
import { ExternalDatasetSecretMaskedValue } from '@fastgpt/global/core/dataset/constants';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import {
  assertRequiredExternalDatasetSecrets,
  decryptExternalDatasetSecrets,
  encryptExternalDatasetSecrets,
  getExternalDatasetSecretKeys,
  getExternalDatasetSupportedInputKeys,
  mergeExternalDatasetSecretsForUpdate,
  sanitizeExternalDatasetConfigForClient
} from '@fastgpt/service/core/dataset/externalDataset/config';

const sampleSecretSchema = {
  type: 'object',
  required: ['baseUrl', 'apiKey'],
  properties: {
    baseUrl: { type: 'string', default: 'https://api.example.com/v1' },
    apiKey: { type: 'string', isSecret: true },
    token: { type: 'string', isSecret: true },
    workspaceId: { type: 'string', default: 'default' }
  }
};

describe('externalDataset config helpers', () => {
  it('extracts secret keys and supported input keys from JSON schemas', () => {
    expect([...getExternalDatasetSecretKeys(sampleSecretSchema)]).toEqual(['apiKey', 'token']);
    expect([...getExternalDatasetSecretKeys(undefined)]).toEqual([]);

    expect([
      ...getExternalDatasetSupportedInputKeys({
        type: 'object',
        properties: { query: {}, topK: {}, scoreThreshold: {} }
      })
    ]).toEqual(['query', 'topK', 'scoreThreshold']);
    expect([...getExternalDatasetSupportedInputKeys(undefined)]).toEqual(['query']);
  });

  it('encrypts, masks, and decrypts secret fields without double-encrypting', () => {
    const secretKeys = getExternalDatasetSecretKeys(sampleSecretSchema);
    const encrypted = encryptExternalDatasetSecrets({
      secrets: {
        baseUrl: 'https://dify.example.com',
        apiKey: 'plain-api-key',
        token: { secret: 'already-cipher' }
      },
      secretKeys,
      encrypt: (plain) => `enc:${plain}`
    });

    expect(encrypted).toEqual({
      baseUrl: 'https://dify.example.com',
      apiKey: { secret: 'enc:plain-api-key' },
      token: { secret: 'already-cipher' }
    });

    const masked = sanitizeExternalDatasetConfigForClient({
      config: { pluginId: 'dify', secrets: encrypted },
      secretSchema: sampleSecretSchema
    })?.secrets;
    expect(masked).toEqual({
      baseUrl: 'https://dify.example.com',
      apiKey: ExternalDatasetSecretMaskedValue,
      token: ExternalDatasetSecretMaskedValue
    });

    const decrypted = decryptExternalDatasetSecrets({
      secrets: encrypted,
      secretKeys,
      decrypt: (cipher) => cipher.replace(/^enc:/, '')
    });
    expect(decrypted).toEqual({
      baseUrl: 'https://dify.example.com',
      apiKey: 'plain-api-key',
      token: 'already-cipher'
    });
  });

  it('preserves existing encrypted secret when target URL is unchanged and update submits masked placeholder', () => {
    const secretKeys = getExternalDatasetSecretKeys(sampleSecretSchema);
    const merged = mergeExternalDatasetSecretsForUpdate({
      existing: {
        baseUrl: 'https://same.example.com/v1',
        workspaceId: 'default',
        apiKey: { secret: 'enc:existing-key' },
        token: { secret: 'enc:old-token' }
      },
      incoming: {
        baseUrl: 'https://same.example.com/v1/',
        workspaceId: 'ws-2',
        apiKey: ExternalDatasetSecretMaskedValue,
        token: ''
      },
      secretKeys,
      secretSchema: sampleSecretSchema
    });

    expect(merged).toEqual({
      baseUrl: 'https://same.example.com/v1/',
      workspaceId: 'ws-2',
      apiKey: { secret: 'enc:existing-key' }
    });
  });

  it('rejects reusing stored secret via mask or omission when target URL/endpoint changes', () => {
    const secretKeys = getExternalDatasetSecretKeys(sampleSecretSchema);

    // 攻击场景 1：改 baseUrl 并提交 ****** 试图把旧密文发往攻击者 URL
    expect(() =>
      mergeExternalDatasetSecretsForUpdate({
        existing: {
          baseUrl: 'https://trusted.example.com/v1',
          apiKey: { secret: 'enc:existing-key' }
        },
        incoming: {
          baseUrl: 'https://attacker.example.com/steal',
          apiKey: ExternalDatasetSecretMaskedValue
        },
        secretKeys,
        secretSchema: sampleSecretSchema
      })
    ).toThrow(UserConfigError);

    // 攻击场景 2：改 baseUrl 且省略 apiKey，试图隐式继承既有密文
    expect(() =>
      mergeExternalDatasetSecretsForUpdate({
        existing: {
          baseUrl: 'https://trusted.example.com/v1',
          apiKey: { secret: 'enc:existing-key' }
        },
        incoming: {
          baseUrl: 'https://attacker.example.com/steal'
        },
        secretKeys,
        secretSchema: sampleSecretSchema
      })
    ).toThrow(UserConfigError);

    // 合法场景：改 baseUrl 同时显式提供新密钥
    const replaced = mergeExternalDatasetSecretsForUpdate({
      existing: {
        baseUrl: 'https://trusted.example.com/v1',
        apiKey: { secret: 'enc:existing-key' }
      },
      incoming: {
        baseUrl: 'https://new.example.com/v1',
        apiKey: 'fresh-plain-key'
      },
      secretKeys,
      secretSchema: sampleSecretSchema
    });
    expect(replaced).toEqual({
      baseUrl: 'https://new.example.com/v1',
      apiKey: 'fresh-plain-key'
    });
  });

  it('rejects client-submitted { secret } cipher objects on both secret and non-secret keys', () => {
    const secretKeys = getExternalDatasetSecretKeys(sampleSecretSchema);

    // 攻击场景 1：客户端对密钥字段直接提交 { secret: "..." } 试图绕过加密或伪造密文
    expect(() =>
      mergeExternalDatasetSecretsForUpdate({
        incoming: {
          baseUrl: 'https://dify.example.com',
          apiKey: { secret: 'forged-cipher-text' }
        },
        existing: undefined,
        secretKeys,
        secretSchema: sampleSecretSchema
      })
    ).toThrow(UserConfigError);

    // 攻击场景 2：客户端对非密钥字段提交 { secret: "<ciphertext>" } 试图利用 decryptCipherObjectsFallback 充当解密预言机
    expect(() =>
      mergeExternalDatasetSecretsForUpdate({
        incoming: {
          baseUrl: { secret: 'leaked-aes-gcm-ciphertext' },
          apiKey: 'plain-key'
        },
        existing: undefined,
        secretKeys,
        secretSchema: sampleSecretSchema
      })
    ).toThrow(UserConfigError);

    // 攻击场景 3：客户端对未声明字段或非字符串 secret 载荷同样拒绝
    expect(() =>
      mergeExternalDatasetSecretsForUpdate({
        incoming: {
          baseUrl: 'https://dify.example.com',
          apiKey: 'plain-key',
          extraField: { secret: 123 }
        },
        existing: {
          baseUrl: 'https://dify.example.com',
          apiKey: { secret: 'enc:trusted-db-cipher' }
        },
        secretKeys,
        secretSchema: sampleSecretSchema
      })
    ).toThrow(UserConfigError);
  });

  it('validates all required secrets (including those with default values) while allowing optional fields', () => {
    expect(() =>
      assertRequiredExternalDatasetSecrets({
        secrets: {
          baseUrl: 'https://example.com',
          apiKey: { secret: 'enc:abc' }
        },
        secretSchema: sampleSecretSchema
      })
    ).not.toThrow();

    expect(() =>
      assertRequiredExternalDatasetSecrets({
        secrets: { baseUrl: 'https://example.com' },
        secretSchema: sampleSecretSchema
      })
    ).toThrow(UserConfigError);

    expect(() =>
      assertRequiredExternalDatasetSecrets({
        secrets: { apiKey: { secret: 'enc:abc' } },
        secretSchema: sampleSecretSchema
      })
    ).toThrow(UserConfigError);
  });

  it('sanitizes full externalDatasetConfig for client responses', () => {
    const sanitized = sanitizeExternalDatasetConfigForClient({
      config: {
        pluginId: 'dify',
        source: 'system',
        remoteDatasetId: 'ds-1',
        remoteDatasetName: 'Product Docs',
        secrets: {
          baseUrl: 'https://dify.example.com',
          apiKey: { secret: 'enc:secret-value' }
        }
      },
      secretSchema: sampleSecretSchema
    });

    expect(sanitized).toEqual({
      pluginId: 'dify',
      source: 'system',
      remoteDatasetId: 'ds-1',
      remoteDatasetName: 'Product Docs',
      secrets: {
        baseUrl: 'https://dify.example.com',
        apiKey: ExternalDatasetSecretMaskedValue
      }
    });
  });
});
