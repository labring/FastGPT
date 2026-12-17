import path from 'path';
import Papa from 'papaparse';
import { UserError } from '@fastgpt/global/common/error/utils';
import { readFileContentBySource } from '../../common/file/read/utils';
import {
  countDatasetXlsxImportRows,
  detectDatasetCsvDelimiter,
  hasFatalCsvParseErrors,
  parseDatasetCsvHeaders,
  readDatasetXlsxTable,
  streamDatasetCsvRows,
  type DatasetImportTable
} from './read';
import type { FileSource } from '../../common/file/read/source';

const supportedDatasetImportExtensions = new Set(['.csv', '.xlsx']);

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

  if (!rawText) {
    throw new UserError('Invalid dataset import content');
  }

  const delimiter = detectDatasetCsvDelimiter(rawText);
  const { data: rows, errors } = Papa.parse<string[]>(rawText, {
    // 导出方（exportAll.ts / collection/export.ts）在空数据集或单条数据时会生成
    // 只有表头（或仅一行）的 CSV。此时 papaparse 无法从多行数据推断分隔符，会抛出
    // Delimiter/UndetectableDelimiter 的提示性错误，但数据本身并未损坏。
    // 这里复用表头分隔符识别与 skipEmptyLines 规避误报，同时保留 Quotes 等真实结构错误的拒绝行为。
    skipEmptyLines: 'greedy',
    ...(delimiter ? { delimiter } : {})
  });
  if (hasFatalCsvParseErrors(errors)) {
    throw new UserError('Invalid dataset import content');
  }
  const [headers = []] = rows;
  const parsedHeaders = parseDatasetCsvHeaders(headers);
  if (!parsedHeaders.validTypedHeader) {
    throw new UserError('Invalid dataset import headers');
  }

  return { rows, normalizedHeaders: parsedHeaders.normalized };
};

/**
 * 以有界分片流消费 CSV 文本并逐行校验表头与计数，与 Worker 复用同一套 `streamDatasetCsvRows` 解析与错误口径，
 * 不保留全量行数组，避免百万行在 HTTP 预检阶段占用上百 MiB 堆内存。
 */
const validateAndCountCsvStream = async (rawText: string): Promise<number> => {
  if (!rawText) {
    throw new UserError('Invalid dataset import content');
  }

  let headerSeen = false;
  let qIdx = -1;
  let aIdx = -1;
  let chunkCount = 0;

  await streamDatasetCsvRows({
    rawText,
    onRow: (row) => {
      if (!headerSeen) {
        headerSeen = true;
        const parsedHeaders = parseDatasetCsvHeaders(row);
        if (!parsedHeaders.validTypedHeader) {
          throw new UserError('Invalid dataset import headers');
        }
        qIdx = parsedHeaders.normalized.indexOf('q');
        aIdx = parsedHeaders.normalized.indexOf('a');
        return;
      }

      if ((qIdx >= 0 && row[qIdx]) || (aIdx >= 0 && row[aIdx])) {
        chunkCount += 1;
      }
    }
  });

  if (!headerSeen) {
    throw new UserError('Invalid dataset import content');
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
