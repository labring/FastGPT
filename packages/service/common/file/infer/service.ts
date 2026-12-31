import { isAxiosError, type AxiosResponse } from 'axios';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { getAxiosHeaderValue } from '@fastgpt/global/common/axios/utils';
import { axios, type SafeAxiosRequestConfig } from '../../api/axios';
import { isSignedDownloadAliasFilename } from '../../s3/accessLink/url';
import {
  DEFAULT_CONTENT_TYPE,
  normalizeMimeType,
  resolveMimeExtension,
  resolveMimeType
} from '../../s3/utils/mime';
import {
  destroyStreamSafely,
  extractValidFilenameFromUrl,
  getAxiosResponseFinalUrl,
  hasValidFileExtension,
  isConcreteFileExtension,
  isGenericBinaryMimeType,
  isNonDocumentTextSniff,
  MAX_FILE_PROBE_BYTES,
  readBoundedStreamPrefix,
  resolveRemoteResponseFilename,
  sanitizeRemoteFilename,
  sniffFileContent,
  stripUrlHash
} from '../read/sniff';
import { isLikelyTextBuffer } from '../read/text';

type ProbedHttpFileType = {
  url: string;
  filename: string;
  extension: string;
  contentType: string;
  /** 前 8 KiB 前缀未命中明确二进制魔数且通过文本启发式判定时为 true，供前置解析层兜底 `txt`。 */
  isLikelyText: boolean;
};

/**
 * 推测 HTTP(S) 文件元数据：HEAD 明确 MIME/有效后缀 → GET 响应头或前 8 KiB 文件签名 → 文件名。
 * 额外返回 `isLikelyText` 供 `read/source.ts` 前置解析层在不合成假文件名的前提下兜底 `txt`。
 */
export const probeHttpFileType = async ({
  url,
  timeoutMs = 3000,
  signal,
  validateUrl
}: {
  url: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 业务 URL 准入策略；初始请求和每次重定向都执行，底层始终保留 SSRF 检查。 */
  validateUrl?: (url: string) => boolean;
}): Promise<ProbedHttpFileType> => {
  const parsedUrl = new URL(url);
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new Error('External file URL must use HTTP(S)');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 2) {
    throw new Error('File probe timeout must be at least 2 milliseconds');
  }
  signal?.throwIfAborted();

  const maxProbeBytes = MAX_FILE_PROBE_BYTES;
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('File probe timed out')), timeoutMs);
  const config: SafeAxiosRequestConfig = {
    responseType: 'stream',
    signal: controller.signal,
    timeout: timeoutMs,
    // 文件签名针对原始字节；不解压不受控的远端响应。
    headers: { 'Accept-Encoding': 'identity' },
    decompress: false,
    __safeAxios: { validateUrl }
  };

  /** DNS/重定向预检可能尚未进入 Axios adapter，必须独立响应总预算和调用方取消。 */
  const requestWithAbort = async (request: Promise<AxiosResponse<Readable>>) => {
    let onAbort: () => void = () => {};
    try {
      return await Promise.race([
        request.then(
          (response) => {
            // 取消后才返回的响应也要释放；race 已结束仍会消费该 Promise，避免遗留流和拒绝。
            if (controller.signal.aborted) destroyStreamSafely(response.data);
            controller.signal.throwIfAborted();
            return response;
          },
          (error) => {
            if (isAxiosError<Readable>(error)) destroyStreamSafely(error.response?.data);
            throw error;
          }
        ),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(controller.signal.reason);
          controller.signal.addEventListener('abort', onAbort, { once: true });
          if (controller.signal.aborted) onAbort();
        })
      ]);
    } finally {
      controller.signal.removeEventListener('abort', onAbort);
    }
  };

  /** URL 路径只解码一次；query 和 Content-Disposition 的解析器已经完成解码。 */
  const urlFilename = (() => {
    const queryName = parsedUrl.searchParams.get('filename');
    if (queryName) return queryName;
    const decoded = (() => {
      try {
        return decodeURIComponent(parsedUrl.pathname);
      } catch {
        return parsedUrl.pathname;
      }
    })();
    return decoded.endsWith('/') ? '' : decoded;
  })();
  /** 删除远端名称中的路径和控制字符，后缀与更可靠的 MIME/签名保持一致。 */
  const result = ({
    mime,
    detectedExtension,
    responseFilename = '',
    isLikelyText = false
  }: {
    mime?: string;
    detectedExtension?: string;
    responseFilename?: string;
    isLikelyText?: boolean;
  } = {}): ProbedHttpFileType => {
    const safeResponseFilename = sanitizeRemoteFilename(responseFilename);
    const rawUrlFilename = sanitizeRemoteFilename(urlFilename);
    const fallbackUrlFilename =
      rawUrlFilename && !isSignedDownloadAliasFilename({ url, filename: rawUrlFilename })
        ? rawUrlFilename
        : '';
    const initialFilename = extractValidFilenameFromUrl(url) || fallbackUrlFilename;
    const filename = safeResponseFilename || initialFilename || 'file';
    const hasValidOriginalExt = hasValidFileExtension({
      url: safeResponseFilename ? undefined : url,
      filename
    });
    const originalExtension = hasValidOriginalExt ? path.extname(filename).toLowerCase() : '';
    // 已有具体文件后缀（如 .doc/.xls/.ppt）时，不被通用 OLE 容器 .cfb 覆盖；
    // .bin/.dat 等不透明二进制后缀、短链凭证、伪后缀或动态脚本后缀不阻断内容识别。
    const keepOriginalOverCfb =
      detectedExtension === '.cfb' && hasValidOriginalExt && isConcreteFileExtension(filename);
    const effectiveMime = keepOriginalOverCfb ? undefined : mime;
    const effectiveDetectedExtension = keepOriginalOverCfb ? undefined : detectedExtension;
    const contentType =
      effectiveMime ?? (hasValidOriginalExt ? resolveMimeType([filename]) : DEFAULT_CONTENT_TYPE);
    const mimeExtension = effectiveMime ? resolveMimeExtension(contentType) : '';
    const shouldUseMimeExtension = Boolean(
      effectiveMime &&
      !(hasValidOriginalExt && resolveMimeType([filename], '') === contentType) &&
      (mimeExtension || /^(?:image|audio|video|text)\//.test(contentType))
    );
    const extension =
      effectiveDetectedExtension ?? (shouldUseMimeExtension ? mimeExtension : originalExtension);
    return {
      url,
      filename: extension
        ? `${filename.slice(0, filename.length - originalExtension.length)}${extension}`
        : filename,
      extension,
      contentType,
      isLikelyText
    };
  };

  /** 单次响应独立提取直接类型证据：非通用 MIME 或可映射到具体类型/受支持文档的响应后缀。 */
  const readHeaders = (response: Pick<AxiosResponse, 'headers' | 'config'>) => {
    const mime = normalizeMimeType(getAxiosHeaderValue(response.headers['content-type']), '');
    const effectiveMime = isGenericBinaryMimeType(mime) ? undefined : mime;
    const { filename, hasValidExtension } = resolveRemoteResponseFilename({
      url,
      finalUrl: getAxiosResponseFinalUrl(response),
      contentDisposition: getAxiosHeaderValue(response.headers['content-disposition'])
    });
    const hasConcreteExtension = hasValidExtension && isConcreteFileExtension(filename);
    return {
      mime: effectiveMime,
      filename,
      hasDirectInfo: Boolean(effectiveMime || hasConcreteExtension)
    };
  };

  let headBareFilename = '';
  let headFinalUrl = '';
  let headSucceeded = false;
  try {
    // 1. 优先只取响应头；只要 HEAD 给出明确 MIME 或有效文件后缀即早退，绝不再发探测 GET。
    try {
      const response = await requestWithAbort(
        axios.head<Readable>(url, {
          ...config,
          timeout: Math.floor(timeoutMs / 2)
        })
      );
      destroyStreamSafely(response.data);
      headSucceeded = true;
      const { mime, filename, hasDirectInfo } = readHeaders(response);
      if (hasDirectInfo) return result({ mime, responseFilename: filename });
      // 仅在 HEAD 未携带任何后缀时保留裸显示名与最终地址，供同址 GET 无文件名时回退，绝不跨响应传递后缀。
      if (filename && !path.extname(filename)) {
        headBareFilename = filename;
        headFinalUrl = stripUrlHash(getAxiosResponseFinalUrl(response) ?? url);
      }
      if (getAxiosHeaderValue(response.headers['content-length'])?.trim() === '0') {
        return result({ responseFilename: headBareFilename });
      }
    } catch (error) {
      if (!isAxiosError(error)) throw error;
      destroyStreamSafely(error.response?.data);
      const canRetry =
        [403, 405, 501].includes(error.response?.status ?? 0) ||
        ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET'].includes(error.code ?? '');
      if (!canRetry || controller.signal.aborted) throw error;
    }

    // 2. 仅当 HEAD 无任何直接类型信息或可回退失败时发 GET；Range 是提示，实际由客户端截断。
    let response: AxiosResponse<Readable>;
    try {
      response = await requestWithAbort(
        axios.get<Readable>(url, {
          ...config,
          headers: { ...config.headers, Range: `bytes=0-${maxProbeBytes - 1}` }
        })
      );
    } catch (error) {
      if (
        isAxiosError<Readable>(error) &&
        error.response?.status === 416 &&
        /^bytes \*\/0$/i.test(
          getAxiosHeaderValue(error.response.headers?.['content-range'])?.trim() ?? ''
        )
      ) {
        destroyStreamSafely(error.response.data);
        if (headSucceeded || controller.signal.aborted) {
          controller.signal.throwIfAborted();
          const emptyFinalUrl = stripUrlHash(getAxiosResponseFinalUrl(error.response) ?? url);
          return result({
            responseFilename: headFinalUrl === emptyFinalUrl ? headBareFilename : ''
          });
        }
        response = await requestWithAbort(axios.get<Readable>(url, config));
      } else {
        throw error;
      }
    }
    try {
      const { mime, filename, hasDirectInfo } = readHeaders(response);
      const getFinalUrl = stripUrlHash(getAxiosResponseFinalUrl(response) ?? url);
      const responseFilename = filename || (headFinalUrl === getFinalUrl ? headBareFilename : '');
      if (hasDirectInfo) return result({ mime, responseFilename });
      const encoding = getAxiosHeaderValue(response.headers['content-encoding']);
      if (encoding && encoding.toLowerCase() !== 'identity') return result({ responseFilename });

      let rangeTotalBytes: number | undefined;
      let rangeKnownTruncated = false;
      if (response.status === 206) {
        const match = /^bytes 0-(\d+)\/(\d+|\*)$/i.exec(
          getAxiosHeaderValue(response.headers['content-range']) ?? ''
        );
        if (!match) throw new Error('File probe requires a range starting at byte zero');
        rangeTotalBytes = match[2] === '*' ? undefined : Number(match[2]);
        rangeKnownTruncated =
          match[2] === '*' ||
          (rangeTotalBytes !== undefined && Number(match[1]) + 1 < rangeTotalBytes);
      }
      const rawLen = getAxiosHeaderValue(response.headers['content-length'])?.trim();
      const totalBytes =
        rangeTotalBytes ?? (rawLen && /^\d+$/.test(rawLen) ? Number(rawLen) : undefined);

      const { buffer: prefixBuffer, isTruncated } = await readBoundedStreamPrefix({
        stream: response.data,
        maxBytes: maxProbeBytes,
        totalBytes,
        knownTruncated: rangeKnownTruncated
      });
      // 在 CPU 识别之前关闭连接，避免继续接收正文；不把下载错误吞成类型未知。
      destroyStreamSafely(response.data);

      const sniffed = await sniffFileContent({ buffer: prefixBuffer, isTruncated });
      const detected = sniffed && !isNonDocumentTextSniff(sniffed) ? sniffed : undefined;
      return result({
        mime: detected?.mime,
        detectedExtension: detected ? `.${detected.ext}` : undefined,
        responseFilename,
        isLikelyText: !detected && prefixBuffer.length > 0 && isLikelyTextBuffer(prefixBuffer)
      });
    } finally {
      destroyStreamSafely(response.data);
    }
  } catch (error) {
    // 非 2xx 的 GET 也可能携带未结束的错误正文，不能遗留该流。
    if (isAxiosError<Readable>(error)) destroyStreamSafely(error.response?.data);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    // 同时释放失败响应和重定向过程中仍持有的连接。
    controller.abort();
  }
};

/** 对外 URL 文件类型推测入口（保持原有返回契约，不暴露内部文本兜底标记）。 */
export const inferFileTypeFromUrl = async (
  params: Parameters<typeof probeHttpFileType>[0]
): Promise<{ url: string; filename: string; extension: string; contentType: string }> => {
  const { url, filename, extension, contentType } = await probeHttpFileType(params);
  return { url, filename, extension, contentType };
};
