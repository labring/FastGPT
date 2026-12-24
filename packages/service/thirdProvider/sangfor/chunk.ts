import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { isAxiosError } from 'axios';
import { axiosWithoutSSRF } from '../../common/api/axios';
import { getLogger, LogCategories } from '../../common/logger';
import { getServiceAxiosMaxContentLength } from '../../common/system/constants';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { getAxiosContentType } from '@fastgpt/global/common/axios/utils';
import type { DatasetRawTextChunk } from '../../core/dataset/training/utils';
import type { DatasetDataSystemPageRange } from '@fastgpt/global/core/dataset/pageRange';

const logger = getLogger(LogCategories.MODULE.DATASET.FILE_PARSE);

const isNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;
const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

const legacyChunkResponseSchema = z.object({
  chunks: z.array(
    z.object({
      text: z.string(),
      // 可选定位字段：正文/结构/计数保持严格，坐标一律走同一套容错归一（见 normalizeChunkItem），
      // 坏坐标（null/空串/字符串/负数）只降级为缺省，不能让整批正文失败。
      start_line: z.unknown().optional(),
      end_line: z.unknown().optional(),
      start_char: z.unknown().optional(),
      end_char: z.unknown().optional(),
      page_start: z.unknown().optional(),
      page_end: z.unknown().optional()
    })
  ),
  count: z.number().optional()
});

/** 归一 camelCase 后的分块条目：位置/页码字段可能缺省（服务版本/请求参数决定）。 */
type ChunkItem = {
  text: string;
  startLine?: number;
  endLine?: number;
  startChar?: number;
  endChar?: number;
  pageStart?: number;
  pageEnd?: number;
};

/** 两个协议（NDJSON / 旧整包 JSON）共用同一套坐标容错：非合法整数一律当缺省。 */
const normalizeChunkItem = (item: {
  text: string;
  start_line?: unknown;
  end_line?: unknown;
  start_char?: unknown;
  end_char?: unknown;
  page_start?: unknown;
  page_end?: unknown;
}): ChunkItem => ({
  text: item.text,
  // 与页码一致：除类型外还要校验顺序（字符区间是半开区间，必须 end > start；行号区间允许单行）
  ...(isNonNegInt(item.start_char) &&
  isNonNegInt(item.end_char) &&
  item.end_char > item.start_char
    ? { startChar: item.start_char, endChar: item.end_char }
    : {}),
  ...(isPositiveInt(item.start_line) && isPositiveInt(item.end_line) && item.end_line >= item.start_line
    ? { startLine: item.start_line, endLine: item.end_line }
    : {}),
  ...(isPositiveInt(item.page_start) &&
  isPositiveInt(item.page_end) &&
  item.page_end >= item.page_start
    ? { pageStart: item.page_start, pageEnd: item.page_end }
    : {})
});

type ChunkResponseMode = 'ndjson' | 'json';
type ChunkResponseResult = {
  mode: ChunkResponseMode;
  items: ChunkItem[];
  serviceCount?: number;
  firstFrameMs?: number;
};

// 请求体按片转义，避免在内存里再构造一份完整 JSON 字符串和 Buffer。
const REQUEST_JSON_SLICE_CHARS = 64 * 1024;
// NDJSON 流不缓存原文，按输入规模放宽上限，防止异常服务端无界输出。
const MAX_NDJSON_RESPONSE_BYTES_BASE = 8 * 1024 * 1024;
const MAX_NDJSON_RESPONSE_BYTES_PER_INPUT_CHAR = 4;

const isChunkServiceError = (err: unknown) =>
  err === DatasetErrEnum.externalChunkFailed ||
  err === DatasetErrEnum.externalChunkInvalidResponse ||
  err === DatasetErrEnum.externalChunkNotConfigured;

/**
 * 把 markdown 编码成 JSON 请求体分片。切片不切断代理对，保证每片可独立 JSON 转义；
 * 分片形式让请求走 chunked 上传，服务端可以边收边解析。
 */
function* createJsonBodySlices(
  markdown: string,
  chunkSize: number,
  pageBoundaries?: number[]
): Generator<Buffer> {
  yield Buffer.from('{"markdown":"');
  let start = 0;
  while (start < markdown.length) {
    let end = Math.min(start + REQUEST_JSON_SLICE_CHARS, markdown.length);
    if (end < markdown.length) {
      const code = markdown.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    yield Buffer.from(JSON.stringify(markdown.slice(start, end)).slice(1, -1));
    start = end;
  }
  // page_boundaries 是纯数字数组，JSON.stringify 一次成段（无转义分片问题）。
  const tail = pageBoundaries?.length
    ? `","chunk_sizes":${JSON.stringify({ text: chunkSize })},"page_boundaries":${JSON.stringify(pageBoundaries)}}`
    : `","chunk_sizes":${JSON.stringify({ text: chunkSize })}}`;
  yield Buffer.from(tail);
}

const toReadable = (data: unknown): Readable => {
  if (data instanceof Readable) return data;
  if (Buffer.isBuffer(data)) return Readable.from([data]);
  if (data instanceof Uint8Array) return Readable.from([Buffer.from(data)]);
  if (typeof data === 'string') return Readable.from([Buffer.from(data)]);
  throw DatasetErrEnum.externalChunkInvalidResponse;
};

/** 按行切分文本片，处理一行跨多个网络块的情况。 */
async function* splitLines(pieces: AsyncGenerator<string>): AsyncGenerator<string> {
  let pending = '';
  for await (const piece of pieces) {
    pending += piece;
    let start = 0;
    let lineEnd = pending.indexOf('\n', start);
    while (lineEnd >= 0) {
      yield pending.slice(start, lineEnd);
      start = lineEnd + 1;
      lineEnd = pending.indexOf('\n', start);
    }
    pending = pending.slice(start);
  }
  if (pending) yield pending;
}

const parseJsonObject = (raw: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * NDJSON 分块事件解析器。协议:
 * - `{"event":"chunk","text":"..."}` 分片事件;
 * - `{"event":"done","count":N}` 终态,count 必须与收到的分片数一致;
 * - `{"event":"error","detail":"..."}` 流中途失败(HTTP 已是 200)。
 */
class NdjsonChunkParser {
  private readonly items: ChunkItem[] = [];
  private doneCount: number | undefined;
  private finished = false;
  private firstFrameAt: number | undefined;

  /** 处理一行;返回 true 表示收到终态 done。协议违规抛 externalChunkInvalidResponse。 */
  pushLine(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed) return this.finished;

    const record = parseJsonObject(trimmed);
    if (!record) throw DatasetErrEnum.externalChunkInvalidResponse;
    if (this.firstFrameAt === undefined) this.firstFrameAt = Date.now();

    if (record.event === 'chunk') {
      if (typeof record.text !== 'string' || !record.text.trim()) {
        throw DatasetErrEnum.externalChunkInvalidResponse;
      }
      this.items.push(
        normalizeChunkItem({
          text: record.text,
          start_line: record.start_line,
          end_line: record.end_line,
          start_char: record.start_char,
          end_char: record.end_char,
          page_start: record.page_start,
          page_end: record.page_end
        })
      );
      return false;
    }

    if (record.event === 'done') {
      if (this.finished || typeof record.count !== 'number' || record.count !== this.items.length) {
        throw DatasetErrEnum.externalChunkInvalidResponse;
      }
      this.finished = true;
      this.doneCount = record.count;
      return true;
    }

    if (record.event === 'error') {
      // detail 可能回显上游收到的文档原文，不落日志，只记录校验过的标识与状态。
      logger.error('Iultmzh chunking stream error event', {
        requestId: typeof record.request_id === 'string' ? record.request_id : undefined,
        status:
          typeof record.status === 'number' || typeof record.status === 'string'
            ? record.status
            : undefined,
        errorCode: 'stream_error_event'
      });
      throw DatasetErrEnum.externalChunkFailed;
    }

    throw DatasetErrEnum.externalChunkInvalidResponse;
  }

  get result() {
    return {
      items: this.items,
      serviceCount: this.doneCount,
      firstFrameAt: this.firstFrameAt
    };
  }
}

const parseNdjsonResponse = async ({
  lines,
  firstLine,
  startedAt
}: {
  lines: AsyncGenerator<string>;
  firstLine?: string;
  startedAt: number;
}): Promise<Omit<ChunkResponseResult, 'mode'>> => {
  const parser = new NdjsonChunkParser();
  let finished = firstLine !== undefined ? parser.pushLine(firstLine) : false;

  if (!finished) {
    for await (const line of lines) {
      if (parser.pushLine(line)) {
        finished = true;
        break;
      }
    }
  }

  // 没有 done 就结束(EOF 截断)按协议违规处理,不能把半截结果当成功。
  if (!finished) throw DatasetErrEnum.externalChunkInvalidResponse;

  const { items, serviceCount, firstFrameAt } = parser.result;
  return {
    items,
    serviceCount,
    firstFrameMs: firstFrameAt !== undefined ? firstFrameAt - startedAt : undefined
  };
};

const parseLegacyResponse = (raw: string): Omit<ChunkResponseResult, 'mode'> => {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw DatasetErrEnum.externalChunkInvalidResponse;
  }
  const parsed = legacyChunkResponseSchema.safeParse(data);
  if (!parsed.success) {
    throw DatasetErrEnum.externalChunkInvalidResponse;
  }
  const items: ChunkItem[] = [];
  for (const item of parsed.data.chunks) {
    if (!item.text.trim()) {
      throw DatasetErrEnum.externalChunkInvalidResponse;
    }
    items.push(normalizeChunkItem(item));
  }
  return { items, serviceCount: parsed.data.count };
};

const collectPieces = async (pieces: AsyncIterable<string>): Promise<string> => {
  let raw = '';
  for await (const piece of pieces) raw += piece;
  return raw;
};

/**
 * 按 Content-Type 分流响应:新服务返回 NDJSON 流,旧服务返回整包 JSON。
 * Content-Type 缺失/未知时读首行嗅探:NDJSON 首行是带 event 字段的 JSON 对象。
 * 旧 JSON 与共享 axios 的非流式响应共用 getServiceAxiosMaxContentLength() 配额；
 * NDJSON 按输入规模放宽上限，消费时限制累计字节数。
 */
const readChunkResponse = async ({
  stream,
  contentType,
  startedAt,
  jsonLimit,
  ndjsonLimit
}: {
  stream: Readable;
  contentType?: string;
  startedAt: number;
  jsonLimit: number;
  ndjsonLimit: number;
}): Promise<ChunkResponseResult> => {
  const decoder = new StringDecoder('utf8');
  let totalBytes = 0;
  let maxBytes = jsonLimit;

  const setLimit = (limit: number) => {
    maxBytes = limit;
    // 嗅探后再切换上限时，已读入的字节也要按新上限校验一次。
    if (totalBytes > maxBytes) throw DatasetErrEnum.externalChunkInvalidResponse;
  };

  async function* decodeResponse(): AsyncGenerator<string> {
    for await (const raw of stream) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        throw DatasetErrEnum.externalChunkInvalidResponse;
      }
      const text = decoder.write(buf);
      if (text) yield text;
    }

    const tail = decoder.end();
    if (tail) yield tail;
  }

  const normalizedType = contentType?.toLowerCase() ?? '';

  if (normalizedType.includes('application/x-ndjson')) {
    setLimit(ndjsonLimit);
    const parsed = await parseNdjsonResponse({ lines: splitLines(decodeResponse()), startedAt });
    return { mode: 'ndjson', ...parsed };
  }
  if (normalizedType.includes('json')) {
    const raw = await collectPieces(decodeResponse());
    return { mode: 'json', ...parseLegacyResponse(raw) };
  }

  // 嗅探阶段按旧 JSON 配额约束（初始 maxBytes），判定为 NDJSON 后再切换到流式配额。
  const lines = splitLines(decodeResponse());
  let firstLine: string | undefined;
  while (firstLine === undefined) {
    const { value, done } = await lines.next();
    if (done) break;
    if (value.trim()) firstLine = value;
  }
  if (firstLine === undefined) throw DatasetErrEnum.externalChunkInvalidResponse;

  if (typeof parseJsonObject(firstLine)?.event === 'string') {
    logger.info('Iultmzh chunking sniffed response mode', { mode: 'ndjson' });
    setLimit(ndjsonLimit);
    const parsed = await parseNdjsonResponse({ lines, firstLine, startedAt });
    return { mode: 'ndjson', ...parsed };
  }

  logger.info('Iultmzh chunking sniffed response mode', { mode: 'json' });
  const restLines: string[] = [firstLine];
  for await (const line of lines) restLines.push(line);
  return { mode: 'json', ...parseLegacyResponse(restLines.join('\n')) };
};

const getHttpStatus = (err: unknown): number | undefined => {
  if (!isAxiosError(err)) return;
  const status = err.response?.status ?? err.status;
  return typeof status === 'number' ? status : undefined;
};

const getErrorCode = (err: unknown): string => {
  if (!isAxiosError(err)) return 'unknown_error';
  return typeof err.code === 'string' && err.code ? err.code : 'axios_error';
};

const getErrorStream = (err: unknown): Readable | undefined => {
  if (!isAxiosError(err)) return;
  const data = err.response?.data;
  return data instanceof Readable ? data : undefined;
};

/**
 * 调用智能分块服务完成「文本→chunk」。服务契约:
 * POST JSON { markdown, chunk_sizes?, page_boundaries? }，响应按 Content-Type 分流:
 * - `application/x-ndjson`：逐行 `{event:"chunk",text}` / `{event:"done",count}` / `{event:"error"}`；
 * - `application/json`（旧服务）：整包 `{ chunks: [{ text, ... }], count }`。
 * 鉴权为可选的 `Authorization: Bearer <key>`。平台消费每个 chunk 的 text，并把服务返回的
 * `start_line`/`end_line`、`start_char`/`end_char` 与 `page_start`/`page_end`（由请求里的
 * page_boundaries 换算）归一后落到分块系统字段 systemPageRange。
 *
 * 携带 page_boundaries 被旧版服务以 422 拒绝时，自动不带该字段重试一次（页码整体退回 null），
 * 保证部署顺序无关。
 * 未配置地址时不静默回退本地分块,直接抛错,避免用户在不知情的情况下拿到低质量分块。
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
}): Promise<DatasetRawTextChunk[]> => {
  if (!url) {
    throw DatasetErrEnum.externalChunkNotConfigured;
  }

  // 带 page_boundaries 时不能 trim：边界坐标是按传入文本算的，trim 会让偏移整体错位。
  // 不带边界时用 trim 后的文本，与升级前行为一致（422 降级重试也用同一份 trim 文本，结果不漂移）。
  const rawText = text || '';
  const trimmedText = rawText.trim();
  const markdown = pageBoundaries?.length ? rawText : trimmedText;
  if (!trimmedText) {
    return [];
  }

  const startedAt = Date.now();
  // 旧服务整包 JSON 与共享 axios 的非流式响应保持同一配额；NDJSON 按输入规模放宽。
  const jsonLimit = getServiceAxiosMaxContentLength();
  const ndjsonLimit = Math.max(
    MAX_NDJSON_RESPONSE_BYTES_BASE,
    markdown.length * MAX_NDJSON_RESPONSE_BYTES_PER_INPUT_CHAR
  );

  logger.info('Iultmzh chunking: routing text-to-chunk to external service', {
    url,
    textLength: markdown.length,
    chunkSize,
    timeoutMs,
    hasServiceKey: Boolean(key)
  });

  const abortController = new AbortController();
  let responseStream: Readable | undefined;
  let timedOut = false;
  // axios 的 timeout 只覆盖 socket 空闲,整体时长另用 AbortController 兜底。
  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    abortController.abort();
    // 请求 settle 后 axios 已移除 abort 监听，直接销毁已拿到的响应流兜底。
    responseStream?.destroy(new Error('Iultmzh chunking timeout'));
  }, timeoutMs);
  let parsed: ChunkResponseResult;

  // 每次尝试都要新建请求体流（Readable 不可复用）。
  const attemptChunk = async (withPageBoundaries: boolean): Promise<ChunkResponseResult> => {
    // 每次尝试各自计时：降级重试的 firstFrameMs 不能把首次 422 的往返算进去
    const attemptStartedAt = Date.now();
    const outbound =
      withPageBoundaries && pageBoundaries?.length ? rawText : trimmedText;
    const response = await axiosWithoutSSRF.post<Readable>(
      url,
      Readable.from(
        createJsonBodySlices(outbound, chunkSize, withPageBoundaries ? pageBoundaries : undefined),
        { objectMode: false }
      ),
      {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/x-ndjson, application/json',
          ...(key ? { Authorization: `Bearer ${key}` } : {})
        },
        // 两种响应都先拿流,再按 Content-Type 解析。
        responseType: 'stream',
        timeout: timeoutMs,
        signal: abortController.signal
      }
    );
    responseStream = toReadable(response.data);
    return readChunkResponse({
      stream: responseStream,
      contentType: getAxiosContentType(response.headers?.['content-type']),
      startedAt: attemptStartedAt,
      jsonLimit,
      ndjsonLimit
    });
  };

  try {
    try {
      try {
        parsed = await attemptChunk(true);
      } catch (err) {
        // 部署顺序兼容：旧版 chunk 服务（请求 schema extra="forbid"）不认
        // page_boundaries → 422 校验失败。降级重试一次不带该字段（页码整体退回 null），
        // 不让「FastGPT 先于 chunk 服务升级」把整次智能分块 / 入库打挂。
        if (pageBoundaries?.length && getHttpStatus(err) === 422) {
          logger.warn('Iultmzh chunking rejected page_boundaries (422), retry without it', {
            url,
            textLength: markdown.length,
            chunkSize,
            durationMs: Date.now() - startedAt
          });
          // 先释放首次 422 的响应流，再重试。
          getErrorStream(err)?.destroy();
          const retried = await attemptChunk(false);
          // 降级重试的输入经过 trim，与传入 page_boundaries 的坐标基准不同：返回的行号/字符偏移
          // 不能再拿去和原 boundaries 换算（会算错页），只保留正文（pageStart/pageEnd 也不可信）。
          parsed = {
            ...retried,
            items: retried.items.map((item) => ({ text: item.text }))
          };
        } else {
          throw err;
        }
      }
    } catch (err) {
      if (isChunkServiceError(err)) {
        logger.error('Iultmzh chunking response invalid', {
          url,
          textLength: markdown.length,
          chunkSize,
          timeoutMs,
          durationMs: Date.now() - startedAt,
          error: getErrText(err)
        });
        throw err;
      }
      // 非 2xx 的错误响应体仍是流，但 axios 此时已移除取消监听：不读取、立即销毁释放连接。
      getErrorStream(err)?.destroy();
      logger.error('Iultmzh chunking request failed', {
        url,
        textLength: markdown.length,
        chunkSize,
        timeoutMs,
        durationMs: Date.now() - startedAt,
        httpStatus: getHttpStatus(err),
        errorCode: timedOut ? 'timeout' : getErrorCode(err)
      });
      throw DatasetErrEnum.externalChunkFailed;
    }
  } finally {
    clearTimeout(deadlineTimer);
    responseStream?.destroy();
  }

  // 平台只在文本足够长时才调用服务,返回 0 个分块视为异常,不静默产出空结果。
  if (parsed.items.length === 0) {
    logger.error('Iultmzh chunking response empty', {
      url,
      textLength: markdown.length,
      chunkSize,
      durationMs: Date.now() - startedAt,
      responseMode: parsed.mode,
      responseChunkCount: 0,
      serviceCount: parsed.serviceCount
    });
    throw DatasetErrEnum.externalChunkInvalidResponse;
  }

  logger.info('Iultmzh chunking request completed', {
    url,
    textLength: markdown.length,
    chunkSize,
    durationMs: Date.now() - startedAt,
    responseMode: parsed.mode,
    responseChunkCount: parsed.items.length,
    serviceCount: parsed.serviceCount,
    firstFrameMs: parsed.firstFrameMs
  });

  return parsed.items.map((item) => {
    // 位置/页码写入独立系统字段，不能混入用户自定义 metadata。
    // 同时落两套单位：字符偏移（0-based）与行号（1-based）——边界可能是字符偏移
    // （office aligned / 内置 pdfjs）或行号（MinerU native），由消费方按边界单位选用。
    const pageRange: DatasetDataSystemPageRange = {};
    if (isNonNegInt(item.startChar) && isNonNegInt(item.endChar)) {
      pageRange.startChar = item.startChar;
      pageRange.endChar = item.endChar;
    }
    if (isPositiveInt(item.startLine) && isPositiveInt(item.endLine)) {
      pageRange.startLine = item.startLine;
      pageRange.endLine = item.endLine;
    }
    if (isPositiveInt(item.pageStart) && isPositiveInt(item.pageEnd)) {
      pageRange.pageStart = item.pageStart;
      pageRange.pageEnd = item.pageEnd;
    }
    return {
      q: item.text,
      a: '',
      indexes: [],
      ...(Object.keys(pageRange).length ? { systemPageRange: pageRange } : {}),
      imageIdList
    };
  });
};
