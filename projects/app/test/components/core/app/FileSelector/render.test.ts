import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getUploadChatFilePresignedUrl } from '@/web/common/file/api';

const avatarSrcCalls: string[] = [];
let latestOnSelectFiles: ((files: File[]) => Promise<void> | void) | undefined;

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
  useSelectFile: () => ({
    File: ({ onSelect }: { onSelect: (files: File[]) => Promise<void> | void }) => {
      latestOnSelectFiles = onSelect;
      return null;
    },
    onOpen: vi.fn()
  })
}));

vi.mock('@/web/common/file/api', () => ({
  getPresignedChatFileGetUrl: vi.fn(),
  getUploadChatFilePresignedUrl: vi.fn(),
  getUploadDraftChatFilePresignedUrl: vi.fn(),
  inferUrlFileType: vi.fn()
}));

import FileSelector from '@/components/core/app/FileSelector';

describe('FileSelector rendering and concurrent selection', () => {
  const fetchMock = vi.fn<typeof fetch>();
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    avatarSrcCalls.length = 0;
    latestOnSelectFiles = undefined;
    fetchMock.mockReset();
    vi.mocked(getUploadChatFilePresignedUrl).mockReset();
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

  it('挂载已保存的无 key 与带 key 图片预设表单时，舍弃外部 url 与 icon，不向第三方发请求', async () => {
    const externalUrl = 'https://third-party.example.test/download?token=secret';
    const presetKeyUrl = 'https://third-party.example.test/preset?token=leak';
    const spoofedIcon = '//third-party.example.test/pixel.png';

    await act(async () => {
      root.render(
        createElement(FileSelector, {
          value: [
            {
              name: 'photo.png',
              url: externalUrl,
              icon: spoofedIcon,
              type: ChatFileTypeEnum.image
            },
            {
              key: 'apps/demo/preset.png',
              name: 'preset.png',
              url: presetKeyUrl,
              icon: spoofedIcon,
              type: ChatFileTypeEnum.image
            },
            {
              name: 'report.pdf',
              url: 'https://third-party.example.test/report.pdf',
              icon: spoofedIcon,
              type: ChatFileTypeEnum.document
            }
          ],
          canUrlUpload: true
        })
      );
    });

    expect(container.textContent).toContain('photo.png');
    expect(container.textContent).toContain('preset.png');
    expect(container.textContent).toContain('report.pdf');
    expect(avatarSrcCalls).toEqual(['image', 'image', 'file/fill/pdf']);
    const renderedImgSrcs = Array.from(container.querySelectorAll('img')).map((img) =>
      img.getAttribute('src')
    );
    expect(renderedImgSrcs).toEqual(['image', 'image', 'file/fill/pdf']);
    expect(renderedImgSrcs.some((src) => src?.includes('third-party.example.test'))).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('两批图片在 FileReader 异步读取期间并发选中时，按最新剩余额度裁剪且仅上传接纳条目', async () => {
    const readers: Array<{
      result: string | null;
      onload: (() => void) | null;
      complete: (dataUrl: string) => void;
    }> = [];

    class ControlledFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      error: Error | null = null;

      readAsDataURL() {
        readers.push({
          result: null,
          onload: () => this.onload?.(),
          complete: (dataUrl: string) => {
            this.result = dataUrl;
            this.onload?.();
          }
        });
      }
    }

    vi.stubGlobal('FileReader', ControlledFileReader);
    vi.mocked(getUploadChatFilePresignedUrl).mockImplementation(() => new Promise(() => {}));

    await act(async () => {
      root.render(
        createElement(FileSelector, {
          value: [],
          maxFiles: 1,
          canLocalUpload: true,
          canSelectImg: true
        })
      );
    });

    expect(latestOnSelectFiles).toBeTypeOf('function');

    const firstFile = new File(['a'], 'first.png', { type: 'image/png' });
    const secondFile = new File(['b'], 'second.png', { type: 'image/png' });

    // 连续触发两批选择，此时两批都在 FileReader 异步读取中
    let batch1: Promise<void> | void;
    let batch2: Promise<void> | void;
    await act(async () => {
      batch1 = latestOnSelectFiles?.([firstFile]);
      batch2 = latestOnSelectFiles?.([secondFile]);
    });
    expect(readers).toHaveLength(2);

    // 两批依次完成读取
    await act(async () => {
      readers[0].complete('data:image/png;base64,Zmlyc3Q=');
      await batch1;
    });
    await act(async () => {
      readers[1].complete('data:image/png;base64,c2Vjb25k');
      await batch2;
    });

    expect(container.textContent).toContain('first.png');
    expect(container.textContent).not.toContain('second.png');
    expect(getUploadChatFilePresignedUrl).toHaveBeenCalledTimes(1);
    expect(getUploadChatFilePresignedUrl).toHaveBeenCalledWith(
      expect.objectContaining({ filename: 'first.png' })
    );
  });
});
