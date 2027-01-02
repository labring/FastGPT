import path from 'node:path';
import type { z } from 'zod';
import type { ApiRequestProps } from '@fastgpt/next/type';
import {
  DatasetSynonymLimits,
  type NormalizedSynonymMappingType
} from '@fastgpt/global/core/dataset/synonym';
import { multer } from '@fastgpt/service/common/file/multer';
import { decodeMultipartFilename } from '@fastgpt/service/common/s3/filename';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import {
  DatasetSynonymValidationError,
  parseSynonymFile
} from '@fastgpt/service/core/dataset/synonym/utils';

const isMulterFileTooLargeError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'name' in error &&
  error.name === 'MulterError' &&
  'code' in error &&
  error.code === 'LIMIT_FILE_SIZE';

/**
 * 解析同义词 multipart 上传请求：在上传边界将 Multer LIMIT_FILE_SIZE 统一映射为
 * 413 DatasetSynonymValidationError，保留磁盘等系统异常，校验表单字段与词表并清理临时文件。
 */
export const resolveSynonymFileUpload = async <TBody>({
  req,
  bodySchema
}: {
  req: ApiRequestProps;
  bodySchema: z.ZodType<TBody>;
}): Promise<{
  body: TBody;
  fileName: string;
  size: number;
  mappings: NormalizedSynonymMappingType[];
}> => {
  const filepaths: string[] = [];
  try {
    const result = await (async () => {
      try {
        return await multer.resolveFormData({
          request: req,
          maxFileSize: DatasetSynonymLimits.maxFileSize / 1024 / 1024,
          allowedExtensions: ['csv', 'xls', 'xlsx']
        });
      } catch (error) {
        if (isMulterFileTooLargeError(error)) {
          throw new DatasetSynonymValidationError(
            `同义词文件不能超过 ${DatasetSynonymLimits.maxFileSize} bytes`,
            'file_too_large'
          );
        }
        throw error;
      }
    })();

    filepaths.push(result.fileMetadata.path);
    req.body = result.data;
    const { body } = parseApiInput({
      req,
      bodySchema
    });
    const fileName = path.basename(decodeMultipartFilename(result.fileMetadata.originalname));
    const extension = path.extname(fileName).toLowerCase();
    const mappings = parseSynonymFile({
      buffer: result.getBuffer(),
      extension
    });

    return {
      body,
      fileName,
      size: result.fileMetadata.size,
      mappings
    };
  } finally {
    multer.clearDiskTempFiles(filepaths);
  }
};
