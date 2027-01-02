import { NextAPI } from '@/service/middleware/entry';
import type { NextApiRequest, NextApiResponse } from 'next';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { GetSystemPluginLogoQuerySchema } from '@fastgpt/global/openapi/common/system/api';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import type { S3PublicBucket } from '@fastgpt/service/common/s3/buckets/public';
import { isInvalidStorageObjectKeyError } from '@fastgpt/service/common/s3/utils/assert';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  collectStorageObjectKeyViolations,
  containsStorageObjectControlCharacter
} from '@fastgpt-sdk/storage';

/**
 * 基于已通过请求契约校验的路径段构造插件 Logo 的公开对象键。
 * 拒绝空白段、点号开头段、斜杠/反斜杠、控制字符及不符合存储 SDK 契约的路径，
 * 仅对末尾段去除可选文件扩展名，避免中间段含点号时截断出非法对象键。
 */
const resolvePluginLogoObjectKey = (segments: string[]): string | null => {
  for (const segment of segments) {
    const trimmed = segment.trim();
    if (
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

async function handler(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  const { path } = parseApiInput({
    req,
    querySchema: GetSystemPluginLogoQuerySchema
  }).query;

  const objectKey = resolvePluginLogoObjectKey(path);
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
