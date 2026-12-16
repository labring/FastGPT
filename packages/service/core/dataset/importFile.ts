import { Readable } from 'node:stream';
import path from 'path';
import Papa from 'papaparse';
import { readFileContentBySource } from '../../common/file/read/utils';
import {
  countDatasetXlsxImportRows,
  detectDatasetCsvDelimiter,
  parseDatasetCsvHeaders,
  readDatasetXlsxTable,
  type DatasetImportTable
} from './read';
import type { FileSource } from '../../common/file/read/source';

const supportedDatasetImportExtensions = new Set(['.csv', '.xlsx']);
const CSV_STREAM_VALIDATION_CHUNK_CHARS = 16 * 1024;

/** 已弃用同步导入接口（template / backup）的单次事务最大分块数上限。 */
export const LEGACY_SYNC_IMPORT_MAX_CHUNKS = 50_000;

/** 解析并校验 CSV 原始行与表头，供同步 V1 路径输出规范化文本。 */
const parseAndValidateCsvRows = async ({
  teamId,
  tmbId,
  source
}: {
  teamId: string;
  tmbId: string;
  source: FileSource;
}) => {
  const { rawText } = await readFileContentBySource({
    teamId,
    tmbId,
    source,
    getFormatText: false,
    // 导入需要内置解析返回 CSV 原文。
    forceSystemParse: true
  });

  const delimiter = detectDatasetCsvDelimiter(rawText);
  const { data: rows, errors } = Papa.parse<string[]>(rawText, {
    // 导出方（exportAll.ts / collection/export.ts）在空数据集或单条数据时会生成
    // 只有表头（或仅一行）的 CSV。此时 papaparse 无法从多行数据推断分隔符，会抛出
    // Delimiter/UndetectableDelimiter 的提示性错误，但数据本身并未损坏。
    // 这里复用表头分隔符识别与 skipEmptyLines 规避误报，同时保留 Quotes 等真实结构错误的拒绝行为。
    skipEmptyLines: 'greedy',
    ...(delimiter ? { delimiter } : {})
  });
  if (errors.length > 0) {
    throw new Error('Invalid dataset import content');
  }
  const [headers = []] = rows;
  const parsedHeaders = parseDatasetCsvHeaders(headers);
  if (!parsedHeaders.validTypedHeader) {
    throw new Error('Invalid dataset import headers');
  }

  return { rows, normalizedHeaders: parsedHeaders.normalized };
};

/**
 * 以有界分片流消费 CSV 文本并逐行校验表头与计数，不保留全量行数组，避免百万行在 HTTP 预检阶段占用上百 MiB 堆内存。
 */
const validateAndCountCsvStream = async (rawText: string): Promise<number> => {
  if (!rawText) {
    throw new Error('Invalid dataset import content');
  }

  let headerSeen = false;
  let qIdx = -1;
  let aIdx = -1;
  let chunkCount = 0;
  let validationError: Error | undefined;

  const delimiter = detectDatasetCsvDelimiter(rawText);
  const stream = Readable.from(
    (function* () {
      for (let offset = 0; offset < rawText.length; offset += CSV_STREAM_VALIDATION_CHUNK_CHARS) {
        yield rawText.slice(offset, offset + CSV_STREAM_VALIDATION_CHUNK_CHARS);
      }
    })()
  );

  try {
    await new Promise<void>((resolve, reject) => {
      Papa.parse<string[]>(stream, {
        skipEmptyLines: 'greedy',
        ...(delimiter ? { delimiter } : {}),
        step: (result, parser) => {
          const fatalErrors = result.errors.filter((err) => err.code !== 'UndetectableDelimiter');
          if (fatalErrors.length > 0) {
            validationError = new Error('Invalid dataset import content');
            parser.abort();
            return;
          }

          const row = result.data;
          if (!headerSeen) {
            headerSeen = true;
            const parsedHeaders = parseDatasetCsvHeaders(row);
            if (!parsedHeaders.validTypedHeader) {
              validationError = new Error('Invalid dataset import headers');
              parser.abort();
              return;
            }
            qIdx = parsedHeaders.normalized.indexOf('q');
            aIdx = parsedHeaders.normalized.indexOf('a');
            return;
          }

          if ((qIdx >= 0 && row[qIdx]) || (aIdx >= 0 && row[aIdx])) {
            chunkCount += 1;
          }
        },
        complete: (result) => {
          if (
            !validationError &&
            Array.isArray(result?.errors) &&
            result.errors.some((err) => err.code !== 'UndetectableDelimiter')
          ) {
            validationError = new Error('Invalid dataset import content');
          }
          resolve();
        },
        error: reject
      });
    });
  } finally {
    stream.destroy();
  }

  if (validationError) {
    throw validationError;
  }
  if (!headerSeen) {
    throw new Error('Invalid dataset import content');
  }
  return chunkCount;
};

/**
 * 校验知识库模板或备份。CSV 保留标准文本，XLSX 单表直接映射成知识块。
 */
export const parseDatasetImportFile = async ({
  teamId,
  tmbId,
  source,
  filename
}: {
  teamId: string;
  tmbId: string;
  source: FileSource;
  filename: string;
}): Promise<
  | { rawText: string; importedTable?: never }
  | { rawText?: never; importedTable: DatasetImportTable }
> => {
  const extension = path.extname(filename).toLowerCase();
  if (!supportedDatasetImportExtensions.has(extension)) {
    throw new Error('Unsupported dataset import file extension');
  }

  if (extension === '.xlsx') {
    return { importedTable: await readDatasetXlsxTable(source) };
  }

  const { rows } = await parseAndValidateCsvRows({ teamId, tmbId, source });
  return { rawText: Papa.unparse(rows) };
};

/**
 * 异步模板/备份导入（V2）前置校验：校验扩展名、表头与结构，按有界流/无分块对象方式统计有效分块数，
 * 避免在 HTTP 请求内全量展开行数组或 chunk 对象，由 Worker 随后读取 S3 原文并分页暂存落库。
 */
export const validateDatasetImportFile = async ({
  teamId,
  tmbId,
  source,
  filename
}: {
  teamId: string;
  tmbId: string;
  source: FileSource;
  filename: string;
}): Promise<{ chunkCount: number }> => {
  const extension = path.extname(filename).toLowerCase();
  if (!supportedDatasetImportExtensions.has(extension)) {
    throw new Error('Unsupported dataset import file extension');
  }

  if (extension === '.xlsx') {
    return { chunkCount: await countDatasetXlsxImportRows(source) };
  }

  const { rawText } = await readFileContentBySource({
    caller: 'dataset_import',
    teamId,
    tmbId,
    source,
    getFormatText: false,
    forceSystemParse: true
  });
  return { chunkCount: await validateAndCountCsvStream(rawText) };
};
