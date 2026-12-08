import type { Readable } from 'node:stream';
import { axios, axiosWithoutSSRF } from '../../api/axios';
import { serverRequestBaseUrl } from '../../api/serverRequest';
import { getAxiosContentType, getAxiosHeaderValue } from '@fastgpt/global/common/axios/utils';
import { getLogger, LogCategories } from '../../logger';
import { serviceEnv } from '../../../env';
import { getSystemInstanceConfig } from '../../system/systemInstanceConfig/runtime';
import { openS3DownloadAliasByUrl } from '../../s3/download';

const logger = getLogger(LogCategories.MODULE.DATASET.FILE);

// 图片格式魔数映射表
const IMAGE_SIGNATURES: { type: string; magic: number[]; check?: (buffer: Buffer) => boolean }[] = [
  { type: 'image/jpeg', magic: [0xff, 0xd8, 0xff] },
  { type: 'image/png', magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { type: 'image/gif', magic: [0x47, 0x49, 0x46, 0x38] },
  {
    type: 'image/webp',
    magic: [0x52, 0x49, 0x46, 0x46],
    check: (buffer) => buffer.length >= 12 && buffer.slice(8, 12).toString('ascii') === 'WEBP'
  },
  { type: 'image/bmp', magic: [0x42, 0x4d] },
  { type: 'image/tiff', magic: [0x49, 0x49, 0x2a, 0x00] },
  { type: 'image/tiff', magic: [0x4d, 0x4d, 0x00, 0x2a] },
  { type: 'image/svg+xml', magic: [0x3c, 0x73, 0x76, 0x67] },
  { type: 'image/x-icon', magic: [0x00, 0x00, 0x01, 0x00] }
];

// 有效的图片 MIME 类型
const VALID_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/svg+xml',
  'image/tiff',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/ico',
  'image/heic',
  'image/heif',
  'image/avif'
]);

// Base64 首字符到图片类型的映射
const BASE64_PREFIX_MAP: Record<string, string> = {
  '/': 'image/jpeg',
  i: 'image/png',
  R: 'image/gif',
  U: 'image/webp',
  Q: 'image/bmp',
  P: 'image/svg+xml',
  T: 'image/tiff',
  J: 'image/jp2',
  S: 'image/x-tga',
  I: 'image/ief',
  V: 'image/vnd.microsoft.icon',
  W: 'image/vnd.wap.wbmp',
  X: 'image/x-xbitmap',
  Z: 'image/x-xpixmap',
  Y: 'image/x-xwindowdump'
};

const DEFAULT_IMAGE_TYPE = 'image/jpeg';
const DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS = 180 * 1000;
const DEFAULT_IMAGE_DOWNLOAD_MAX_SIZE = 10 * 1024 * 1024;
const DEFAULT_IMAGE_BASE64_MAX_BUFFER_SIZE = DEFAULT_IMAGE_DOWNLOAD_MAX_SIZE;

export class ImageDownloadTooLargeError extends Error {
  constructor(size: number, maxSize: number) {
    super(`Image download too large. Size: ${size} bytes, maximum allowed: ${maxSize} bytes`);
    this.name = 'ImageDownloadTooLargeError';
  }
}

export class ImageBase64TooLargeError extends Error {
  constructor(size: number, maxSize: number) {
    super(
      `Image buffer too large to convert to base64. Size: ${size} bytes, maximum allowed: ${maxSize} bytes`
    );
    this.name = 'ImageBase64TooLargeError';
  }
}

export const isValidImageContentType = (contentType: string): boolean => {
  if (!contentType) return false;
  return VALID_IMAGE_TYPES.has(contentType);
};

export const detectImageTypeFromBuffer = (buffer: Buffer): string | undefined => {
  if (!buffer || buffer.length === 0) return;

  for (const { type, magic, check } of IMAGE_SIGNATURES) {
    if (buffer.length < magic.length) continue;

    const matches = magic.every((byte, index) => buffer[index] === byte);
    if (matches && (!check || check(buffer))) {
      return type;
    }
  }

  return;
};

export const guessBase64ImageType = (str: string): string => {
  if (!str || typeof str !== 'string') return DEFAULT_IMAGE_TYPE;

  // 尝试从 base64 解码并检测文件头
  try {
    const buffer = Buffer.from(str, 'base64');
    const detectedType = detectImageTypeFromBuffer(buffer);
    if (detectedType) return detectedType;
  } catch {}

  // 回退到首字符映射
  return BASE64_PREFIX_MAP[str.charAt(0)] || DEFAULT_IMAGE_TYPE;
};

/**
 * 判断一次图片下载是否命中调用方声明的可信 origin。
 *
 * 沙箱预览地址来自服务端配置（AGENT_SANDBOX_PREVIEW_PROXY_URL），可能部署在内网，
 * 不能被公共 SSRF 内网拦截误杀；这类地址不是用户任意输入，因此允许对该 origin 走
 * 受限通道。origin 之外的地址仍然走 safe axios，避免把“可信”扩大成任意内网访问。
 */
export const isTrustedOriginUrl = (url: string, trustedOrigin?: string) => {
  if (!trustedOrigin) return false;

  try {
    const target = new URL(url, serverRequestBaseUrl);
    const trusted = new URL(trustedOrigin, serverRequestBaseUrl);
    return target.origin === trusted.origin;
  } catch {
    return false;
  }
};

/**
 * 下载远程图片并返回 Buffer。
 *
 * 该函数用于文档解析链路中转存 markdown http 图片，因此默认限制为 180 秒和 10MB：
 * 先用 Content-Length 快速拒绝明显超限的资源，下载过程中再按累计字节数中断，避免
 * 第三方图片拖住解析任务或把大响应一次性读进内存。
 *
 * 可信 origin 通道关闭自动重定向：safe axios 的每一跳都会做内网校验，而无 SSRF 通道
 * 一旦跟随 3xx 就会把“只放行配置 origin”扩大成任意地址，因此这里宁可让重定向失败。
 */
export const getImageBuffer = async (
  url: string,
  options: {
    timeoutMs?: number;
    maxSize?: number;
    /** 可信 origin（如沙箱预览代理），命中时跳过公共内网拦截。 */
    trustedOrigin?: string;
    /**
     * 严格校验响应体文件头属于指定图片 MIME 白名单；未指定时保留通用下载器的兼容回退。
     * 工具视觉通道必须开启此校验，避免把 200 text/html 登录页兜底伪装成 image/jpeg 发给模型。
     */
    allowedMimeTypes?: readonly string[];
  } = {}
) => {
  logger.debug('Load image to buffer', { url });

  try {
    const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_DOWNLOAD_TIMEOUT_MS;
    const maxSize = options.maxSize ?? DEFAULT_IMAGE_DOWNLOAD_MAX_SIZE;
    const isTrustedOrigin = isTrustedOriginUrl(url, options.trustedOrigin);
    const requestClient = isTrustedOrigin ? axiosWithoutSSRF : axios;
    const abortController = new AbortController();
    const createTimeoutError = () => new Error(`Image download timed out after ${timeoutMs}ms`);
    // 贯穿连接、响应头与响应体流读取的总截止定时器：Axios stream 模式的 timeout 不覆盖慢速滴水响应体。
    const timeoutTimer = setTimeout(() => {
      abortController.abort(createTimeoutError());
    }, timeoutMs);

    try {
      /**
       * 获取图片字节流：本实例签发的下载短链直读存储（免 HTTP 自取被 SSRF 拦截），
       * 其余地址走网络通道。两者共用后续的大小、超时与 MIME 判定。
       */
      const source = await (async () => {
        const local = await openS3DownloadAliasByUrl({ url, abortSignal: abortController.signal });
        if (local) {
          return {
            stream: local.stream,
            contentLength: local.contentLength ?? 0,
            contentType: getAxiosContentType(local.contentType)
          };
        }

        const response = await requestClient.get(url, {
          baseURL: serverRequestBaseUrl,
          responseType: 'stream',
          timeout: timeoutMs,
          signal: abortController.signal,
          maxContentLength: maxSize,
          // 不跟随 3xx：跨 origin 跳转会绕开内网校验，同 origin 跳转也不值得放开。
          ...(isTrustedOrigin ? { maxRedirects: 0 } : {})
        });

        // 兜底校验：axios 默认 validateStatus 已拒绝非 2xx，这里再显式拒绝一次，
        // 避免换成不抛错的自定义客户端时把跳转响应当成图片内容继续读取。
        const status = response?.status;
        if (typeof status === 'number' && (status < 200 || status >= 300)) {
          response.data?.destroy?.();
          throw new Error(`Unexpected image response status: ${status}`);
        }

        return {
          stream: response.data as Readable,
          contentLength: Number(getAxiosHeaderValue(response?.headers?.['content-length']) || 0),
          contentType: getAxiosContentType(response?.headers?.['content-type'])
        };
      })();

      const { stream, contentLength } = source;
      if (contentLength > maxSize) {
        stream.destroy();
        throw new ImageDownloadTooLargeError(contentLength, maxSize);
      }

      const chunks: Buffer[] = [];
      let totalLength = 0;

      const buffer = await new Promise<Buffer>((resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          abortController.signal.removeEventListener('abort', onAbort);
          fn();
        };
        const onAbort = () => {
          stream.destroy();
          finish(() => reject(createTimeoutError()));
        };

        if (abortController.signal.aborted) {
          onAbort();
          return;
        }
        abortController.signal.addEventListener('abort', onAbort, { once: true });

        stream.on('data', (chunk: Buffer) => {
          totalLength += chunk.length;

          if (totalLength > maxSize) {
            stream.destroy();
            return finish(() => reject(new ImageDownloadTooLargeError(totalLength, maxSize)));
          }

          chunks.push(chunk);
        });

        stream.on('end', () => {
          if (abortController.signal.aborted) {
            return finish(() => reject(createTimeoutError()));
          }
          finish(() => resolve(Buffer.concat(chunks)));
        });

        stream.on('error', (err: Error) => {
          finish(() => reject(abortController.signal.aborted ? createTimeoutError() : err));
        });
      });

      const headerContentType = source.contentType;

      if (options.allowedMimeTypes) {
        const detectedType = detectImageTypeFromBuffer(buffer);
        const allowedSet = new Set(options.allowedMimeTypes.map((item) => item.toLowerCase()));
        if (!detectedType || !allowedSet.has(detectedType.toLowerCase())) {
          throw new Error(
            `Invalid or unsupported image content: ${detectedType || headerContentType || 'unknown'}`
          );
        }

        return {
          buffer,
          mime: detectedType
        };
      }

      // 检测图片类型的优先级策略
      const imageType = (() => {
        // 1. 如果 Header 是有效的图片类型，直接使用
        if (headerContentType && isValidImageContentType(headerContentType)) {
          return headerContentType;
        }

        // 2. 使用文件头检测（适用于通用二进制类型或无效类型）
        const detectedType = detectImageTypeFromBuffer(buffer);
        if (detectedType) {
          return detectedType;
        }

        // 3. 回退到 base64 推断
        const base64 = buffer.toString('base64');
        return guessBase64ImageType(base64);
      })();

      return {
        buffer,
        mime: imageType
      };
    } finally {
      clearTimeout(timeoutTimer);
    }
  } catch (error) {
    logger.warn('Load image to buffer failed', { url, error });
    return Promise.reject(error);
  }
};

export const getImageBase64 = async (
  url: string,
  options: {
    timeoutMs?: number;
    maxSize?: number;
    maxBase64BufferSize?: number;
    /** 可信 origin（如沙箱预览代理），命中时跳过公共内网拦截。 */
    trustedOrigin?: string;
    /** 严格校验响应体文件头属于指定图片 MIME 白名单。 */
    allowedMimeTypes?: readonly string[];
  } = {}
) => {
  logger.debug('Load image to base64', { url });

  try {
    const { buffer, mime } = await getImageBuffer(url, {
      timeoutMs: options.timeoutMs,
      maxSize: options.maxSize,
      trustedOrigin: options.trustedOrigin,
      allowedMimeTypes: options.allowedMimeTypes
    });
    const maxBase64BufferSize = options.maxBase64BufferSize ?? DEFAULT_IMAGE_BASE64_MAX_BUFFER_SIZE;

    if (buffer.length > maxBase64BufferSize) {
      throw new ImageBase64TooLargeError(buffer.length, maxBase64BufferSize);
    }

    const base64 = buffer.toString('base64');

    return {
      completeBase64: `data:${mime};base64,${base64}`,
      base64,
      mime
    };
  } catch (error) {
    logger.warn('Load image to base64 failed', { url, error });
    return Promise.reject(error);
  }
};

export const addEndpointToImageUrl = (text: string) => {
  const baseURL = getSystemInstanceConfig().site.publicUrl;
  const subRoute = serviceEnv.NEXT_PUBLIC_BASE_URL;
  if (!baseURL) return text;
  const escapedSubRoute = subRoute.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(
    `(?<!https?:\\/\\/[^\\s]*)(?:${escapedSubRoute}\\/api\\/system\\/img\\/[^\\s.]*\\.[^\\s]*)`,
    'g'
  );
  // 匹配 ${subRoute}/api/system/img/xxx.xx 的图片链接，并追加 baseURL
  return text.replace(regex, (match) => {
    return `${baseURL}${match}`;
  });
};
