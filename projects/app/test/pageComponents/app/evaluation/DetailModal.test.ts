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
  post: vi.fn(),
  items: [] as listEvalItemsItem[],
  pollingIntervals: [] as Array<number | undefined>,
  getData: vi.fn(),
  deleteEvalItem: vi.fn(),
  retryEvalItem: vi.fn(),
  updateEvalItem: vi.fn(),
  toast: vi.fn()
}));
vi.mock('@/web/core/ai/model/useModelSummary', () => ({ useModelSummary: mocks.detail }));
vi.mock('@/web/common/system/utils', () => ({ fetchApiResponse: mocks.post }));
vi.mock('@/web/core/app/api/evaluation', () => ({
  deleteEvalItem: mocks.deleteEvalItem,
  getEvalItemsList: vi.fn(),
  retryEvalItem: mocks.retryEvalItem,
  updateEvalItem: mocks.updateEvalItem
}));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/components/common/Pagination', () => ({ default: () => null }));
vi.mock('@fastgpt/web/hooks/usePagination', () => ({
  usePagination: (_fn: unknown, options?: { pollingInterval?: number }) => {
    mocks.pollingIntervals.push(options?.pollingInterval);
    return {
      data: mocks.items,
      paginationProps: {},
      pageSize: 10,
      total: mocks.items.length,
      getData: mocks.getData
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
  default: ({ Trigger, onConfirm }: { Trigger: React.ReactNode; onConfirm?: () => void }) =>
    React.createElement(
      React.Fragment,
      null,
      Trigger,
      React.createElement('button', {
        type: 'button',
        'data-testid': 'confirm-delete',
        onClick: onConfirm
      })
    )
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
    mocks.getData.mockReset();
    mocks.deleteEvalItem.mockReset().mockResolvedValue(undefined);
    mocks.retryEvalItem.mockReset().mockResolvedValue(undefined);
    mocks.updateEvalItem.mockReset().mockResolvedValue(undefined);
    mocks.toast.mockReset();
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
  it('handles a rejected export once and restores the button for retry', async () => {
    const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const root = createRoot(document.querySelector('main')!);
    mocks.post.mockRejectedValueOnce(new Error('denied'));
    try {
      await act(async () => {
        root.render(
          React.createElement(DetailModal, {
            evalDetail: buildEvalDetail(),
            onClose: vi.fn(),
            fetchEvalList: vi.fn()
          })
        );
      });
      const button = Array.from(document.querySelectorAll('button')).find((item) =>
        item.textContent?.includes('dashboard_evaluation:export')
      )!;
      await act(async () => button.click());
      expect(mocks.post).toHaveBeenCalledExactlyOnceWith({
        url: '/api/proApi/core/app/evaluation/exportItems/getDownloadTicket',
        body: expect.objectContaining({ evalId: 'eval' })
      });
      expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({ status: 'error', title: 'denied' });
      expect(document.querySelector('iframe')).toBeNull();
      expect(button.disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
      dom.window.close();
      vi.unstubAllGlobals();
    }
  });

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

  it('refreshes both detail items and outer eval list when switching items before save, retry, or delete completes', async () => {
    const itemA: listEvalItemsItem = {
      evalItemId: 'item-a-error',
      evalId: 'eval',
      question: 'Row A Question',
      expectedResponse: 'Answer A',
      response: '',
      retry: 0,
      status: EvaluationStatusEnum.completed,
      errorMessage: 'upstream failed'
    };
    const itemB: listEvalItemsItem = {
      evalItemId: 'item-b-completed',
      evalId: 'eval',
      question: 'Row B Question',
      expectedResponse: 'Answer B',
      response: 'ok',
      retry: 0,
      status: EvaluationStatusEnum.completed
    };
    mocks.items = [itemA, itemB];
    const fetchEvalList = vi.fn();

    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;
    const prevHTMLInputElement = globalThis.HTMLInputElement;
    const prevHTMLTextAreaElement = globalThis.HTMLTextAreaElement;
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
      IS_REACT_ACT_ENVIRONMENT: true
    });
    dom.window.requestAnimationFrame = () => 0;
    dom.window.cancelAnimationFrame = () => {};

    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);
    const clickRowByText = async (text: string) => {
      const target = Array.from(container.querySelectorAll('div')).find(
        (el) =>
          el.textContent?.includes(text) &&
          el.style.cursor !== undefined &&
          el.getAttribute('class')
      );
      // 左侧列表行通过点击含题干的元素冒泡触发 onClick
      const leaf = Array.from(container.querySelectorAll('div')).find(
        (el) => el.childElementCount === 0 && el.textContent === text
      );
      expect(leaf ?? target).not.toBeUndefined();
      await act(async () => {
        (leaf ?? target)!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      });
    };

    try {
      await act(async () => {
        root.render(
          React.createElement(DetailModal, {
            evalDetail: buildEvalDetail('id'),
            onClose: vi.fn(),
            fetchEvalList
          })
        );
      });

      const createDeferred = () => {
        let resolve!: () => void;
        const promise = new Promise<void>((r) => {
          resolve = r;
        });
        return { promise, resolve };
      };

      // 1. 保存 A 挂起 -> 切到 B（卸载 A 的表单面板）-> 保存完成 -> 两个列表均刷新
      const saveDeferred = createDeferred();
      mocks.updateEvalItem.mockImplementationOnce(() => saveDeferred.promise);
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="edit"]')!.click();
      });
      const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('common:Save')
      );
      await act(async () => {
        saveBtn!.click();
      });
      await clickRowByText('Row B Question');
      await act(async () => {
        saveDeferred.resolve();
        await saveDeferred.promise;
      });
      expect(mocks.updateEvalItem).toHaveBeenCalledTimes(1);
      expect(mocks.getData).toHaveBeenCalledTimes(1);
      expect(fetchEvalList).toHaveBeenCalledTimes(1);

      // 2. 切回 A 发起重试挂起 -> 切到 B -> 重试完成 -> 两个列表均刷新
      await clickRowByText('Row A Question');
      const retryDeferred = createDeferred();
      mocks.retryEvalItem.mockImplementationOnce(() => retryDeferred.promise);
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[aria-label="restroe"]')!.click();
      });
      await clickRowByText('Row B Question');
      await act(async () => {
        retryDeferred.resolve();
        await retryDeferred.promise;
      });
      expect(mocks.retryEvalItem).toHaveBeenCalledTimes(1);
      expect(mocks.getData).toHaveBeenCalledTimes(2);
      expect(fetchEvalList).toHaveBeenCalledTimes(2);

      // 3. 切回 A 确认删除挂起 -> 切到 B -> 删除完成 -> 两个列表均刷新
      await clickRowByText('Row A Question');
      const deleteDeferred = createDeferred();
      mocks.deleteEvalItem.mockImplementationOnce(() => deleteDeferred.promise);
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="confirm-delete"]')!.click();
      });
      await clickRowByText('Row B Question');
      await act(async () => {
        deleteDeferred.resolve();
        await deleteDeferred.promise;
      });
      expect(mocks.deleteEvalItem).toHaveBeenCalledTimes(1);
      expect(mocks.getData).toHaveBeenCalledTimes(3);
      expect(fetchEvalList).toHaveBeenCalledTimes(3);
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
