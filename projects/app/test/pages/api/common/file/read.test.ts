import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { authFileToken } from '@fastgpt/service/support/permission/auth/file';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import handler from '@/pages/api/common/file/read/[filename]';

vi.mock('@fastgpt/service/support/permission/auth/file', () => ({
  authFileToken: vi.fn()
}));

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: vi.fn()
}));

const createReq = ({
  method = 'GET',
  headers = {},
  filename = 'notes.txt'
}: {
  method?: string;
  headers?: Record<string, string>;
  filename?: string;
} = {}) =>
  Object.assign(new EventEmitter(), {
    method,
    headers,
    aborted: false,
    query: { token: 'valid-token', filename }
  }) as any;

const createRes = () => {
  const headers: Record<string, string | number> = {};
  const chunks: Buffer[] = [];
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    }
  }) as Writable & {
    headers: typeof headers;
    chunks: Buffer[];
    statusCode: number;
    setHeader: (key: string, value: string | number) => void;
    status: (code: number) => typeof res;
  };

  Object.assign(res, {
    headers,
    chunks,
    statusCode: 200,
    setHeader(key: string, value: string | number) {
      headers[key] = value;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    }
  });

  return res;
};

describe('GET/HEAD /api/common/file/read/[filename]', () => {
  const originalPublicUrl = getTestInstanceConfig().site.publicUrl;
  const originalFileDomain = getTestInstanceConfig().storage.fileDomain;

  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().site.publicUrl = 'https://app.example.com';
    getTestInstanceConfig().storage.fileDomain = '';
    vi.mocked(authFileToken).mockResolvedValue({
      fileId: 'dataset/team/notes.txt'
    } as any);
  });

  afterEach(() => {
    getTestInstanceConfig().site.publicUrl = originalPublicUrl;
    getTestInstanceConfig().storage.fileDomain = originalFileDomain;
  });

  it('keeps safe text preview inline on same-origin', async () => {
    vi.mocked(getS3DatasetSource).mockReturnValue({
      getFileMetadata: vi.fn().mockResolvedValue({
        extension: 'txt',
        filename: 'notes.txt',
        contentType: 'text/plain',
        contentLength: 5
      }),
      getFileStream: vi.fn().mockResolvedValue(Readable.from([Buffer.from('hello')]))
    } as any);

    const res = createRes();
    await handler(
      createReq({ headers: { host: 'app.example.com' }, filename: 'notes.txt' }),
      res as any
    );

    expect(res.headers['Content-Disposition']).toMatch(/^inline;/);
    expect(res.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(res.headers['Cache-Control']).toBe('public, max-age=31536000');
  });

  it.each(['GET', 'HEAD'])(
    'forces attachment on same-origin when MIME is active HTML despite previewable extension (%s)',
    async (method) => {
      vi.mocked(getS3DatasetSource).mockReturnValue({
        getFileMetadata: vi.fn().mockResolvedValue({
          extension: 'txt',
          filename: 'misleading.txt',
          contentType: 'text/html',
          contentLength: 16
        }),
        getFileStream: vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve(Readable.from([Buffer.from('<script>1</script>')]))
          )
      } as any);

      const sameOriginRes = createRes();
      await handler(
        createReq({ method, headers: { host: 'app.example.com' }, filename: 'misleading.txt' }),
        sameOriginRes as any
      );
      expect(sameOriginRes.headers['Content-Disposition']).toMatch(/^attachment;/);
      expect(sameOriginRes.headers['Content-Security-Policy']).toContain('sandbox allow-scripts');
      expect(sameOriginRes.headers['Cache-Control']).toBe('private, no-store');

      getTestInstanceConfig().storage.fileDomain = 'https://files.example.com';
      const fileDomainRes = createRes();
      await handler(
        createReq({ method, headers: { host: 'files.example.com' }, filename: 'misleading.txt' }),
        fileDomainRes as any
      );
      expect(fileDomainRes.headers['Content-Disposition']).toMatch(/^inline;/);
      expect(fileDomainRes.headers['Content-Security-Policy']).toContain('sandbox allow-scripts');
    }
  );
});
