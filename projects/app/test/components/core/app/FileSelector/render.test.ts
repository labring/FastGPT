import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';

const avatarSrcCalls: string[] = [];

vi.mock('@fastgpt/web/components/common/Avatar', () => ({
  default: ({ src }: { src?: string }) => {
    if (src) avatarSrcCalls.push(src);
    return createElement('img', { src: src ?? '', 'data-testid': 'file-avatar' });
  }
}));

vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name?: string }) => createElement('span', { 'data-icon': name ?? '' })
}));

vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children)
}));

vi.mock('@fastgpt/web/components/common/MyDivider', () => ({
  default: () => createElement('hr')
}));

vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children)
}));

vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: vi.fn() })
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@/web/common/file/hooks/useFileUploadLimits', () => ({
  useFileUploadLimits: () => ({ maxUploadFileCount: 10, maxUploadFileSize: 100 })
}));

vi.mock('@/web/common/file/hooks/useSelectFile', () => ({
  useSelectFile: () => ({ File: () => null, onOpen: vi.fn() })
}));

vi.mock('@/web/common/file/api', () => ({
  getPresignedChatFileGetUrl: vi.fn(),
  getUploadChatFilePresignedUrl: vi.fn(),
  getUploadDraftChatFilePresignedUrl: vi.fn(),
  inferUrlFileType: vi.fn()
}));

import FileSelector from '@/components/core/app/FileSelector';

describe('FileSelector saved external link rendering', () => {
  const fetchMock = vi.fn<typeof fetch>();
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    avatarSrcCalls.length = 0;
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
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

  it('挂载已保存的外部图片外链表单时，列表图标不向第三方发起图片 GET 或 fetch 请求', async () => {
    const externalImageUrl = 'https://third-party.example.test/download?token=secret';

    await act(async () => {
      root.render(
        createElement(FileSelector, {
          value: [
            {
              name: 'photo.png',
              url: externalImageUrl,
              type: ChatFileTypeEnum.image
            }
          ],
          canUrlUpload: true
        })
      );
    });

    expect(container.textContent).toContain('photo.png');
    expect(avatarSrcCalls).toEqual(['image']);
    const renderedImgSrcs = Array.from(container.querySelectorAll('img')).map((img) =>
      img.getAttribute('src')
    );
    expect(renderedImgSrcs).toEqual(['image']);
    expect(renderedImgSrcs.some((src) => src?.includes('third-party.example.test'))).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
