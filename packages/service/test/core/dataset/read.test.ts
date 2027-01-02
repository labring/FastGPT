import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { ServerConfigError, UserConfigError } from '@fastgpt/global/common/error/utils';
import { DatasetSourceReadTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { axios, axiosWithoutSSRF } from '@fastgpt/service/common/api/axios';
import * as cheerioUtils from '@fastgpt/service/common/string/cheerio';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import * as workerFn from '@fastgpt/service/worker/function';
import { WorkerTaskQueueTimeoutError } from '@fastgpt/service/worker/utils';
import { readCsvRawText } from '@fastgpt/service/worker/readFile/extension/csv';
import FormData from 'form-data';
import { Readable } from 'node:stream';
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
      datasetId: 'dataset-a',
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

  it.each([
    {
      label: 'empty fetched content',
      sourceId: 'https://example.com/empty',
      fetched: [{ url: 'https://example.com/empty', title: '', content: '', selector: '' }],
      expectedMessage: 'Can not fetch content from link'
    },
    {
      label: 'SSRF internal url',
      sourceId: 'http://127.0.0.1/internal',
      fetched: [
        {
          url: 'http://127.0.0.1/internal',
          title: '',
          content: 'Cannot fetch internal url',
          selector: ''
        }
      ],
      expectedMessage: 'Cannot fetch internal url'
    }
  ])(
    'rejects link source with UserConfigError on $label',
    async ({ sourceId, fetched, expectedMessage }) => {
      const spy = vi.spyOn(cheerioUtils, 'urlsFetch').mockResolvedValue(fetched);
      try {
        const error = await readDatasetSourceRawText({
          teamId: 'team-a',
          tmbId: 'tmb-a',
          type: DatasetSourceReadTypeEnum.link,
          sourceId,
          datasetId: 'dataset-a'
        }).catch((err: unknown) => err);

        expect(error).toBeInstanceOf(UserConfigError);
        expect((error as UserConfigError).message).toBe(expectedMessage);
      } finally {
        spy.mockRestore();
      }
    }
  );

  it('rejects link source with UserConfigError instead of TypeError when urlsFetch filters out an invalid protocol URL', async () => {
    const error = await readDatasetSourceRawText({
      teamId: 'team-a',
      tmbId: 'tmb-a',
      type: DatasetSourceReadTypeEnum.link,
      sourceId: 'ftp://example.com/unsupported',
      datasetId: 'dataset-a'
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(UserConfigError);
    expect((error as UserConfigError).message).toBe('Can not fetch content from link');
  });

  it.each([
    {
      label: 'outbound proxy 407 ServerConfigError',
      thrown: new ServerConfigError('Outbound proxy authentication required (407)')
    },
    {
      label: 'local EMFILE system error',
      thrown: Object.assign(new Error('Failed to fetch url due to local system error (EMFILE)'), {
        code: 'EMFILE'
      })
    },
    {
      label: 'HTML conversion pool queue timeout',
      thrown: new WorkerTaskQueueTimeoutError(60_000)
    }
  ])(
    'propagates $label unchanged instead of downgrading to UserConfigError',
    async ({ thrown }) => {
      const spy = vi.spyOn(cheerioUtils, 'urlsFetch').mockRejectedValue(thrown);
      try {
        const error = await readDatasetSourceRawText({
          teamId: 'team-a',
          tmbId: 'tmb-a',
          type: DatasetSourceReadTypeEnum.link,
          sourceId: 'https://example.com/doc',
          datasetId: 'dataset-a'
        }).catch((err: unknown) => err);

        expect(error).toBe(thrown);
        expect(error).not.toBeInstanceOf(UserConfigError);
      } finally {
        spy.mockRestore();
      }
    }
  );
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

  it('外部 URL 带路径/查询有效后缀时 0 HEAD 锁定格式，不被 text/plain 或 .bin 重定向覆盖', async () => {
    const headSpy = vi.spyOn(axios, 'head').mockRejectedValue({
      isAxiosError: true,
      response: { status: 400, headers: {}, data: Readable.from([]) }
    });
    const getSpy = vi.spyOn(axios, 'get');
    const postSpy = vi
      .spyOn(axiosWithoutSSRF, 'post')
      .mockResolvedValue({ data: { pages: 1, markdown: '# parsed' } });
    const { readFileContentBySource: realRead } = await vi.importActual<
      typeof import('@fastgpt/service/common/file/read/utils')
    >('@fastgpt/service/common/file/read/utils');
    const workerSpy = vi
      .spyOn(workerFn, 'readRawContentFromSource')
      .mockImplementation(async ({ source, extension }) => {
        const mat = await source.materialize({ signal: new AbortController().signal });
        if (extension === 'csv') {
          return readCsvRawText({ buffer: mat.buffer, encoding: 'utf-8', extension });
        }
        return { rawText: extension, formatText: extension };
      });
    const docParse = getSystemInstanceConfig().providers.documentParse;
    const prev = [docParse.provider, docParse.customPdf.url] as const;
    const ctx = { teamId: 'team-a', tmbId: 'tmb-a' };
    const counts = () => [headSpy.mock.calls.length, getSpy.mock.calls.length];
    const getSrc = async (url: string) => {
      await readFileRawTextByUrl({ ...ctx, url, relatedId: 'ext-1', datasetId: 'dataset-a' });
      return mocks.readFileContentBySource.mock.calls.at(-1)?.[0].source;
    };
    const run = async (url: string) => {
      workerSpy.mockClear();
      const res = await realRead({ ...ctx, source: await getSrc(url) });
      const workerExt = workerSpy.mock.calls[0]?.[0].extension;
      return { ext: workerExt, rawText: res.rawText, counts: counts() };
    };
    const mockGet = ({
      contentType,
      body,
      finalUrl,
      contentDisposition
    }: {
      contentType: string;
      body: Buffer;
      finalUrl?: string;
      contentDisposition?: string;
    }) =>
      getSpy.mockClear().mockResolvedValueOnce({
        status: 200,
        headers: {
          'content-type': contentType,
          ...(contentDisposition ? { 'content-disposition': contentDisposition } : {})
        },
        data: Readable.from([body]),
        ...(finalUrl ? { config: { url: finalUrl } } : {})
      });
    try {
      const redirBin = 'https://cdn.example.com/objects/b03d.bin';
      const cases = (ext: 'csv' | 'pdf') => [
        `https://example.com/blob?filename=report.${ext}`,
        `https://example.com/download.php?filename=report.${ext}`,
        `https://example.com/report.${ext}`,
        `https://example.com/report.${ext}?filename=report.${ext}`
      ];
      for (const [url, finalUrl] of [
        ['https://example.com/opaque?filename=report.csv', undefined] as const,
        ...cases('csv').map((u) => [u, redirBin] as const)
      ]) {
        mockGet({
          contentType: 'text/csv; charset=utf-8',
          body: Buffer.from('q,a\nQ1,A1\n', 'utf8'),
          finalUrl
        });
        const csv = await run(url);
        expect([csv.counts, csv.ext, csv.rawText]).toEqual([
          [0, 1],
          'csv',
          expect.stringContaining('| q | a |')
        ]);
      }
      const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj\n', 'ascii');
      mockGet({ contentType: 'text/plain', body: pdfBuf });
      const pdf = await run('https://example.com/opaque?filename=report.pdf');
      mockGet({
        contentType: 'application/octet-stream',
        body: Buffer.from('{}'),
        finalUrl: redirBin
      });
      const json = await run('https://example.com/config.json');
      mockGet({ contentType: 'text/csv', body: Buffer.from('q,a\n1,2\n'), finalUrl: redirBin });
      const pseudo = await run('https://example.com/report.v1.2?filename=report.csv');
      expect([
        [pdf.counts, pdf.ext],
        [json.counts, json.ext],
        [pseudo.counts, pseudo.ext]
      ]).toEqual([
        [[0, 1], 'pdf'],
        [[0, 1], 'json'],
        [[0, 1], 'csv']
      ]);
      docParse.provider = 'customPdf';
      docParse.customPdf.url = 'https://custom-pdf.test/parse';
      const readCustomPdf = async (url: string) => {
        postSpy.mockClear();
        workerSpy.mockClear();
        const res = await realRead({
          ...ctx,
          source: await getSrc(url),
          customPdfParse: true,
          onPdfParseUsage: vi.fn()
        });
        const form = postSpy.mock.calls[0]?.[1];
        if (!(form instanceof FormData)) throw new Error('Expected FormData body');
        return { res, multipart: form.getBuffer().toString() };
      };
      for (const url of [
        ...cases('pdf'),
        'https://cdn.example.com/objects/b03d.bin?filename=report.pdf',
        'https://cdn.example.com/objects/raw.txt?filename=report.pdf'
      ]) {
        mockGet({ contentType: 'application/pdf', body: pdfBuf, finalUrl: redirBin });
        const { res: custom, multipart } = await readCustomPdf(url);
        expect([
          counts(),
          custom.rawText,
          postSpy.mock.calls.length,
          workerSpy.mock.calls.length
        ]).toEqual([[0, 1], '# parsed', 1, 0]);
        expect(multipart).toContain('filename="b03d.pdf"');
        expect(multipart).toContain('Content-Type: application/pdf');
      }
      mockGet({
        contentType: 'application/pdf',
        body: pdfBuf,
        contentDisposition: 'attachment; filename="renamed.docx"'
      });
      const renamedPdf = await readCustomPdf('https://example.com/report.pdf');
      expect(renamedPdf.multipart).toContain('filename="renamed.pdf"');
      expect(renamedPdf.multipart).toContain('Content-Type: application/pdf');
      // 无后缀 /file/123 同响应含不透明 attachment.bin（CD 或 ?filename=）与具体 /objects/report.{json,csv,pdf} 时优先具体后缀、0 探测 GET。
      const maskUrl = 'https://example.com/file/123';
      for (const byCd of [true, false]) {
        const mount = (ext: 'json' | 'csv' | 'pdf') => {
          const url = `https://cdn.example.com/objects/report.${ext}${byCd ? '' : '?filename=attachment.bin'}`;
          const headers = {
            'content-type': 'application/octet-stream',
            ...(byCd ? { 'content-disposition': 'attachment; filename="attachment.bin"' } : {})
          };
          const body = ext === 'pdf' ? pdfBuf : Buffer.from(ext === 'csv' ? 'q,a\nQ1,A1\n' : '{}');
          const mk = (b?: Buffer) => async () => ({
            status: 200,
            headers,
            data: Readable.from(b ? [b] : []),
            config: { url }
          });
          headSpy.mockReset().mockImplementation(mk());
          getSpy.mockReset().mockImplementation(mk(body));
        };
        mount('json');
        postSpy.mockClear();
        workerSpy.mockClear();
        await expect(
          realRead({ ...ctx, source: await getSrc(maskUrl), customPdfParse: true })
        ).rejects.toThrow('Unable to determine a supported file extension');
        expect([counts(), postSpy.mock.calls.length, workerSpy.mock.calls.length]).toEqual([
          [1, 0],
          0,
          0
        ]);
        mount('csv');
        const mCsv = await run(maskUrl);
        expect([mCsv.counts, mCsv.ext, mCsv.rawText]).toEqual([
          [1, 1],
          'csv',
          expect.stringContaining('| q | a |')
        ]);
        mount('pdf');
        const { res: mPdf, multipart } = await readCustomPdf(maskUrl);
        expect([counts(), mPdf.rawText, workerSpy.mock.calls.length]).toEqual([
          [1, 1],
          '# parsed',
          0
        ]);
        expect(multipart).toContain('filename="report.pdf"');
      }
    } finally {
      [docParse.provider, docParse.customPdf.url] = prev;
      for (const s of [headSpy, getSpy, postSpy, workerSpy]) s.mockRestore();
    }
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
