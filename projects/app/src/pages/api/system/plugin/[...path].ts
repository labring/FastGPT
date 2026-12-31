import { NextAPI } from '@/service/middleware/entry';
import type { NextApiRequest, NextApiResponse } from 'next';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import type { S3PublicBucket } from '@fastgpt/service/common/s3/buckets/public';
import { isInvalidStorageObjectKeyError } from '@fastgpt/service/common/s3/utils/assert';
import {
  collectStorageObjectKeyViolations,
  containsStorageObjectControlCharacter
} from '@fastgpt-sdk/storage';

/**
 * 校验并构造插件 Logo 的公开对象键。
 * 拒绝空段、点号开头段、斜杠/反斜杠、控制字符及不符合存储 SDK 契约的路径，
 * 仅对末尾段去除可选文件扩展名，避免中间段含点号时截断出非法对象键。
 */
const resolvePluginLogoObjectKey = (rawPath: NextApiRequest['query'][string]): string | null => {
  const segments = Array.isArray(rawPath) ? rawPath : typeof rawPath === 'string' ? [rawPath] : [];
  if (segments.length === 0) return null;

  for (const segment of segments) {
    if (typeof segment !== 'string') return null;
    const trimmed = segment.trim();
    if (
      segment.length === 0 ||
      trimmed.length === 0 ||
      trimmed.startsWith('.') ||
      segment.includes('/') ||
      segment.includes('\\') ||
      containsStorageObjectControlCharacter(segment)
    ) {
      return null;
    }
  }

  const lastSegment = segments[segments.length - 1];
  const lastDotIndex = lastSegment.lastIndexOf('.');
  const normalizedLastSegment = lastDotIndex > 0 ? lastSegment.slice(0, lastDotIndex) : lastSegment;
  if (normalizedLastSegment.trim().length === 0) {
    return null;
  }

  const objectKey = `system/plugin/${[...segments.slice(0, -1), normalizedLastSegment].join('/')}/logo`;
  if (collectStorageObjectKeyViolations(objectKey).length > 0) {
    return null;
  }

  return objectKey;
};

async function handler(req: NextApiRequest, res: NextApiResponse) {
  const objectKey = resolvePluginLogoObjectKey(req.query.path);
  if (!objectKey) {
    return Promise.reject(CommonErrEnum.invalidParams);
  }

  const bucket = global.s3BucketMap?.[S3Buckets.public] as S3PublicBucket | undefined;
  if (!bucket) {
    throw new Error('S3 public bucket is not initialized');
  }

  try {
    const requestPath = bucket.createPublicUrl(objectKey);
    res.redirect(requestPath);
  } catch (error) {
    if (isInvalidStorageObjectKeyError(error)) {
      return Promise.reject(CommonErrEnum.invalidParams);
    }
    throw error;
  }
}

export const config = {
  api: {
    bodyParser: false
  }
};

export default NextAPI(handler, {
  csrf: false
});
