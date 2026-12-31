import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

const previewMock = vi.hoisted(() => ({
  resolveSandboxPreviewPath: vi.fn(),
  createSandboxPreviewSession: vi.fn(),
  buildSandboxPreviewFileUrl: vi.fn(),
  getCurrentSandboxPreviewMode: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/preview', () => previewMock);

import { sandboxGetFileUrlTool } from '@fastgpt/service/core/ai/sandbox/application/toolCall/getFileUrl.tool';

const getFileInfo = vi.fn();
const ensureAvailable = vi.fn(async () => undefined);
const resolveRuntimePath = vi.fn((filePath: string) =>
  filePath.startsWith('/') ? filePath : `/workspace/sessions/chat-1/${filePath}`
);
const sandboxId = 'app-0123456789abcdef';
const createSandboxInstance = () =>
  ({
    getSandboxId: () => sandboxId,
    getContext: () => ({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app',
      userId: 'user',
      chatId: 'chat'
    }),
    resolveRuntimePath,
    ensureAvailable,
    opensandbox: {
      getFileInfo
    }
  }) as any;

describe('sandboxGetFileUrlTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    previewMock.getCurrentSandboxPreviewMode.mockReturnValue('preview');
    previewMock.resolveSandboxPreviewPath.mockImplementation((filePath: string) => {
      const relativePath = filePath.replace(/^\/workspace\//, '');
      return {
        providerPath: `/workspace/${relativePath}`,
        relativePath
      };
    });
    previewMock.createSandboxPreviewSession.mockResolvedValue('a12345678901234567890123');
    previewMock.buildSandboxPreviewFileUrl.mockImplementation(
      ({ relativePath }: { relativePath: string }) => `preview:/workspace/${relativePath}`
    );
  });

  it('returns direct preview urls for existing workspace files', async () => {
    getFileInfo.mockResolvedValue(
      new Map([
        ['/workspace/file.txt', { isDirectory: false }],
        ['/workspace/sessions/chat-1/report/data.csv', { isDirectory: false }]
      ])
    );

    const result = await sandboxGetFileUrlTool.execute({
      sandboxInstance: createSandboxInstance(),
      params: { paths: ['/workspace/file.txt', 'report/data.csv'] }
    });

    expect(JSON.parse(result.response)).toEqual([
      { fileUrl: 'preview:/workspace/file.txt', filename: 'file.txt' },
      {
        fileUrl: 'preview:/workspace/sessions/chat-1/report/data.csv',
        filename: 'data.csv'
      }
    ]);
    expect(resolveRuntimePath).toHaveBeenNthCalledWith(1, '/workspace/file.txt', {
      allowAbsolutePath: true
    });
    expect(resolveRuntimePath).toHaveBeenNthCalledWith(2, 'report/data.csv', {
      allowAbsolutePath: true
    });
    expect(getFileInfo).toHaveBeenCalledWith([
      '/workspace/file.txt',
      '/workspace/sessions/chat-1/report/data.csv'
    ]);
    expect(previewMock.createSandboxPreviewSession).toHaveBeenCalledWith({
      sandboxId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app',
      userId: 'user',
      chatId: 'chat'
    });
    expect(previewMock.buildSandboxPreviewFileUrl).toHaveBeenNthCalledWith(1, {
      sessionId: 'a12345678901234567890123',
      relativePath: 'file.txt'
    });
    expect(previewMock.buildSandboxPreviewFileUrl).toHaveBeenNthCalledWith(2, {
      sessionId: 'a12345678901234567890123',
      relativePath: 'sessions/chat-1/report/data.csv'
    });
    // 非图片文件只保留承载原 response 的 text part
    expect(result.content).toEqual([{ type: 'text', text: result.response }]);
  });

  it('adds image_url parts for image files on top of the text part', async () => {
    getFileInfo.mockResolvedValue(
      new Map([['/workspace/sessions/chat-1/report/chart.png', { isDirectory: false }]])
    );

    const result = await sandboxGetFileUrlTool.execute({
      sandboxInstance: createSandboxInstance(),
      params: { paths: ['report/chart.png'] }
    });

    expect(JSON.parse(result.response)).toEqual([
      {
        fileUrl: 'preview:/workspace/sessions/chat-1/report/chart.png',
        filename: 'chart.png'
      }
    ]);
    expect(result.content).toEqual([
      { type: 'text', text: result.response },
      {
        type: 'image_url',
        image_url: { url: 'preview:/workspace/sessions/chat-1/report/chart.png' }
      }
    ]);
  });

  it('keeps non-raster image files on the text path', async () => {
    getFileInfo.mockResolvedValue(
      new Map([
        ['/workspace/sessions/chat-1/report/logo.svg', { isDirectory: false }],
        ['/workspace/sessions/chat-1/report/design.psd', { isDirectory: false }],
        ['/workspace/sessions/chat-1/report/legacy.bmp', { isDirectory: false }]
      ])
    );

    const result = await sandboxGetFileUrlTool.execute({
      sandboxInstance: createSandboxInstance(),
      params: { paths: ['report/logo.svg', 'report/design.psd', 'report/legacy.bmp'] }
    });

    // svg / psd / bmp 等格式视觉模型消费不了（OpenAI / Claude 只认 png/jpeg/webp/gif），
    // 强行塞 image_url 会让整轮请求被拒，文本内容也一起失效。
    expect(result.content).toEqual([{ type: 'text', text: result.response }]);
  });

  it('returns an empty result without creating a preview session', async () => {
    const result = await sandboxGetFileUrlTool.execute({
      sandboxInstance: createSandboxInstance(),
      params: { paths: [] }
    });

    expect(result.response).toBe('[]');
    expect(resolveRuntimePath).not.toHaveBeenCalled();
    expect(getFileInfo).not.toHaveBeenCalled();
    expect(previewMock.createSandboxPreviewSession).not.toHaveBeenCalled();
  });

  it('rejects missing files before issuing a preview session', async () => {
    getFileInfo.mockResolvedValue(new Map());

    await expect(
      sandboxGetFileUrlTool.execute({
        sandboxInstance: createSandboxInstance(),
        params: { paths: ['missing.txt'] }
      })
    ).rejects.toThrow('Sandbox preview file not found');
    expect(previewMock.createSandboxPreviewSession).not.toHaveBeenCalled();
  });

  it('fails fast in disabled mode without waking the sandbox or creating a session', async () => {
    previewMock.getCurrentSandboxPreviewMode.mockReturnValue('disabled');

    const result = await sandboxGetFileUrlTool.execute({
      sandboxInstance: createSandboxInstance(),
      params: { paths: ['report/chart.png'] }
    });

    expect(result.response).toContain('disabled');
    expect(ensureAvailable).not.toHaveBeenCalled();
    expect(getFileInfo).not.toHaveBeenCalled();
    expect(previewMock.createSandboxPreviewSession).not.toHaveBeenCalled();
  });

  it('marks session downloadOnly, adds download notice, and preserves image_url in download mode', async () => {
    previewMock.getCurrentSandboxPreviewMode.mockReturnValue('download');
    getFileInfo.mockResolvedValue(
      new Map([['/workspace/sessions/chat-1/report/chart.png', { isDirectory: false }]])
    );

    const result = await sandboxGetFileUrlTool.execute({
      sandboxInstance: createSandboxInstance(),
      params: { paths: ['report/chart.png'] }
    });

    expect(previewMock.createSandboxPreviewSession).toHaveBeenCalledWith(
      expect.objectContaining({ downloadOnly: true })
    );
    expect(JSON.parse(result.response)).toMatchObject({
      mode: 'download',
      notice: expect.stringContaining('Content-Disposition: attachment'),
      files: [
        { fileUrl: 'preview:/workspace/sessions/chat-1/report/chart.png', filename: 'chart.png' }
      ]
    });
    expect(result.content).toEqual([
      { type: 'text', text: result.response },
      {
        type: 'image_url',
        image_url: { url: 'preview:/workspace/sessions/chat-1/report/chart.png' }
      }
    ]);
  });
});
