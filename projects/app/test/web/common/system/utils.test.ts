import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FastGPTFeConfigsType } from '@fastgpt/global/common/system/types';
import { downloadFetch, getIsMemberSyncMode, getLoginMethods } from '@/web/common/system/utils';
import { getErrText } from '@fastgpt/global/common/error/utils';
import {
  FASTGPT_WEB_REQUEST_HEADER,
  FASTGPT_WEB_REQUEST_VALUE
} from '@fastgpt/global/common/system/constants';

// 下载错误与保存逻辑单测隔离认证传输；续约和重试由共享 Session 模块专项覆盖。
const fetchWithSessionSpy = vi.hoisted(() =>
  vi.fn((...args: Parameters<typeof fetch>) => fetch(...args))
);
vi.mock('@fastgpt/web/common/auth/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/web/common/auth/session')>()),
  fetchWithSession: fetchWithSessionSpy
}));

const createFeConfigs = (overrides: Partial<FastGPTFeConfigsType>): FastGPTFeConfigsType => ({
  limit: { uploadFileMaxAmount: 10, uploadFileMaxSize: 100 },
  ...overrides
});

describe('downloadFetch', () => {
  const fetchMock = vi.fn();
  const anchor = { href: '', download: '', click: vi.fn() };
  const createElement = vi.fn(() => anchor);
  const appendChild = vi.fn();
  const removeChild = vi.fn();
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:download');
  const revokeObjectURL = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('document', { createElement, body: { appendChild, removeChild } });
    vi.stubGlobal('window', { URL: { createObjectURL, revokeObjectURL } });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('extracts the 429 message for the existing toast translation flow without downloading', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 429,
          statusText: 'tooManyRequest',
          message: 'common:error.too_many_request',
          data: null
        }),
        { status: 429 }
      )
    );

    const error = await downloadFetch({
      url: '/api/core/ai/sandbox/download',
      filename: 'logs.csv',
      body: { appId: 'app-id', chatId: 'chat-1', path: 'logs.csv' }
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(Error);
    expect(getErrText(error)).toBe('common:error.too_many_request');
    expect(fetchWithSessionSpy).toHaveBeenCalledOnce();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(createElement).not.toHaveBeenCalled();
  });

  it.each([
    ['Export failed', 'Export failed'],
    ['', 'Service Unavailable'],
    [JSON.stringify({ message: '' }), 'Service Unavailable'],
    ['null', 'Service Unavailable']
  ])('handles nonstandard error responses: %j', async (responseText, message) => {
    fetchMock.mockResolvedValueOnce(
      new Response(responseText, { status: 503, statusText: 'Service Unavailable' })
    );

    await expect(downloadFetch({ url: '/api/export', filename: 'logs.csv' })).rejects.toThrow(
      message
    );
    expect(createElement).not.toHaveBeenCalled();
  });

  it('downloads successful responses and releases the object URL', async () => {
    const response = new Response('title,content', { status: 200 });
    fetchMock.mockResolvedValueOnce(response);

    await downloadFetch({
      url: '/api/core/ai/sandbox/download',
      filename: 'logs.csv',
      body: { appId: 'app-id', chatId: 'chat-1', path: 'logs.csv' }
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/core/ai/sandbox/download'),
      {
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          [FASTGPT_WEB_REQUEST_HEADER]: FASTGPT_WEB_REQUEST_VALUE
        }),
        body: JSON.stringify({ appId: 'app-id', chatId: 'chat-1', path: 'logs.csv' })
      }
    );
    expect(await createObjectURL.mock.calls[0]?.[0].text()).toBe('title,content');
    expect(anchor).toMatchObject({ href: 'blob:download', download: 'logs.csv' });
    expect(appendChild).toHaveBeenCalledWith(anchor);
    expect(anchor.click).toHaveBeenCalledOnce();
    expect(removeChild).toHaveBeenCalledWith(anchor);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:download');
  });

  it('resolves filename from Content-Disposition when omitted and preserves explicit empty filename', async () => {
    const encoded = encodeURIComponent('（测试文件）.xlsx');
    fetchMock.mockResolvedValueOnce(
      new Response('binary', {
        status: 200,
        headers: {
          'Content-Disposition': `attachment; filename="${encoded}"; filename*=UTF-8''${encoded}`
        }
      })
    );

    await downloadFetch({
      url: '/api/core/ai/sandbox/download',
      body: { skillId: 'skill-1', chatId: 'edit-debug', path: '（测试文件）.xlsx' },
      fallbackFilename: 'fallback.zip'
    });
    expect(anchor.download).toBe('（测试文件）.xlsx');

    fetchMock.mockResolvedValueOnce(
      new Response('binary', {
        status: 200,
        headers: { 'Content-Disposition': 'attachment; filename="server.txt"' }
      })
    );
    await downloadFetch({ url: '/api/export', filename: '', fallbackFilename: 'fallback.txt' });
    expect(anchor.download).toBe('');

    anchor.download = 'sentinel';
    await downloadFetch({ url: 'https://example.com/file.txt', filename: '' });
    expect(anchor.download).toBe('');
  });
});

describe('system fe config utils', () => {
  it('detects member sync mode from authoritative teamMode', () => {
    expect(getIsMemberSyncMode(createFeConfigs({ teamMode: 'sync' }))).toBe(true);
    expect(getIsMemberSyncMode(createFeConfigs({ teamMode: 'single' }))).toBe(false);
    expect(getIsMemberSyncMode(createFeConfigs({ teamMode: 'multi' }))).toBe(false);
    expect(getIsMemberSyncMode(createFeConfigs({}))).toBe(false);
  });

  it('reads login_method while excluding sync mode and community edition', () => {
    expect(
      getLoginMethods(
        createFeConfigs({
          isPlus: true,
          login_method: ['email', 'phone']
        })
      )
    ).toEqual(['email', 'phone']);
    expect(
      getLoginMethods(
        createFeConfigs({
          isPlus: true,
          login_method: ['email']
        })
      )
    ).toEqual(['email']);
    expect(
      getLoginMethods(
        createFeConfigs({
          isPlus: true,
          login_method: []
        })
      )
    ).toEqual([]);
    expect(
      getLoginMethods(
        createFeConfigs({
          isPlus: true,
          teamMode: 'sync',
          login_method: ['email']
        })
      )
    ).toEqual([]);
    expect(
      getLoginMethods(
        createFeConfigs({
          isPlus: false,
          login_method: ['email', 'phone']
        })
      )
    ).toEqual([]);
  });
});
