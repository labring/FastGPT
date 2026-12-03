import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFileSelectorLinkIcons } from '@/components/core/app/FileSelector/useLinkIcons';
import type { FileSelectorRenderItemType } from '@/components/core/app/FileSelector/type';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';

describe('useFileSelectorLinkIcons', () => {
  const fetchMock = vi.fn<typeof fetch>();
  let root: Root;
  let dom: JSDOM;
  let container: HTMLDivElement;
  let icons: ReturnType<typeof useFileSelectorLinkIcons>;
  const file: FileSelectorRenderItemType = {
    id: 'link-1',
    name: 'https://example.com/audio.mp3',
    url: 'https://example.com/audio.mp3',
    type: ChatFileTypeEnum.file
  };

  const Harness = ({ files }: { files: FileSelectorRenderItemType[] }) => {
    icons = useFileSelectorLinkIcons(files);
    return null;
  };
  const render = async (files: FileSelectorRenderItemType[]) => {
    await act(async () => root.render(createElement(Harness, { files })));
  };

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    container = dom.window.document.createElement('div');
    dom.window.document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('仅从本地 URL 推导图标，重复渲染不访问远端或改写文件', async () => {
    await render([file]);
    await render([{ ...file }]);
    expect(icons.get(file.id)).toEqual({ url: file.url, icon: 'file/fill/audio' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(file.type).toBe(ChatFileTypeEnum.file);
    expect(file).not.toHaveProperty('icon');
  });

  it('未知文件名外链不请求 Content-Type，保留通用图标', async () => {
    const opaque = {
      ...file,
      name: 'https://example.com/download?token=abc',
      url: 'https://example.com/download?token=abc'
    };
    await render([opaque]);
    expect(icons.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('私有 key 文件不推导，更换 URL 时只保留当前图标', async () => {
    await render([{ ...file, key: 'chat/file.wav' }]);
    expect(icons.size).toBe(0);
    await render([file]);
    expect(icons.get(file.id)?.icon).toBe('file/fill/audio');

    const updated = { ...file, url: 'https://example.com/updated.mp4' };
    await render([updated]);
    expect(icons.get(file.id)).toEqual({ url: updated.url, icon: 'file/fill/video' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('删除条目时同步清理派生图标', async () => {
    await render([file]);
    expect(icons.size).toBe(1);
    await render([]);
    expect(icons.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
