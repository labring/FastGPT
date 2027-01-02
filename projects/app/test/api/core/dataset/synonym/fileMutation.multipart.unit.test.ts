import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from '@fastgpt/next/type';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { DatasetSynonymLimits } from '@fastgpt/global/core/dataset/synonym';
import { multer } from '@fastgpt/service/common/file/multer';
import { serviceEnv } from '@fastgpt/service/env';

const mocks = vi.hoisted(() => ({
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
  loggerInfo: vi.fn(),
  authCert: vi.fn(),
  createDatasetSynonymMutation: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', () => ({
  getLogger: () => ({
    log: vi.fn(),
    debug: vi.fn(),
    info: mocks.loggerInfo,
    warn: mocks.loggerWarn,
    error: mocks.loggerError
  }),
  withContext: <T>(_ctx: unknown, fn: () => T) => fn(),
  LogCategories: new Proxy(
    {},
    {
      get: (_target, prop) =>
        new Proxy(
          {},
          {
            get: (_t, p) =>
              new Proxy({}, { get: (_t2, p2) => `${String(prop)}.${String(p)}.${String(p2)}` })
          }
        )
    }
  )
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mocks.authCert
}));
vi.mock('@/service/core/dataset/synonym/mutation', () => ({
  createDatasetSynonymMutation: mocks.createDatasetSynonymMutation
}));

import updateFileHandler from '@/pages/api/core/dataset/synonym/updateFile';
import uploadFileHandler from '@/pages/api/core/dataset/synonym/uploadFile';

const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
const teamId = '68ee0bd23d17260b7829b132';
const datasetId = '68ee0bd23d17260b7829b134';
const synonymId = '68ee0bd23d17260b7829b136';

const mutationResponse = {
  synonymId,
  fileName: 'synonyms.csv',
  size: 48,
  uploadTime: new Date('2026-08-18T00:00:00.000Z'),
  fileVersion: 2,
  affectedDataCount: 0
};

type DiskDestinationFn = (
  req: unknown,
  file: unknown,
  cb: (error: Error | null, destination?: string) => void
) => void;

const hasDiskDestination = (
  storage: unknown
): storage is {
  getDestination: DiskDestinationFn;
} =>
  typeof storage === 'object' &&
  storage !== null &&
  'getDestination' in storage &&
  typeof storage.getDestination === 'function';

const buildOversizedCsvBuffer = (targetBytes: number) => {
  const header = Buffer.from('standard,synonym\n');
  const row = Buffer.from('Refund,refund request\n');
  const remaining = targetBytes - header.byteLength;
  const fullRowCount = Math.floor(remaining / row.byteLength);
  const chunks: Buffer[] = [header];
  for (let i = 0; i < fullRowCount; i++) {
    chunks.push(row);
  }
  const leftover = remaining - fullRowCount * row.byteLength;
  if (leftover > 0) {
    chunks.push(Buffer.from('a'.repeat(leftover)));
  }
  return Buffer.concat(chunks);
};

const sendMultipartToHandler = async ({
  handler,
  form
}: {
  handler: typeof uploadFileHandler;
  form: FormData;
}) => {
  const server = http.createServer(async (rawReq, rawRes) => {
    const req: NextApiRequest = Object.assign(rawReq, {
      cookies: {},
      env: {},
      body: undefined,
      query: {}
    });

    function redirect(targetUrl: string): NextApiResponse;
    function redirect(status: number, targetUrl: string): NextApiResponse;
    function redirect(): NextApiResponse {
      return res;
    }

    const res: NextApiResponse = Object.assign(rawRes, {
      status(statusCode: number) {
        rawRes.statusCode = statusCode;
        return res;
      },
      json(body: unknown) {
        if (!rawRes.headersSent) {
          rawRes.setHeader('Content-Type', 'application/json; charset=utf-8');
        }
        rawRes.end(JSON.stringify(body));
        return res;
      },
      send(body: unknown) {
        rawRes.end(typeof body === 'string' ? body : JSON.stringify(body));
        return res;
      },
      redirect,
      setDraftMode: () => res,
      setPreviewData: () => res,
      clearPreviewData: () => res,
      revalidate: async () => undefined
    });

    await handler(req, res);
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const response = await fetch(url, {
      method: 'POST',
      body: form
    });
    const payload = (await response.json()) as {
      code?: number;
      message?: string;
      statusText?: string;
      data?: unknown;
    };
    return { status: response.status, payload };
  } finally {
    server.closeAllConnections();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
};

describe('dataset synonym multipart routes through real NextAPI, Multer and CSV parser', () => {
  let tmpDir: string;
  let originalGetDestination: DiskDestinationFn | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
    const config = createDefaultInstanceConfig();
    config.security.csrfEnabled = false;
    (global as { systemInstanceConfig?: unknown }).systemInstanceConfig = config;
    mocks.authCert.mockResolvedValue({ teamId, tmbId: teamId });
    mocks.createDatasetSynonymMutation.mockResolvedValue(mutationResponse);

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-synonym-multipart-'));
    if (!hasDiskDestination(multer._storage)) {
      throw new Error('Expected multer._storage to expose DiskStorage getDestination');
    }
    originalGetDestination = multer._storage.getDestination;
    multer._storage.getDestination = (_req, _file, cb) => cb(null, tmpDir);
  });

  afterEach(() => {
    if (originalGetDestination && hasDiskDestination(multer._storage)) {
      multer._storage.getDestination = originalGetDestination;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  afterAll(() => {
    Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: originalDatasetSynonymEnabled });
  });

  const routes = [
    {
      name: 'uploadFile',
      handler: uploadFileHandler,
      data: { datasetId }
    },
    {
      name: 'updateFile',
      handler: updateFileHandler,
      data: { datasetId, oldSynonymId: synonymId, oldFileVersion: 1 }
    }
  ] as const;

  it.each(routes)(
    'accepts valid CSV, commits once, logs no errors and cleans temp files on $name',
    async ({ handler, data }) => {
      const form = new FormData();
      form.append('data', JSON.stringify(data));
      form.append('file', new Blob(['standard,synonym\nRefund,refund request\n']), 'synonyms.csv');

      const { status, payload } = await sendMultipartToHandler({ handler, form });

      expect(status).toBe(200);
      expect(payload).toMatchObject({ code: 200, data: { synonymId } });
      expect(mocks.createDatasetSynonymMutation).toHaveBeenCalledTimes(1);
      expect(mocks.loggerError).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(fs.readdirSync(tmpDir)).toEqual([]);
      });
    }
  );

  it.each(routes)(
    'rejects header-only CSV with HTTP 400 without writes, error logs or leftover temp files on $name',
    async ({ handler, data }) => {
      const form = new FormData();
      form.append('data', JSON.stringify(data));
      form.append('file', new Blob(['standard,synonym\n']), 'synonyms.csv');

      const { status, payload } = await sendMultipartToHandler({ handler, form });

      expect(status).toBe(400);
      expect(payload).toMatchObject({ code: 400 });
      expect(mocks.createDatasetSynonymMutation).not.toHaveBeenCalled();
      expect(mocks.loggerError).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(fs.readdirSync(tmpDir)).toEqual([]);
      });
    }
  );

  it.each(routes)(
    'maps 10 MiB + 1 byte CSV (Multer LIMIT_FILE_SIZE) to HTTP 413 without error logs, writes or leftover temp files on $name',
    async ({ handler, data }) => {
      const oversizedBytes = DatasetSynonymLimits.maxFileSize + 1;
      const form = new FormData();
      form.append('data', JSON.stringify(data));
      form.append(
        'file',
        new Blob([buildOversizedCsvBuffer(oversizedBytes)], { type: 'text/csv' }),
        'oversized.csv'
      );

      const { status, payload } = await sendMultipartToHandler({ handler, form });

      expect(status).toBe(413);
      expect(payload).toMatchObject({
        code: 413,
        message: `同义词文件不能超过 ${DatasetSynonymLimits.maxFileSize} bytes`
      });
      expect(mocks.createDatasetSynonymMutation).not.toHaveBeenCalled();
      expect(mocks.loggerError).not.toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(fs.readdirSync(tmpDir)).toEqual([]);
      });
    }
  );

  it.each(routes)(
    'preserves disk system errors as HTTP 500 with System unexpected error log on $name',
    async ({ handler, data }) => {
      if (!hasDiskDestination(multer._storage)) {
        throw new Error('Expected multer._storage to expose DiskStorage getDestination');
      }
      multer._storage.getDestination = (_req, _file, cb) =>
        cb(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));

      const form = new FormData();
      form.append('data', JSON.stringify(data));
      form.append('file', new Blob(['standard,synonym\nRefund,refund request\n']), 'synonyms.csv');

      const { status, payload } = await sendMultipartToHandler({ handler, form });

      expect(status).toBe(500);
      expect(payload).toMatchObject({ code: 500 });
      expect(mocks.createDatasetSynonymMutation).not.toHaveBeenCalled();
      expect(mocks.loggerError).toHaveBeenCalledWith(
        'System unexpected error',
        expect.objectContaining({ message: expect.stringContaining('ENOSPC') })
      );
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    }
  );
});
