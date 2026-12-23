import jwt from 'jsonwebtoken';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { serviceEnv } from '../../../env';

export type S3ObjectKeyTokenPayload = {
  objectKey: string;
};

type S3DownloadTokenPayload = {
  objectKey: string;
  bucketName: string;
  type: 'download';
};

/* ==================== 通用工具函数 ==================== */
const isRecord = (val: unknown): val is Record<string, unknown> =>
  !!val && typeof val === 'object' && !Array.isArray(val);

const isNonEmptyString = (val: unknown): val is string => typeof val === 'string' && val.length > 0;

const parsePayload = <T>(payload: unknown, checker: (value: unknown) => value is T): T => {
  if (!checker(payload)) {
    throw ERROR_ENUM.unAuthFile;
  }
  return payload;
};

export const verifyToken = <T>(token: string, checker: (value: unknown) => value is T) => {
  return new Promise<T>((resolve, reject) => {
    jwt.verify(token, serviceEnv.FILE_TOKEN_KEY, (err, payload) => {
      if (err) {
        return reject(ERROR_ENUM.unAuthFile);
      }
      try {
        resolve(parsePayload(payload, checker));
      } catch (error) {
        reject(error);
      }
    });
  });
};

/* ==================== Payload 校验器 ==================== */
export const isS3ObjectKeyTokenPayload = (value: unknown): value is S3ObjectKeyTokenPayload => {
  return isRecord(value) && isNonEmptyString(value.objectKey) && value.type === undefined;
};

const isS3DownloadTokenPayload = (value: unknown): value is S3DownloadTokenPayload => {
  return (
    isRecord(value) &&
    value.type === 'download' &&
    isNonEmptyString(value.objectKey) &&
    isNonEmptyString(value.bucketName)
  );
};

/* ==================== 代理下载 token ==================== */
export function jwtVerifyS3DownloadToken(token: string) {
  return verifyToken<S3DownloadTokenPayload>(token, isS3DownloadTokenPayload);
}
