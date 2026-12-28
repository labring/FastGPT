import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { useExportDownload } from '@/web/common/system/useExportDownload';
import { exportPaths } from '@fastgpt/global/openapi/download';

const mocks = vi.hoisted(() => ({ post: vi.fn(), toast: vi.fn() }));
vi.mock('@/web/common/system/utils', () => ({ fetchApiResponse: mocks.post }));
vi.mock('@fastgpt/web/common/system/utils', () => ({
  getWebReqUrl: (path: string) => '/prefix' + path
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));

let root: Root;
let download: ReturnType<typeof useExportDownload>;
let dom: JSDOM;
const response = (ticket: string) => ({
  json: async () => ({ data: { ticket, expiresAt: new Date().toISOString() } })
});
function Harness() {
  const submit = useExportDownload(exportPaths.sandbox);
  React.useEffect(() => {
    download = submit;
  }, [submit]);
  return null;
}
beforeEach(() => {
  vi.useFakeTimers();
  dom = new JSDOM('<main></main>', { url: 'https://example.com/' });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.querySelector('main')!);
  act(() => root.render(React.createElement(Harness)));
  mocks.post.mockResolvedValue(response('a+b&c'));
});
afterEach(() => {
  act(() => root.unmount());
  dom.window.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function fail(frame: HTMLIFrameElement) {
  Object.defineProperty(frame, 'contentDocument', {
    value: { body: { textContent: JSON.stringify({ message: 'denied' }) } }
  });
  frame.dispatchEvent(new dom.window.Event('load'));
}
it('shares double clicks, keeps directory handoffs independent and never includes business data in URLs', async () => {
  const start = (path: string) => download({ path }, { key: path });
  const first = start('one');
  expect(start('one')).toBe(first);
  const second = start('two');
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.post).toHaveBeenCalledTimes(2);
  expect(mocks.post).toHaveBeenCalledWith({
    url: '/api/core/ai/sandbox/export/getDownloadTicket',
    body: { path: 'one' }
  });
  const frames = document.querySelectorAll('iframe');
  expect(frames).toHaveLength(2);
  expect(frames[0].src).toBe(
    'https://example.com/prefix/api/core/ai/sandbox/export?ticket=a%2Bb%26c'
  );
  expect(frames[0].referrerPolicy).toBe('no-referrer');
  fail(frames[0]);
  await expect(first).rejects.toThrow('denied');
  await vi.advanceTimersByTimeAsync(3000);
  await second;
  expect(mocks.toast).toHaveBeenCalledOnce();
  expect(frames[1].isConnected).toBe(true);
  fail(frames[1]);
  expect(mocks.toast).toHaveBeenLastCalledWith({ status: 'error', title: 'denied' });
  expect(document.querySelector('iframe')).toBeNull();
});
it('can retry after precheck failure and ignores signing responses after unmount', async () => {
  mocks.post.mockRejectedValueOnce(new Error('limit'));
  await expect(download()).rejects.toThrow('limit');
  expect(document.querySelector('iframe')).toBeNull();
  const retry = download();
  act(() => root.render(null));
  await retry;
  expect(mocks.post).toHaveBeenCalledTimes(2);
  expect(mocks.toast).not.toHaveBeenCalled();
  expect(document.querySelector('iframe')).toBeNull();
});
