import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { createRoot, type Root } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('next/dynamic', () => ({
  default: () => () => null
}));

vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  Button: ({
    children,
    isDisabled,
    onClick
  }: {
    children?: React.ReactNode;
    isDisabled?: boolean;
    onClick?: () => void;
  }) => React.createElement('button', { type: 'button', disabled: isDisabled, onClick }, children),
  Flex: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  Table: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('table', null, children),
  Thead: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('thead', null, children),
  Tbody: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('tbody', null, children),
  Tr: ({ children }: { children?: React.ReactNode }) => React.createElement('tr', null, children),
  Th: ({ children }: { children?: React.ReactNode }) => React.createElement('th', null, children),
  Td: ({ children }: { children?: React.ReactNode }) => React.createElement('td', null, children),
  Input: React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
    function MockInput(props, ref) {
      return React.createElement('input', { ...props, ref });
    }
  )
}));

vi.mock('@chakra-ui/icons', () => ({
  SmallAddIcon: () => null
}));

vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableContainer: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children)
}));

vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ onClick }: { onClick?: () => void }) =>
    React.createElement('button', { type: 'button', onClick }, 'delete')
}));

vi.mock('@fastgpt/web/components/common/MyLoading', () => ({
  default: () => null
}));

import { DatasetImportContext } from '@/pageComponents/dataset/detail/Import/Context';
import ExternalFileCollection, {
  extractFilenameFromExternalUrl
} from '@/pageComponents/dataset/detail/Import/diffSource/ExternalFile';

describe('extractFilenameFromExternalUrl', () => {
  it('extracts decoded filename from standard and signed URLs', () => {
    expect(extractFilenameFromExternalUrl('https://example.invalid/docs/overwrite_row1.pdf')).toBe(
      'overwrite_row1.pdf'
    );
    expect(
      extractFilenameFromExternalUrl(
        'https://example.com/files/%E6%B5%8B%E8%AF%95%E6%96%87%E6%A1%A3.pdf?token=abc#page=2'
      )
    ).toBe('测试文档.pdf');
  });

  it('handles malformed percent encoding, trailing slash, and extensionless paths safely', () => {
    expect(extractFilenameFromExternalUrl('https://example.com/files/100%.pdf')).toBe('100%.pdf');
    expect(extractFilenameFromExternalUrl('https://example.com/docs/')).toBe('');
    expect(extractFilenameFromExternalUrl('https://example.com/api/doc/123')).toBe('');
    expect(extractFilenameFromExternalUrl('   ')).toBe('');
  });
});

describe('ExternalFileCollection form interaction', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = dom.window.document.getElementById('root') as HTMLDivElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.unstubAllGlobals();
    dom.window.close();
  });

  it('preserves manual filename and externalFileId on URL blur and enables Next for extensionless URLs', async () => {
    const setSources = vi.fn();
    const goToNext = vi.fn();

    await act(async () => {
      root.render(
        React.createElement(
          DatasetImportContext.Provider,
          {
            value: {
              activeStep: 0,
              sources: [],
              setSources,
              goToNext
            } as any
          },
          React.createElement(ExternalFileCollection)
        )
      );
    });

    const getRowInputs = (rowIndex: number) =>
      Array.from(container.querySelectorAll('tbody tr')[rowIndex].querySelectorAll('input'));
    const nextBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (btn) => btn.textContent === 'common:next_step'
      )!;

    expect(nextBtn().disabled).toBe(true);

    // Row 0: 先手填 externalFileId 和 sourceName，再输入无扩展名 URL 并失焦
    const [url0, id0, name0] = getRowInputs(0);
    await act(async () => {
      id0.value = 'ext-001';
      Simulate.change(id0);
      name0.value = 'manual.txt';
      Simulate.change(name0);
    });
    await act(async () => {
      url0.value = 'https://example.invalid/api/doc/123';
      Simulate.change(url0);
      Simulate.blur(url0);
    });

    // 无扩展名 URL 也应实时启用“下一步”，且保留手填的 sourceName 与 externalFileId
    expect(nextBtn().disabled).toBe(false);
    expect(getRowInputs(0)[1].value).toBe('ext-001');
    expect(getRowInputs(0)[2].value).toBe('manual.txt');

    // Row 1（自动追加的空行）: 文件名留空时，填入带 query 的文件 URL 失焦自动填充干净文件名
    const [url1] = getRowInputs(1);
    await act(async () => {
      url1.value = 'https://example.invalid/docs/auto_fill.pdf?token=secret#p=1';
      Simulate.change(url1);
      Simulate.blur(url1);
    });
    expect(getRowInputs(1)[2].value).toBe('auto_fill.pdf');

    // 点击“下一步”，断言提交给 setSources 的三字段完整准确
    await act(async () => {
      Simulate.click(nextBtn());
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(goToNext).toHaveBeenCalledTimes(1);
    expect(setSources).toHaveBeenCalledWith([
      expect.objectContaining({
        sourceName: 'manual.txt',
        externalFileId: 'ext-001',
        externalFileUrl: 'https://example.invalid/api/doc/123'
      }),
      expect.objectContaining({
        sourceName: 'auto_fill.pdf',
        externalFileId: '',
        externalFileUrl: 'https://example.invalid/docs/auto_fill.pdf?token=secret#p=1'
      })
    ]);
  });
});
