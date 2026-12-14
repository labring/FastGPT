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
};
type IultmzhChunkResponse = {
  chunks?: IultmzhChunkItem[];
  count?: number;
};

/**
 * 调用 sangfor 智能分块服务完成「文本→chunk」。服务契约:
 * POST JSON { markdown, chunk_sizes? } → 200 { chunks: [{ index, text, start_line, end_line, type }], count }
 * 鉴权为可选的 `Authorization: Bearer <key>`。平台消费每个 chunk 的 text，并把服务返回的
 * `start_line`/`end_line`（1-based 行号）与 `start_char`/`end_char`（0-based 字符偏移）
 * 双单位落进分块 metadata（供「分块→原文件页码」换算）。
 *
 * 未配置地址时不静默回退本地分块,直接抛错,避免用户在不知情的情况下拿到低质量分块。
 */
export const chunkByIultmzh = async ({
  text,
  imageIdList,
  url,
  key,
  chunkSize,
  timeoutMs
}: {
  text: string;
  imageIdList?: string[];
  url?: string;
  key?: string;
  chunkSize: number;
  timeoutMs: number;
}): Promise<
  {
    q: string;
    a: string;
    indexes: string[];
    imageIdList?: string[];
    metadata?: Record<string, number>;
  }[]
> => {
  if (!url) {
    throw DatasetErrEnum.externalChunkNotConfigured;
  }

  const markdown = (text || '').trim();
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

  let data: IultmzhChunkResponse;
  try {
    const { data: res } = await axiosWithoutSSRF.post<IultmzhChunkResponse>(
      url,
      { markdown, chunk_sizes: { text: chunkSize } },
      {
        headers: key ? { Authorization: `Bearer ${key}` } : undefined,
        timeout: timeoutMs
      }
    );
    data = res;
  } catch (err) {
    logger.error('Iultmzh chunking request failed', {
      url,
      textLength: markdown.length,
      chunkSize,
      timeoutMs,
      durationMs: Date.now() - startedAt,
      error: getErrText(err)
    });
    throw DatasetErrEnum.externalChunkFailed;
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
    // metadata 同时落两套单位：字符偏移（0-based）与行号（1-based）。
    // 边界可能是字符偏移（office aligned / 内置 pdfjs）或行号（MinerU native），
    // 由消费方按边界单位选用；只落一套会在另一种单位下全部判空。
    const metadata: Record<string, number> = {};
    // chunks 数组在上方已把 snake_case 响应归一为 camelCase，这里必须读 camelCase，
    // 否则 metadata 永远为空（页码不落库）
    if (isNonNegInt(item.startChar) && isNonNegInt(item.endChar)) {
      metadata.startChar = item.startChar;
      metadata.endChar = item.endChar;
    }
    if (isPositiveInt(item.startLine) && isPositiveInt(item.endLine)) {
      metadata.startLine = item.startLine;
      metadata.endLine = item.endLine;
    }
    return {
      q: item.text,
      a: '',
      indexes: [],
      ...(Object.keys(metadata).length ? { metadata } : {}),
      imageIdList
    };
  });
};
