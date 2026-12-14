import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BucketNameEnum } from '@fastgpt/global/common/file/constants';
import { createStreamingNextHttpContext } from '@test/utils/httpFixture';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { authFileToken } from '@fastgpt/service/support/permission/auth/file';
import * as datasetSourceModule from '@fastgpt/service/common/s3/sources/dataset';
import handler from '@/pages/api/common/file/read/[filename]';

vi.mock('@fastgpt/service/support/permission/auth/file', () => ({
  authFileToken: vi.fn()
}));

vi.unmock('@fastgpt/service/common/s3/buckets/base');
vi.unmock('@fastgpt/service/common/s3/buckets/private');
vi.unmock('@fastgpt/service/common/s3/sources/dataset/index');

const { S3DatasetSource: ActualS3DatasetSource } = await vi.importActual<
  typeof import('@fastgpt/service/common/s3/sources/dataset')
>('@fastgpt/service/common/s3/sources/dataset');

const createMockDatasetSource = ({
  metadata,
  streamContent = '<script>1</script>'
}: {
  metadata: {
    extension: string;
    filename: string;
    contentType: string;
    contentLength: number;
  };
  streamContent?: string;
}): datasetSourceModule.S3DatasetSource => {
  const source: datasetSourceModule.S3DatasetSource = Object.create(
    ActualS3DatasetSource.prototype
  );
  vi.spyOn(source, 'getFileMetadata').mockResolvedValue({
    ...metadata
  });
  vi.spyOn(source, 'getFileStream').mockImplementation(() =>
    Promise.resolve(Readable.from([Buffer.from(streamContent)]))
  );
  return source;
};

describe('GET/HEAD /api/common/file/read/[filename]', () => {
  const originalPublicUrl = getTestInstanceConfig().site.publicUrl;
  const originalFileDomain = getTestInstanceConfig().storage.fileDomain;

  beforeEach(() => {
    vi.clearAllMocks();
    getTestInstanceConfig().site.publicUrl = 'https://app.example.com';
    getTestInstanceConfig().storage.fileDomain = '';
    vi.mocked(authFileToken).mockResolvedValue({
      bucketName: BucketNameEnum.dataset,
      teamId: '65f1a2b3c4d5e6f7a8b9c0d1',
      uid: '65f1a2b3c4d5e6f7a8b9c0d2',
      fileId: 'dataset/team/notes.txt'
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    getTestInstanceConfig().site.publicUrl = originalPublicUrl;
    getTestInstanceConfig().storage.fileDomain = originalFileDomain;
  });

  it('keeps safe text preview inline on same-origin', async () => {
    vi.spyOn(datasetSourceModule, 'getS3DatasetSource').mockReturnValue(
      createMockDatasetSource({
        metadata: {
          extension: 'txt',
          filename: 'notes.txt',
          contentType: 'text/plain',
          contentLength: 5
        },
        streamContent: 'hello'
      })
    );

    const { req, res, getRawResponseText } = createStreamingNextHttpContext({
      method: 'GET',
      url: '/api/common/file/read/notes.txt',
      headers: { host: 'app.example.com' },
      query: { token: 'valid-token', filename: 'notes.txt' }
    });
    await handler(req, res);

    expect(String(res.getHeader('Content-Disposition'))).toMatch(/^inline;/);
    expect(res.getHeader('X-Content-Type-Options')).toBe('nosniff');
    expect(res.getHeader('Cache-Control')).toBe('public, max-age=31536000');
    expect(getRawResponseText()).toContain('hello');
  });

  it('keeps non-previewable non-active files as attachment on both same-origin and fileDomain', async () => {
    vi.spyOn(datasetSourceModule, 'getS3DatasetSource').mockReturnValue(
      createMockDatasetSource({
        metadata: {
          extension: 'zip',
          filename: 'archive.zip',
          contentType: 'application/zip',
          contentLength: 4
        },
        streamContent: 'zip!'
      })
    );

    const sameOriginCtx = createStreamingNextHttpContext({
      method: 'GET',
      url: '/api/common/file/read/archive.zip',
      headers: { host: 'app.example.com' },
      query: { token: 'valid-token', filename: 'archive.zip' }
    });
    await handler(sameOriginCtx.req, sameOriginCtx.res);
    expect(String(sameOriginCtx.res.getHeader('Content-Disposition'))).toMatch(/^attachment;/);
    expect(sameOriginCtx.res.getHeader('Content-Security-Policy')).toBeUndefined();

    getTestInstanceConfig().storage.fileDomain = 'https://files.example.com';
    const fileDomainCtx = createStreamingNextHttpContext({
      method: 'GET',
      url: '/api/common/file/read/archive.zip',
      headers: { host: 'files.example.com' },
      query: { token: 'valid-token', filename: 'archive.zip' }
    });
    await handler(fileDomainCtx.req, fileDomainCtx.res);
    expect(String(fileDomainCtx.res.getHeader('Content-Disposition'))).toMatch(/^attachment;/);
    expect(fileDomainCtx.res.getHeader('Content-Security-Policy')).toBeUndefined();
  });

  it.each(['GET', 'HEAD'])(
    'forces attachment on same-origin when MIME is active HTML despite previewable extension (%s)',
    async (method) => {
      vi.spyOn(datasetSourceModule, 'getS3DatasetSource').mockReturnValue(
        createMockDatasetSource({
          metadata: {
            extension: 'txt',
            filename: 'misleading.txt',
            contentType: 'text/html',
            contentLength: 18
          }
        })
      );

      const sameOriginCtx = createStreamingNextHttpContext({
        method,
        url: '/api/common/file/read/misleading.txt',
        headers: { host: 'app.example.com' },
        query: { token: 'valid-token', filename: 'misleading.txt' }
      });
      await handler(sameOriginCtx.req, sameOriginCtx.res);
      expect(String(sameOriginCtx.res.getHeader('Content-Disposition'))).toMatch(/^attachment;/);
      expect(String(sameOriginCtx.res.getHeader('Content-Security-Policy'))).toContain(
        'sandbox allow-scripts'
      );
      expect(sameOriginCtx.res.getHeader('Cache-Control')).toBe('private, no-store');

      getTestInstanceConfig().storage.fileDomain = 'https://files.example.com';
      const fileDomainCtx = createStreamingNextHttpContext({
        method,
        url: '/api/common/file/read/misleading.txt',
        headers: { host: 'files.example.com' },
        query: { token: 'valid-token', filename: 'misleading.txt' }
      });
      await handler(fileDomainCtx.req, fileDomainCtx.res);
      expect(String(fileDomainCtx.res.getHeader('Content-Disposition'))).toMatch(/^inline;/);
      expect(String(fileDomainCtx.res.getHeader('Content-Security-Policy'))).toContain(
        'sandbox allow-scripts'
      );
      expect(fileDomainCtx.res.getHeader('Cache-Control')).toBe('private, no-store');
      if (method === 'GET') {
        expect(sameOriginCtx.getRawResponseText()).toContain('<script>1</script>');
        expect(fileDomainCtx.getRawResponseText()).toContain('<script>1</script>');
      }
    }
  );

  it.each(['GET', 'HEAD'])(
    'forces attachment on same-origin and enables sandbox inline preview on independent fileDomain for .html (%s)',
    async (method) => {
      vi.mocked(authFileToken).mockResolvedValue({
        bucketName: BucketNameEnum.dataset,
        teamId: '65f1a2b3c4d5e6f7a8b9c0d1',
        uid: '65f1a2b3c4d5e6f7a8b9c0d2',
        fileId: 'dataset/team/report.html'
      });
      vi.spyOn(datasetSourceModule, 'getS3DatasetSource').mockReturnValue(
        createMockDatasetSource({
          metadata: {
            extension: 'html',
            filename: 'report.html',
            contentType: 'text/html',
            contentLength: 18
          }
        })
      );

      const sameOriginCtx = createStreamingNextHttpContext({
        method,
        url: '/api/common/file/read/report.html',
        headers: { host: 'app.example.com' },
        query: { token: 'valid-token', filename: 'report.html' }
      });
      await handler(sameOriginCtx.req, sameOriginCtx.res);
      expect(String(sameOriginCtx.res.getHeader('Content-Disposition'))).toMatch(/^attachment;/);
      expect(String(sameOriginCtx.res.getHeader('Content-Security-Policy'))).toContain(
        'sandbox allow-scripts'
      );
      expect(sameOriginCtx.res.getHeader('Cache-Control')).toBe('private, no-store');

      getTestInstanceConfig().storage.fileDomain = 'https://files.example.com';
      const fileDomainCtx = createStreamingNextHttpContext({
        method,
        url: '/api/common/file/read/report.html',
        headers: { host: 'files.example.com' },
        query: { token: 'valid-token', filename: 'report.html' }
      });
      await handler(fileDomainCtx.req, fileDomainCtx.res);
      expect(String(fileDomainCtx.res.getHeader('Content-Disposition'))).toMatch(/^inline;/);
      expect(String(fileDomainCtx.res.getHeader('Content-Security-Policy'))).toContain(
        'sandbox allow-scripts'
      );
      expect(fileDomainCtx.res.getHeader('Cache-Control')).toBe('private, no-store');
      if (method === 'GET') {
        expect(sameOriginCtx.getRawResponseText()).toContain('<script>1</script>');
        expect(fileDomainCtx.getRawResponseText()).toContain('<script>1</script>');
      }
    }
  );

  it.each(['GET', 'HEAD'])(
    'detects active objectKey suffix even when originFilename and query filename are txt (%s)',
    async (method) => {
      vi.mocked(authFileToken).mockResolvedValue({
        bucketName: BucketNameEnum.dataset,
        teamId: '65f1a2b3c4d5e6f7a8b9c0d1',
        uid: '65f1a2b3c4d5e6f7a8b9c0d2',
        fileId: 'dataset/team/report.html'
      });
      vi.spyOn(datasetSourceModule, 'getS3DatasetSource').mockReturnValue(
        createMockDatasetSource({
          metadata: {
            extension: 'txt',
            filename: 'notes.txt',
            contentType: 'text/plain',
            contentLength: 18
          }
        })
      );

      const sameOriginCtx = createStreamingNextHttpContext({
        method,
        url: '/api/common/file/read/notes.txt',
        headers: { host: 'app.example.com' },
        query: { token: 'valid-token', filename: 'notes.txt' }
      });
      await handler(sameOriginCtx.req, sameOriginCtx.res);
      expect(String(sameOriginCtx.res.getHeader('Content-Disposition'))).toMatch(
        /^attachment; filename="notes\.txt"/
      );
      expect(String(sameOriginCtx.res.getHeader('Content-Security-Policy'))).toContain(
        'sandbox allow-scripts'
      );
      expect(sameOriginCtx.res.getHeader('Cache-Control')).toBe('private, no-store');

      getTestInstanceConfig().storage.fileDomain = 'https://files.example.com';
      const fileDomainCtx = createStreamingNextHttpContext({
        method,
        url: '/api/common/file/read/notes.txt',
        headers: { host: 'files.example.com' },
        query: { token: 'valid-token', filename: 'notes.txt' }
      });
      await handler(fileDomainCtx.req, fileDomainCtx.res);
      expect(String(fileDomainCtx.res.getHeader('Content-Disposition'))).toMatch(
        /^inline; filename="notes\.txt"/
      );
      expect(String(fileDomainCtx.res.getHeader('Content-Security-Policy'))).toContain(
        'sandbox allow-scripts'
      );
      expect(fileDomainCtx.res.getHeader('Cache-Control')).toBe('private, no-store');
    }
  );
});
