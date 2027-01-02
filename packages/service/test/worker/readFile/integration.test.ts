import { describe, it, expect, beforeAll, afterEach, afterAll, vi } from 'vitest';
import JSZip from 'jszip';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import XLSX from 'xlsx';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { UserError } from '@fastgpt/global/common/error/utils';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { writeXlsxFixture } from '@test/utils/xlsx';
import { anydocTestExtensions, createAnydocFixture } from './anydocFixtures';

const workerTestLogger = getLogger(LogCategories.INFRA.WORKER);

const { mockUploadImage2S3Bucket } = vi.hoisted(() => ({
  mockUploadImage2S3Bucket: vi.fn()
}));

vi.mock('@fastgpt/service/common/s3/utils', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@fastgpt/service/common/s3/utils')>();
  return {
    ...mod,
    uploadImage2S3Bucket: mockUploadImage2S3Bucket
  };
});

/*
 * 真实 spawn 测试：使用 projects/app/worker/readFile.js 构建产物，
 * 通过 WorkerPool 实际启动 Node Worker 线程并解析。
 *
 * WorkerPool 内部会通过 process.cwd()/worker/readFile.js 解析构建产物。
 * 测试运行在 packages/service 下，因此本文件临时把 process.cwd() 指向
 * projects/app，让测试路径和真实运行时保持一致。
 *
 * 默认跳过；设置 RUN_READ_FILE_WORKER_INTEGRATION=true 且构建产物存在时才运行。
 */
const APP_PROJECT_DIR = path.resolve(__dirname, '../../../../../projects/app');
const REAL_WORKER_PATH = path.join(APP_PROJECT_DIR, 'worker/readFile.js');

const shouldRunIntegration =
  process.env.RUN_READ_FILE_WORKER_INTEGRATION === 'true' && existsSync(REAL_WORKER_PATH);
const pdfFixturePath = process.env.RUN_READ_FILE_WORKER_PDF_PATH;
const itIfPdfFixture = pdfFixturePath && existsSync(pdfFixturePath) ? it : it.skip;
const xlsxFixturePath = process.env.RUN_READ_FILE_WORKER_XLSX_PATH;
const itIfXlsxFixture = xlsxFixturePath && existsSync(xlsxFixturePath) ? it : it.skip;
const shouldRunPdfStress =
  process.env.RUN_READ_FILE_WORKER_PDF_STRESS === 'true' &&
  Boolean(pdfFixturePath && existsSync(pdfFixturePath));
const itIfPdfStress = shouldRunPdfStress ? it : it.skip;
const docStressFixturePath = process.env.RUN_READ_FILE_WORKER_DOC_STRESS_PATH;
const shouldRunDocStress =
  process.env.RUN_READ_FILE_WORKER_DOC_STRESS === 'true' &&
  Boolean(docStressFixturePath && existsSync(docStressFixturePath));
const itIfDocStress = shouldRunDocStress ? it : it.skip;

const { WorkerNameEnum } = await import('@fastgpt/service/worker/utils');
const { readRawContentFromBuffer, readRawContentFromSource } =
  await import('@fastgpt/service/worker/function');

const describeIfEnabled = shouldRunIntegration ? describe : describe.skip;

const getReadFilePool = () => {
  const pool = (global as any).workerPoll?.[WorkerNameEnum.readFile];
  expect(pool).toBeDefined();
  return pool;
};

const getIdleWorker = () => {
  const pool = getReadFilePool();
  const idleWorker = pool.workerQueue.find((worker: any) => worker.status === 'idle');
  expect(idleWorker).toBeDefined();
  return idleWorker;
};

const parseText = (text: string) =>
  readRawContentFromBuffer({
    extension: 'txt',
    encoding: 'utf-8',
    buffer: Buffer.from(text, 'utf-8')
  });

const getPositiveIntegerEnv = (name: string, defaultValue: number) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : defaultValue;
};

const createDocxWithImage = async (imageCount = 1) => {
  const zip = new JSZip();
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
    'base64'
  );

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImage1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/>
</Relationships>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    <w:p><w:r><w:t>hello docx image</w:t></w:r></w:p>
    ${Array.from(
      { length: imageCount },
      (_, i) => `<w:p>
      <w:r>
        <w:drawing>
          <wp:inline>
            <wp:docPr id="${i + 1}" name="Picture" descr="pic &amp; ${i + 1}"/>
            <a:graphic>
              <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:pic>
                  <pic:blipFill>
                    <a:blip r:embed="rIdImage1"/>
                  </pic:blipFill>
                </pic:pic>
              </a:graphicData>
            </a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>`
    ).join('')}
  </w:body>
</w:document>`
  );
  zip.file('word/media/image1.png', png);

  return zip.generateAsync({ type: 'nodebuffer' });
};

const destroyReadFilePool = async () => {
  const workerPoll = (global as any).workerPoll;
  const pool = workerPoll?.[WorkerNameEnum.readFile];
  if (!pool?.workerQueue) return;

  await Promise.all(
    pool.workerQueue.map(async (item: any) => {
      item.worker.removeAllListeners();
      await item.worker.terminate();
    })
  );
  pool.workerQueue = [];
  pool.waitQueue = [];
  delete workerPoll[WorkerNameEnum.readFile];
};

describeIfEnabled('readFile worker (real spawn integration)', () => {
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  let availableMemorySpy: ReturnType<typeof vi.spyOn>;

  if (process.env.RUN_READ_FILE_WORKER_INTEGRATION === 'true' && !existsSync(REAL_WORKER_PATH)) {
    workerTestLogger.warn(
      `[skipped] readFile worker integration requires RUN_READ_FILE_WORKER_INTEGRATION=true and worker bundle at ${REAL_WORKER_PATH}.`
    );
  }

  beforeAll(() => {
    cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(APP_PROJECT_DIR);
    // 该文件验证真实 worker 产物与解析链路；内存准入由 fileParseResource/utils 单测覆盖。
    // CI/本地全量测试刚结束时系统可用内存可能短暂低于安全水位，避免解析集成用例排队 30 分钟。
    const availableMemoryBytes = Math.max(process.availableMemory(), 2 * 1024 * 1024 * 1024);
    availableMemorySpy = vi.spyOn(process, 'availableMemory').mockReturnValue(availableMemoryBytes);
  });

  afterEach(async () => {
    await destroyReadFilePool();
  });

  afterAll(() => {
    availableMemorySpy.mockRestore();
    cwdSpy.mockRestore();
  });

  it('解析 txt 文本（真实 worker）', async () => {
    const text = '这是一个测试 hello world\n第二行';
    const result = await parseText(text);

    expect(result.rawText).toBe(text);
  });

  it('获得执行额度后物化可信 S3 FileSource 并传给真实 worker', async () => {
    const text = 'trusted s3 source';
    const materialize = vi.fn(async () => ({
      buffer: Buffer.from(text),
      metadata: {
        filename: 'trusted.txt',
        extension: 'txt',
        encoding: 'utf-8',
        contentType: 'text/plain'
      }
    }));

    const result = await readRawContentFromSource({
      extension: 'txt',
      source: {
        kind: 's3',
        sizeBytes: Buffer.byteLength(text),
        metadata: {
          filename: 'trusted.txt',
          extension: 'txt',
          encoding: 'utf-8',
          contentType: 'text/plain'
        },
        materialize
      }
    });

    expect(materialize).toHaveBeenCalledOnce();
    expect(result.rawText).toBe(text);
    expect(result.sourceMetadata).toEqual(
      expect.objectContaining({ filename: 'trusted.txt', extension: 'txt' })
    );
  });

  it('独占 ArrayBuffer 转交给真实 worker 后主线程 Buffer 已释放', async () => {
    const text = 'exclusive buffer transfer ' + 'x'.repeat(64 * 1024);
    const buffer = Buffer.from(new ArrayBuffer(Buffer.byteLength(text)));
    buffer.write(text, 'utf8');
    const result = await readRawContentFromSource({
      extension: 'txt',
      source: {
        kind: 's3',
        sizeBytes: buffer.length,
        metadata: {
          filename: 'exclusive.txt',
          extension: 'txt',
          encoding: 'utf-8',
          contentType: 'text/plain'
        },
        materialize: async () => ({
          buffer,
          metadata: {
            filename: 'exclusive.txt',
            extension: 'txt',
            encoding: 'utf-8',
            contentType: 'text/plain'
          }
        })
      } as any
    });

    expect(result.rawText).toBe(text);
    expect(buffer.byteLength).toBe(0);
    expect(buffer.buffer.byteLength).toBe(0);
  });

  it('流式物化不可信 External HTTP FileSource，更新读取进度并传播最终元数据', async () => {
    const text = 'external http source';
    const progress: number[] = [];
    const materialize = vi.fn(async ({ onReadBytes }: any) => {
      onReadBytes?.(8);
      onReadBytes?.(Buffer.byteLength(text));
      progress.push(8, Buffer.byteLength(text));
      return {
        buffer: Buffer.from(text),
        metadata: {
          filename: 'response-name.bin',
          contentType: 'text/plain; charset=utf-8'
        }
      };
    });

    const result = await readRawContentFromSource({
      extension: 'txt',
      source: {
        kind: 'externalHttp',
        maxSizeBytes: 1024,
        metadata: {},
        materialize
      }
    });

    expect(materialize).toHaveBeenCalledOnce();
    expect(progress).toEqual([8, Buffer.byteLength(text)]);
    expect(result.rawText).toBe(text);
    expect(result.sourceMetadata).toEqual(
      expect.objectContaining({
        filename: 'response-name.bin',
        extension: 'txt',
        encoding: 'utf-8'
      })
    );
  });

  it('解析 md 文本', async () => {
    const md = '# Title\n\nbody paragraph.\n\n- item 1\n- item 2';
    const result = await readRawContentFromBuffer({
      extension: 'md',
      encoding: 'utf-8',
      buffer: Buffer.from(md, 'utf-8')
    });

    expect(result.rawText).toContain('# Title');
    expect(result.rawText).toContain('item 1');
  });

  it('解析带 base64 图片的 md 时通过主线程 uploadFile handler 上传图片', async () => {
    mockUploadImage2S3Bucket.mockResolvedValueOnce('dataset/test/md-parsed/image.png');
    const base64Data =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    const result = await readRawContentFromBuffer({
      extension: 'md',
      encoding: 'utf-8',
      buffer: Buffer.from(`hello\n\n![alt](data:image/png;base64,${base64Data})`, 'utf-8'),
      imageKeyOptions: {
        prefix: 'dataset/test/md-parsed'
      }
    });

    expect(result.rawText).toContain('hello');
    expect(result.rawText).toContain('![alt](dataset/test/md-parsed/image.png)');
    expect(result).not.toHaveProperty('imageList');
    expect(mockUploadImage2S3Bucket).toHaveBeenCalledWith(
      'private',
      expect.objectContaining({
        buffer: expect.any(Buffer),
        uploadKey: expect.stringMatching(/^dataset\/test\/md-parsed\/.+\.png$/),
        mimetype: 'image/png',
        filename: expect.stringMatching(/\.png$/)
      })
    );
  });

  it('解析 csv', async () => {
    const csv = 'name,age,city\nAlice,30,Beijing\nBob,25,Shanghai';
    const result = await readRawContentFromBuffer({
      extension: 'csv',
      encoding: 'utf-8',
      buffer: Buffer.from(csv, 'utf-8')
    });

    expect(result.rawText).toContain('Alice');
    expect(result.rawText).toContain('30');
    expect(result.rawText).toContain('Shanghai');
  });

  it.each(anydocTestExtensions)('通过 anydoc 解析 .%s 真实文件', async (extension) => {
    const { buffer, expected } = await createAnydocFixture(extension);
    const result = await readRawContentFromBuffer({
      extension,
      encoding: 'utf-8',
      buffer
    });

    expect(result.rawText).toContain(expected);
  });

  it('通过 anydoc 解析 WPS Office 生成的 OOXML 兼容 .wps 文件', async () => {
    const buffer = Buffer.from(
      readFileSync(path.join(__dirname, 'fixtures/wps-writer.base64'), 'utf8').trim(),
      'base64'
    );
    const result = await readRawContentFromBuffer({
      extension: 'wps',
      encoding: 'utf-8',
      buffer
    });

    expect(result.rawText).toContain('FastGPT WPS Writer parser fixture');
  });

  it('解析 xlsx 时应转义 Markdown 表格分隔符', async () => {
    const worksheet = XLSX.utils.aoa_to_sheet([
      ['name|alias', 'fullwidth｜pipe'],
      ['Alice|A', '保留｜字符']
    ]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Sheet1');
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });

    const result = await readRawContentFromBuffer({
      extension: 'xlsx',
      encoding: 'utf-8',
      buffer
    });

    expect(result.rawText).toContain('name|alias,fullwidth｜pipe');
    expect(result.formatText).toContain('| name\\|alias | fullwidth｜pipe |');
    expect(result.formatText).toContain('| Alice\\|A | 保留｜字符 |');
  });

  it('真实 worker 保留本地备份的稀疏列并执行实例回导上限', async () => {
    const buffer = writeXlsxFixture([
      {
        name: 'Dataset',
        rows: [
          ['q', 'a', '', 'metadata'],
          ['Q', 'A', '', 'JSON']
        ]
      }
    ]);
    const metadata = { filename: 'backup.xlsx' };
    const restore = () =>
      readRawContentFromSource({
        extension: 'xlsx',
        sparseXlsxRows: true,
        source: {
          kind: 'localFile',
          sizeBytes: buffer.length,
          metadata,
          materialize: async () => ({ buffer: Buffer.from(buffer), metadata })
        }
      });

    expect(await restore()).toMatchObject({
      rawText: '',
      xlsxRows: [
        new Map([
          [0, 'q'],
          [1, 'a'],
          [3, 'metadata']
        ]),
        new Map([
          [0, 'Q'],
          [1, 'A'],
          [3, 'JSON']
        ])
      ]
    });
    const parse = getTestInstanceConfig().performance.parse;
    const previousMaxRows = parse.xlsxMaxRows;
    try {
      parse.xlsxMaxRows = 1;
      await expect(restore()).rejects.toThrow(RangeError);
    } finally {
      parse.xlsxMaxRows = previousMaxRows;
    }
  });

  itIfXlsxFixture('通过真实 worker 解析指定的 XLSX 文件', async () => {
    const result = await readRawContentFromBuffer({
      extension: 'xlsx',
      encoding: 'utf-8',
      buffer: readFileSync(xlsxFixturePath!)
    });

    expect(result.rawText.length).toBeGreaterThan(0);
    expect(result.formatText?.length).toBeGreaterThan(0);
    expect(result.tableInfo?.sheetCount).toBeGreaterThan(0);
  });

  it('解析带图片 docx 时通过主线程 uploadFile handler 上传图片', async () => {
    mockUploadImage2S3Bucket.mockResolvedValueOnce('dataset/test/docx-parsed/image.png');

    const result = await readRawContentFromBuffer({
      extension: 'docx',
      encoding: 'utf-8',
      buffer: await createDocxWithImage(),
      imageKeyOptions: {
        prefix: 'dataset/test/docx-parsed'
      }
    });

    expect(result.rawText).toContain('hello docx image');
    expect(result.rawText).toContain('dataset/test/docx-parsed/image.png');
    expect(mockUploadImage2S3Bucket).toHaveBeenCalledWith(
      'private',
      expect.objectContaining({
        buffer: expect.any(Buffer),
        uploadKey: expect.stringMatching(/^dataset\/test\/docx-parsed\/.+\.png$/),
        mimetype: 'image/png',
        filename: expect.stringMatching(/\.png$/)
      })
    );
  });

  it('DOCX 上传乱序完成时保留原图位置和 alt，单图失败只跳过该图', async () => {
    const first = Promise.withResolvers<string>();
    mockUploadImage2S3Bucket.mockClear();
    mockUploadImage2S3Bucket
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error('image upload failed'))
      .mockResolvedValueOnce('third.png')
      .mockResolvedValueOnce('fourth.png');

    const pending = readRawContentFromBuffer({
      extension: 'docx',
      encoding: 'utf-8',
      buffer: await createDocxWithImage(4),
      imageKeyOptions: { prefix: 'dataset/test/docx-parsed' }
    });
    try {
      await vi.waitFor(() => expect(mockUploadImage2S3Bucket).toHaveBeenCalledTimes(4), {
        timeout: 5000
      });
    } finally {
      first.resolve('first.png');
    }
    const { rawText } = await pending;
    expect(rawText.match(/!\[.*?\]\(.*?\)/g)).toEqual([
      '![pic & 1](first.png)',
      '![pic & 3](third.png)',
      '![pic & 4](fourth.png)'
    ]);
  });

  it('通过 anydoc 解析带图片 docm 时并上传内嵌图片', async () => {
    mockUploadImage2S3Bucket.mockResolvedValueOnce('dataset/test/docm-parsed/image.png');

    const result = await readRawContentFromBuffer({
      extension: 'docm',
      encoding: 'utf-8',
      buffer: await createDocxWithImage(),
      imageKeyOptions: {
        prefix: 'dataset/test/docm-parsed'
      }
    });

    expect(result.rawText).toContain('hello docx image');
    expect(result.rawText).toContain('dataset/test/docm-parsed/image.png');
    expect(result.rawText).not.toContain('asset:');
    expect(mockUploadImage2S3Bucket).toHaveBeenCalledWith(
      'private',
      expect.objectContaining({
        buffer: expect.any(Buffer),
        uploadKey: expect.stringMatching(/^dataset\/test\/docm-parsed\/.+\.png$/),
        mimetype: 'image/png',
        filename: 'image1.png'
      })
    );
  });

  itIfPdfFixture(
    '解析 pdf（真实 worker + LiteParse）',
    async () => {
      const result = await readRawContentFromBuffer({
        extension: 'pdf',
        encoding: 'utf-8',
        buffer: readFileSync(pdfFixturePath!)
      });

      expect(result.rawText.length).toBeGreaterThan(1000);
      expect(result.rawText).toContain('人工智能');
    },
    60000
  );

  itIfPdfFixture(
    '并发 pdf 直接交给真实资源感知 worker pool',
    async () => {
      const concurrency = 4;
      const fileBuffer = readFileSync(pdfFixturePath!);

      const results = await Promise.all(
        Array.from({ length: concurrency }, () =>
          readRawContentFromBuffer({
            extension: 'pdf',
            encoding: 'utf-8',
            buffer: Buffer.from(fileBuffer)
          })
        )
      );

      expect(results).toHaveLength(concurrency);
      results.forEach((result) => {
        expect(result.rawText.length).toBeGreaterThan(1000);
        expect(result.rawText).toContain('人工智能');
      });
    },
    120000
  );

  itIfPdfStress(
    'pdf worker 压测：多轮并发提交给 worker pool 后稳定返回',
    async () => {
      const concurrency = getPositiveIntegerEnv('RUN_READ_FILE_WORKER_PDF_STRESS_CONCURRENCY', 4);
      const rounds = getPositiveIntegerEnv('RUN_READ_FILE_WORKER_PDF_STRESS_ROUNDS', 5);
      const fileBuffer = readFileSync(pdfFixturePath!);
      const durations: number[] = [];
      const rssByRoundMiB: number[] = [];
      const toMiB = (bytes: number) => Number((bytes / 1024 / 1024).toFixed(1));
      const memoryBefore = process.memoryUsage();
      const startedAt = Date.now();

      for (let round = 0; round < rounds; round++) {
        const roundStartedAt = Date.now();
        const results = await Promise.all(
          Array.from({ length: concurrency }, () =>
            readRawContentFromBuffer({
              extension: 'pdf',
              encoding: 'utf-8',
              buffer: Buffer.from(fileBuffer)
            })
          )
        );

        durations.push(Date.now() - roundStartedAt);
        rssByRoundMiB.push(toMiB(process.memoryUsage().rss));
        results.forEach((result) => {
          expect(result.rawText.length).toBeGreaterThan(1000);
          expect(result.rawText).toContain('人工智能');
        });
      }

      const pool = getReadFilePool();
      expect(pool.workerQueue.length).toBeLessThanOrEqual(pool.maxReservedThreads);
      const memoryUsage = process.memoryUsage();

      workerTestLogger.info('pdf worker stress summary', {
        concurrency,
        rounds,
        totalTasks: concurrency * rounds,
        wallMs: Date.now() - startedAt,
        roundMs: durations,
        workerCount: pool.workerQueue.length,
        baselineRssMiB: toMiB(memoryBefore.rss),
        rssByRoundMiB,
        memoryMiB: {
          rss: toMiB(memoryUsage.rss),
          heapUsed: toMiB(memoryUsage.heapUsed),
          external: toMiB(memoryUsage.external),
          arrayBuffers: toMiB(memoryUsage.arrayBuffers)
        }
      });

      await destroyReadFilePool();
      await new Promise((resolve) => setTimeout(resolve, 500));
      const memoryAfterPoolDestroy = process.memoryUsage();
      workerTestLogger.info('pdf worker memory after pool destroy', {
        rssMiB: toMiB(memoryAfterPoolDestroy.rss),
        releasedRssMiB: toMiB(memoryUsage.rss - memoryAfterPoolDestroy.rss)
      });
    },
    120000
  );

  itIfDocStress(
    'doc worker 压测：并发解析大型复杂文档并释放全部资源预留',
    async () => {
      const concurrency = getPositiveIntegerEnv('RUN_READ_FILE_WORKER_DOC_STRESS_CONCURRENCY', 3);
      const fileBuffer = readFileSync(docStressFixturePath!);
      const toMiB = (bytes: number) => Number((bytes / 1024 / 1024).toFixed(1));
      const memoryBefore = process.memoryUsage();
      const startedAt = Date.now();

      const results = await Promise.all(
        Array.from({ length: concurrency }, () =>
          readRawContentFromBuffer({
            extension: 'doc',
            encoding: 'utf-8',
            buffer: Buffer.from(fileBuffer)
          })
        )
      );

      const pool = getReadFilePool();
      const memoryAfter = process.memoryUsage();
      results.forEach((result) => {
        expect(result.rawText).toContain('FastGPT AnyDoc performance fixture');
      });
      expect(pool.reservedResourceBytes).toBe(0);
      expect(pool.waitQueue).toHaveLength(0);
      expect(pool.workerQueue.length).toBeLessThanOrEqual(pool.maxReservedThreads);

      workerTestLogger.info('doc worker stress summary', {
        concurrency,
        fileSizeMiB: toMiB(fileBuffer.length),
        wallMs: Date.now() - startedAt,
        workerCount: pool.workerQueue.length,
        baselineRssMiB: toMiB(memoryBefore.rss),
        finalRssMiB: toMiB(memoryAfter.rss),
        outputChars: results[0]?.rawText.length
      });
    },
    180000
  );

  it('未知扩展名应以 UserError 被 reject 并记录 warn 而非 error', async () => {
    await parseText('warmup');
    const pool = getReadFilePool();
    const warnSpy = vi.spyOn(pool.logger, 'warn');
    const errorSpy = vi.spyOn(pool.logger, 'error');

    try {
      const rejected = await readRawContentFromBuffer({
        extension: 'zip',
        encoding: 'utf-8',
        buffer: Buffer.from('PK\x03\x04fakezip')
      }).catch((error: unknown) => error);

      expect(rejected).toBeInstanceOf(UserError);
      expect(rejected).toMatchObject({
        name: 'UserError',
        message: expect.stringContaining('The current file extension is "zip"')
      });
      expect(warnSpy).toHaveBeenCalledWith(
        'Worker task failed',
        expect.objectContaining({
          eventName: 'worker.task.failed',
          error: rejected
        })
      );
      expect(errorSpy).not.toHaveBeenCalledWith('Worker task failed', expect.anything());
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }

    // worker 在 reject 后应仍存活、可继续接任务
    const ok = await parseText('still alive');
    expect(ok.rawText).toBe('still alive');
  });

  it.each([
    {
      label: '带展示文案的 UserError',
      createError: () => new UserError('Source file access denied', '无权访问目标文件'),
      assertRejected: (rejected: unknown) => {
        expect(rejected).toBeInstanceOf(UserError);
        expect(rejected).toMatchObject({
          name: 'UserError',
          message: 'Source file access denied',
          displayMessage: '无权访问目标文件'
        });
      }
    },
    {
      label: '仅靠 code 识别的超时 Error',
      createError: () =>
        Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' }),
      assertRejected: (rejected: unknown) => {
        expect(rejected).toBeInstanceOf(Error);
        expect(rejected).not.toBeInstanceOf(UserError);
        expect(rejected).toMatchObject({
          message: 'timeout of 30000ms exceeded',
          code: 'ECONNABORTED'
        });
      }
    }
  ])(
    '延迟物化拒绝$label时，经真实 worker 往返仍保留实例或错误码并记 warn',
    async ({ createError, assertRejected }) => {
      await parseText('warmup');
      const pool = getReadFilePool();
      const warnSpy = vi.spyOn(pool.logger, 'warn');
      const errorSpy = vi.spyOn(pool.logger, 'error');

      try {
        // 文案故意不含网络错误码或 maximum allowed size：若 loadFileError.errorMeta 或 worker 端还原丢失，
        // 真实 readFile worker 会把压平后的普通 Error 判为显式 expectedTaskError: false，主线程不再兜底。
        const sourceError = createError();
        const rejected = await readRawContentFromSource({
          source: {
            kind: 'externalHttp',
            maxSizeBytes: 1024,
            metadata: {},
            materialize: async () => {
              throw sourceError;
            }
          }
        }).catch((error: unknown) => error);

        assertRejected(rejected);
        expect(warnSpy).toHaveBeenCalledWith(
          'Worker task failed',
          expect.objectContaining({
            eventName: 'worker.task.failed',
            error: rejected
          })
        );
        expect(errorSpy).not.toHaveBeenCalledWith('Worker task failed', expect.anything());
      } finally {
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }

      const ok = await parseText('still alive');
      expect(ok.rawText).toBe('still alive');
    }
  );

  it('worker 复用：顺序多次调用累积在同一 worker 上', async () => {
    await parseText('warmup');

    const pool = getReadFilePool();
    const targetWorker = getIdleWorker();
    const initialTasks = targetWorker.tasksCompleted;
    const initialQueueLen = pool.workerQueue.length;

    for (let i = 0; i < 5; i++) {
      await parseText(`line-${i}`);
    }

    // 池容量没变（顺序调用不需要新建）
    expect(pool.workerQueue.length).toBe(initialQueueLen);
    // 同一 worker 任务计数 +5
    const sameWorker = pool.workerQueue.find((w: any) => w.id === targetWorker.id);
    expect(sameWorker?.tasksCompleted).toBe(initialTasks + 5);
  });

  it('并发场景：readFile 入口直接交给 worker pool，所有任务都成功返回', async () => {
    const concurrency = 4;

    const results = await Promise.all(
      Array.from({ length: concurrency }, (_, i) =>
        readRawContentFromBuffer({
          extension: 'txt',
          encoding: 'utf-8',
          buffer: Buffer.from(`payload-${i}`, 'utf-8')
        })
      )
    );

    expect(results).toHaveLength(concurrency);
    results.forEach((r, i) => expect(r.rawText).toBe(`payload-${i}`));

    const pool = getReadFilePool();
    expect(pool.workerQueue.length).toBeLessThanOrEqual(pool.maxReservedThreads);
    expect(pool.workerQueue.length).toBeGreaterThan(1);
  });

  it('maxTasksPerWorker 触发回收：任务数达到阈值后 worker 被销毁', async () => {
    await parseText('warmup');

    const pool = getReadFilePool();
    const idle = getIdleWorker();
    const originalMax = pool.maxTasksPerWorker;
    const targetId = idle.id;

    try {
      pool.maxTasksPerWorker = idle.tasksCompleted + 1; // 下一次任务即触发回收
      await parseText('recycle me');
    } finally {
      pool.maxTasksPerWorker = originalMax;
    }

    // 那个被回收的 worker 应该已经从队列里摘除
    expect(pool.workerQueue.find((w: any) => w.id === targetId)).toBeUndefined();
  });

  it('二进制保真：含 0x00 / 0xFF 的字节透传 worker 不丢字节', async () => {
    // 用 csv 这条相对纯文本的路径，但塞入控制字符
    const bytes = new Uint8Array([
      'a'.charCodeAt(0),
      0x00,
      'b'.charCodeAt(0),
      0xff,
      'c'.charCodeAt(0)
    ]);
    const result = await readRawContentFromBuffer({
      extension: 'txt',
      encoding: 'utf-8',
      buffer: Buffer.from(bytes)
    });

    // 至少 a/b/c 被保留（中间的非法字节由 utf-8 decoder 处理，不应使整个解析失败）
    expect(result.rawText).toContain('a');
    expect(result.rawText).toContain('b');
    expect(result.rawText).toContain('c');
  });
});
