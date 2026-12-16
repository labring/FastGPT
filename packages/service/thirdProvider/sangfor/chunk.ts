import { axiosWithoutSSRF } from '../../common/api/axios';
import { getLogger, LogCategories } from '../../common/logger';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';

const logger = getLogger(LogCategories.MODULE.DATASET.FILE_PARSE);

const isNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

type IultmzhChunkItem = {
  text: string;
  /** 该分块在原文 markdown 中的起止行号（1-based），服务可能不返回 */
  start_line?: number;
  end_line?: number;
  /** 该分块在原文 markdown 中的起止字符偏移（0-based），服务可能不返回 */
  start_char?: number;
  end_char?: number;
  /** 该分块原始文件页码区间（1-based 闭区间）；请求带 page_boundaries 时由服务算好，未带时为 null */
  page_start?: number | null;
  page_end?: number | null;
};
type IultmzhChunkResponse = {
  chunks?: IultmzhChunkItem[];
  count?: number;
};

/**
 * 调用智能分块服务完成「文本→chunk」。服务契约:
 * POST JSON { markdown, chunk_sizes?, page_boundaries? }
 *   → 200 { chunks: [{ index, text, start_line, end_line, start_char, end_char, type,
 *                       page_start, page_end }], count }
 * 鉴权为可选的 `Authorization: Bearer <key>`。平台消费每个 chunk 的 text，并把服务返回的
 * `start_line`/`end_line`（1-based 行号）、`start_char`/`end_char`（0-based 字符偏移）与
 * `page_start`/`page_end`（页码 1-based 闭区间，由请求里的 page_boundaries 换算）落进分块 metadata。
 *
 * 未配置地址时不静默回退本地分块,直接抛错,避免用户在不知情的情况下拿到低质量分块。
 * 携带 page_boundaries 被服务以 422 拒绝（旧版本）时，自动不带该字段重试一次
 * （页码退化为 null），保证部署顺序无关。
 */
export const chunkByIultmzh = async ({
  text,
  imageIdList,
  url,
  key,
  chunkSize,
  timeoutMs,
  pageBoundaries
}: {
  text: string;
  imageIdList?: string[];
  url?: string;
  key?: string;
  chunkSize: number;
  timeoutMs: number;
  /** `/v1/pdfparse` 的 page_boundaries（0-based 字符偏移或 1-based 行号）；带上后服务返回 page_start/page_end */
  pageBoundaries?: number[];
}): Promise<
  {
    q: string;
    a: string;
    indexes: string[];
    imageIdList?: string[];
    metadata?: { pageRange: Record<string, number> };
  }[]
> => {
  if (!url) {
    throw DatasetErrEnum.externalChunkNotConfigured;
  }

  // 带 page_boundaries 时不能 trim：边界坐标是按传入文本算的，trim 会让偏移整体错位。
  // （调用方在 read.ts 里已保证 pageBoundaries 与 text 同一份文本。）
  const rawText = text || '';
  const markdown = pageBoundaries?.length ? rawText : rawText.trim();
  if (!markdown) {
    return [];
  }

  const startedAt = Date.now();

  logger.info('Iultmzh chunking: routing text-to-chunk to external service', {
    url,
    textLength: markdown.length,
    chunkSize,
    timeoutMs,
    hasServiceKey: Boolean(key)
  });

  const requestBody = (withPageBoundaries: boolean) => ({
    markdown,
    chunk_sizes: { text: chunkSize },
    ...(withPageBoundaries && pageBoundaries?.length ? { page_boundaries: pageBoundaries } : {})
  });
  const postChunk = async (body: Record<string, unknown>) => {
    const { data: res } = await axiosWithoutSSRF.post<IultmzhChunkResponse>(url, body, {
      headers: key ? { Authorization: `Bearer ${key}` } : undefined,
      timeout: timeoutMs
    });
    return res;
  };

  let data: IultmzhChunkResponse;
  try {
    data = await postChunk(requestBody(true));
  } catch (err) {
    // 部署顺序兼容：旧版 chunk 服务（ChunkRequest 是 extra="forbid"）
    // 不认 page_boundaries → 422 校验失败。降级重试一次不带该字段（页码整体退回 null），
    // 不让「FastGPT 先于 chunk 服务升级」把整次智能分块 / 入库打挂。
    const isValidationError = (error: unknown): boolean => {
      if (!error || typeof error !== 'object') return false;
      const response = (error as { response?: { status?: unknown } }).response;
      return response?.status === 422;
    };
    if (pageBoundaries?.length && isValidationError(err)) {
      logger.warn('Iultmzh chunking rejected page_boundaries (422), retry without it', {
        url,
        textLength: markdown.length,
        chunkSize,
        durationMs: Date.now() - startedAt
      });
      try {
        data = await postChunk(requestBody(false));
      } catch (retryErr) {
        logger.error('Iultmzh chunking request failed', {
          url,
          textLength: markdown.length,
          chunkSize,
          timeoutMs,
          durationMs: Date.now() - startedAt,
          error: retryErr instanceof Error ? retryErr : new Error(getErrText(retryErr))
        });
        throw DatasetErrEnum.externalChunkFailed;
      }
    } else {
      logger.error('Iultmzh chunking request failed', {
        url,
        textLength: markdown.length,
        chunkSize,
        timeoutMs,
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err : new Error(getErrText(err))
      });
      throw DatasetErrEnum.externalChunkFailed;
    }
  }

  if (!Array.isArray(data?.chunks)) {
    logger.error('Iultmzh chunking response invalid', {
      url,
      textLength: markdown.length,
      chunkSize,
      durationMs: Date.now() - startedAt,
      serviceCount: data?.count
    });
    throw DatasetErrEnum.externalChunkInvalidResponse;
  }

  const chunks: {
    text: string;
    startLine?: number;
    endLine?: number;
    startChar?: number;
    endChar?: number;
    pageStart?: number;
    pageEnd?: number;
  }[] = [];
  for (const item of data.chunks) {
    if (!item || typeof item !== 'object' || typeof item.text !== 'string' || !item.text.trim()) {
      logger.error('Iultmzh chunking response invalid', {
        url,
        textLength: markdown.length,
        chunkSize,
        durationMs: Date.now() - startedAt,
        responseChunkCount: data.chunks.length,
        serviceCount: data.count
      });
      throw DatasetErrEnum.externalChunkInvalidResponse;
    }
    chunks.push({
      text: item.text,
      ...(Number.isInteger(item.start_char) && Number.isInteger(item.end_char)
        ? { startChar: item.start_char as number, endChar: item.end_char as number }
        : {}),
      ...(Number.isInteger(item.start_line) && Number.isInteger(item.end_line)
        ? { startLine: item.start_line as number, endLine: item.end_line as number }
        : {}),
      ...(isPositiveInt(item.page_start) && isPositiveInt(item.page_end)
        ? { pageStart: item.page_start, pageEnd: item.page_end }
        : {})
    });
  }

  // 平台只在文本足够长时才调用服务,返回 0 个分块视为异常,不静默产出空结果。
  if (chunks.length === 0) {
    logger.error('Iultmzh chunking response empty', {
      url,
      textLength: markdown.length,
      chunkSize,
      durationMs: Date.now() - startedAt,
      responseChunkCount: 0,
      serviceCount: data.count
    });
    throw DatasetErrEnum.externalChunkInvalidResponse;
  }

  logger.info('Iultmzh chunking request completed', {
    url,
    textLength: markdown.length,
    chunkSize,
    durationMs: Date.now() - startedAt,
    responseChunkCount: chunks.length,
    serviceCount: data.count
  });

  return chunks.map((item) => {
    // 位置/页码统一落到 metadata.pageRange 这一内部命名空间（不占用通用键，见 pageRange.ts）。
    // 同时落两套单位：字符偏移（0-based）与行号（1-based）——边界可能是字符偏移（office
    // aligned / 内置 pdfjs）或行号（MinerU native），由消费方按边界单位选用。
    const pageRange: Record<string, number> = {};
    // chunks 数组在上方已把 snake_case 响应归一为 camelCase，这里必须读 camelCase，
    // 否则 metadata 永远为空（页码不落库）
    if (isNonNegInt(item.startChar) && isNonNegInt(item.endChar)) {
      pageRange.startChar = item.startChar;
      pageRange.endChar = item.endChar;
    }
    if (isPositiveInt(item.startLine) && isPositiveInt(item.endLine)) {
      pageRange.startLine = item.startLine;
      pageRange.endLine = item.endLine;
    }
    if (
      isPositiveInt(item.pageStart) &&
      isPositiveInt(item.pageEnd) &&
      item.pageEnd >= item.pageStart
    ) {
      pageRange.pageStart = item.pageStart;
      pageRange.pageEnd = item.pageEnd;
    }
    return {
      q: item.text,
      a: '',
      indexes: [],
      ...(Object.keys(pageRange).length ? { metadata: { pageRange } } : {}),
      imageIdList
    };
  });
};
