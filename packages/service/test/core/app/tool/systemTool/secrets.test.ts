import { assert, describe, expect, it } from 'vitest';
import { SystemToolSecretMaskedValue } from '@fastgpt/global/core/app/tool/systemTool/constants';
import { encryptSecret } from '@fastgpt/service/common/secret/aes256gcm';
import {
  decryptSystemToolSecrets,
  encryptSystemToolSecrets,
  getSystemToolSecretKeys,
  maskSystemToolSecrets
} from '@fastgpt/service/core/app/tool/systemTool/secrets';

const secretKeys = new Set(['apiKey']);

describe('getSystemToolSecretKeys', () => {
  it('selects secret declarations and accepts missing input lists', () => {
    expect(
      getSystemToolSecretKeys([
        { key: 'apiKey', label: 'API key', inputType: 'secret' },
        { key: 'region', label: 'Region', inputType: 'select' }
      ])
    ).toEqual(secretKeys);
    expect(getSystemToolSecretKeys()).toEqual(new Set());
  });
});

describe('encryptSystemToolSecrets', () => {
  it.each(['cipher', 'plain', 'replacement'] as const)(
    'masks, reads, and resaves legacy %s wrappers with the same precedence',
    (kind) => {
      const cipher = encryptSecret('cipher-key');
      const legacy = {
        value: kind === 'cipher' ? '' : 'plain-key',
        secret: kind === 'plain' ? '' : cipher
      };
      const expected = kind === 'cipher' ? 'cipher-key' : 'plain-key';
      for (const value of [legacy, JSON.stringify(legacy)]) {
        const existingSecretsVal = { apiKey: value };
        expect(decryptSystemToolSecrets(existingSecretsVal)).toEqual({ apiKey: expected });
        const masked = maskSystemToolSecrets({ secretsVal: existingSecretsVal, secretKeys });
        expect(masked).toEqual({ apiKey: SystemToolSecretMaskedValue });
        for (const submitted of [existingSecretsVal, masked]) {
          const stored = encryptSystemToolSecrets({
            secretsVal: submitted,
            existingSecretsVal,
            secretKeys
          });
          assert(stored);
          expect(stored).toEqual({ apiKey: { secret: expect.any(String) } });
          expect(decryptSystemToolSecrets(stored)).toEqual({ apiKey: expected });
          if (kind === 'cipher') expect(stored.apiKey).toEqual({ secret: cipher });
        }
      }
    }
  );

  it('merges patches and encrypts omitted plaintext while preserving non-secret fields', () => {
    const stored = encryptSystemToolSecrets({
      secretsVal: { region: 'us' },
      existingSecretsVal: { apiKey: 'legacy-plain', unchanged: false },
      secretKeys
    });
    assert(stored);
    expect(stored).toEqual({
      apiKey: { secret: expect.any(String) },
      region: 'us',
      unchanged: false
    });
    expect(decryptSystemToolSecrets(stored)).toEqual({
      apiKey: 'legacy-plain',
      region: 'us',
      unchanged: false
    });
    expect(encryptSystemToolSecrets({ secretsVal: { apiKey: 'new-key' }, secretKeys })).toEqual({
      apiKey: { secret: expect.any(String) }
    });
  });

  it('distinguishes clearing a submitted value from omitting or saving an empty wrapper', () => {
    const existingSecretsVal = { apiKey: { secret: encryptSecret('old') } };
    for (const value of ['', null, undefined]) {
      expect(
        encryptSystemToolSecrets({ secretsVal: { apiKey: value }, existingSecretsVal, secretKeys })
      ).toEqual({});
    }
    const stored = encryptSystemToolSecrets({
      secretsVal: { apiKey: { value: '' } },
      existingSecretsVal,
      secretKeys
    });
    assert(stored);
    expect(stored).toEqual({ apiKey: { value: '' } });
    expect(maskSystemToolSecrets({ secretsVal: stored, secretKeys })).toEqual(stored);
    expect(
      encryptSystemToolSecrets({ secretsVal: {}, existingSecretsVal: { apiKey: '' }, secretKeys })
    ).toEqual({ apiKey: { value: '' } });
    expect(
      encryptSystemToolSecrets({ secretsVal: null, existingSecretsVal, secretKeys })
    ).toBeNull();
    expect(encryptSystemToolSecrets({ existingSecretsVal, secretKeys })).toBeUndefined();
  });

  it('clears optional non-secret fields on empty/null/undefined submission while preserving 0, false, and omitted fields', () => {
    const existingSecretsVal = {
      apiKey: { secret: encryptSecret('keep-secret') },
      baseUrl: 'https://old.example.com',
      region: 'us-east',
      note: 'remove-me',
      timeout: 30,
      useProxy: true,
      keptField: 'stay'
    };

    const stored = encryptSystemToolSecrets({
      secretsVal: {
        apiKey: SystemToolSecretMaskedValue,
        baseUrl: '',
        region: null,
        note: undefined,
        timeout: 0,
        useProxy: false
      },
      existingSecretsVal,
      secretKeys
    });

    assert(stored);
    expect(stored).toEqual({
      apiKey: existingSecretsVal.apiKey,
      timeout: 0,
      useProxy: false,
      keptField: 'stay'
    });
    expect(Object.hasOwn(stored, 'baseUrl')).toBe(false);
    expect(Object.hasOwn(stored, 'region')).toBe(false);
    expect(Object.hasOwn(stored, 'note')).toBe(false);
  });

  it('preserves configured masked credentials and drops missing, empty, or invalid ones', () => {
    const reference = { ref: ['node', 'token'] as [string, string] };
    for (const value of [{ secret: encryptSecret('old') }, reference]) {
      expect(
        encryptSystemToolSecrets({
          secretsVal: { apiKey: SystemToolSecretMaskedValue },
          existingSecretsVal: { apiKey: value },
          secretKeys
        })
      ).toEqual({ apiKey: value });
    }
    for (const value of [
      undefined,
      SystemToolSecretMaskedValue,
      { value: '' },
      { ref: [] },
      { ref: ['node', 'token'], value: 'plain' }
    ]) {
      expect(
        encryptSystemToolSecrets({
          secretsVal: { apiKey: SystemToolSecretMaskedValue },
          existingSecretsVal: { apiKey: value },
          secretKeys
        })
      ).toEqual({});
    }
    expect(encryptSystemToolSecrets({ secretsVal: { apiKey: { ref: [] } }, secretKeys })).toEqual(
      {}
    );
    expect(
      encryptSystemToolSecrets({
        secretsVal: {},
        existingSecretsVal: { apiKey: reference },
        secretKeys
      })
    ).toEqual({ apiKey: reference });
  });
});

describe('maskSystemToolSecrets', () => {
  it('masks only configured static secrets and preserves reference and empty states', () => {
    const secretsVal = {
      apiKey: { secret: encryptSecret('key') },
      reference: { ref: ['node', 'token'] },
      empty: { value: '' },
      invalid: { ref: [] },
      sentinel: SystemToolSecretMaskedValue,
      region: 'us'
    };
    expect(
      maskSystemToolSecrets({
        secretsVal,
        secretKeys: new Set(['apiKey', 'reference', 'empty', 'invalid', 'sentinel'])
      })
    ).toEqual({
      apiKey: SystemToolSecretMaskedValue,
      reference: secretsVal.reference,
      empty: { value: '' },
      invalid: '',
      sentinel: '',
      region: 'us'
    });
    expect(maskSystemToolSecrets({ secretKeys })).toBeUndefined();
  });

  it('never leaks persisted ciphertext objects when secretKeys is empty or omits a removed field', () => {
    const cipher = encryptSecret('super-secret');
    const existingSecretsVal = {
      apiKey: { secret: cipher },
      removedSecret: { secret: encryptSecret('legacy-secret') },
      emptyCipher: { secret: '' },
      baseUrl: 'https://api.example.com'
    };

    expect(
      maskSystemToolSecrets({
        secretsVal: existingSecretsVal,
        secretKeys: new Set()
      })
    ).toEqual({
      apiKey: SystemToolSecretMaskedValue,
      removedSecret: SystemToolSecretMaskedValue,
      emptyCipher: '',
      baseUrl: 'https://api.example.com'
    });

    // 当编辑表单把旧密文字段的占位符回传时，保留既有密文对象而不是覆写为字面量占位符
    const resaved = encryptSystemToolSecrets({
      secretsVal: {
        apiKey: SystemToolSecretMaskedValue,
        removedSecret: SystemToolSecretMaskedValue,
        ghostSecret: SystemToolSecretMaskedValue,
        baseUrl: 'https://next.example.com'
      },
      existingSecretsVal,
      secretKeys: new Set(['apiKey'])
    });
    expect(resaved).toEqual({
      apiKey: { secret: cipher },
      removedSecret: existingSecretsVal.removedSecret,
      emptyCipher: { secret: '' },
      baseUrl: 'https://next.example.com'
    });
  });
});

describe('decryptSystemToolSecrets', () => {
  it('keeps its error policy and omits the admin mask sentinel', () => {
    const cipher = encryptSecret('plain');
    const tampered = cipher.slice(0, -1) + (cipher.endsWith('0') ? '1' : '0');
    expect(
      decryptSystemToolSecrets({
        apiKey: { secret: tampered },
        masked: SystemToolSecretMaskedValue,
        plain: { value: 'new' },
        region: 'us'
      })
    ).toEqual({ apiKey: '', plain: 'new', region: 'us' });
    expect(decryptSystemToolSecrets()).toBeUndefined();
  });
});
