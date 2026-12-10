import DetailModal from '@/pageComponents/app/evaluation/DetailModal';
import { EvaluationStatusEnum } from '@fastgpt/global/core/app/evaluation/constants';
import type { evaluationType, listEvalItemsItem } from '@fastgpt/global/core/app/evaluation/type';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  detail: vi.fn(),
  items: [] as listEvalItemsItem[],
  pollingIntervals: [] as Array<number | undefined>,
  updateEvalItem: vi.fn()
}));
vi.mock('@/web/core/ai/model/useModelSummary', () => ({ useModelSummary: mocks.detail }));
vi.mock('@/web/core/app/api/evaluation', () => ({
  deleteEvalItem: vi.fn(),
  getEvalItemsList: vi.fn(),
  retryEvalItem: vi.fn(),
  updateEvalItem: mocks.updateEvalItem
}));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (fn: (...args: unknown[]) => unknown) => ({
    runAsync: (...args: unknown[]) => fn(...args),
    loading: false
  })
}));
vi.mock('@fastgpt/web/hooks/usePagination', () => ({
  usePagination: (_fn: unknown, options?: { pollingInterval?: number }) => {
    mocks.pollingIntervals.push(options?.pollingInterval);
    return {
      data: mocks.items,
      Pagination: () => null,
      pageSize: 10,
      total: mocks.items.length,
      getData: vi.fn()
    };
  }
}));
vi.mock('@fastgpt/web/components/common/MyModal', () => ({
  default: ({ children }: { children: React.ReactNode }) => children
}));
vi.mock('@chakra-ui/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@chakra-ui/react')>()),
  ModalBody: ({ children }: { children: React.ReactNode }) => children
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyPopover/PopoverConfirm', () => ({
  default: ({ Trigger }: { Trigger: React.ReactNode }) => Trigger
}));

const buildEvalDetail = (evalModelId?: string): evaluationType => ({
  _id: 'eval',
  name: 'Evaluation',
  appId: 'app-1',
  appAvatar: '',
  appName: 'App',
  executorAvatar: '',
  executorName: 'User',
  createTime: new Date(),
  evalModelId,
  evalModel: 'old-name',
  completedCount: 0,
  errorCount: 0,
  totalCount: mocks.items.length
});

describe('evaluation model display', () => {
  beforeEach(() => {
    mocks.detail.mockReset().mockReturnValue({ loading: false, error: false });
    mocks.items = [];
    mocks.pollingIntervals = [];
    mocks.updateEvalItem.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const render = (evalModelId?: string) =>
    renderToStaticMarkup(
      React.createElement(DetailModal, {
        evalDetail: buildEvalDetail(evalModelId),
        onClose: vi.fn(),
        fetchEvalList: vi.fn()
      })
    );
  it('shows unconfigured instead of looking up a default or legacy model', () => {
    const html = render();
    expect(mocks.detail).toHaveBeenCalledWith({ modelId: undefined });
    expect(html).toContain('common:not_model_config');
    expect(html).not.toContain('old-name');
  });
  it.each(['active', 'disabled', 'deleted', 'forbidden'])(
    'reuses selector status display for %s',
    (status) => {
      mocks.detail.mockReturnValue({
        loading: false,
        error: false,
        detail: { modelId: 'id', name: 'Selected model', status }
      });
      const html = render('id');
      expect(html).toContain(
        status === 'active'
          ? 'Selected model'
          : status === 'deleted'
            ? 'common:model_delisted'
            : status === 'disabled'
              ? 'common:model_disabled'
              : 'common:model_forbidden'
      );
    }
  );

  it('prioritizes unknown status over errorMessage to render neutral label and disable polling and mutations', async () => {
    mocks.items = [
      {
        evalItemId: 'item-unknown-err',
        evalId: 'eval',
        question: 'Unknown status item',
        expectedResponse: 'Expected',
        response: 'Actual',
        retry: 0,
        status: undefined,
        errorMessage: 'Future worker error detail'
      }
    ];

    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const rafQueue: Array<FrameRequestCallback> = [];
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      IS_REACT_ACT_ENVIRONMENT: true
    });
    dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    dom.window.cancelAnimationFrame = () => {};

    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          React.createElement(DetailModal, {
            evalDetail: buildEvalDetail('id'),
            onClose: vi.fn(),
            fetchEvalList: vi.fn()
          })
        );
      });
      await act(async () => {
        for (const cb of rafQueue) cb(0);
      });

      const html = container.innerHTML;
      expect(html).toContain('common:UnKnow');
      expect(html).not.toContain('dashboard_evaluation:error');
      expect(html).toContain('Future worker error detail');
      expect(container.querySelector('[aria-label="edit"]')).toBeNull();
      expect(container.querySelector('[aria-label="restroe"]')).toBeNull();
      expect(container.querySelector('[aria-label="delete"]')).toBeNull();
      expect(mocks.pollingIntervals.at(-1)).toBe(0);
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
      Object.assign(globalThis, { window: prevWindow, document: prevDocument });
    }
  });

  it('keeps error status badge, polling, and action buttons for known status items with errorMessage', async () => {
    mocks.items = [
      {
        evalItemId: 'item-known-err',
        evalId: 'eval',
        question: 'Known status error item',
        expectedResponse: 'Expected',
        response: '',
        retry: 0,
        status: EvaluationStatusEnum.completed,
        errorMessage: 'Timeout error'
      }
    ];

    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const rafQueue: Array<FrameRequestCallback> = [];
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      IS_REACT_ACT_ENVIRONMENT: true
    });
    dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    dom.window.cancelAnimationFrame = () => {};

    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          React.createElement(DetailModal, {
            evalDetail: buildEvalDetail('id'),
            onClose: vi.fn(),
            fetchEvalList: vi.fn()
          })
        );
      });
      await act(async () => {
        for (const cb of rafQueue) cb(0);
      });

      const html = container.innerHTML;
      expect(html).toContain('dashboard_evaluation:error');
      expect(container.querySelector('[aria-label="edit"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="restroe"]')).not.toBeNull();
      expect(container.querySelector('[aria-label="delete"]')).not.toBeNull();
      expect(mocks.pollingIntervals.at(-1)).toBe(10000);
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
      Object.assign(globalThis, { window: prevWindow, document: prevDocument });
    }
  });

  it('exits edit mode and prevents saving item A payload onto unknown-status item B after pagination replaces the selected slot', async () => {
    const itemA: listEvalItemsItem = {
      evalItemId: 'item-a-queuing',
      evalId: 'eval',
      question: 'Question A',
      expectedResponse: 'Answer A',
      response: '',
      retry: 0,
      status: EvaluationStatusEnum.queuing
    };
    const itemBUnknown: listEvalItemsItem = {
      evalItemId: 'item-b-unknown',
      evalId: 'eval',
      question: 'Question B',
      expectedResponse: 'Answer B',
      response: '',
      retry: 0,
      status: undefined
    };
    mocks.items = [itemA];

    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;
    const rafQueue: Array<FrameRequestCallback> = [];
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: true
    });
    dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    dom.window.cancelAnimationFrame = () => {};

    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);
    const renderModal = () =>
      React.createElement(DetailModal, {
        evalDetail: buildEvalDetail('id'),
        onClose: vi.fn(),
        fetchEvalList: vi.fn()
      });
    try {
      await act(async () => {
        root.render(renderModal());
      });

      // 1. 进入排队项 A 的编辑态，Save 按钮可见
      const editBtn = container.querySelector<HTMLButtonElement>('[aria-label="edit"]');
      expect(editBtn).not.toBeNull();
      await act(async () => {
        editBtn!.click();
      });
      const saveBtnBeforePage = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('common:Save')
      );
      expect(saveBtnBeforePage).not.toBeUndefined();

      // 2. 翻页后同一索引槽位变为未知状态项 B -> 自动退出编辑态、隐藏 Save 与编辑按钮，绝不向 B 发起更新请求
      mocks.items = [itemBUnknown];
      await act(async () => {
        root.render(renderModal());
      });

      const saveBtnAfterPage = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('common:Save')
      );
      expect(saveBtnAfterPage).toBeUndefined();
      expect(container.querySelector('[aria-label="edit"]')).toBeNull();
      expect(container.innerHTML).toContain('common:UnKnow');
      expect(mocks.updateEvalItem).not.toHaveBeenCalled();

      // 3. 同一记录在轮询中变为未知态后立即收敛编辑态，后续再变回可编辑态时不会意外自动复开
      mocks.items = [itemA];
      await act(async () => {
        root.render(renderModal());
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="edit"]')!.click();
      });
      mocks.items = [{ ...itemA, status: undefined }];
      await act(async () => {
        root.render(renderModal());
      });
      expect(
        Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('common:Save')
        )
      ).toBeUndefined();
      mocks.items = [itemA];
      await act(async () => {
        root.render(renderModal());
      });
      expect(
        Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('common:Save')
        )
      ).toBeUndefined();
      expect(container.querySelector('[aria-label="edit"]')).not.toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
      Object.assign(globalThis, {
        window: prevWindow,
        document: prevDocument,
        HTMLElement: prevHTMLElement
      });
    }
  });

  it('resets form fields and variables when starting edit on item B after previously editing item A', async () => {
    const itemA: listEvalItemsItem = {
      evalItemId: 'item-a-queuing',
      evalId: 'eval',
      question: 'Question A',
      expectedResponse: 'Answer A',
      globalVariables: { varA: 'valueA' },
      response: '',
      retry: 0,
      status: EvaluationStatusEnum.queuing
    };
    const itemB: listEvalItemsItem = {
      evalItemId: 'item-b-queuing',
      evalId: 'eval',
      question: 'Question B',
      expectedResponse: 'Answer B',
      globalVariables: { varB: 'valueB' },
      response: '',
      retry: 0,
      status: EvaluationStatusEnum.queuing
    };
    const itemCNoVars: listEvalItemsItem = {
      evalItemId: 'item-c-queuing',
      evalId: 'eval',
      question: 'Question C',
      expectedResponse: 'Answer C',
      response: '',
      retry: 0,
      status: EvaluationStatusEnum.queuing
    };
    mocks.items = [itemA];

    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;
    const prevHTMLInputElement = globalThis.HTMLInputElement;
    const prevHTMLTextAreaElement = globalThis.HTMLTextAreaElement;
    const rafQueue: Array<FrameRequestCallback> = [];
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      IS_REACT_ACT_ENVIRONMENT: true
    });
    dom.window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    dom.window.cancelAnimationFrame = () => {};

    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);
    const renderModal = () =>
      React.createElement(DetailModal, {
        evalDetail: buildEvalDetail('id'),
        onClose: vi.fn(),
        fetchEvalList: vi.fn()
      });
    try {
      await act(async () => {
        root.render(renderModal());
      });

      // 1. 开始编辑项 A，修改 A 的输入框脏值并注册变量 varA
      const editBtnA = container.querySelector<HTMLButtonElement>('[aria-label="edit"]');
      expect(editBtnA).not.toBeNull();
      await act(async () => {
        editBtnA!.click();
      });
      const inputVarA = container.querySelector<HTMLInputElement>('input[name="variables.varA"]');
      const textareaQuestionA = container.querySelector<HTMLTextAreaElement>(
        'textarea[name="question"]'
      );
      expect(inputVarA).not.toBeNull();
      expect(textareaQuestionA).not.toBeNull();
      await act(async () => {
        inputVarA!.value = 'Dirty varA';
        inputVarA!.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        textareaQuestionA!.value = 'Dirty Question A';
        textareaQuestionA!.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });

      // 2. 翻页至另一个可编辑项 B，退出旧编辑态并执行下一帧清理
      mocks.items = [itemB];
      await act(async () => {
        root.render(renderModal());
      });
      await act(async () => {
        for (const cb of rafQueue.splice(0)) cb(0);
      });
      expect(
        Array.from(container.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('common:Save')
        )
      ).toBeUndefined();

      // 3. 点击编辑 B 并保存：提交正文必须为 B 的完整字段且不含 A 的脏值或旧变量
      const editBtnB = container.querySelector<HTMLButtonElement>('[aria-label="edit"]');
      expect(editBtnB).not.toBeNull();
      await act(async () => {
        editBtnB!.click();
      });

      const saveBtnB = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('common:Save')
      );
      expect(saveBtnB).not.toBeUndefined();
      await act(async () => {
        saveBtnB!.click();
      });

      expect(mocks.updateEvalItem).toHaveBeenCalledTimes(1);
      expect(mocks.updateEvalItem).toHaveBeenCalledWith({
        evalItemId: 'item-b-queuing',
        question: 'Question B',
        expectedResponse: 'Answer B',
        variables: { varB: 'valueB' }
      });

      // 4. 翻页至无全局变量的项 C，编辑并保存：不得残留 B 的 variables 字段
      mocks.updateEvalItem.mockClear();
      mocks.items = [itemCNoVars];
      await act(async () => {
        root.render(renderModal());
      });
      const editBtnC = container.querySelector<HTMLButtonElement>('[aria-label="edit"]');
      expect(editBtnC).not.toBeNull();
      await act(async () => {
        editBtnC!.click();
      });
      const saveBtnC = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('common:Save')
      );
      expect(saveBtnC).not.toBeUndefined();
      await act(async () => {
        saveBtnC!.click();
      });

      expect(mocks.updateEvalItem).toHaveBeenCalledTimes(1);
      expect(mocks.updateEvalItem).toHaveBeenCalledWith({
        evalItemId: 'item-c-queuing',
        question: 'Question C',
        expectedResponse: 'Answer C'
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
      Object.assign(globalThis, {
        window: prevWindow,
        document: prevDocument,
        HTMLElement: prevHTMLElement,
        HTMLInputElement: prevHTMLInputElement,
        HTMLTextAreaElement: prevHTMLTextAreaElement
      });
    }
  });
});
