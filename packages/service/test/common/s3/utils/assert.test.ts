import { describe, expect, it } from 'vitest';
import { InvalidStorageObjectKeyError } from '@fastgpt-sdk/storage';
import {
  isFileNotFoundError,
  isInvalidStorageObjectKeyError
} from '@fastgpt/service/common/s3/utils/assert';

describe('isFileNotFoundError', () => {
  it('recognizes provider-neutral 404 response shapes', () => {
    const errors = [
      { statusCode: 404 },
      { status: 404 },
      { $metadata: { httpStatusCode: 404 } },
      { code: 'NotFound' },
      { name: 'NoSuchKey' },
      { name: 'NoSuchObject' }
    ];

    errors.forEach((error) => {
      expect(isFileNotFoundError(error)).toBe(true);
    });
  });

  it('does not classify unrelated errors as missing objects', () => {
    expect(isFileNotFoundError(undefined)).toBe(false);
    expect(isFileNotFoundError('Not Found')).toBe(false);
    expect(isFileNotFoundError(new Error('Not Found'))).toBe(false);
    expect(isFileNotFoundError({ statusCode: 500 })).toBe(false);
    expect(isFileNotFoundError({ code: 'AccessDenied' })).toBe(false);
    expect(
      isFileNotFoundError({ name: 'SignatureDoesNotMatch', $metadata: { httpStatusCode: 403 } })
    ).toBe(false);
    expect(isFileNotFoundError({ name: 'InvalidXML' })).toBe(false);
    expect(
      isFileNotFoundError(
        Object.assign(new Error('The specified bucket does not exist.'), {
          name: 'NoSuchBucket',
          code: 'NoSuchBucket',
          statusCode: 404,
          $metadata: { httpStatusCode: 404 }
        })
      )
    ).toBe(false);
  });
});

describe('isInvalidStorageObjectKeyError', () => {
  it('recognizes SDK instances and cross-bundle error shapes with minified constructors', () => {
    expect(
      isInvalidStorageObjectKeyError(
        new InvalidStorageObjectKeyError({ field: 'key', reason: 'empty_path_segment' })
      )
    ).toBe(true);

    // 模拟经 SWC/Webpack 压缩后不同构造器名、但保留固定实例名的跨 bundle SDK 错误。
    class MinifiedCrossBundleKeyError extends Error {
      readonly field = 'key';
      readonly reason = 'dot_path_segment';

      constructor() {
        super('Invalid storage object key: must not contain dot path segments');
        this.name = 'InvalidStorageObjectKeyError';
      }
    }

    const crossBundleError = new MinifiedCrossBundleKeyError();
    expect(crossBundleError).not.toBeInstanceOf(InvalidStorageObjectKeyError);
    expect(isInvalidStorageObjectKeyError(crossBundleError)).toBe(true);
  });

  it('rejects unrelated errors and incomplete error shapes', () => {
    expect(isInvalidStorageObjectKeyError(undefined)).toBe(false);
    expect(isInvalidStorageObjectKeyError(null)).toBe(false);
    expect(isInvalidStorageObjectKeyError('InvalidStorageObjectKeyError')).toBe(false);
    expect(isInvalidStorageObjectKeyError(new Error('Invalid key'))).toBe(false);
    expect(
      isInvalidStorageObjectKeyError({
        name: 'InvalidStorageObjectKeyError',
        field: 'key'
      })
    ).toBe(false);
    expect(
      isInvalidStorageObjectKeyError({
        name: 'OtherError',
        field: 'key',
        reason: 'too_long'
      })
    ).toBe(false);
  });
});
