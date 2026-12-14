import { getNanoid } from '@fastgpt/global/common/string/tools';
import { S3ErrEnum } from '@fastgpt/global/common/error/code/s3';
import m from 'multer';
import type { NodeHttpRequest } from '../../types/http';
import path from 'path';
import fs from 'node:fs';
import { normalizeAllowedExtensions, normalizeFileExtension } from '../s3/utils/extension';
import { decodeMultipartFilename } from '../s3/filename';

export type MulterFileFilterOptions = {
  allowedExtensions?: string[];
  defParamCharset?: string;
};

export type MultipartRequest = NodeHttpRequest & {
  body?: Record<string, unknown>;
  file?: Express.Multer.File;
  files?: Express.Multer.File[];
};

const buildFileFilter = (allowedExtensions: string[]) => {
  const allowed = new Set(normalizeAllowedExtensions(allowedExtensions));
  if (allowed.size === 0) return undefined;

  const fileFilter: m.Options['fileFilter'] = (_req, file, cb) => {
    try {
      const ext = normalizeFileExtension(path.extname(decodeMultipartFilename(file.originalname)));
      if (!ext || !allowed.has(ext)) {
        return cb(new Error(S3ErrEnum.invalidUploadFileType));
      }
      cb(null, true);
    } catch {
      cb(new Error(S3ErrEnum.invalidUploadFileType));
    }
  };
  return fileFilter;
};

type MulterRequestHandler = (req: unknown, res: unknown, next: (error?: unknown) => void) => void;

// @types/multer 将中间件返回类型硬编码为 express.RequestHandler，但 multer 实际仅依赖 Node IncomingMessage 与 next 回调；
// 显式收敛为框架无关的 MulterRequestHandler，避免向导出签名泄露传递依赖 @types/express。
const wrapMulterHandler = (handler: ReturnType<m.Multer['single']>): MulterRequestHandler => {
  return (req, res, next) => {
    Reflect.apply(handler, undefined, [req, res, next]);
  };
};

/** multipart 达到该字节数时触发文件大小上限。 */
export const getMultipartFileSizeLimitBytes = (megabytes: number) => megabytes * 1024 * 1024;

type CreateMulterOptions = {
  getMaxFileAmount?: () => number;
};

/**
 * 创建与主应用配置解耦的 multipart 文件上传解析器。
 * 独立服务（如 marketplace）可直接调用而不引入 systemInstanceConfig 与 serviceEnv；
 * 主应用通过 getMaxFileAmount 注入动态多文件数量上限。
 */
export const createMulter = ({ getMaxFileAmount }: CreateMulterOptions = {}) => ({
  _storage: m.diskStorage({
    filename: (_, file, cb) => {
      if (!file?.originalname) {
        cb(new Error('File not found'), '');
      } else {
        const ext = path.extname(decodeMultipartFilename(file.originalname));
        cb(null, `${getNanoid()}${ext}`);
      }
    }
  }),

  singleStore(maxFileSize: number = 500, options?: MulterFileFilterOptions): MulterRequestHandler {
    const fileSize = getMultipartFileSizeLimitBytes(maxFileSize);
    const fileFilter = options?.allowedExtensions?.length
      ? buildFileFilter(options.allowedExtensions)
      : undefined;

    return wrapMulterHandler(
      m({
        limits: {
          fileSize
        },
        preservePath: true,
        storage: this._storage,
        ...(options?.defParamCharset ? { defParamCharset: options.defParamCharset } : {}),
        ...(fileFilter ? { fileFilter } : {})
      }).single('file')
    );
  },

  multipleStore(
    maxFileSize: number = 500,
    options?: MulterFileFilterOptions
  ): MulterRequestHandler {
    const fileSize = getMultipartFileSizeLimitBytes(maxFileSize);
    const fileFilter = options?.allowedExtensions?.length
      ? buildFileFilter(options.allowedExtensions)
      : undefined;

    return wrapMulterHandler(
      m({
        limits: {
          fileSize
        },
        preservePath: true,
        storage: this._storage,
        ...(fileFilter ? { fileFilter } : {})
      }).array('file', getMaxFileAmount?.())
    );
  },

  resolveFormData<T extends Record<string, any>>({
    request,
    maxFileSize,
    allowedExtensions,
    defParamCharset
  }: {
    request: MultipartRequest;
    maxFileSize?: number;
    allowedExtensions?: string[];
    defParamCharset?: string;
  }) {
    return new Promise<{
      data: T;
      fileMetadata: Express.Multer.File;
      getBuffer: () => Buffer;
      getReadStream: () => fs.ReadStream;
    }>((resolve, reject) => {
      const handler = this.singleStore(maxFileSize, { allowedExtensions, defParamCharset });

      handler(request, null, (error) => {
        if (error) {
          return reject(error);
        }

        const file = request.file;

        if (!file) {
          return reject(new Error('File not found'));
        }

        const bodyFields =
          request.body && typeof request.body === 'object'
            ? (request.body as Record<string, unknown>)
            : {};
        const plainFields = Object.fromEntries(
          Object.entries(bodyFields).filter(([key]) => key !== 'data')
        );
        const parsedData = (() => {
          const rawData = bodyFields.data;
          if (typeof rawData !== 'string') return {};
          try {
            const parsed = JSON.parse(rawData);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
          } catch {
            return {};
          }
        })();
        // 支持 data JSON 包装和普通 multipart 字段；data 中的值优先级更高，保持旧兼容语义。
        const data = {
          ...plainFields,
          ...parsedData
        } as T;

        resolve({
          data,
          fileMetadata: file,
          getBuffer: () => fs.readFileSync(file.path),
          getReadStream: () => fs.createReadStream(file.path)
        });
      });
    });
  },

  resolveMultipleFormData<T extends Record<string, any>>({
    request,
    maxFileSize,
    allowedExtensions
  }: {
    request: MultipartRequest;
    maxFileSize?: number;
    allowedExtensions?: string[];
  }) {
    return new Promise<{
      data: T;
      fileMetadata: Array<Express.Multer.File>;
    }>((resolve, reject) => {
      const handler = this.multipleStore(maxFileSize, { allowedExtensions });

      handler(request, null, (error) => {
        if (error) {
          return reject(error);
        }

        const files = request.files;

        if (!files || files.length === 0) {
          return reject(new Error('File not found'));
        }

        const data = (() => {
          const rawData = request.body?.data;
          if (typeof rawData !== 'string') return {};
          try {
            return JSON.parse(rawData);
          } catch {
            return {};
          }
        })();

        resolve({
          data,
          fileMetadata: files
        });
      });
    });
  },

  clearDiskTempFiles(filepaths: string[]) {
    for (const filepath of filepaths) {
      fs.rm(filepath, { force: true }, (_) => {});
    }
  }
});
