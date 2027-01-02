import { beforeEach, describe, expect, it, vi } from 'vitest';
import Papa from 'papaparse';

const { mockReadFileContentBySource, mockReadRawContentFromSource } = vi.hoisted(() => ({
  mockReadFileContentBySource: vi.fn(),
  mockReadRawContentFromSource: vi.fn()
}));

vi.mock('@fastgpt/service/common/file/read/utils', () => ({
  readFileContentBySource: mockReadFileContentBySource
}));

vi.mock('@fastgpt/service/worker/function', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/worker/function')>()),
  readRawContentFromSource: mockReadRawContentFromSource
}));

import {
  LEGACY_SYNC_IMPORT_MAX_CHUNKS,
  parseDatasetImportFile,
  validateDatasetImportFile
} from '@fastgpt/service/core/dataset/importFile';
import {
  DatasetImportFormatError,
  isDatasetImportFormatError
} from '@fastgpt/service/core/dataset/read';
import {
  isReadFileLimitError,
  ReadFileFormatError,
  ReadFileLimitError
} from '@fastgpt/service/worker/readFile/error';
import { WorkerTaskQueueTimeoutError } from '@fastgpt/service/worker/utils';

const defaultParams = {
  teamId: 'team-id',
  tmbId: 'tmb-id',
  filename: 'template.csv',
  source: {
    kind: 's3' as const,
    sizeBytes: 10,
    metadata: { filename: 'template.csv' },
    materialize: vi.fn()
  }
};

describe('parseDatasetImportFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('parses valid CSV content from the system readFile worker', async () => {
    mockReadFileContentBySource.mockResolvedValue({
      rawText: 'q,a,index,metadata\n"question, one","line 1\nline 2",tag,"{""rank"":1}"'
    });

    const { rawText } = await parseDatasetImportFile({
      ...defaultParams,
      filename: 'template.CSV'
    });

    expect(mockReadFileContentBySource).toHaveBeenCalledWith({
      teamId: defaultParams.teamId,
      tmbId: defaultParams.tmbId,
      caller: 'dataset_import',
      source: defaultParams.source,
      getFormatText: false,
      forceSystemParse: true
    });
    expect(Papa.parse(rawText ?? '').data).toEqual([
      ['q', 'a', 'index', 'metadata'],
      ['question, one', 'line 1\nline 2', 'tag', '{"rank":1}']
    ]);
  });

  it('restores sparse indexes and metadata using the actual header coordinates', async () => {
    mockReadRawContentFromSource.mockResolvedValueOnce({
      xlsxRows: [
        new Map([
          [0, 'q'],
          [1, 'a'],
          [4, 'index'],
          [17, 'index'],
          [19, 'metadata']
        ]),
        new Map([
          [0, 'question, one'],
          [1, 'line 1\nline 2'],
          [17, 'second'],
          [4, 'first'],
          [19, '{"source":"excel"}']
        ])
      ]
    });

    const result = await parseDatasetImportFile({ ...defaultParams, filename: 'template.xlsx' });
    expect(mockReadRawContentFromSource).toHaveBeenCalledWith({
      caller: 'dataset_import',
      extension: 'xlsx',
      source: defaultParams.source,
      sparseXlsxRows: true
    });
    expect(result.importedTable?.chunks).toEqual([
      {
        q: 'question, one',
        a: 'line 1\nline 2',
        indexes: ['first', 'second'],
        metadata: { source: 'excel' }
      }
    ]);
  });

  it('restores the trailing indexes in a legacy workbook', async () => {
    mockReadRawContentFromSource.mockResolvedValueOnce({
      xlsxRows: [
        new Map([
          [0, 'q'],
          [1, 'a'],
          [2, 'indexes']
        ]),
        new Map([
          [0, 'Question'],
          [1, 'Answer'],
          [2, 'first'],
          [7, 'last']
        ])
      ]
    });

    await expect(
      parseDatasetImportFile({ ...defaultParams, filename: 'backup.xlsx' })
    ).resolves.toMatchObject({ importedTable: { chunks: [{ indexes: ['first', 'last'] }] } });
  });

  it('rejects unsupported extensions before reading the file', async () => {
    await expect(
      parseDatasetImportFile({
        ...defaultParams,
        filename: 'template.xls'
      })
    ).rejects.toThrow('extension');

    expect(mockReadFileContentBySource).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'malformed content',
      result: { rawText: 'q,a\n"question,answer' },
      error: 'content'
    },
    {
      name: 'invalid headers',
      result: { rawText: 'question,answer\nquestion,answer' },
      error: 'headers'
    },
    {
      name: 'empty content',
      result: { rawText: '' },
      error: 'content'
    }
  ])('rejects $name returned by the worker', async ({ result, error }) => {
    mockReadFileContentBySource.mockResolvedValue(result);

    await expect(parseDatasetImportFile(defaultParams)).rejects.toThrow(error);
  });

  it.each([
    {
      name: 'header-only export without trailing newline',
      rawText: '\uFEFFq,a',
      expectedRows: [['q', 'a']]
    },
    {
      name: 'header-only export with trailing newline',
      rawText: '\uFEFFq,a\r\n',
      expectedRows: [['q', 'a']]
    },
    {
      name: 'single-chunk export without trailing newline',
      rawText: '\uFEFFq,a\nQ1,A1',
      expectedRows: [
        ['q', 'a'],
        ['Q1', 'A1']
      ]
    },
    {
      name: 'single-chunk export with trailing newline',
      rawText: '\uFEFFq,a\r\nQ1,A1\r\n',
      expectedRows: [
        ['q', 'a'],
        ['Q1', 'A1']
      ]
    },
    {
      name: 'single-chunk export with multiple trailing blank lines',
      rawText: '\uFEFFq,a\r\nQ1,A1\r\n\r\n   \r\n',
      expectedRows: [
        ['q', 'a'],
        ['Q1', 'A1']
      ]
    }
  ])('normalizes $name', async ({ rawText, expectedRows }) => {
    mockReadFileContentBySource.mockResolvedValue({ rawText });

    const { rawText: normalizedCsv } = await parseDatasetImportFile(defaultParams);

    expect(Papa.parse(normalizedCsv ?? '').data).toEqual(expectedRows);
  });

  it('drops fully blank records while preserving rows with either q or a', async () => {
    mockReadFileContentBySource.mockResolvedValue({
      rawText: 'q,a\r\n,\r\nQ1,\r\n,A1\r\n" "," "\r\n'
    });

    const { rawText: normalizedCsv } = await parseDatasetImportFile(defaultParams);

    expect(Papa.parse(normalizedCsv ?? '').data).toEqual([
      ['q', 'a'],
      ['Q1', ''],
      ['', 'A1']
    ]);
  });

  it('keeps delimiter auto-detection for typed semicolon-separated headers', async () => {
    mockReadFileContentBySource.mockResolvedValue({
      rawText: 'q;a\r\nQ1;A1\r\n'
    });

    const { rawText: normalizedCsv } = await parseDatasetImportFile(defaultParams);

    expect(Papa.parse(normalizedCsv ?? '').data).toEqual([
      ['q', 'a'],
      ['Q1', 'A1']
    ]);
  });

  it('accepts a header-only workbook', async () => {
    mockReadRawContentFromSource.mockResolvedValueOnce({
      xlsxRows: [
        new Map([
          [0, 'q'],
          [1, 'a']
        ])
      ]
    });

    await expect(
      parseDatasetImportFile({ ...defaultParams, filename: 'empty-backup.xlsx' })
    ).resolves.toEqual({ importedTable: { chunks: [], rawTextLength: 2 } });
  });

  it('still rejects malformed quoted content when trailing blank lines are present', async () => {
    mockReadFileContentBySource.mockResolvedValue({
      rawText: 'q,a\r\n"question,answer\r\n\r\n'
    });

    await expect(parseDatasetImportFile(defaultParams)).rejects.toThrow('content');
  });

  it('rejects a workbook without a structured result', async () => {
    mockReadRawContentFromSource.mockResolvedValueOnce({ rawText: 'q,a\nQuestion,Answer' });

    const error = await parseDatasetImportFile({ ...defaultParams, filename: 'backup.xlsx' }).catch(
      (err) => err
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('Missing structured XLSX import result');
    expect(isDatasetImportFormatError(error)).toBe(false);
  });

  it('marks confirmed CSV/XLSX format failures as DatasetImportFormatError while separating limit and unexpected/infra failures', async () => {
    const extErr = await parseDatasetImportFile({ ...defaultParams, filename: 'bad.txt' }).catch(
      (err) => err
    );
    expect(extErr).toBeInstanceOf(DatasetImportFormatError);
    expect(isDatasetImportFormatError(extErr)).toBe(true);

    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: 'wrong,header\n1,2' });
    const headerErr = await parseDatasetImportFile(defaultParams).catch((err) => err);
    expect(isDatasetImportFormatError(headerErr)).toBe(true);

    mockReadRawContentFromSource.mockRejectedValueOnce(
      new ReadFileFormatError('Excel dataset import does not support merged cells')
    );
    const xlsxParseErr = await parseDatasetImportFile({
      ...defaultParams,
      filename: 'merged.xlsx'
    }).catch((err) => err);
    expect(isDatasetImportFormatError(xlsxParseErr)).toBe(true);
    expect(xlsxParseErr.message).toContain('merged cells');

    // 解析预算超限保持独立 ReadFileLimitError（继承 RangeError），不归类为格式错误
    const limitErr = new ReadFileLimitError(
      'XLSX workbook exceeds the maximum data cell limit of 1000'
    );
    mockReadRawContentFromSource.mockRejectedValueOnce(limitErr);
    const xlsxLimitErr = await parseDatasetImportFile({
      ...defaultParams,
      filename: 'oversized.xlsx'
    }).catch((err) => err);
    expect(xlsxLimitErr).toBe(limitErr);
    expect(xlsxLimitErr).toBeInstanceOf(RangeError);
    expect(isReadFileLimitError(xlsxLimitErr)).toBe(true);
    expect(isDatasetImportFormatError(xlsxLimitErr)).toBe(false);

    // 解析器意外抛出的普通 Error 不得误归类为格式错误或超限错误
    const unexpectedParseErr = new Error('unexpected parser failure');
    mockReadRawContentFromSource.mockRejectedValueOnce(unexpectedParseErr);
    const xlsxUnexpectedErr = await parseDatasetImportFile({
      ...defaultParams,
      filename: 'valid.xlsx'
    }).catch((err) => err);
    expect(xlsxUnexpectedErr).toBe(unexpectedParseErr);
    expect(isDatasetImportFormatError(xlsxUnexpectedErr)).toBe(false);
    expect(isReadFileLimitError(xlsxUnexpectedErr)).toBe(false);

    const s3ReadErr = Object.assign(new Error('read ECONNRESET 10.0.0.5:9000'), {
      code: 'ECONNRESET'
    });
    mockReadFileContentBySource.mockRejectedValueOnce(s3ReadErr);
    const csvReadErr = await parseDatasetImportFile(defaultParams).catch((err) => err);
    expect(csvReadErr).toBe(s3ReadErr);
    expect(isDatasetImportFormatError(csvReadErr)).toBe(false);

    const queueTimeoutErr = new WorkerTaskQueueTimeoutError(60_000);
    mockReadRawContentFromSource.mockRejectedValueOnce(queueTimeoutErr);
    const xlsxQueueErr = await parseDatasetImportFile({
      ...defaultParams,
      filename: 'valid.xlsx'
    }).catch((err) => err);
    expect(xlsxQueueErr).toBe(queueTimeoutErr);
    expect(isDatasetImportFormatError(xlsxQueueErr)).toBe(false);
  });
});

describe('validateDatasetImportFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exports the 50,000 legacy sync import chunk limit', () => {
    expect(LEGACY_SYNC_IMPORT_MAX_CHUNKS).toBe(50_000);
  });

  it('validates CSV headers/content and counts non-empty q/a rows without unparsing', async () => {
    mockReadFileContentBySource.mockResolvedValue({
      rawText: '\uFEFFq,a,index\r\nQ1,A1,idx1\r\n,\r\n,A2,\r\nQ3,,\r\n'
    });

    const result = await validateDatasetImportFile(defaultParams);

    expect(result).toEqual({ chunkCount: 3 });
    expect(mockReadFileContentBySource).toHaveBeenCalledWith({
      caller: 'dataset_import',
      teamId: defaultParams.teamId,
      tmbId: defaultParams.tmbId,
      source: defaultParams.source,
      getFormatText: false,
      forceSystemParse: true
    });
  });

  it('accepts header-only CSV with 0 chunks and validates XLSX chunk count', async () => {
    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: '\uFEFFq,a\r\n' });
    await expect(validateDatasetImportFile(defaultParams)).resolves.toEqual({ chunkCount: 0 });

    mockReadRawContentFromSource.mockResolvedValueOnce({
      xlsxRows: [
        new Map([
          [0, 'q'],
          [1, 'a']
        ]),
        new Map([
          [0, 'Question 1'],
          [1, 'Answer 1']
        ])
      ]
    });
    await expect(
      validateDatasetImportFile({ ...defaultParams, filename: 'backup.xlsx' })
    ).resolves.toEqual({ chunkCount: 1 });
    expect(mockReadRawContentFromSource).toHaveBeenCalledWith({
      caller: 'dataset_import',
      extension: 'xlsx',
      source: defaultParams.source,
      sparseXlsxRows: true
    });
  });

  it('rejects unsupported extension, malformed CSV, and invalid headers', async () => {
    await expect(
      validateDatasetImportFile({ ...defaultParams, filename: 'bad.txt' })
    ).rejects.toThrow('extension');

    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: 'q,a\n"unterminated,row' });
    await expect(validateDatasetImportFile(defaultParams)).rejects.toThrow('content');

    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: 'foo,bar\n1,2' });
    await expect(validateDatasetImportFile(defaultParams)).rejects.toThrow('headers');

    // 标准模板/备份上传入口（V1/V2）仍保持严格标准列校验，拒绝自定义元数据列与重复保留列
    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: 'q,a,category\nQ1,A1,docs' });
    await expect(validateDatasetImportFile(defaultParams)).rejects.toThrow('headers');
    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: 'q,q,a\nfirst,second,answer' });
    await expect(validateDatasetImportFile(defaultParams)).rejects.toThrow('headers');
    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: 'q,a,category\nQ1,A1,docs' });
    await expect(parseDatasetImportFile(defaultParams)).rejects.toThrow('headers');

    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: '' });
    await expect(validateDatasetImportFile(defaultParams)).rejects.toThrow('content');
  });

  it('streams large and multiline-quoted CSV across chunk boundaries and rejects undeclared sparse XLSX columns', async () => {
    // 构造跨越 16 KiB 分片边界的带引号多行字段与大行数 CSV，验证流式校验准确计数且不丢失行
    const longCell = `${'line-a\n'.repeat(2500)}tail`;
    const multiBoundaryCsv = `q,a\n"${longCell}","ans-1"\nQ2,A2\n`;
    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: multiBoundaryCsv });
    await expect(validateDatasetImportFile(defaultParams)).resolves.toEqual({ chunkCount: 2 });

    const largeCsv = `q,a\n${'a,b\n'.repeat(100_000)}`;
    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: largeCsv });
    await expect(validateDatasetImportFile(defaultParams)).resolves.toEqual({
      chunkCount: 100_000
    });

    // 分号分隔 CSV 且首条记录引号单元格超过 16 KiB 流式分片边界时，V1 与 V2 均必须稳定识别分号表头并一致通过
    const longSemicolonCsv = `q;a\n"${'a'.repeat(17_000)}";ans\n`;
    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: longSemicolonCsv });
    await expect(validateDatasetImportFile(defaultParams)).resolves.toEqual({ chunkCount: 1 });
    mockReadFileContentBySource.mockResolvedValueOnce({ rawText: longSemicolonCsv });
    const v1SemicolonRes = await parseDatasetImportFile(defaultParams);
    expect(Papa.parse<string[]>(v1SemicolonRes.rawText ?? '').data).toEqual([
      ['q', 'a'],
      ['a'.repeat(17_000), 'ans']
    ]);

    // XLSX 预检同样复用稀疏未声明列校验，但不构建 chunk 对象
    mockReadRawContentFromSource.mockResolvedValueOnce({
      xlsxRows: [
        new Map([
          [0, 'q'],
          [1, 'a']
        ]),
        new Map([
          [0, 'Q1'],
          [1, 'A1'],
          [5, 'undeclared-column-value']
        ])
      ]
    });
    const undeclaredErr = await validateDatasetImportFile({
      ...defaultParams,
      filename: 'bad-column.xlsx'
    }).catch((err) => err);
    expect(isDatasetImportFormatError(undeclaredErr)).toBe(true);
    expect(undeclaredErr.message).toContain('without a header');

    mockReadRawContentFromSource.mockRejectedValueOnce(
      new ReadFileFormatError('Excel dataset import requires exactly one worksheet')
    );
    const multiSheetErr = await validateDatasetImportFile({
      ...defaultParams,
      filename: 'multi-sheet.xlsx'
    }).catch((err) => err);
    expect(isDatasetImportFormatError(multiSheetErr)).toBe(true);

    const v2LimitErr = new ReadFileLimitError(
      'XLSX workbook exceeds the maximum data cell limit of 1000'
    );
    mockReadRawContentFromSource.mockRejectedValueOnce(v2LimitErr);
    const v2OversizedErr = await validateDatasetImportFile({
      ...defaultParams,
      filename: 'oversized.xlsx'
    }).catch((err) => err);
    expect(v2OversizedErr).toBe(v2LimitErr);
    expect(isReadFileLimitError(v2OversizedErr)).toBe(true);
    expect(isDatasetImportFormatError(v2OversizedErr)).toBe(false);

    const s3ReadErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    mockReadFileContentBySource.mockRejectedValueOnce(s3ReadErr);
    const v2ReadErr = await validateDatasetImportFile(defaultParams).catch((err) => err);
    expect(v2ReadErr).toBe(s3ReadErr);
    expect(isDatasetImportFormatError(v2ReadErr)).toBe(false);

    const queueTimeoutErr = new WorkerTaskQueueTimeoutError(60_000);
    mockReadFileContentBySource.mockRejectedValueOnce(queueTimeoutErr);
    const v2QueueErr = await validateDatasetImportFile(defaultParams).catch((err) => err);
    expect(v2QueueErr).toBe(queueTimeoutErr);
    expect(isDatasetImportFormatError(v2QueueErr)).toBe(false);
  });
});
