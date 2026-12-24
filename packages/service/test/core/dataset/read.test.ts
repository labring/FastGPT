import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { DatasetSourceReadTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getDatasetFileRawText: vi.fn(),
  getDatasetFileSource: vi.fn(),
  readFileContentBySource: vi.fn(),
  getTeamFileSizeLimitBytes: vi.fn(),
  getApiFileContent: vi.fn()
}));

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    getDatasetFileRawText: mocks.getDatasetFileRawText,
    getDatasetFileSource: mocks.getDatasetFileSource
  })
}));

vi.mock('@fastgpt/service/common/file/read/utils', () => ({
  readFileContentBySource: mocks.readFileContentBySource
}));

vi.mock('@fastgpt/service/support/permission/fileLimit', () => ({
  getTeamFileSizeLimitBytes: mocks.getTeamFileSizeLimitBytes
}));

vi.mock('@fastgpt/service/core/dataset/apiDataset', () => ({
  getApiDatasetRequest: async () => ({
    getFileContent: mocks.getApiFileContent
  })
}));

import {
  detectDatasetCsvDelimiter,
  rawText2Chunks,
  readDatasetSourceRawText,
  readFileRawTextByUrl,
  streamDatasetBackupCsvBatches
} from '@fastgpt/service/core/dataset/read';

describe('readDatasetSourceRawText', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDatasetFileRawText.mockResolvedValue({
      filename: 'demo.pdf',
      rawText: 'demo content'
    });
    mocks.getTeamFileSizeLimitBytes.mockResolvedValue(321);
    mocks.readFileContentBySource.mockResolvedValue({ rawText: 'downloaded content' });
    mocks.getApiFileContent.mockResolvedValue({ title: 'api.pdf', rawText: 'api content' });
  });

  it('rejects a local dataset file key that is not under the authorized dataset id', async () => {
    await expect(
      readDatasetSourceRawText({
        teamId: 'team-a',
        tmbId: 'tmb-a',
        type: DatasetSourceReadTypeEnum.fileLocal,
        sourceId: 'dataset/victim-dataset/secret.pdf',
        datasetId: 'attacker-dataset'
      })
    ).rejects.toBe(DatasetErrEnum.unAuthDatasetFile);

    expect(mocks.getDatasetFileRawText).not.toHaveBeenCalled();
  });

  it('reads a local dataset file key under the authorized dataset id', async () => {
    await expect(
      readDatasetSourceRawText({
        teamId: 'team-a',
        tmbId: 'tmb-a',
        type: DatasetSourceReadTypeEnum.fileLocal,
        sourceId: 'dataset/dataset-a/demo.pdf',
        datasetId: 'dataset-a'
      })
    ).resolves.toEqual({
      title: 'demo.pdf',
      rawText: 'demo content'
    });

    expect(mocks.getDatasetFileRawText).toHaveBeenCalledWith(
      expect.objectContaining({
        fileId: 'dataset/dataset-a/demo.pdf',
        datasetId: 'dataset-a'
      })
    );
  });

  it('reads backup/template CSV via built-in system parse with forceSystemParse and bypasses rawText cache', async () => {
    const csvSource = {
      kind: 's3' as const,
      sizeBytes: 32,
      metadata: { filename: 'template.csv', extension: 'csv' },
      materialize: vi.fn()
    };
    mocks.getDatasetFileSource.mockResolvedValueOnce(csvSource);
    mocks.readFileContentBySource.mockResolvedValueOnce({ rawText: 'q,a\nQ1,A1' });

    await expect(
      readDatasetSourceRawText({
        teamId: 'team-a',
        tmbId: 'tmb-a',
        type: DatasetSourceReadTypeEnum.fileLocal,
        sourceId: 'dataset/dataset-a/template.csv',
        datasetId: 'dataset-a',
        backupParse: true
      })
    ).resolves.toEqual({
      title: 'template.csv',
      rawText: 'q,a\nQ1,A1'
    });

    expect(mocks.getDatasetFileRawText).not.toHaveBeenCalled();
    expect(mocks.getDatasetFileSource).toHaveBeenCalledWith({
      fileId: 'dataset/dataset-a/template.csv',
      datasetId: 'dataset-a'
    });
    expect(mocks.readFileContentBySource).toHaveBeenCalledWith({
      caller: 'dataset_import',
      teamId: 'team-a',
      tmbId: 'tmb-a',
      source: csvSource,
      getFormatText: false,
      forceSystemParse: true
    });
  });

  it('passes training usageId through external file parsing', async () => {
    await readDatasetSourceRawText({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      type: DatasetSourceReadTypeEnum.externalFile,
      sourceId: 'https://example.com/file.pdf',
      externalFileId: 'external-file-a',
      datasetId: 'dataset-a',
      usageId: 'usage-a',
      customPdfParse: true
    });

    expect(mocks.readFileContentBySource).toHaveBeenCalledWith(
      expect.objectContaining({
        customPdfParse: true,
        usageId: 'usage-a',
        source: expect.objectContaining({ kind: 'externalHttp', maxSizeBytes: 321 })
      })
    );
  });

  it('passes training usageId to API dataset file readers', async () => {
    await readDatasetSourceRawText({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      type: DatasetSourceReadTypeEnum.apiFile,
      sourceId: 'api-file-a',
      apiDatasetServer: {} as any,
      datasetId: 'dataset-a',
      usageId: 'usage-a',
      customPdfParse: true
    });

    expect(mocks.getApiFileContent).toHaveBeenCalledWith(
      expect.objectContaining({
        apiFileId: 'api-file-a',
        usageId: 'usage-a'
      })
    );
  });

  it('keeps pageBoundaries from API dataset file content', async () => {
    mocks.getApiFileContent.mockResolvedValue({
      title: 'api.pdf',
      rawText: '页一\n\n页二',
      pageBoundaries: [0, 4]
    });
    await expect(
      readDatasetSourceRawText({
        teamId: 'team-a',
        tmbId: 'tmb-a',
        type: DatasetSourceReadTypeEnum.apiFile,
        sourceId: 'api-file-a',
        apiDatasetServer: {} as any,
        datasetId: 'dataset-a'
      })
    ).resolves.toEqual({ title: 'api.pdf', rawText: '页一\n\n页二', pageBoundaries: [0, 4] });
  });
});

describe('readFileRawTextByUrl', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getTeamFileSizeLimitBytes.mockResolvedValue(321);
    mocks.readFileContentBySource.mockResolvedValue({ rawText: 'downloaded content' });
  });

  it('构造未知大小 External source，不在排队前发送 HEAD 或 GET', async () => {
    await expect(
      readFileRawTextByUrl({
        teamId: 'team-a',
        tmbId: 'tmb-a',
        url: 'https://example.com/file.pdf',
        relatedId: 'external-file-a',
        datasetId: 'dataset-a'
      })
    ).resolves.toEqual({ rawText: 'downloaded content' });

    expect(mocks.getTeamFileSizeLimitBytes).toHaveBeenCalledWith({ teamId: 'team-a' });
    expect(mocks.readFileContentBySource).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({
          kind: 'externalHttp',
          maxSizeBytes: 321,
          metadata: { filename: 'file.pdf' }
        })
      })
    );
  });

  it('调用方已解析的字节上限优先，避免底层重复查询套餐', async () => {
    await readFileRawTextByUrl({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      url: 'https://example.com/file.pdf',
      relatedId: 'external-file-a',
      datasetId: 'dataset-a',
      maxSizeBytes: 999
    });

    expect(mocks.getTeamFileSizeLimitBytes).not.toHaveBeenCalled();
    expect(mocks.readFileContentBySource).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ maxSizeBytes: 999 })
      })
    );
  });
});

describe('detectDatasetCsvDelimiter & rawText2Chunks backupParse', () => {
  it('detects typed CSV header delimiters even with BOM, blank lines, or >16 KiB quoted cells', async () => {
    const longValue = 'a'.repeat(17_000);
    const semicolonCsv = `\uFEFF\n\nq;a\n"${longValue}";ans\n`;

    expect(detectDatasetCsvDelimiter(semicolonCsv)).toBe(';');
    expect(detectDatasetCsvDelimiter('q\ta\tindex\nQ1\tA1\tidx1')).toBe('\t');
    expect(detectDatasetCsvDelimiter('q|a\nQ1|A1')).toBe('|');
    expect(detectDatasetCsvDelimiter('q;a;category\nQ1;A1;docs')).toBe(';');
    expect(detectDatasetCsvDelimiter('question;answer\nQ1;A1')).toBeUndefined();

    const chunks = await rawText2Chunks({
      rawText: semicolonCsv,
      backupParse: true
    });
    expect(chunks).toEqual([{ q: longValue, a: 'ans', indexes: [] }]);
  });

  it('streams structured CSV in bounded count and byte batches with exact parity and abort-on-error', async () => {
    const csv = [
      '\uFEFFq;a;index;metadata',
      'Q1;A1;idx1;{"k":"v1"}',
      ';;;',
      `Q2;${'X'.repeat(600)};idx2;raw-meta`,
      'Q3;A3;;',
      'Q4;A4;idx4;'
    ].join('\n');

    const streamed: Array<{
      q: string;
      a: string;
      indexes?: string[];
      metadata?: Record<string, unknown>;
    }> = [];
    const batchSizes: number[] = [];
    const { totalChunks } = await streamDatasetBackupCsvBatches({
      rawText: csv,
      batchSize: 2,
      maxBatchBytes: 700,
      onBatch: async (batch) => {
        batchSizes.push(batch.length);
        streamed.push(...batch);
      }
    });

    const expected = await rawText2Chunks({ rawText: csv, backupParse: true });
    expect(totalChunks).toBe(expected.length);
    expect(streamed).toEqual(expected);
    // 第 2 行超过 700B 预算时先冲刷前 1 条，单条超大行本身仍单独成批交付
    expect(batchSizes).toEqual([1, 1, 2]);

    // 回调抛错时立即中止流并透传错误，不继续触发后续批次
    let seenBatches = 0;
    await expect(
      streamDatasetBackupCsvBatches({
        rawText: csv,
        batchSize: 1,
        onBatch: async () => {
          seenBatches += 1;
          if (seenBatches === 2) {
            throw new Error('Abort on batch 2');
          }
        }
      })
    ).rejects.toThrow('Abort on batch 2');
    expect(seenBatches).toBe(2);
  });

  it('rejects malformed CSV with unclosed quotes to stay consistent with V2 upload pre-check', async () => {
    const malformedCsv = 'q,a\n"unclosed,answer1\nrow2,answer2';
    const batches: unknown[] = [];

    await expect(
      streamDatasetBackupCsvBatches({
        rawText: malformedCsv,
        batchSize: 10,
        onBatch: async (batch) => {
          batches.push(...batch);
        }
      })
    ).rejects.toThrow('Invalid dataset import content');
    expect(batches).toHaveLength(0);
  });

  it.each([
    { label: 'duplicate q column', csv: 'q,q,a\nfirst,second,answer' },
    { label: 'duplicate a column', csv: 'q,a,a\nquestion,first,second' },
    { label: 'duplicate metadata column', csv: 'q,a,metadata,metadata\nq1,a1,{},{}' },
    { label: 'unknown header column', csv: 'question,answer\nq1,a1' }
  ])('rejects invalid CSV headers ($label) consistently with upload pre-check', async ({ csv }) => {
    const batches: unknown[] = [];

    await expect(
      streamDatasetBackupCsvBatches({
        rawText: csv,
        batchSize: 10,
        onBatch: async (batch) => {
          batches.push(...batch);
        }
      })
    ).rejects.toThrow('Invalid dataset import headers');
    expect(batches).toHaveLength(0);
  });

  it.each([
    { label: '0-byte CSV', csv: '' },
    { label: 'blank-lines-only CSV', csv: '  \n\r\n   \n' }
  ])('rejects empty $label consistently with upload pre-check', async ({ csv }) => {
    const batches: unknown[] = [];

    await expect(
      streamDatasetBackupCsvBatches({
        rawText: csv,
        batchSize: 10,
        onBatch: async (batch) => {
          batches.push(...batch);
        }
      })
    ).rejects.toThrow('Invalid dataset import content');
    expect(batches).toHaveLength(0);
  });

  it('allows header-only CSV with 0 data rows', async () => {
    const batches: unknown[] = [];
    const res = await streamDatasetBackupCsvBatches({
      rawText: 'q,a\n',
      batchSize: 10,
      onBatch: async (batch) => {
        batches.push(...batch);
      }
    });
    expect(res.totalChunks).toBe(0);
    expect(batches).toHaveLength(0);
  });

  it('preserves legacy custom metadata columns (comma and semicolon) when streaming backup CSV', async () => {
    const commaCsv =
      'q,a,index,Category,SourceURL\nLegacy Q,Legacy A,tag1,docs,https://example.com';
    const commaChunks: Array<{
      q: string;
      a: string;
      indexes?: string[];
      metadata?: Record<string, unknown>;
    }> = [];
    const commaRes = await streamDatasetBackupCsvBatches({
      rawText: commaCsv,
      batchSize: 10,
      onBatch: async (batch) => {
        commaChunks.push(...batch);
      }
    });
    expect(commaRes.totalChunks).toBe(1);
    expect(commaChunks).toEqual(await rawText2Chunks({ rawText: commaCsv, backupParse: true }));
    expect(commaChunks[0].metadata).toEqual({
      Category: 'docs',
      SourceURL: 'https://example.com'
    });

    const semicolonCsv = `q;a;category\n"${'x'.repeat(17_000)}";Legacy A;docs`;
    const semicolonChunks: Array<{
      q: string;
      a: string;
      indexes?: string[];
      metadata?: Record<string, unknown>;
    }> = [];
    const semicolonRes = await streamDatasetBackupCsvBatches({
      rawText: semicolonCsv,
      batchSize: 10,
      onBatch: async (batch) => {
        semicolonChunks.push(...batch);
      }
    });
    expect(semicolonRes.totalChunks).toBe(1);
    expect(semicolonChunks).toEqual([
      {
        q: 'x'.repeat(17_000),
        a: 'Legacy A',
        indexes: [],
        metadata: { category: 'docs' }
      }
    ]);
  });
});
