import { Readable } from 'node:stream';
import {
  ChunkSettingModeEnum,
  ChunkTriggerConfigTypeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetSourceReadTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { estimateDatasetChunkPayloadBytes } from '@fastgpt/global/core/dataset/utils';
import type { IultmzhFileParseConfigType } from '@fastgpt/global/core/dataset/type';
import { urlsFetch } from '../../common/string/cheerio';
import { type TextSplitProps } from '../../common/string/textSplitter';
import { readFileContentBySource } from '../../common/file/read/utils';
import { getApiDatasetRequest } from './apiDataset';
import { chunkByIultmzh } from '../../thirdProvider/sangfor/chunk';
import { serviceEnv } from '../../env';
import Papa from 'papaparse';
import type { ApiDatasetServerType } from '@fastgpt/global/core/dataset/apiDataset/type';
import { readRawContentFromSource, text2Chunks } from '../../worker/function';
import { retryFn } from '@fastgpt/global/common/system/utils';
import { UserError } from '@fastgpt/global/common/error/utils';
import { getS3DatasetSource } from '../../common/s3/sources/dataset';
import { getFileS3Key, isS3ObjectKey } from '../../common/s3/utils';
import { isAuthorizedDatasetFileS3Key } from '../../common/s3/sources/dataset/key';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { getBackendFileOperationTimeoutMs } from '../../common/file/parseTimeout';
import {
  createExternalHttpFileSource,
  resolveFileSourceDeclaredExtension,
  type FileSource
} from '../../common/file/read/source';
import { getTeamFileSizeLimitBytes } from '../../support/permission/fileLimit';

import { buildPageMetadataFromCharSpan, getLineStartOffsets } from './pageRange';
import type { DatasetRawTextChunk } from './training/utils';

const datasetCsvColumnTypes = new Set(['q', 'a', 'index', 'indexes', 'metadata']);
const DATASET_CSV_CANDIDATE_DELIMITERS = [',', ';', '\t', '|'] as const;
const MAX_CSV_HEADER_SCAN_CHARS = 4096;
const CSV_STREAM_PARSE_CHUNK_CHARS = 16 * 1024;

const hasValidRequiredDatasetCsvColumns = (normalized: string[]) =>
  normalized.filter((header) => header === 'q').length === 1 &&
  normalized.filter((header) => header === 'a').length === 1 &&
  normalized.filter((header) => header === 'metadata').length <= 1;

/**
 * 解析知识库 CSV 表头，支持新版 q/a/index/metadata 和旧版 q/a/indexes 结构。
 * q、a 必须各出现一次，metadata 最多一列，index/indexes 可以重复。
 */
export const parseDatasetCsvHeaders = (headers: string[]) => {
  const normalized = headers.map((header) => header.trim().toLowerCase());
  const typedHeader =
    normalized.length > 0 && normalized.every((header) => datasetCsvColumnTypes.has(header));

  return {
    normalized,
    typedHeader,
    validTypedHeader: typedHeader && hasValidRequiredDatasetCsvColumns(normalized)
  };
};

/**
 * 统一校验结构化 CSV/XLSX 导入表头，不合法时抛出 UserError 以便 Worker 直接标记业务解析失败。
 * 默认严格模式（V1/V2 上传与 XLSX）仅允许标准列；历史兼容模式（`allowCustomMetadata`）
 * 供 Worker 读取/重训存量 `fileId` CSV 使用，仍强制 q/a 各一列且保留列不重复，同时放行自定义元数据列。
 */
export const assertValidDatasetCsvHeaders = (
  headers: string[],
  options?: { allowCustomMetadata?: boolean }
) => {
  const parsedHeaders = parseDatasetCsvHeaders(headers);
  const isValid = options?.allowCustomMetadata
    ? hasValidRequiredDatasetCsvColumns(parsedHeaders.normalized)
    : parsedHeaders.validTypedHeader;
  if (!isValid) {
    throw new UserError('Invalid dataset import headers');
  }
  return parsedHeaders;
};

/**
 * 跳过前置空行提取首条完整表头记录，并在受支持的分隔符集合内按 `parseDatasetCsvHeaders`
 * 统一确定分隔符；供 V1/V2 预检与正式解析共用，避免长字段跨分片触发首片分隔符误回退。
 */
export const detectDatasetCsvDelimiter = (rawText: string): string | undefined => {
  const limit = Math.min(rawText.length, MAX_CSV_HEADER_SCAN_CHARS);
  let start = 0;

  while (start < limit) {
    let lineEnd = start;
    while (lineEnd < limit && rawText[lineEnd] !== '\r' && rawText[lineEnd] !== '\n') {
      lineEnd += 1;
    }
    if (rawText.slice(start, lineEnd).trim().length > 0) {
      break;
    }
    start = lineEnd;
    if (start < limit && rawText[start] === '\r') start += 1;
    if (start < limit && rawText[start] === '\n') start += 1;
  }
  if (start >= limit) return undefined;

  let end = start;
  let inQuotes = false;
  while (end < limit) {
    const ch = rawText[end];
    if (ch === '"') {
      if (inQuotes && end + 1 < limit && rawText[end + 1] === '"') {
        end += 2;
        continue;
      }
      inQuotes = !inQuotes;
      end += 1;
      continue;
    }
    if (!inQuotes && (ch === '\r' || ch === '\n')) {
      break;
    }
    end += 1;
  }
  if (inQuotes) return undefined;

  const headerRecord = rawText.slice(start, end);
  for (const delimiter of DATASET_CSV_CANDIDATE_DELIMITERS) {
    const { data, errors } = Papa.parse<string[]>(headerRecord, { delimiter });
    if (
      errors.length === 0 &&
      data.length === 1 &&
      parseDatasetCsvHeaders(data[0]).validTypedHeader
    ) {
      return delimiter;
    }
  }
  // 兼容带自定义元数据列的存量结构化 CSV（如 q;a;category），仍要求 q/a 各一列且 metadata 至多一列。
  for (const delimiter of DATASET_CSV_CANDIDATE_DELIMITERS) {
    const { data, errors } = Papa.parse<string[]>(headerRecord, { delimiter });
    if (
      errors.length === 0 &&
      data.length === 1 &&
      hasValidRequiredDatasetCsvColumns(parseDatasetCsvHeaders(data[0]).normalized)
    ) {
      return delimiter;
    }
  }
  return undefined;
};

export type DatasetImportTable = {
  chunks: ReturnType<typeof parseDatasetBackupRows>;
  rawTextLength: number;
};

/** 校验 XLSX 单表结构与稀疏列约束并仅统计有效分块数，避免 V2 预检构建全量 chunk 对象。 */
export const countDatasetXlsxImportRows = async (source: FileSource): Promise<number> => {
  const { xlsxRows } = await readRawContentFromSource({
    source,
    caller: 'dataset_import',
    sparseXlsxRows: true
  });
  if (!xlsxRows) throw new Error('Missing structured XLSX import result');
  assertValidDatasetCsvHeaders(Array.from(xlsxRows[0]?.values() ?? []));
  if (xlsxRows.length < 2) return 0;

  const { qIdx, aIdx, isIndexColumn, declaredColumns } = resolveDatasetBackupHeaderLayout(
    xlsxRows[0]
  );
  let chunkCount = 0;
  for (let i = 1; i < xlsxRows.length; i++) {
    const row = xlsxRows[i];
    for (const column of row.keys()) {
      if (!isIndexColumn(column) && !declaredColumns.has(column)) {
        throw new Error('XLSX dataset import has data in a column without a header');
      }
    }
    if ((qIdx >= 0 && row.get(qIdx)) || (aIdx >= 0 && row.get(aIdx))) {
      chunkCount += 1;
    }
  }
  return chunkCount;
};

/** 读取知识库单表，按原始列坐标映射知识块。 */
export const readDatasetXlsxTable = async (source: FileSource): Promise<DatasetImportTable> => {
  const { xlsxRows } = await readRawContentFromSource({
    source,
    caller: 'dataset_import',
    sparseXlsxRows: true
  });
  if (!xlsxRows) throw new Error('Missing structured XLSX import result');
  assertValidDatasetCsvHeaders(Array.from(xlsxRows[0]?.values() ?? []));

  let rawTextLength = 0;
  for (const row of xlsxRows) {
    for (const value of row.values()) rawTextLength += value.length;
  }
  return { chunks: parseDatasetBackupRows({ rows: xlsxRows }), rawTextLength };
};

export const readFileRawTextByUrl = async ({
  teamId,
  tmbId,
  url,
  customPdfParse,
  sangforFileParseConfig,
  getFormatText,
  datasetId,
  usageId,
  maxSizeBytes
}: {
  teamId: string;
  tmbId: string;
  url: string;
  customPdfParse?: boolean;
  sangforFileParseConfig?: IultmzhFileParseConfigType;
  getFormatText?: boolean;
  relatedId: string; // externalFileId / apiFileId
  datasetId: string;
  usageId?: string;
  maxSizeBytes?: number;
}) => {
  const effectiveMaxSizeBytes = maxSizeBytes ?? (await getTeamFileSizeLimitBytes({ teamId }));
  const filename = (() => {
    try {
      return decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || undefined;
    } catch {
      return undefined;
    }
  })();
  const source = createExternalHttpFileSource({
    url,
    maxSizeBytes: effectiveMaxSizeBytes,
    timeoutMs: getBackendFileOperationTimeoutMs(),
    metadata: { filename }
  });
  const { fileParsedPrefix } = getFileS3Key.dataset({
    datasetId,
    filename: 'file'
  });
  const { rawText, pageBoundaries } = await retryFn(() =>
    readFileContentBySource({
      caller: 'dataset',
      customPdfParse,
      sangforFileParseConfig,
      usageId,
      getFormatText,
      source,
      teamId,
      tmbId,
      imageKeyOptions: {
        // TODO: 链接解析出来的图片不过期，删除知识库时候也需要一起删
        prefix: fileParsedPrefix
      }
    })
  );

  return { rawText, pageBoundaries };
};

/*
  fileId - local file, read from mongo
  link - request
  externalFile/apiFile = request read
*/
export const readDatasetSourceRawText = async ({
  teamId,
  tmbId,
  type,
  sourceId,
  selector,
  externalFileId,
  apiDatasetServer,
  customPdfParse,
  sangforFileParseConfig,
  getFormatText,
  backupParse,
  usageId,
  datasetId
}: {
  teamId: string;
  tmbId: string;
  type: DatasetSourceReadTypeEnum;
  sourceId: string;
  customPdfParse?: boolean;
  /** 外部文档解析开关;建议传入 getDatasetIultmzhFileParseConfig(dataset) 补全后的完整配置 */
  sangforFileParseConfig?: IultmzhFileParseConfigType;
  getFormatText?: boolean;
  backupParse?: boolean;

  selector?: string; // link selector
  externalFileId?: string; // external file dataset
  apiDatasetServer?: ApiDatasetServerType; // api dataset
  usageId?: string;
  datasetId: string; // For S3 image upload
}): Promise<{
  title?: string;
  rawText: string;
  importedTable?: DatasetImportTable;
  /** 每页在 rawText 中的起始行号（1-based）；仅本次解析可用，缓存命中/无页信息时为 undefined */
  pageBoundaries?: number[];
}> => {
  if (type === DatasetSourceReadTypeEnum.fileLocal) {
    if (!datasetId || !isS3ObjectKey(sourceId, 'dataset')) {
      return Promise.reject('datasetId is required for S3 files');
    }

    if (!isAuthorizedDatasetFileS3Key({ key: sourceId, datasetId })) {
      return Promise.reject(DatasetErrEnum.unAuthDatasetFile);
    }

    const datasetSource = getS3DatasetSource();
    if (backupParse) {
      const source = await datasetSource.getDatasetFileSource({ fileId: sourceId, datasetId });
      if (
        /\.xlsx$/i.test(sourceId) &&
        resolveFileSourceDeclaredExtension(source.metadata) === 'xlsx'
      ) {
        return {
          title: source.metadata.filename,
          rawText: '',
          importedTable: await readDatasetXlsxTable(source)
        };
      }
      // 模板与备份 CSV 必须与 importFile 保持一致：绕过外部解析与 rawText 缓存，直接用内置解析读取原文。
      const { rawText } = await readFileContentBySource({
        caller: 'dataset_import',
        teamId,
        tmbId,
        source,
        getFormatText: false,
        forceSystemParse: true
      });
      return {
        title: source.metadata.filename,
        rawText
      };
    }
    const { filename, rawText, pageBoundaries } = await datasetSource.getDatasetFileRawText({
      teamId,
      tmbId,
      fileId: sourceId,
      getFormatText,
      customPdfParse,
      sangforFileParseConfig,
      usageId,
      datasetId
    });

    return {
      title: filename,
      rawText,
      pageBoundaries
    };
  } else if (type === DatasetSourceReadTypeEnum.link) {
    const result = await urlsFetch({
      urlList: [sourceId],
      selector
    });

    const { title = sourceId, content = '' } = result[0];
    if (!content || content === 'Cannot fetch internal url') {
      return Promise.reject(content || 'Can not fetch content from link');
    }

    return {
      title,
      rawText: content
    };
  } else if (type === DatasetSourceReadTypeEnum.externalFile) {
    if (!externalFileId) return Promise.reject(new UserError('FileId not found'));
    const { rawText, pageBoundaries } = await readFileRawTextByUrl({
      teamId,
      tmbId,
      url: sourceId,
      relatedId: externalFileId,
      datasetId,
      customPdfParse,
      sangforFileParseConfig,
      usageId
    });
    return {
      rawText,
      pageBoundaries
    };
  } else if (type === DatasetSourceReadTypeEnum.apiFile) {
    // 直接返回完整结果（含 pageBoundaries），避免分块前丢页界
    return readApiServerFileContent({
      apiDatasetServer,
      apiFileId: sourceId,
      teamId,
      tmbId,
      customPdfParse,
      sangforFileParseConfig,
      datasetId,
      usageId
    });
  }
  return {
    title: '',
    rawText: ''
  };
};

export const readApiServerFileContent = async ({
  apiDatasetServer,
  apiFileId,
  teamId,
  tmbId,
  customPdfParse,
  sangforFileParseConfig,
  datasetId,
  usageId
}: {
  apiDatasetServer?: ApiDatasetServerType;
  apiFileId: string;
  teamId: string;
  tmbId: string;
  customPdfParse?: boolean;
  sangforFileParseConfig?: IultmzhFileParseConfigType;
  datasetId: string;
  usageId?: string;
}): Promise<{
  title?: string;
  rawText: string;
  pageBoundaries?: number[];
}> => {
  return (await getApiDatasetRequest(apiDatasetServer)).getFileContent({
    teamId,
    tmbId,
    apiFileId,
    customPdfParse,
    sangforFileParseConfig,
    datasetId,
    usageId
  });
};

type DatasetBackupRow = string[] | ReadonlyMap<number, string>;
type DatasetBackupChunk = {
  q: string;
  a: string;
  indexes: string[];
  metadata?: Record<string, unknown>;
  imageIdList?: string[];
};

const resolveDatasetBackupHeaderLayout = (header: DatasetBackupRow) => {
  const headerEntries = [...header.entries()].sort(([a], [b]) => a - b);
  const { normalized, typedHeader } = parseDatasetCsvHeaders(
    headerEntries.map(([, value]) => value)
  );
  let qIdx = -1;
  let aIdx = -1;
  const indexColumns = new Set<number>();
  const metadataKeys: { idx: number; key: string }[] = [];
  const metadataColumns: number[] = [];

  for (const [offset, name] of normalized.entries()) {
    const [column, label] = headerEntries[offset];
    if (name === 'q') {
      qIdx = column;
    } else if (name === 'a') {
      aIdx = column;
    } else if (name === 'index' || name === 'indexes') {
      indexColumns.add(column);
    } else if (typedHeader && name === 'metadata') {
      metadataColumns.push(column);
    } else {
      metadataKeys.push({ idx: column, key: label.trim() });
    }
  }

  // 旧格式可以只有一个 indexes 表头，实际索引值延伸至行尾。
  const legacyIndexesStart =
    metadataKeys.length === 0 && metadataColumns.length === 0 && indexColumns.size === 1
      ? [...indexColumns][0]
      : undefined;
  const isIndexColumn = (column: number) =>
    legacyIndexesStart === undefined ? indexColumns.has(column) : column >= legacyIndexesStart;
  const declaredColumns = new Set(headerEntries.map(([column]) => column));

  return {
    headerEntries,
    qIdx,
    aIdx,
    metadataKeys,
    metadataColumns,
    isIndexColumn,
    declaredColumns
  };
};

type DatasetBackupHeaderLayout = ReturnType<typeof resolveDatasetBackupHeaderLayout>;

const parseDatasetBackupRow = ({
  row,
  layout,
  imageIdList
}: {
  row: DatasetBackupRow;
  layout: DatasetBackupHeaderLayout;
  imageIdList?: string[];
}): DatasetBackupChunk | null => {
  const {
    headerEntries,
    qIdx,
    aIdx,
    metadataKeys,
    metadataColumns,
    isIndexColumn,
    declaredColumns
  } = layout;
  const sparse = !Array.isArray(row);
  const cellText = (column: number) => (sparse ? row.get(column) : row[column]) ?? '';
  const indexEntries: [number, string][] = [];
  for (const [column, value] of row.entries()) {
    if (isIndexColumn(column)) {
      const text = value.trim();
      if (text) indexEntries.push([column, text]);
    } else if (sparse && !declaredColumns.has(column)) {
      throw new Error('XLSX dataset import has data in a column without a header');
    }
  }
  const indexes = indexEntries.sort(([a], [b]) => a - b).map(([, value]) => value);

  let metadata: Record<string, unknown> | undefined;
  for (const { idx, key } of metadataKeys) {
    const value = cellText(idx).trim();
    if (value) metadata = { ...metadata, [key]: value };
  }
  for (const column of metadataColumns) {
    const value = cellText(column).trim();
    if (!value) continue;

    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(value);
    } catch {}
    // 固定 metadata 表头没有字段名，非法 JSON 按列序保存原文。
    metadata =
      parsedValue && typeof parsedValue === 'object' && !Array.isArray(parsedValue)
        ? { ...metadata, ...parsedValue }
        : { ...metadata, [`metadata_${column - headerEntries[0][0]}`]: value };
  }

  const q = cellText(qIdx);
  const a = cellText(aIdx);
  if (!q && !a) return null;

  return {
    q,
    a,
    indexes,
    metadata,
    imageIdList
  };
};

/** 将旧 CSV 行或按坐标读取的 XLSX 行映射成同一套问答、索引与元数据。 */
export const parseDatasetBackupRows = ({
  rows,
  imageIdList
}: {
  rows: DatasetBackupRow[];
  imageIdList?: string[];
}): DatasetBackupChunk[] => {
  if (rows.length < 2) return [];

  const [header, ...data] = rows;
  const layout = resolveDatasetBackupHeaderLayout(header);
  const chunks: DatasetBackupChunk[] = [];
  for (const row of data) {
    const chunk = parseDatasetBackupRow({ row, layout, imageIdList });
    if (chunk) chunks.push(chunk);
  }
  return chunks;
};

/**
 * 判定 PapaParse 解析结果是否包含真实 CSV 语法错误（如引号未闭合），
 * 仅忽略单行/纯表头导出场景下常见的非致命 `UndetectableDelimiter` 提示。
 */
export const hasFatalCsvParseErrors = (errors: readonly Papa.ParseError[] | undefined): boolean =>
  Boolean(errors?.some((err) => err.code !== 'UndetectableDelimiter'));

/**
 * 统一有界分片流式 CSV 行读取器（由 V2 上传预检与 Worker 分批暂存共用）：
 * 复用相同的分隔符探测、空行跳过及语法错误校验（拒绝引号未闭合等损坏 CSV），
 * 并支持 `onRow` 通过 `pause/resume` 对下游异步批量写入实施背压控制。
 */
export const streamDatasetCsvRows = async ({
  rawText,
  onRow,
  onComplete
}: {
  rawText: string;
  onRow: (
    row: string[],
    controls: { pause: () => void; resume: () => void; fail: (err: unknown) => void }
  ) => void;
  onComplete?: () => Promise<void> | void;
}): Promise<void> => {
  if (!rawText) return;

  const delimiter = detectDatasetCsvDelimiter(rawText);
  const stream = Readable.from(
    (function* () {
      for (let offset = 0; offset < rawText.length; offset += CSV_STREAM_PARSE_CHUNK_CHARS) {
        yield rawText.slice(offset, offset + CSV_STREAM_PARSE_CHUNK_CHARS);
      }
    })()
  );

  let aborted = false;
  try {
    await new Promise<void>((resolve, reject) => {
      const failStream = (err: unknown, parser?: Papa.Parser) => {
        if (aborted) return;
        aborted = true;
        parser?.abort();
        stream.destroy();
        reject(err);
      };

      Papa.parse<string[]>(stream, {
        skipEmptyLines: 'greedy',
        ...(delimiter ? { delimiter } : {}),
        step: (result, parser) => {
          if (aborted) {
            parser.abort();
            return;
          }
          if (hasFatalCsvParseErrors(result.errors)) {
            failStream(new UserError('Invalid dataset import content'), parser);
            return;
          }
          try {
            onRow(result.data, {
              pause: () => parser.pause(),
              resume: () => {
                if (!aborted) parser.resume();
              },
              fail: (err) => failStream(err, parser)
            });
          } catch (err) {
            failStream(err, parser);
          }
        },
        complete: (result) => {
          if (aborted) return;
          if (hasFatalCsvParseErrors(result?.errors)) {
            failStream(new UserError('Invalid dataset import content'));
            return;
          }
          Promise.resolve(onComplete?.()).then(
            () => {
              if (!aborted) resolve();
            },
            (err) => failStream(err)
          );
        },
        error: (err) => failStream(err)
      });
    });
  } finally {
    stream.destroy();
  }
};

/**
 * 以有界分片流逐行解析结构化 CSV 并按「条数 + 字节预算」受控分批回调，
 * 避免 Worker 一次性展开百万行二维数组与全量 chunk 对象导致数百 MiB 堆内存峰值。
 */
export const streamDatasetBackupCsvBatches = async ({
  rawText,
  batchSize,
  maxBatchBytes,
  imageIdList,
  onBatch
}: {
  rawText: string;
  batchSize: number;
  maxBatchBytes?: number;
  imageIdList?: string[];
  onBatch: (batch: DatasetBackupChunk[]) => Promise<void>;
}): Promise<{ totalChunks: number }> => {
  if (!rawText) {
    throw new UserError('Invalid dataset import content');
  }

  const safeBatchSize = Math.max(1, Math.floor(batchSize));
  const safeMaxBatchBytes =
    maxBatchBytes !== undefined && Number.isFinite(maxBatchBytes) && maxBatchBytes > 0
      ? maxBatchBytes
      : undefined;

  let layout: DatasetBackupHeaderLayout | undefined;
  let currentBatch: DatasetBackupChunk[] = [];
  let currentBatchBytes = 0;
  let totalChunks = 0;
  let flushFailed = false;
  let inFlightFlush: Promise<void> = Promise.resolve();

  const scheduleFlush = (
    batch: DatasetBackupChunk[],
    controls: { pause: () => void; resume: () => void; fail: (err: unknown) => void }
  ) => {
    controls.pause();
    inFlightFlush = inFlightFlush
      .then(async () => {
        if (flushFailed) return;
        await onBatch(batch);
      })
      .then(
        () => {
          if (!flushFailed) {
            controls.resume();
          }
        },
        (err) => {
          flushFailed = true;
          controls.fail(err);
        }
      );
  };

  await streamDatasetCsvRows({
    rawText,
    onRow: (row, controls) => {
      if (flushFailed) return;
      if (!layout) {
        assertValidDatasetCsvHeaders(row, { allowCustomMetadata: true });
        layout = resolveDatasetBackupHeaderLayout(row);
        return;
      }

      const chunk = parseDatasetBackupRow({ row, layout, imageIdList });
      if (!chunk) return;

      const chunkBytes =
        safeMaxBatchBytes !== undefined ? estimateDatasetChunkPayloadBytes(chunk) : 0;
      if (
        safeMaxBatchBytes !== undefined &&
        currentBatch.length > 0 &&
        currentBatchBytes + chunkBytes > safeMaxBatchBytes
      ) {
        const toFlush = currentBatch;
        currentBatch = [chunk];
        currentBatchBytes = chunkBytes;
        totalChunks += 1;
        scheduleFlush(toFlush, controls);
        return;
      }

      currentBatch.push(chunk);
      currentBatchBytes += chunkBytes;
      totalChunks += 1;

      if (
        currentBatch.length >= safeBatchSize ||
        (safeMaxBatchBytes !== undefined && currentBatchBytes >= safeMaxBatchBytes)
      ) {
        const toFlush = currentBatch;
        currentBatch = [];
        currentBatchBytes = 0;
        scheduleFlush(toFlush, controls);
      }
    },
    onComplete: async () => {
      await inFlightFlush;
      if (flushFailed) return;
      if (currentBatch.length > 0) {
        const tail = currentBatch;
        currentBatch = [];
        currentBatchBytes = 0;
        await onBatch(tail);
      }
    }
  });

  if (!layout) {
    throw new UserError('Invalid dataset import content');
  }

  return { totalChunks };
};

export const rawText2Chunks = async ({
  rawText = '',
  chunkTriggerType = ChunkTriggerConfigTypeEnum.minSize,
  chunkTriggerMinSize = 1000,
  backupParse,
  chunkSize = 512,
  imageIdList,
  chunkSettingMode,
  trainingType,
  pageBoundaries,
  ...splitProps
}: {
  rawText: string;
  imageIdList?: string[];

  chunkTriggerType?: ChunkTriggerConfigTypeEnum;
  chunkTriggerMinSize?: number; // maxSize from agent model, not store

  backupParse?: boolean;
  tableParse?: boolean;
  // chunkSettingMode=intelligent 且训练类型为 chunk 时,「文本→chunk」委托给外部智能分块服务
  chunkSettingMode?: ChunkSettingModeEnum;
  trainingType?: DatasetCollectionDataProcessModeEnum;
  /** `/v1/pdfparse` 的 page_boundaries；智能分块请求透传给服务，普通分块用来本地换算页码 */
  pageBoundaries?: number[];
} & TextSplitProps): Promise<DatasetRawTextChunk[]> => {
  if (backupParse) {
    if (!rawText) return [];
    const delimiter = detectDatasetCsvDelimiter(rawText);
    const { data, errors } = Papa.parse<string[]>(rawText, {
      skipEmptyLines: 'greedy',
      ...(delimiter ? { delimiter } : {})
    });
    if (hasFatalCsvParseErrors(errors)) {
      throw new UserError('Invalid dataset import content');
    }
    return parseDatasetBackupRows({ rows: data, imageIdList });
  }

  // 行起点 / 整篇单块页码按需计算（多块路径与智能分块路径不需要，避免大文档重复 O(n) 扫描）
  let lineStartsCache: number[] | undefined;
  const getLineStarts = () => (lineStartsCache ??= getLineStartOffsets(rawText));
  const getWholePageMetadata = () => {
    if (!pageBoundaries?.length || !rawText) return undefined;
    return buildPageMetadataFromCharSpan({
      pageBoundaries,
      startChar: 0,
      endChar: rawText.length,
      rawTextLength: rawText.length,
      lineStarts: getLineStarts()
    });
  };

  // Chunk condition
  // 1. 选择最大值条件，只有超过了最大值(默认为模型的最大值*0.7），才会触发分块
  if (chunkTriggerType === ChunkTriggerConfigTypeEnum.maxSize) {
    const textLength = rawText.trim().length;
    const maxSize = splitProps.maxSize ? splitProps.maxSize * 0.7 : 16000;
    if (textLength < maxSize) {
      return [
        {
          q: rawText,
          a: '',
          imageIdList,
          ...((): { systemPageRange?: ReturnType<typeof getWholePageMetadata> } => {
            const wholePageMetadata = getWholePageMetadata();
            return wholePageMetadata ? { systemPageRange: wholePageMetadata } : {};
          })()
        }
      ];
    }
  }
  // 2. 选择最小值条件，只有超过最小值(手动决定)才会触发分块
  if (chunkTriggerType !== ChunkTriggerConfigTypeEnum.forceChunk) {
    const textLength = rawText.trim().length;
    if (textLength < chunkTriggerMinSize) {
      return [
        {
          q: rawText,
          a: '',
          imageIdList,
          ...((): { systemPageRange?: ReturnType<typeof getWholePageMetadata> } => {
            const wholePageMetadata = getWholePageMetadata();
            return wholePageMetadata ? { systemPageRange: wholePageMetadata } : {};
          })()
        }
      ];
    }
  }

  // 智能分块: chunkSettingMode=intelligent 且训练类型为 chunk 时,把「文本→chunk」委托给 sangfor 智能分块服务。
  // 未配置服务地址、请求失败、响应异常都由 chunkByIultmzh 抛错,不静默回退本地分块。
  if (
    trainingType === DatasetCollectionDataProcessModeEnum.chunk &&
    chunkSettingMode === ChunkSettingModeEnum.intelligent
  ) {
    return chunkByIultmzh({
      text: rawText,
      imageIdList,
      url: serviceEnv.SANGFOR_CHUNK_URL,
      key: serviceEnv.SANGFOR_CHUNK_KEY,
      chunkSize,
      timeoutMs: serviceEnv.SANGFOR_CHUNK_TIMEOUT_MINUTES * 60 * 1000,
      pageBoundaries
    });
  }

  // 有页界时让切分器一并给出每块在原文中的实际字符区间（ranges），不再用字符串反查猜测位置：
  // 重叠窗口 / 重复段落无法靠文本区分，必须由切分过程给出权威区间；拿不到区间的块 fail-closed 隐藏页码。
  const { chunks, ranges } = await text2Chunks({
    text: rawText,
    chunkSize,
    ...splitProps,
    ...(pageBoundaries?.length ? { withRanges: true } : {})
  });

  // 普通分块（auto / custom）：用切分器给出的原文区间，套用与智能分块同一套 page_boundaries 算法换算页码。
  const pageMetadata = (() => {
    if (!pageBoundaries?.length) return undefined;
    const lineStarts = getLineStarts();
    return (ranges ?? []).map((range) =>
      range
        ? buildPageMetadataFromCharSpan({
            pageBoundaries,
            startChar: range.start,
            endChar: range.end,
            rawEndChar: range.end,
            rawTextLength: rawText.length,
            lineStarts
          })
        : undefined
    );
  })();

  return chunks.map((item, i) => ({
    q: item,
    a: '',
    indexes: [],
    imageIdList,
    ...(pageMetadata?.[i] ? { systemPageRange: pageMetadata[i] } : {})
  }));
};
