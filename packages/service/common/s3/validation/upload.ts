import { S3ErrEnum } from '@fastgpt/global/common/error/code/s3';
import type { UploadFileHint } from '@fastgpt/global/common/file/s3/type';
import type { UploadConstraints, UploadConstraintsInput } from '../contracts/type';
import type { UploadPolicy } from '../uploadPolicy/type';
import { decodeS3Filename } from '../filename';
import {
  createUploadPolicy,
  detectUploadFileEvidence,
  getUploadInspectBytes as getPolicyUploadInspectBytes,
  resolveUploadFile
} from '../uploadPolicy/service';

export const getUploadInspectBytes = (
  filenameOrParams?:
    | string
    | {
        hint?: UploadFileHint;
        policy?: UploadPolicy;
      }
) => {
  if (typeof filenameOrParams === 'string' || filenameOrParams === undefined) {
    return getPolicyUploadInspectBytes({
      hint: filenameOrParams ? { filename: filenameOrParams } : undefined
    });
  }

  return getPolicyUploadInspectBytes(filenameOrParams);
};

/**
 * 校验上传文件内容并返回最终写入 metadata 的文件信息。
 *
 * 新短上传链路传入已经固定的 `fileHint + uploadPolicy`；`uploadConstraints` 仅保留给
 * 旧的直接调用方现场构建策略，不作为 upload session 或 proxy payload 的字段。
 */
export async function validateUploadFile({
  buffer,
  filename,
  uploadConstraints,
  uploadPolicy,
  fileHint
}: {
  buffer: Buffer;
  filename?: string;
  uploadConstraints?: UploadConstraints | UploadConstraintsInput;
  uploadPolicy?: UploadPolicy;
  fileHint?: UploadFileHint;
}) {
  // 旧的直接调用方把 filename 当作 URI 编码值传入；新的短上传链路通过 fileHint
  // 传递原始文件名，因此只对没有 fileHint 的兼容入口执行旧解码规则。
  const hint = fileHint || {
    filename: decodeS3Filename(filename || 'file')
  };
  if (!buffer?.length) {
    throw new Error(S3ErrEnum.emptyUploadFile);
  }
  const policy =
    uploadPolicy ??
    createUploadPolicy({
      hint,
      uploadConstraints
    });
  const evidence = await detectUploadFileEvidence({ buffer });

  return resolveUploadFile({
    hint,
    policy,
    evidence
  });
}
