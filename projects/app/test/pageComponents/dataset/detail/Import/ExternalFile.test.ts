import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

let dom: JSDOM;
let createRootFn: typeof import('react-dom/client').createRoot;
let simulate: typeof import('react-dom/test-utils').Simulate;
let useContextFn: typeof import('use-context-selector').useContext;
let DatasetImportContext: typeof import('@/pageComponents/dataset/detail/Import/Context').DatasetImportContext;
let ExternalFileCollection: typeof import('@/pageComponents/dataset/detail/Import/diffSource/ExternalFile').default;
let extractFilenameFromExternalUrl: typeof import('@/pageComponents/dataset/detail/Import/diffSource/ExternalFile').extractFilenameFromExternalUrl;

beforeAll(async () => {
  // 在加载 react-dom 与依赖 use-context-selector 的组件前初始化 JSDOM，
  // 避免 React DOM 特性探测误判为旧版 IE 并触发 attachEvent/detachEvent 异常。
  dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/'
  });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
  vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement);
  vi.stubGlobal('FileList', dom.window.FileList);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const [reactDomClient, reactDomTestUtils, contextSelector, importContextMod, externalFileMod] =
    await Promise.all([
      import('react-dom/client'),
      import('react-dom/test-utils'),
      import('use-context-selector'),
      import('@/pageComponents/dataset/detail/Import/Context'),
      import('@/pageComponents/dataset/detail/Import/diffSource/ExternalFile')
    ]);

  createRootFn = reactDomClient.createRoot;
  simulate = reactDomTestUtils.Simulate;
  useContextFn = contextSelector.useContext;
  DatasetImportContext = importContextMod.DatasetImportContext;
  ExternalFileCollection = externalFileMod.default;
  extractFilenameFromExternalUrl = externalFileMod.extractFilenameFromExternalUrl;
});

afterAll(() => {
  vi.unstubAllGlobals();
  dom.window.close();
});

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
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(container);
    root = createRootFn(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('preserves manual filename and externalFileId on URL blur and enables Next for extensionless URLs', async () => {
    const setSources = vi.fn();
    const goToNext = vi.fn();

    const Harness = () => {
      const defaultImportContext = useContextFn(DatasetImportContext);
      return React.createElement(
        DatasetImportContext.Provider,
        {
          value: {
            ...defaultImportContext,
            activeStep: 0,
            sources: [],
            setSources,
            goToNext
          }
        },
        React.createElement(ExternalFileCollection)
      );
    };

    await act(async () => {
      root.render(React.createElement(Harness));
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
      simulate.change(id0);
      name0.value = 'manual.txt';
      simulate.change(name0);
    });
    await act(async () => {
      url0.value = 'https://example.invalid/api/doc/123';
      simulate.change(url0);
      simulate.blur(url0);
    });

    // 无扩展名 URL 也应实时启用“下一步”，且保留手填的 sourceName 与 externalFileId
    expect(nextBtn().disabled).toBe(false);
    expect(getRowInputs(0)[1].value).toBe('ext-001');
    expect(getRowInputs(0)[2].value).toBe('manual.txt');

    // Row 1（自动追加的空行）: 文件名留空时，填入带 query 的文件 URL 失焦自动填充干净文件名
    const [url1] = getRowInputs(1);
    await act(async () => {
      url1.value = 'https://example.invalid/docs/auto_fill.pdf?token=secret#p=1';
      simulate.change(url1);
      simulate.blur(url1);
    });
    expect(getRowInputs(1)[2].value).toBe('auto_fill.pdf');

    // 点击“下一步”，断言提交给 setSources 的三字段完整准确
    await act(async () => {
      simulate.click(nextBtn());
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
