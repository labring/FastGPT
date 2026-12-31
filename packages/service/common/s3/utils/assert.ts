import {
  assertStorageObjectKey,
  InvalidStorageObjectKeyError,
  type MultipartUploadPart,
  type S3MultipartUploadSession
} from '@fastgpt-sdk/storage';

type MultipartUploadStatus = S3MultipartUploadSession['status'];

/** 只允许 active session 接收新的 Multipart 分片。 */
export const assertActiveMultipartSession = (status: MultipartUploadStatus) => {
  if (status !== 'active') {
    throw new Error(`Multipart upload session is ${status}`);
  }
};

/** complete 允许复用已经被当前请求占用的 completing session。 */
export const assertCompletableMultipartSession = (status: MultipartUploadStatus) => {
  if (status !== 'active' && status !== 'completing') {
    throw new Error(`Multipart upload session is ${status}`);
  }
};

/** 完成前校验分片编号和 ETag，确保客户端不能合并缺失或重复的 part。 */
export const assertCompleteMultipartParts = ({
  parts,
  totalSize,
  partSize
}: {
  parts: MultipartUploadPart[];
  totalSize: number;
  partSize: number;
}) => {
  const expectedPartCount = Math.ceil(totalSize / partSize);
  if (parts.length !== expectedPartCount) {
    throw new Error('Multipart parts count does not match total size');
  }

  parts.forEach((part, index) => {
    const expectedPartNumber = index + 1;
    if (part.partNumber !== expectedPartNumber || !part.etag.trim()) {
      throw new Error('Multipart parts must be continuous and have an ETag');
    }
  });
};

/** 根据 session 计算指定分片的准确长度，只有最后一个分片允许小于 partSize。 */
export const getExpectedMultipartPartLength = ({
  partNumber,
  totalSize,
  partSize
}: {
  partNumber: number;
  totalSize: number;
  partSize: number;
}) => {
  const partCount = Math.ceil(totalSize / partSize);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > partCount) {
    throw new Error('Multipart part number is out of range');
  }
  return partNumber === partCount ? totalSize - partSize * (partCount - 1) : partSize;
};

/** 与 `@fastgpt-sdk/storage` 中 `InvalidStorageObjectKeyError` 实例固定写入的 `this.name` 对齐，避免读取会被打包压缩改名的构造器 `.name`。 */
const INVALID_STORAGE_OBJECT_KEY_ERROR_NAME = 'InvalidStorageObjectKeyError';

/** 判断是否为对象存储 SDK 抛出的非法对象键错误（兼容跨 bundle / 跨 realm 实例）。 */
export const isInvalidStorageObjectKeyError = (error: unknown): boolean => {
  if (error instanceof InvalidStorageObjectKeyError) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === INVALID_STORAGE_OBJECT_KEY_ERROR_NAME &&
    'field' in error &&
    typeof error.field === 'string' &&
    'reason' in error &&
    typeof error.reason === 'string'
  );
};

/** 将对象存储返回的常见“对象不存在”错误转换为可幂等处理的判断结果。 */
export const isFileNotFoundError = (error: unknown): boolean => {
  if (error && typeof error === 'object') {
    const value = error as {
      code?: unknown;
      name?: unknown;
      status?: unknown;
      statusCode?: unknown;
      $metadata?: { httpStatusCode?: unknown };
    };
    // 具名 NoSuchBucket 属于服务端存储桶配置故障，虽然 provider 返回 HTTP 404，不能归类为对象缺失。
    if ([value.code, value.name].some((item) => String(item) === 'NoSuchBucket')) {
      return false;
    }
    const statusCodes = [value.status, value.statusCode, value.$metadata?.httpStatusCode].map(
      (status) => Number(status)
    );
    if (statusCodes.includes(404)) return true;

    if (
      [value.code, value.name].some((item) =>
        ['NotFound', 'NoSuchKey', 'NoSuchObject'].includes(String(item))
      )
    ) {
      return true;
    }
  }

  return false;
};

/**
 * 为已 URL 编码的对象存储 key 构造 `[规范 key, 解码后的 legacy key]` 候选列表。
 */
export const getStorageKeyCandidates = (key: string): string[] => {
  assertStorageObjectKey(key);
  const decodedSegments = key.split('/').map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });

  // Legacy fallback 只能还原段内字符，不能让编码内容改变对象路径层级。
  if (decodedSegments.some((segment) => segment.includes('/'))) return [key];

  const legacyKey = decodedSegments.join('/');

  if (legacyKey === key) return [key];
  try {
    assertStorageObjectKey(legacyKey, 'legacyKey');
    return [key, legacyKey];
  } catch {
    return [key];
  }
};

/** 按 `[规范 key, legacy key]` 顺序执行对象读取操作，遇到 404/NoSuchKey 时回退尝试 legacy key。 */
export const withStorageKeyFallback = async <T>(
  key: string,
  operation: (candidate: string) => Promise<T>
): Promise<T> => {
  const candidates = getStorageKeyCandidates(key);
  try {
    return await operation(candidates[0]);
  } catch (error) {
    if (candidates.length === 1 || !isFileNotFoundError(error)) throw error;
    return operation(candidates[1]);
  }
};
