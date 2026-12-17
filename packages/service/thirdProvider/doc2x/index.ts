import { delay } from '@fastgpt/global/common/system/utils';
import { htmlTable2Md, parseMarkdownBase64Images } from '@fastgpt/global/common/string/markdown';
import { isAxiosError, type Method } from 'axios';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { getImageBuffer } from '../../common/file/image/utils';
import { createProxyAxios, axios } from '../../common/api/axios';
import { getSafeHttpErrorFields, parseRetryAfterMs } from '../../common/api/httpError';
import { getLogger, LogCategories } from '../../common/logger';
import { getPdfEnhancedParseTimeoutMs } from '../../common/file/parseTimeout';
import { type UploadedFileResult } from '../../worker/readFile/type';

const DOC2X_REQUEST_TIMEOUT_MS = 60000;
const DOC2X_UPLOAD_TIMEOUT_MS = 600000;
const DOC2X_IMAGE_DOWNLOAD_TIMEOUT_MS = 180000;
const DOC2X_POLL_INTERVAL_MS = 5000;
const DOC2X_LARGE_PDF_BYTES = 10 * 1024 * 1024;
const DOC2X_MAX_BACKOFF_MS = 30000;

const createDoc2xTimeoutError = (message = 'Process timeout') => new Error(message);

type ApiResponseDataType<T = any> = {
  code: string;
  msg?: string;
  data: T;
};

type Doc2xImageUploadHandler = (
  params:
    | {
        type: 'http';
        url: string;
        mime: string;
        buffer: Buffer;
        signal?: AbortSignal;
      }
    | {
        type: 'base64';
        mime: string;
        base64: string;
        dataUrl: string;
        signal?: AbortSignal;
      }
) => Promise<UploadedFileResult>;

export const useDoc2xServer = ({ apiKey, timeoutMs }: { apiKey: string; timeoutMs?: number }) => {
  const logger = getLogger(LogCategories.MODULE.DATASET.FILE);
  // Init request
  const instance = createProxyAxios({
    baseURL: 'https://v2.doc2x.noedgeai.com/api',
    timeout: DOC2X_REQUEST_TIMEOUT_MS,
    headers: {
      Authorization: `Bearer ${apiKey}`
    }
  });
  // Response check
  const checkRes = (data: ApiResponseDataType) => {
    if (data === undefined) {
      logger.warn('Doc2x response data is empty');
      return Promise.reject('服务器异常');
    }
    return data;
  };
  const responseError = (err: any) => {
    if (!err) {
      return Promise.reject(new Error('Unknown error'));
    }
    if (typeof err === 'string') {
      return Promise.reject(new Error(err));
    }
    if (typeof err.data === 'string') {
      return Promise.reject(new Error(err.data));
    }
    if (err?.response?.data) {
      return Promise.reject(new Error(getErrText(err?.response?.data)));
    }
    if (typeof err.message === 'string') {
      return Promise.reject(new Error(err.message));
    }

    logger.error('Doc2x request failed with unknown error', { error: err });
    return Promise.reject(new Error(getErrText(err)));
  };
  const request = <T>({
    url,
    data,
    method,
    timeout = DOC2X_REQUEST_TIMEOUT_MS
  }: {
    url: string;
    data: any;
    method: Method;
    timeout?: number;
  }): Promise<ApiResponseDataType<T>> => {
    // Remove empty data
    for (const key in data ?? {}) {
      if (data[key] === undefined) {
        delete data[key];
      }
    }

    return instance
      .request({
        url,
        method,
        data: ['POST', 'PUT'].includes(method) ? data : undefined,
        params: !['POST', 'PUT'].includes(method) ? data : undefined,
        timeout
      })
      .then((res) => checkRes(res.data));
  };

  const parsePDF = async (
    fileBuffer: Buffer,
    options: {
      uploadImage?: Doc2xImageUploadHandler;
    } = {}
  ) => {
    logger.debug('Doc2x PDF parse started');
    const startTime = Date.now();
    const deadline = startTime + (timeoutMs ?? getPdfEnhancedParseTimeoutMs());
    const getRemainingMs = () => Math.max(0, deadline - Date.now());
    const getRequestTimeout = (maxTimeoutMs: number): number => {
      const remainingMs = getRemainingMs();
      if (remainingMs <= 0) {
        throw createDoc2xTimeoutError();
      }
      return Math.min(maxTimeoutMs, remainingMs);
    };
    const waitForNextPoll = async (waitMs: number) => {
      const remainingMs = getRemainingMs();
      if (remainingMs <= 0) return false;

      await delay(Math.min(waitMs, remainingMs));
      return getRemainingMs() > 0;
    };

    // 1. Get pre-upload URL first
    const {
      code,
      msg,
      data: preupload_data
    } = await request<{ uid: string; url: string }>({
      url: '/v2/parse/preupload',
      data: {},
      method: 'POST',
      timeout: getRequestTimeout(DOC2X_REQUEST_TIMEOUT_MS)
    }).catch(responseError);
    if (!['ok', 'success'].includes(code)) {
      throw new Error(`Failed to get pre-upload URL: ${msg}`);
    }
    const upload_url = preupload_data.url;
    const uid = preupload_data.uid;

    // 2. Upload file to pre-signed URL with binary stream
    const response = await axios
      .put(upload_url, fileBuffer, {
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Length': fileBuffer.length.toString()
        },
        timeout: getRequestTimeout(DOC2X_UPLOAD_TIMEOUT_MS)
      })
      .catch((error) => {
        throw new Error(`Failed to upload file: ${getErrText(error)}`);
      });

    if (response.status !== 200) {
      throw new Error(`Upload failed with status ${response.status}: ${response.statusText}`);
    }
    logger.debug('Doc2x file uploaded', { uid });

    // 3. 按上传完成时间安排查询。小文件只在第 1、3 秒额外查两次，大文件仍每 5 秒查一次。
    const checkResult = async () => {
      const uploadedAt = Date.now();
      const earlyPolls =
        fileBuffer.byteLength < DOC2X_LARGE_PDF_BYTES ? [1000, 3000, DOC2X_POLL_INTERVAL_MS] : [];
      let waitMs = earlyPolls.shift() ?? DOC2X_POLL_INTERVAL_MS;
      let failures = 0;

      while (await waitForNextPoll(waitMs)) {
        let responseData: ApiResponseDataType<{
          progress?: number;
          status: string;
          result?: {
            pages: {
              md: string;
            }[];
          };
        }>;
        try {
          responseData = await request({
            url: `/v2/parse/status?uid=${uid}`,
            data: null,
            method: 'GET',
            timeout: getRequestTimeout(DOC2X_REQUEST_TIMEOUT_MS)
          });
        } catch (error) {
          // 在格式化错误之前判断 HTTP 状态。仅重查原 uid，不重放创建任务或上传请求。
          const { status, code } = getSafeHttpErrorFields({
            error,
            statusSource: 'responseOrDirect'
          });
          const retryable =
            status !== undefined
              ? status === 408 || status === 429 || status >= 500
              : isAxiosError(error) && !error.response && error.code !== 'ERR_CANCELED';
          if (!retryable) return responseError(error);

          const retryAfter = isAxiosError(error)
            ? parseRetryAfterMs(error.response?.headers?.['retry-after'])
            : undefined;
          const backoff = Math.min(DOC2X_MAX_BACKOFF_MS, 1000 * 2 ** failures++);
          waitMs = Math.max(retryAfter ?? 0, backoff + Math.floor(Math.random() * 500));
          logger.warn('Doc2x result polling failed', { status, code, waitMs });
          continue;
        }

        if (getRemainingMs() <= 0) break;
        const { code, data: resultData, msg } = responseData;
        if (!['ok', 'success'].includes(code)) {
          throw new Error(`Failed to get result (uid: ${uid}): ${msg}`);
        }

        if (resultData.status === 'ready' || resultData.status === 'processing') {
          logger.debug('Doc2x parse in progress', {
            uid,
            status: resultData.status,
            progress: resultData.progress
          });
          failures = 0;
          // 跳过慢请求或退避期间错过的时点，避免补发积压的查询。
          const elapsed = Date.now() - uploadedAt;
          while (earlyPolls.length && earlyPolls[0] <= elapsed) earlyPolls.shift();
          const next = earlyPolls.shift();
          waitMs = next === undefined ? DOC2X_POLL_INTERVAL_MS : Math.max(1000, next - elapsed);
          continue;
        }

        if (resultData.status === 'failed') {
          throw new Error(
            `Failed to get result (uid: ${uid}): ${msg || 'provider processing failed'}`
          );
        }

        if (resultData.status !== 'success' || !resultData.result?.pages) {
          throw new Error(
            `Failed to get result (uid: ${uid}): unknown status ${resultData.status}`
          );
        }

        const cleanedText = resultData.result.pages
          .map((page) => page.md)
          .join('')
          .replace(/\\[\(\)]/g, '$')
          .replace(/\\[\[\]]/g, '$$')
          .replace(/<img\s+src="([^"]+)"(?:\s*\?[^>]*)?(?:\s*\/>|>)/g, '![img]($1)')
          .replace(/<!-- Media -->/g, '')
          .replace(/<!-- Footnote -->/g, '')
          .replace(/<!-- Meanless:[\s\S]*?-->/g, '')
          .replace(/<!-- figureText:[\s\S]*?-->/g, '')
          .replace(/\$(.+?)\s+\\tag\{(.+?)\}\$/g, '$$$1 \\qquad \\qquad ($2)$$')
          .replace(/\\text\{([^}]*?)(\b\w+)_(\w+\b)([^}]*?)\}/g, '\\text{$1$2\\_$3$4}');
        const remainingTags = cleanedText.match(/<!--[\s\S]*?-->/g);
        if (remainingTags) {
          logger.warn('Doc2x cleaned markdown still contains tags', {
            count: remainingTags.length,
            tags: remainingTags.slice(0, 3)
          });
        }
        return {
          text: cleanedText,
          pages: resultData.result.pages.length
        };
      }
      throw createDoc2xTimeoutError(`Failed to get result (uid: ${uid}): Process timeout`);
    };

    const { text, pages } = await checkResult();

    const uploadImageWithDeadline = async (
      image: Parameters<NonNullable<typeof options.uploadImage>>[0]
    ): Promise<UploadedFileResult> => {
      if (!options.uploadImage) {
        throw new Error('Doc2x image upload handler is not configured');
      }

      const timeoutMs = getRequestTimeout(Number.MAX_SAFE_INTEGER);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => {
        controller.abort(createDoc2xTimeoutError());
      }, timeoutMs);

      try {
        const result = await options.uploadImage({ ...image, signal: controller.signal });
        if (getRemainingMs() <= 0) {
          throw createDoc2xTimeoutError();
        }
        return result;
      } finally {
        clearTimeout(timeoutId);
      }
    };

    const formatText = await parseMarkdownBase64Images(text, {
      parseBase64: true,
      parseHttp: true,
      controller: options.uploadImage
        ? async (image) => {
            if (image.type === 'base64') {
              return uploadImageWithDeadline({
                type: 'base64',
                mime: image.mime,
                base64: image.base64,
                dataUrl: image.dataUrl
              });
            }

            try {
              const { buffer, mime } = await getImageBuffer(image.url, {
                timeoutMs: getRequestTimeout(DOC2X_IMAGE_DOWNLOAD_TIMEOUT_MS)
              });
              return uploadImageWithDeadline({
                type: 'http',
                url: image.url,
                mime,
                buffer
              });
            } catch (error) {
              logger.warn('Doc2x image transfer failed', { url: image.url, error });
              throw error;
            }
          }
        : undefined
    });

    logger.debug('Doc2x PDF parse finished', {
      durationMs: Date.now() - startTime,
      pages
    });

    return {
      pages,
      // 文本清理会消耗反斜杠，表格转义必须最后执行，避免单元格再次变成列分隔符。
      text: htmlTable2Md(formatText)
    };
  };

  return {
    parsePDF
  };
};
