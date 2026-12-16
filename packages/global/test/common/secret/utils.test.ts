import { describe, it, expect } from 'vitest';
import { MASKED_SECRET_VALUE } from '@fastgpt/global/common/secret/constants';
import {
  formatSecretReference,
  getSecretCipherValue,
  getSecretPlainValue,
  getSecretReferenceValue,
  hasClientSecretCipher,
  isClientSecretCipher,
  isSecretValueConfigured,
  maskSecretStore,
  maskSecretValue,
  parseSecretValue,
  StoreSecretValueTypeApiInputSchema
} from '@fastgpt/global/common/secret/utils';

describe('parseSecretValue', () => {
  it('normalizes empty legacy wrappers only at a declared credential boundary', () => {
    for (const value of [
      {},
      { value: undefined },
      { secret: undefined },
      { value: undefined, secret: undefined },
      '{}'
    ]) {
      expect(parseSecretValue(value)).toBeUndefined();
      expect(StoreSecretValueTypeApiInputSchema.parse({ token: value })).toEqual({
        token: { value: '' }
      });
    }
    const business = { extra: true };
    expect(StoreSecretValueTypeApiInputSchema.safeParse({ token: business }).success).toBe(false);
  });

  it.each([
    [{ value: 'plain', secret: 'cipher' }, { value: 'plain' }],
    [{ value: '', secret: 'cipher' }, { secret: 'cipher' }],
    [{ value: undefined, secret: 'cipher' }, { secret: 'cipher' }],
    [{ value: 'plain', secret: undefined }, { value: 'plain' }],
    ['{"value":"","secret":"cipher"}', { secret: 'cipher' }],
    ['{"ref":["node","token"]}', { ref: ['node', 'token'] }]
  ])('normalizes known credential storage values: %j', (value, expected) => {
    expect(parseSecretValue(value)).toEqual(expected);
  });

  it.each([
    undefined,
    null,
    false,
    0,
    [],
    'plain',
    '42',
    'null',
    '{invalid',
    '{"payload":true}',
    { value: 1 },
    { secret: false },
    { value: 'plain', secret: 'cipher', business: true }
  ])('rejects unrelated or malformed values: %j', (value) => {
    expect(parseSecretValue(value)).toBeUndefined();
  });

  it.each([
    { value: '' },
    { secret: 'cipher' },
    { ref: ['node', 'token'] },
    {
      ref: [
        ['node', 'token'],
        ['other', 'token']
      ]
    }
  ])('accepts canonical wrappers: %j', (value) => {
    expect(parseSecretValue(value)).toEqual(value);
  });

  it.each([
    { ref: [] },
    { ref: ['node'] },
    { ref: ['', 'token'] },
    { ref: ['node', ''] },
    { ref: [['node', '']] },
    { ref: [['node', 1]] },
    { ref: ['node', 'token'], value: 'plain' },
    { ref: ['node', 'token'], secret: 'cipher' },
    { value: 'plain', business: true }
  ])('rejects invalid or mixed wrappers: %j', (value) => {
    expect(parseSecretValue(value)).toBeUndefined();
  });

  it('uses the same legacy precedence at API boundaries and in field getters', () => {
    const legacy = { value: 'plain', secret: 'cipher' };
    expect(parseSecretValue(legacy)).toEqual({ value: 'plain' });
    expect(getSecretPlainValue(legacy)).toBe('plain');
    expect(getSecretCipherValue(legacy)).toBeUndefined();
    expect(StoreSecretValueTypeApiInputSchema.parse({ token: legacy })).toEqual({
      token: parseSecretValue(legacy)
    });
  });
});

describe('isSecretValueConfigured', () => {
  it.each([
    [undefined, false],
    [{ value: '' }, false],
    [{ secret: '' }, false],
    [{ value: 'plain' }, true],
    [{ secret: 'cipher' }, true],
    [{ ref: ['node', 'token'] }, true],
    [{ value: '', secret: 'cipher' }, true],
    [{ value: 0 }, true],
    [{ value: 12 }, true],
    [{ value: false }, true],
    [{ value: true }, true],
    [{ value: NaN }, false],
    [{ value: false, ref: ['node', 'token'] }, false],
    [{ value: 0, extra: true }, false]
  ])('judges configured sources without decrypting them: %j', (value, expected) => {
    expect(isSecretValueConfigured(value)).toBe(expected);
  });
});

describe('getSecretPlainValue', () => {
  it('returns only plaintext, including empty values', () => {
    expect(getSecretPlainValue({ value: '' })).toBe('');
    expect(getSecretPlainValue({ secret: 'cipher' })).toBeUndefined();
    expect(getSecretPlainValue(undefined)).toBeUndefined();
  });
});

describe('getSecretCipherValue', () => {
  it('returns only ciphertext, including empty values', () => {
    expect(getSecretCipherValue({ secret: '' })).toBe('');
    expect(getSecretCipherValue({ value: 'plain' })).toBeUndefined();
    expect(getSecretCipherValue(undefined)).toBeUndefined();
  });
});

describe('getSecretReferenceValue', () => {
  it('returns only a validated reference', () => {
    expect(getSecretReferenceValue({ value: 'plain' })).toBeUndefined();
    expect(getSecretReferenceValue({ ref: ['node', 'token'] })).toEqual(['node', 'token']);
    expect(getSecretReferenceValue(undefined)).toBeUndefined();
  });
});

describe('formatSecretReference', () => {
  it.each([
    [undefined, ''],
    [{ ref: [] }, ''],
    [{ ref: ['node', 'token'] }, 'node / token'],
    [
      {
        ref: [
          ['node', 'token'],
          ['other', 'token']
        ]
      },
      'node / token, other / token'
    ]
  ])('formats validated references for both editors: %j', (value, expected) => {
    expect(formatSecretReference(value)).toBe(expected);
  });
});

describe('client secret cipher detection and masking', () => {
  it('detects non-empty cipher objects while ignoring empty ciphers, plaintexts, and refs', () => {
    expect(isClientSecretCipher({ secret: 'iv:ct:tag' })).toBe(true);
    expect(isClientSecretCipher({ secret: MASKED_SECRET_VALUE })).toBe(true);
    expect(isClientSecretCipher({ secret: '' })).toBe(false);
    expect(isClientSecretCipher({ value: 'plain' })).toBe(false);
    expect(isClientSecretCipher({ ref: ['node', 'key'] })).toBe(false);

    expect(
      hasClientSecretCipher({
        Authorization: { value: 'plain' },
        'X-Api-Key': { secret: 'iv:ct:tag' }
      })
    ).toBe(true);
    expect(
      hasClientSecretCipher({
        Authorization: { value: 'plain' },
        Empty: { secret: '' },
        Env: { ref: ['node', 'key'] }
      })
    ).toBe(false);
  });

  it('masks non-empty secrets with MASKED_SECRET_VALUE while keeping plaintexts, empty ciphers, and refs', () => {
    expect(maskSecretValue({ secret: 'iv:ct:tag' })).toEqual({ secret: MASKED_SECRET_VALUE });
    expect(maskSecretValue({ secret: '' })).toEqual({ secret: '' });
    expect(maskSecretValue({ value: 'plain' })).toEqual({ value: 'plain' });
    expect(maskSecretValue({ ref: ['node', 'key'] })).toEqual({ ref: ['node', 'key'] });

    expect(
      maskSecretStore({
        Bearer: { secret: 'iv:ct:tag' },
        Empty: { secret: '' },
        Env: { ref: ['node', 'key'] }
      })
    ).toEqual({
      Bearer: { secret: MASKED_SECRET_VALUE },
      Empty: { secret: '' },
      Env: { ref: ['node', 'key'] }
    });
  });
});
