import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSandboxId } from '@fastgpt/global/core/ai/sandbox/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { resolveSystemInstanceConfig } from '@fastgpt/global/common/system/config/schema';

const redisMock = vi.hoisted(() => ({
  evalScript: vi.fn(),
  get: vi.fn()
}));

vi.mock('@fastgpt/dal/redis/adapter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/redis/adapter')>()),
  redisCacheAdapter: redisMock
}));

import { runWithHttpRequestContext } from '@fastgpt/service/common/http/requestContext';
import {
  buildSandboxPreviewFileUrl,
  createSandboxPreviewFileUrl,
  createSandboxPreviewSession,
  getCurrentSandboxPreviewMode,
  isSandboxPreviewSessionInvalidError,
  resolveSandboxPreviewPath,
  resolveSandboxPreviewSession,
  SandboxPreviewSessionInvalidError,
  SandboxPreviewSessionLimitError,
  SandboxPreviewUnavailableError
} from '@fastgpt/service/core/ai/sandbox/application/preview';
import { isSandboxPreviewFileUrl } from '@fastgpt/service/core/ai/llm/utils';
import {
  SANDBOX_PREVIEW_SESSION_MAX_PER_SANDBOX,
  SANDBOX_PREVIEW_SESSION_TTL_SECONDS
} from '@fastgpt/service/core/ai/sandbox/constants';

const originalConfig = global.systemInstanceConfig;
const sandboxId = generateSandboxId({
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app-1',
  userId: 'user-1'
});
const sessionContext = {
  sandboxId,
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app-1',
  userId: 'user-1',
  chatId: 'chat-1'
};

describe('sandbox preview application', () => {
  beforeEach(() => {
    // 启用开关、服务地址和代理地址统一从当前实例配置读取。
    global.systemInstanceConfig = resolveSystemInstanceConfig({
      site: { publicUrl: 'https://app.example.com' },
      subservice: {
        agentSandbox: {
          enabled: true,
          proxy: {
            wsUrl: 'wss://agent-proxy.example.com/base/',
            previewUrl: 'https://agent-preview.example.com:3007/base/',
            secret: 'test-agent-sandbox-proxy-secret-32-characters'
          },
          opensandbox: {
            baseUrl: 'https://sandbox.example.com',
            apiKey: 'test-api-key',
            image: 'fastgpt/sandbox:latest',
            volumeManagerUrl: 'http://volume-manager.example.com',
            volumeManagerToken: 'vm-token'
          }
        }
      }
    });
    vi.resetAllMocks();
    redisMock.evalScript.mockResolvedValue(1);
  });

  afterEach(() => {
    global.systemInstanceConfig = originalConfig;
  });

  it('atomically indexes and creates a 24-character session', async () => {
    const sessionId = await createSandboxPreviewSession(sessionContext);

    expect(sessionId).toMatch(/^[a-z][a-zA-Z0-9]{23}$/);
    const [scriptOptions] = redisMock.evalScript.mock.calls[0];
    expect(scriptOptions.script).toContain('zremrangebyscore');
    expect(scriptOptions.script).toContain('zcard');
    expect(scriptOptions.keys).toEqual([
      `sandbox:preview:${sandboxId}:active`,
      `sandbox:preview:session:${sessionId}`
    ]);
    expect(scriptOptions.args[0]).toEqual(expect.any(Number));
    expect(scriptOptions.args[1]).toBe(SANDBOX_PREVIEW_SESSION_MAX_PER_SANDBOX);
    expect(JSON.parse(String(scriptOptions.args[2]))).toEqual(sessionContext);
    expect(scriptOptions.args[3]).toBe(SANDBOX_PREVIEW_SESSION_TTL_SECONDS);
    expect(scriptOptions.args[4]).toBe(sessionId);
  });

  it.each(Object.values(ChatSourceTypeEnum))(
    'creates and resolves opaque preview tokens for %s',
    async (sourceType) => {
      const context = {
        ...sessionContext,
        sourceType,
        sandboxId: generateSandboxId({
          sourceType,
          sourceId: sessionContext.sourceId,
          userId: sessionContext.userId
        })
      };
      const url = await createSandboxPreviewFileUrl({
        context,
        filePath: '/home/sandbox/workspace/dist/index.html'
      });
      const [scriptOptions] = redisMock.evalScript.mock.calls[0];
      const sessionId = String(scriptOptions.args[4]);

      expect(sessionId).toMatch(/^[a-z][a-zA-Z0-9]{23}$/);
      expect(url).toBe(
        `https://agent-preview.example.com:3007/base/preview/${sessionId}/dist/index.html`
      );
      expect(scriptOptions.keys[0]).toBe(`sandbox:preview:${context.sandboxId}:active`);
      redisMock.get.mockResolvedValueOnce(scriptOptions.args[2]);
      await expect(resolveSandboxPreviewSession(sessionId)).resolves.toEqual(context);
      expect(redisMock.get).toHaveBeenCalledWith(`sandbox:preview:session:${sessionId}`);
    }
  );

  it('rejects creation when the atomic session limit check fails', async () => {
    redisMock.evalScript.mockResolvedValueOnce(0);
    await expect(createSandboxPreviewSession(sessionContext)).rejects.toBeInstanceOf(
      SandboxPreviewSessionLimitError
    );
  });

  it('resolves session context until the Redis TTL expires and keeps Redis outages distinct', async () => {
    redisMock.get
      .mockResolvedValueOnce(JSON.stringify(sessionContext))
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('redis down'));

    const sessionId = 'a12345678901234567890123';
    await expect(resolveSandboxPreviewSession(sessionId)).resolves.toEqual(sessionContext);
    const expiredErr = await resolveSandboxPreviewSession(sessionId).catch((err) => err);
    expect(expiredErr).toBeInstanceOf(SandboxPreviewSessionInvalidError);
    expect(isSandboxPreviewSessionInvalidError(expiredErr)).toBe(true);
    expect(expiredErr.message).toBe('Invalid or expired sandbox preview session');

    const crossChunkErr = Object.assign(new Error('Invalid or expired sandbox preview session'), {
      [Symbol.for('fastgpt.SandboxPreviewSessionInvalidError')]: true
    });
    expect(isSandboxPreviewSessionInvalidError(crossChunkErr)).toBe(true);
    // 仅展开保留 Symbol 标记但丢失 Error 原型与 message 的普通对象不得通过守卫
    expect(isSandboxPreviewSessionInvalidError({ ...expiredErr })).toBe(false);

    const outageErr = await resolveSandboxPreviewSession(sessionId).catch((err) => err);
    expect(outageErr).not.toBeInstanceOf(SandboxPreviewSessionInvalidError);
    expect(isSandboxPreviewSessionInvalidError(outageErr)).toBe(false);
    expect(outageErr.message).toBe('redis down');
  });

  it.each([
    '',
    'a1234567890123456789012',
    'a123456789012345678901234',
    'A12345678901234567890123',
    '112345678901234567890123',
    'a1234567890123456789012-',
    'a1234567890123456789012_',
    'a1234567890123456789012é',
    'a1234567890123456789012\n',
    'other-0123456789abcdef:a12345678901234567890123',
    'app-0123456789abcdeG:a12345678901234567890123',
    'app-0123456789abcde:a12345678901234567890123',
    'app-0123456789abcdef0:a12345678901234567890123',
    'app-0123456789abcdef:a12345678901234567890123',
    'app-0123456789abcdef:',
    'app-0123456789abcdef:A12345678901234567890123',
    'app-0123456789abcdef:a1234567890123456789012-',
    'app-0123456789abcdef:a12345678901234567890123:extra'
  ])('rejects malformed preview tokens before querying Redis: %s', async (sessionId) => {
    await expect(resolveSandboxPreviewSession(sessionId)).rejects.toThrow();
    expect(redisMock.get).not.toHaveBeenCalled();
  });

  it('builds a URL from the dedicated preview proxy and encodes each path segment', () => {
    expect(
      buildSandboxPreviewFileUrl({
        sessionId: 'a12345678901234567890123',
        filePath: '/home/sandbox/workspace/test dir/预览.html'
      })
    ).toBe(
      'https://agent-preview.example.com:3007/base/preview/a12345678901234567890123/test%20dir/%E9%A2%84%E8%A7%88.html'
    );
  });

  it('uses the newly loaded preview address without falling back to old ENV', () => {
    vi.stubEnv('AGENT_SANDBOX_PREVIEW_PROXY_URL', 'https://legacy.test');
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl =
      'https://updated-preview.test/new-base';
    expect(
      buildSandboxPreviewFileUrl({
        sessionId: 'a12345678901234567890123',
        filePath: '/home/sandbox/workspace/index.html'
      })
    ).toBe('https://updated-preview.test/new-base/preview/a12345678901234567890123/index.html');
    vi.unstubAllEnvs();
  });

  it('requires a dedicated HTTP preview proxy URL', () => {
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl = '';

    expect(() =>
      buildSandboxPreviewFileUrl({
        sessionId: 'a12345678901234567890123',
        filePath: '/home/sandbox/workspace/index.html'
      })
    ).toThrow('Agent Sandbox preview proxy URL is not configured');
  });

  it('normalizes relative and workspace absolute paths', () => {
    expect(resolveSandboxPreviewPath('./dir/file.txt')).toEqual({
      providerPath: '/home/sandbox/workspace/dir/file.txt',
      relativePath: 'dir/file.txt'
    });
    expect(resolveSandboxPreviewPath('/home/sandbox/workspace/dir/file.txt')).toEqual({
      providerPath: '/home/sandbox/workspace/dir/file.txt',
      relativePath: 'dir/file.txt'
    });
    expect(() => resolveSandboxPreviewPath('/workspace/dir/file.txt')).toThrow(
      'Sandbox path is outside workspace'
    );
  });

  it('rejects workspace roots, traversal, outside absolute paths and noncanonical segments', () => {
    expect(() => resolveSandboxPreviewPath('.')).toThrow('Invalid sandbox preview path');
    expect(() => resolveSandboxPreviewPath('../secret')).toThrow('Path traversal detected');
    expect(() => resolveSandboxPreviewPath('/etc/passwd')).toThrow(
      'Sandbox path is outside workspace'
    );
    expect(() => resolveSandboxPreviewPath('dir//file')).toThrow('Invalid sandbox preview path');
    expect(() => resolveSandboxPreviewPath('dir\\file')).toThrow('Invalid sandbox preview path');
  });

  it('fails fast before writing Redis when preview mode is disabled or download-only', async () => {
    const createUrl = () =>
      createSandboxPreviewFileUrl({
        context: sessionContext,
        filePath: '/home/sandbox/workspace/dist/index.html'
      });
    for (const url of ['', 'https://app.example.com/sandbox']) {
      getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl = url;
      await expect(createUrl()).rejects.toThrow(SandboxPreviewUnavailableError);
    }
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl =
      'https://agent-preview.example.com/sandbox';
    await expect(
      runWithHttpRequestContext(
        { requestOrigins: ['https://agent-preview.example.com'] },
        createUrl
      )
    ).rejects.toThrow(SandboxPreviewUnavailableError);
    getTestInstanceConfig().site.publicUrl = '';
    expect(getCurrentSandboxPreviewMode()).toBe('download');
    expect(redisMock.evalScript).not.toHaveBeenCalled();
  });

  it('persists optional downloadOnly flag while keeping legacy sessions compatible', async () => {
    const downloadContext = { ...sessionContext, downloadOnly: true };
    const sessionId = await createSandboxPreviewSession(downloadContext);
    const [scriptOptions] = redisMock.evalScript.mock.calls[0];
    expect(JSON.parse(String(scriptOptions.args[2]))).toEqual(downloadContext);
    redisMock.get.mockResolvedValueOnce(scriptOptions.args[2]);
    await expect(resolveSandboxPreviewSession(sessionId)).resolves.toEqual(downloadContext);
  });

  it('matches subpath preview URLs in isSandboxPreviewFileUrl and rejects disabled, encoded traversal, or unsafe URLs', () => {
    const sid = 'a12345678901234567890123';
    const base = 'https://app.example.com/sandbox';
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl = `${base}/`;
    for (const ok of [
      `${base}/preview/${sid}/a.png`,
      `${base}/preview/${sid}/dir/%E6%8A%A5%E5%91%8A%201.png`
    ]) {
      expect(isSandboxPreviewFileUrl(ok), ok).toBe(true);
    }
    for (const bad of [
      `https://app.example.com/preview/${sid}/a.png`,
      `${base}/../preview/${sid}/a.png`,
      `${base}/preview/short/a.png`,
      `${base}/preview/${sid}`,
      `${base}/preview/${sid}/a/..%2fb.png`,
      `${base}/preview/${sid}/%2e%2e%2fsecret.png`,
      `${base}/preview/${sid}/%2E%2E/secret.png`,
      `${base}/preview/${sid}/..%5csecret.png`,
      `${base}/preview/${sid}/a%00b.png`,
      `${base}/preview/${sid}/a%0ab.png`,
      `${base}/preview/${sid}/%E0%A4%A.png`,
      `https://user:pass@app.example.com/sandbox/preview/${sid}/a.png`,
      `${base}/preview/${sid}/a.png?query=1`,
      `${base}/preview/${sid}/a.png#hash`,
      `${base}/preview/${sid}/a//b.png`
    ]) {
      expect(isSandboxPreviewFileUrl(bad), bad).toBe(false);
    }
    getTestInstanceConfig().subservice.agentSandbox.proxy.previewUrl = '';
    expect(isSandboxPreviewFileUrl(`${base}/preview/${sid}/a.png`)).toBe(false);
  });
});
