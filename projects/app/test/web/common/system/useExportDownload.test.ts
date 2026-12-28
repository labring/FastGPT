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
function Harness({ scope }: { scope?: string }) {
  const submit = useExportDownload(exportPaths.sandbox, scope);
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
it('limits directory handoffs and skips queued paths after a session change', async () => {
  const start = (path: string) => download({ path }, { key: path });
  const requests = ['a', 'b', 'c', 'd', 'e'].map(start);
  await vi.advanceTimersByTimeAsync(1);
  const posted = () => mocks.post.mock.calls.map(([{ body }]) => body.path);
  expect(posted()).toEqual(['a', 'b']);
  expect(document.querySelectorAll('iframe')).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(3000);
  expect(posted()).toEqual(['a', 'b', 'c', 'd']);
  act(() => root.render(React.createElement(Harness, { scope: 'next' })));
  const next = start('e');
  await vi.advanceTimersByTimeAsync(3000);
  await Promise.all([...requests, next]);
  expect(posted()).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect(mocks.toast).toHaveBeenCalledTimes(3);
});

it('ignores a delayed ticket when the same component switches to a new resource', async () => {
  const previous = download({ chatId: 'old' });
  act(() => root.render(React.createElement(Harness, { scope: 'new' })));
  mocks.post.mockResolvedValueOnce(response('new-ticket'));
  const next = download({ chatId: 'new' });
  await vi.advanceTimersByTimeAsync(3000);
  await Promise.all([previous, next]);
  expect(mocks.post).toHaveBeenCalledTimes(2);
  expect(document.querySelectorAll('iframe')).toHaveLength(1);
  const frame = document.querySelector('iframe')!;
  expect(frame.src).toContain('?ticket=new-ticket');
  await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
  expect(frame.isConnected).toBe(false);
  expect(frame.onload).toBeNull();
  expect(frame.onerror).toBeNull();
});

it('does not merge a new filter submission with a stale one', async () => {
  let active = true;
  const previous = download({}, { isCurrent: () => active });
  active = false;
  const next = download();
  await vi.advanceTimersByTimeAsync(3000);
  await Promise.all([previous, next]);
  expect(mocks.post).toHaveBeenCalledTimes(2);
  expect(document.querySelectorAll('iframe')).toHaveLength(1);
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
