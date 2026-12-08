import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PassThrough, Readable } from 'node:stream';
import {
  isValidImageContentType,
  detectImageTypeFromBuffer,
  guessBase64ImageType,
  getImageBuffer,
  getImageBase64,
  ImageDownloadTooLargeError
} from '@fastgpt/service/common/file/image/utils';

const mockAxiosGet = vi.fn();
const mockAxiosGetWithoutSSRF = vi.fn();
vi.mock('@fastgpt/service/common/api/axios', () => ({
  axios: {
    get: (...args: any[]) => mockAxiosGet(...args)
  },
  axiosWithoutSSRF: {
    get: (...args: any[]) => mockAxiosGetWithoutSSRF(...args)
  },
  createProxyAxios: vi.fn()
}));

vi.mock('@fastgpt/service/common/api/serverRequest', () => ({
  serverRequestBaseUrl: 'http://localhost:3000'
}));

const loadUtilsModule = async () => {
  vi.resetModules();
  return import('@fastgpt/service/common/file/image/utils');
};

const mockImageResponse = (buffer: Buffer, headers: Record<string, string> = {}) => ({
  data: Readable.from([buffer]),
  headers
});

describe('isValidImageContentType', () => {
  it('should return true for valid image MIME types', () => {
    expect(isValidImageContentType('image/jpeg')).toBe(true);
    expect(isValidImageContentType('image/jpg')).toBe(true);
    expect(isValidImageContentType('image/png')).toBe(true);
    expect(isValidImageContentType('image/gif')).toBe(true);
    expect(isValidImageContentType('image/webp')).toBe(true);
    expect(isValidImageContentType('image/bmp')).toBe(true);
    expect(isValidImageContentType('image/svg+xml')).toBe(true);
    expect(isValidImageContentType('image/tiff')).toBe(true);
    expect(isValidImageContentType('image/x-icon')).toBe(true);
    expect(isValidImageContentType('image/vnd.microsoft.icon')).toBe(true);
    expect(isValidImageContentType('image/ico')).toBe(true);
    expect(isValidImageContentType('image/heic')).toBe(true);
    expect(isValidImageContentType('image/heif')).toBe(true);
    expect(isValidImageContentType('image/avif')).toBe(true);
  });

  it('should return false for invalid image MIME types', () => {
    expect(isValidImageContentType('text/plain')).toBe(false);
    expect(isValidImageContentType('application/json')).toBe(false);
    expect(isValidImageContentType('video/mp4')).toBe(false);
    expect(isValidImageContentType('audio/mpeg')).toBe(false);
    expect(isValidImageContentType('application/pdf')).toBe(false);
  });

  it('should return false for empty or undefined input', () => {
    expect(isValidImageContentType('')).toBe(false);
    expect(isValidImageContentType(undefined as any)).toBe(false);
    expect(isValidImageContentType(null as any)).toBe(false);
  });

  it('should be case-sensitive (requires lowercase input)', () => {
    // Note: This function expects lowercase input.
    // Header normalization is handled by getAxiosContentType before validation.
    expect(isValidImageContentType('IMAGE/JPEG')).toBe(false);
    expect(isValidImageContentType('Image/Png')).toBe(false);
  });
});

describe('detectImageTypeFromBuffer', () => {
  it('should detect JPEG images', () => {
    const jpegBuffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    expect(detectImageTypeFromBuffer(jpegBuffer)).toBe('image/jpeg');
  });

  it('should detect PNG images', () => {
    const pngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    expect(detectImageTypeFromBuffer(pngBuffer)).toBe('image/png');
  });

  it('should detect GIF images', () => {
    const gifBuffer = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00]);
    expect(detectImageTypeFromBuffer(gifBuffer)).toBe('image/gif');
  });

  it('should detect WebP images', () => {
    // RIFF....WEBP
    const webpBuffer = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50
    ]);
    expect(detectImageTypeFromBuffer(webpBuffer)).toBe('image/webp');
  });

  it('should detect BMP images', () => {
    const bmpBuffer = Buffer.from([0x42, 0x4d, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    expect(detectImageTypeFromBuffer(bmpBuffer)).toBe('image/bmp');
  });

  it('should detect TIFF images (little-endian)', () => {
    const tiffBuffer = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x00, 0x00, 0x00, 0x00]);
    expect(detectImageTypeFromBuffer(tiffBuffer)).toBe('image/tiff');
  });

  it('should detect TIFF images (big-endian)', () => {
    const tiffBuffer = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x00]);
    expect(detectImageTypeFromBuffer(tiffBuffer)).toBe('image/tiff');
  });

  it('should detect SVG images', () => {
    const svgBuffer = Buffer.from([0x3c, 0x73, 0x76, 0x67, 0x20, 0x78, 0x6d, 0x6c]);
    expect(detectImageTypeFromBuffer(svgBuffer)).toBe('image/svg+xml');
  });

  it('should detect ICO images', () => {
    const icoBuffer = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00]);
    expect(detectImageTypeFromBuffer(icoBuffer)).toBe('image/x-icon');
  });

  it('should return undefined for invalid or too short buffers', () => {
    expect(detectImageTypeFromBuffer(Buffer.from([]))).toBe(undefined);
    expect(detectImageTypeFromBuffer(Buffer.from([0x00]))).toBe(undefined);
    expect(detectImageTypeFromBuffer(Buffer.from([0x00, 0x00]))).toBe(undefined);
    expect(detectImageTypeFromBuffer(null as any)).toBe(undefined);
    expect(detectImageTypeFromBuffer(undefined as any)).toBe(undefined);
  });

  it('should return undefined for unknown image formats', () => {
    const unknownBuffer = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x00, 0x11]);
    expect(detectImageTypeFromBuffer(unknownBuffer)).toBe(undefined);
  });

  it('should not detect WebP without proper WEBP marker', () => {
    // RIFF but no WEBP marker
    const fakeWebpBuffer = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x41, 0x42, 0x43, 0x44
    ]);
    expect(detectImageTypeFromBuffer(fakeWebpBuffer)).toBe(undefined);
  });
});

describe('guessBase64ImageType', () => {
  it('should detect JPEG from base64 string', () => {
    // /9j/ is the base64 encoded start of a JPEG file (0xFF 0xD8 0xFF)
    const jpegBase64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/';
    expect(guessBase64ImageType(jpegBase64)).toBe('image/jpeg');
  });

  it('should detect PNG from base64 string', () => {
    // iVBORw== is the base64 encoded start of a PNG file
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    expect(guessBase64ImageType(pngBase64)).toBe('image/png');
  });

  it('should detect GIF from base64 string', () => {
    // R0lGOD is the base64 encoded start of a GIF file
    const gifBase64 = 'R0lGODlhAQABAAAAACw=';
    expect(guessBase64ImageType(gifBase64)).toBe('image/gif');
  });

  it('should detect WebP from base64 string', () => {
    // UklGR is RIFF in base64
    const webpBase64 = 'UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=';
    expect(guessBase64ImageType(webpBase64)).toBe('image/webp');
  });

  it('should detect BMP from base64 string', () => {
    // Qk0= is the base64 encoded start of a BMP file (0x42 0x4D)
    const bmpBase64 = 'Qk02AgAAAAAAADYAAAAoAAAA';
    expect(guessBase64ImageType(bmpBase64)).toBe('image/bmp');
  });

  it('should fallback to first character mapping for unknown formats', () => {
    // Test various first characters from BASE64_PREFIX_MAP
    expect(guessBase64ImageType('/')).toBe('image/jpeg');
    expect(guessBase64ImageType('i')).toBe('image/png');
    expect(guessBase64ImageType('R')).toBe('image/gif');
    expect(guessBase64ImageType('U')).toBe('image/webp');
    expect(guessBase64ImageType('Q')).toBe('image/bmp');
    expect(guessBase64ImageType('P')).toBe('image/svg+xml');
    expect(guessBase64ImageType('T')).toBe('image/tiff');
    expect(guessBase64ImageType('V')).toBe('image/vnd.microsoft.icon');
  });

  it('should return default type for unknown first characters', () => {
    expect(guessBase64ImageType('xyz')).toBe('image/jpeg');
    expect(guessBase64ImageType('123')).toBe('image/jpeg');
    expect(guessBase64ImageType('ABC')).toBe('image/jpeg');
  });

  it('should handle empty or invalid input', () => {
    expect(guessBase64ImageType('')).toBe('image/jpeg');
    expect(guessBase64ImageType(null as any)).toBe('image/jpeg');
    expect(guessBase64ImageType(undefined as any)).toBe('image/jpeg');
    expect(guessBase64ImageType(123 as any)).toBe('image/jpeg');
  });

  it('should handle invalid base64 strings', () => {
    // Should fallback to first character mapping
    expect(guessBase64ImageType('!!!invalid!!!')).toBe('image/jpeg');
    expect(guessBase64ImageType('not-base64')).toBe('image/jpeg');
  });

  it('should prefer buffer detection over first character mapping', () => {
    // Create a valid JPEG base64 that starts with 'i' (which would map to PNG)
    // But the actual content is JPEG
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const base64 = jpegBytes.toString('base64'); // This is "/9j/4A=="
    expect(guessBase64ImageType(base64)).toBe('image/jpeg');
  });
});

describe('getImageBase64', () => {
  beforeEach(() => {
    mockAxiosGet.mockReset();
    mockAxiosGetWithoutSSRF.mockReset();
  });

  it('should return image buffer without base64 encoding', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    mockAxiosGet.mockResolvedValue(mockImageResponse(pngBytes, { 'content-type': 'image/png' }));

    const result = await getImageBuffer('/api/system/img/test.png');

    expect(result).toEqual({
      buffer: pngBytes,
      mime: 'image/png'
    });
  });

  it('routes self-issued relative aliases through the pinned local loopback with internal header', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    mockAxiosGetWithoutSSRF.mockResolvedValue(
      mockImageResponse(pngBytes, { 'content-type': 'image/png' })
    );
    const alias = 'q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';

    const result = await getImageBase64(`/api/system/file/d/${alias}`, { selfAliasLoopback: true });

    expect(result.completeBase64).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`);
    expect(mockAxiosGet).not.toHaveBeenCalled();
    const [loopbackTarget, loopbackOptions] = mockAxiosGetWithoutSSRF.mock.calls[0];
    expect(loopbackTarget).toBe(`http://localhost:3000/api/system/file/d/${alias}`);
    expect(loopbackOptions).toEqual(
      expect.objectContaining({
        responseType: 'stream',
        maxRedirects: 0,
        proxy: false,
        httpAgent: expect.anything(),
        headers: expect.objectContaining({
          'x-fastgpt-internal-loopback': expect.any(String)
        })
      })
    );
    // 回环读取的大小上限由本地累计字节裁决，避免 Axios 读解压体时抛出携带请求配置的异常。
    expect(loopbackOptions.maxContentLength).toBeUndefined();
  });

  it('keeps the original safe URL fetch for self aliases without the loopback opt-in (Pro parity)', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    mockAxiosGet.mockResolvedValue(mockImageResponse(pngBytes, { 'content-type': 'image/png' }));
    const alias = 'q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
    const aliasUrl = `https://testdev.fastgpt.cn/api/system/file/d/${alias}`;

    // 未开启 selfAliasLoopback 的调用方（如独立 Pro 的图片索引）保持原有安全 URL 读取
    const result = await getImageBase64(aliasUrl);

    expect(result.completeBase64).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`);
    expect(mockAxiosGet).toHaveBeenCalledWith(
      aliasUrl,
      expect.objectContaining({
        baseURL: 'http://localhost:3000'
      })
    );
    expect(mockAxiosGetWithoutSSRF).not.toHaveBeenCalled();
  });

  it('sanitizes loopback failures so the internal token never leaks into logs or errors', async () => {
    const alias = 'q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
    const internalToken = 'placeholder-internal-token';
    mockAxiosGetWithoutSSRF.mockRejectedValue({
      message: 'Request failed with status code 403',
      code: 'ERR_BAD_RESPONSE',
      response: { status: 403 },
      config: {
        headers: { 'x-fastgpt-internal-loopback': internalToken },
        url: `http://localhost:3000/api/system/file/d/${alias}`
      }
    });

    const error = await getImageBase64(`/api/system/file/d/${alias}`, {
      selfAliasLoopback: true
    }).catch((value) => value);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('status');
    expect(JSON.stringify(error.message)).not.toContain(internalToken);
  });

  it('sanitizes loopback stream errors raised after the response body started', async () => {
    const alias = 'q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
    const internalToken = 'placeholder-internal-token';
    let pulled = false;
    // 模拟压缩响应：响应已返回，读取解压体时 Axios 才抛出携带请求配置的异常。
    const stream = new Readable({
      read() {
        if (pulled) return;
        pulled = true;
        this.push(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        this.destroy(
          Object.assign(new Error('maxContentLength size of 10485760 exceeded'), {
            isAxiosError: true,
            code: 'ERR_BAD_RESPONSE',
            config: { headers: { 'x-fastgpt-internal-loopback': internalToken } }
          })
        );
      }
    });
    mockAxiosGetWithoutSSRF.mockResolvedValue({
      status: 200,
      headers: { 'content-type': 'image/png' },
      data: stream
    });
    const logger = getLogger(LogCategories.MODULE.DATASET.FILE);
    const originalWarn = logger.warn;
    const warnSpy = vi.fn();
    logger.warn = warnSpy;

    try {
      const error = await getImageBase64(`/api/system/file/d/${alias}`, {
        selfAliasLoopback: true
      }).catch((value) => value);

      expect(error).toBeInstanceOf(Error);
      expect(JSON.stringify(error.message)).not.toContain(internalToken);

      // 记录到日志的错误对象同样不能携带请求配置里的内部凭据头。
      const loggedCall = warnSpy.mock.calls.find(
        ([message]) => message === 'Load image to buffer failed'
      );
      const loggedError = loggedCall?.[1]?.error;
      expect(loggedError).toBeInstanceOf(Error);
      expect(JSON.stringify(Object.assign({}, loggedError))).not.toContain(internalToken);
      expect(JSON.stringify(loggedError?.message)).not.toContain(internalToken);
    } finally {
      logger.warn = originalWarn;
    }
  });

  it('still enforces the local size limit on the loopback channel', async () => {
    const alias = 'q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    mockAxiosGetWithoutSSRF.mockResolvedValue(
      mockImageResponse(pngBytes, { 'content-type': 'image/png' })
    );

    const error = await getImageBase64(`/api/system/file/d/${alias}`, {
      selfAliasLoopback: true,
      maxSize: pngBytes.length - 1
    }).catch((value) => value);

    expect(error).toBeInstanceOf(ImageDownloadTooLargeError);
    expect(error.message).toContain('too large');
  });

  it('keeps the local timeout semantics for loopback reads', async () => {
    const alias = 'q7aJkh7F0FB2FI3C.hskff.6JjpblHZ0hOyMbEq4frV0A';
    // 响应头已返回但响应体始终不结束，由本机截止定时器兜底。
    const stream = new PassThrough();
    mockAxiosGetWithoutSSRF.mockResolvedValue({ status: 200, headers: {}, data: stream });
    vi.useFakeTimers();
    try {
      const pending = getImageBase64(`/api/system/file/d/${alias}`, {
        selfAliasLoopback: true,
        timeoutMs: 20
      }).catch((value) => value);
      await vi.advanceTimersByTimeAsync(20);
      const error = await pending;

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('timed out');
    } finally {
      vi.useRealTimers();
    }
  });

  it('should return base64 with correct mime when header has valid image content-type', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    mockAxiosGet.mockResolvedValue(mockImageResponse(pngBytes, { 'content-type': 'image/png' }));

    const result = await getImageBase64('/api/system/img/test.png');

    expect(mockAxiosGet).toHaveBeenCalledWith('/api/system/img/test.png', {
      baseURL: 'http://localhost:3000',
      responseType: 'stream',
      timeout: 180000,
      signal: expect.any(AbortSignal),
      maxContentLength: 10 * 1024 * 1024
    });
    expect(result.mime).toBe('image/png');
    expect(result.base64).toBe(pngBytes.toString('base64'));
    expect(result.completeBase64).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`);
  });

  it('should detect type from buffer when header content-type is not a valid image type', async () => {
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    mockAxiosGet.mockResolvedValue(
      mockImageResponse(jpegBytes, { 'content-type': 'application/octet-stream' })
    );

    const result = await getImageBase64('/img/photo.jpg');

    expect(result.mime).toBe('image/jpeg');
    expect(result.base64).toBe(jpegBytes.toString('base64'));
  });

  it('should detect type from buffer when header content-type is missing', async () => {
    const gifBytes = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    mockAxiosGet.mockResolvedValue(mockImageResponse(gifBytes));

    const result = await getImageBase64('/img/anim.gif');

    expect(result.mime).toBe('image/gif');
  });

  it('should fallback to guessBase64ImageType when buffer detection fails', async () => {
    // Unknown magic bytes that do not match any signature
    const unknownBytes = Buffer.from([0xaa, 0xbb, 0xcc, 0xdd]);
    mockAxiosGet.mockResolvedValue(
      mockImageResponse(unknownBytes, { 'content-type': 'text/html' })
    );

    const result = await getImageBase64('/img/unknown.dat');

    // guessBase64ImageType will try to decode the base64 of these bytes,
    // and since the buffer does not match any known signature, it falls back
    // to the first-character mapping of the base64 string
    expect(result.mime).toBeDefined();
    expect(result.base64).toBe(unknownBytes.toString('base64'));
  });

  it('should accept real PNG bytes and reject 200 HTML/SVG when allowedMimeTypes is set', async () => {
    const allowedMimeTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    mockAxiosGet.mockResolvedValueOnce(
      mockImageResponse(pngBytes, { 'content-type': 'application/octet-stream' })
    );

    const valid = await getImageBase64('https://example.com/chart.png', { allowedMimeTypes });
    expect(valid.mime).toBe('image/png');
    expect(valid.completeBase64).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`);

    // HTTP 200 text/html 登录页不能兜底包装成 data:image/...。
    const htmlBytes = Buffer.from('<!doctype html><html><body>Login</body></html>', 'utf8');
    mockAxiosGet.mockResolvedValueOnce(
      mockImageResponse(htmlBytes, { 'content-type': 'text/html; charset=utf-8' })
    );
    await expect(
      getImageBase64('https://example.com/login.png', { allowedMimeTypes })
    ).rejects.toThrow('Invalid or unsupported image content');

    // 即使响应头声称 image/png，非图片魔数字节也必须拒绝。
    mockAxiosGet.mockResolvedValueOnce(
      mockImageResponse(htmlBytes, { 'content-type': 'image/png' })
    );
    await expect(
      getImageBase64('https://example.com/fake.png', { allowedMimeTypes })
    ).rejects.toThrow('Invalid or unsupported image content');

    // 不在白名单内的图片格式（如 SVG）必须拒绝。
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
    mockAxiosGet.mockResolvedValueOnce(
      mockImageResponse(svgBytes, { 'content-type': 'image/svg+xml' })
    );
    await expect(
      getImageBase64('https://example.com/icon.svg', { allowedMimeTypes })
    ).rejects.toThrow('Invalid or unsupported image content');
  });

  it('should abort slow streaming response bodies after timeoutMs and destroy the stream', async () => {
    const stream = new PassThrough();
    const destroySpy = vi.spyOn(stream, 'destroy');
    mockAxiosGet.mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'image/png' },
      data: stream
    });

    // 响应头立即返回，响应体首块及时到达，但迟迟不结束。
    stream.write(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const start = Date.now();
    await expect(
      getImageBase64('https://example.com/slow.png', {
        timeoutMs: 60,
        allowedMimeTypes: ['image/png']
      })
    ).rejects.toThrow('Image download timed out after 60ms');

    expect(Date.now() - start).toBeLessThan(300);
    expect(destroySpy).toHaveBeenCalled();
  });

  it('should handle content-type header with charset parameter', async () => {
    const svgBytes = Buffer.from([0x3c, 0x73, 0x76, 0x67, 0x20, 0x78, 0x6d, 0x6c]);
    mockAxiosGet.mockResolvedValue(
      mockImageResponse(svgBytes, { 'content-type': 'image/svg+xml; charset=utf-8' })
    );

    const result = await getImageBase64('/img/icon.svg');

    expect(result.mime).toBe('image/svg+xml');
  });

  it('should reject with error when axios request fails', async () => {
    const networkError = new Error('Network Error');
    mockAxiosGet.mockRejectedValue(networkError);

    await expect(getImageBase64('/img/broken.png')).rejects.toThrow('Network Error');
  });

  it('should reject when server returns non-image error response', async () => {
    mockAxiosGet.mockRejectedValue(new Error('Request failed with status code 404'));

    await expect(getImageBase64('/img/missing.png')).rejects.toThrow(
      'Request failed with status code 404'
    );
  });

  it('should handle empty arraybuffer response', async () => {
    const emptyBuffer = Buffer.from([]);
    mockAxiosGet.mockResolvedValue(mockImageResponse(emptyBuffer, { 'content-type': 'image/png' }));

    const result = await getImageBase64('/img/empty.png');

    // Header says image/png and it is valid, so it should use that
    expect(result.mime).toBe('image/png');
    expect(result.base64).toBe('');
  });

  it('should prefer header content-type over buffer detection when header is valid', async () => {
    // JPEG magic bytes but header says image/webp
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    mockAxiosGet.mockResolvedValue(mockImageResponse(jpegBytes, { 'content-type': 'image/webp' }));

    const result = await getImageBase64('/img/test.webp');

    // Header takes priority when it is a valid image type
    expect(result.mime).toBe('image/webp');
  });

  it('should construct completeBase64 in correct data URI format', async () => {
    const bmpBytes = Buffer.from([0x42, 0x4d, 0x00, 0x00, 0x00, 0x00]);
    mockAxiosGet.mockResolvedValue(mockImageResponse(bmpBytes, { 'content-type': 'image/bmp' }));

    const result = await getImageBase64('/img/test.bmp');

    expect(result.completeBase64).toMatch(/^data:image\/bmp;base64,[A-Za-z0-9+/=]+$/);
  });

  it('should reject before reading when content-length exceeds maxSize', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    mockAxiosGet.mockResolvedValue(
      mockImageResponse(pngBytes, {
        'content-type': 'image/png',
        'content-length': '11'
      })
    );

    await expect(getImageBuffer('/img/too-large.png', { maxSize: 10 })).rejects.toThrow(
      'Image download too large'
    );
  });

  it('should reject while streaming when image exceeds maxSize', async () => {
    mockAxiosGet.mockResolvedValue(
      mockImageResponse(Buffer.from('12345678901'), {
        'content-type': 'image/png'
      })
    );

    await expect(getImageBuffer('/img/stream-too-large.png', { maxSize: 10 })).rejects.toThrow(
      'Image download too large'
    );
  });

  it('should reject before converting to base64 when buffer exceeds base64 limit', async () => {
    mockAxiosGet.mockResolvedValue(
      mockImageResponse(Buffer.from('12345678901'), {
        'content-type': 'image/png'
      })
    );

    await expect(
      getImageBase64('/img/base64-too-large.png', {
        maxSize: 20,
        maxBase64BufferSize: 10
      })
    ).rejects.toThrow('Image buffer too large to convert to base64');
  });
});

describe('addEndpointToImageUrl', () => {
  it('uses the current scope on each call and retains relative paths when unconfigured', async () => {
    vi.stubEnv('FE_DOMAIN', 'https://ignored-legacy.test');
    const { addEndpointToImageUrl } = await loadUtilsModule();
    const image = '/api/system/img/test.png';
    getTestInstanceConfig().site.publicUrl = 'https://first.test';
    expect(addEndpointToImageUrl(image)).toBe(`https://first.test${image}`);
    getTestInstanceConfig().site.publicUrl = 'https://second.test';
    expect(addEndpointToImageUrl(image)).toBe(`https://second.test${image}`);
    getTestInstanceConfig().site.publicUrl = '';
    expect(addEndpointToImageUrl(image)).toBe(image);
  });
  beforeEach(() => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', undefined);
  });

  afterEach(() => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', undefined);
  });

  const loadAddEndpointToImageUrl = async () => {
    const { addEndpointToImageUrl } = await loadUtilsModule();
    return addEndpointToImageUrl;
  };

  it('should prepend site.publicUrl to matching image URLs without subRoute', async () => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    const addEndpointToImageUrl = await loadAddEndpointToImageUrl();

    const text = 'Here is an image: /api/system/img/abc123.png in the text';
    const result = addEndpointToImageUrl(text);

    expect(result).toBe(
      'Here is an image: https://example.com/api/system/img/abc123.png in the text'
    );
  });

  it('should prepend site.publicUrl to matching image URLs with subRoute', async () => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', '/fastgpt');
    const addEndpointToImageUrl = await loadAddEndpointToImageUrl();

    const text = 'Image: /fastgpt/api/system/img/abc123.png end';
    const result = addEndpointToImageUrl(text);

    expect(result).toBe('Image: https://example.com/fastgpt/api/system/img/abc123.png end');
  });

  it('should not modify URLs that already have a full http(s) prefix', async () => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    const addEndpointToImageUrl = await loadAddEndpointToImageUrl();

    const text = 'Already full: https://cdn.example.com/api/system/img/abc123.png';
    const result = addEndpointToImageUrl(text);

    expect(result).toBe(text);
  });

  it('should handle multiple image URLs in the same text', async () => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    const addEndpointToImageUrl = await loadAddEndpointToImageUrl();

    const text = 'First /api/system/img/img1.png and second /api/system/img/img2.jpg here';
    const result = addEndpointToImageUrl(text);

    expect(result).toBe(
      'First https://example.com/api/system/img/img1.png and second https://example.com/api/system/img/img2.jpg here'
    );
  });

  it('should not modify non-matching paths', async () => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    const addEndpointToImageUrl = await loadAddEndpointToImageUrl();

    const text = 'This is /api/other/endpoint and /some/path.png';
    const result = addEndpointToImageUrl(text);

    expect(result).toBe(text);
  });

  it('should return empty string unchanged', async () => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    const addEndpointToImageUrl = await loadAddEndpointToImageUrl();
    expect(addEndpointToImageUrl('')).toBe('');
  });

  it('should handle text with no image URLs', async () => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    const addEndpointToImageUrl = await loadAddEndpointToImageUrl();

    const text = 'This is plain text with no image references at all.';
    expect(addEndpointToImageUrl(text)).toBe(text);
  });

  it('should not double-prepend site.publicUrl to already-prefixed URLs with http', async () => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    const addEndpointToImageUrl = await loadAddEndpointToImageUrl();

    const text = 'http://other.com/api/system/img/abc123.png';
    const result = addEndpointToImageUrl(text);

    expect(result).toBe(text);
  });

  it('should handle a normalized site URL', async () => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    const { addEndpointToImageUrl: addEndpointToImageUrlWithBase } = await loadUtilsModule();

    const text = '/api/system/img/file-name_123.webp';
    const result = addEndpointToImageUrlWithBase(text);

    expect(result).toBe('https://example.com/api/system/img/file-name_123.webp');
  });

  it('should handle image URLs with various file extensions', async () => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    const addEndpointToImageUrl = await loadAddEndpointToImageUrl();

    expect(addEndpointToImageUrl('/api/system/img/test.jpg')).toBe(
      'https://example.com/api/system/img/test.jpg'
    );
    expect(addEndpointToImageUrl('/api/system/img/test.jpeg')).toBe(
      'https://example.com/api/system/img/test.jpeg'
    );
    expect(addEndpointToImageUrl('/api/system/img/test.gif')).toBe(
      'https://example.com/api/system/img/test.gif'
    );
    expect(addEndpointToImageUrl('/api/system/img/test.webp')).toBe(
      'https://example.com/api/system/img/test.webp'
    );
  });

  it('should escape special characters in subRoute', async () => {
    getTestInstanceConfig().site.publicUrl = 'https://example.com';
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', '/fast.gpt');
    const addEndpointToImageUrl = await loadAddEndpointToImageUrl();

    expect(addEndpointToImageUrl('/fast.gpt/api/system/img/test.jpg')).toBe(
      'https://example.com/fast.gpt/api/system/img/test.jpg'
    );
    expect(addEndpointToImageUrl('/fastxgpt/api/system/img/test.jpg')).toBe(
      '/fastxgpt/api/system/img/test.jpg'
    );
  });
});
