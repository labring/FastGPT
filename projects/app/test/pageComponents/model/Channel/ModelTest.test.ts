import { ERROR_ENUM, ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { delay } from '@fastgpt/global/common/system/utils';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  testModel: vi.fn(),
  availableModels: [] as { modelId: string; model: string; name: string; provider: string }[],
  loadingModels: false,
  toast: vi.fn(),
  getModelProvider: vi.fn(() => ({ avatar: 'model/openai' }))
}));

vi.mock('@/web/core/ai/model/api', () => ({
  testModel: mocks.testModel
}));
vi.mock('@/web/core/ai/model/useModelConfig', () => ({
  useModelConfig: () => ({
    models: mocks.availableModels,
    loading: mocks.loadingModels,
    getModelProvider: mocks.getModelProvider
  })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (fn: (...args: any[]) => Promise<unknown>) => {
    const [loading, setLoading] = React.useState(false);
    const fnRef = React.useRef(fn);
    React.useEffect(() => {
      fnRef.current = fn;
    }, [fn]);
    const runAsync = React.useCallback(async (...args: any[]) => {
      setLoading(true);
      try {
        return await fnRef.current(...args);
      } finally {
        setLoading(false);
      }
    }, []);
    const run = React.useCallback(
      (...args: any[]) => {
        void runAsync(...args).catch(() => {});
      },
      [runAsync]
    );
    return { run, runAsync, loading };
  }
}));
vi.mock('@chakra-ui/react', () => ({
  Table: ({ children }: React.PropsWithChildren) => React.createElement('table', null, children),
  Thead: ({ children }: React.PropsWithChildren) => React.createElement('thead', null, children),
  Tbody: ({ children }: React.PropsWithChildren) => React.createElement('tbody', null, children),
  Tr: ({ children }: React.PropsWithChildren) => React.createElement('tr', null, children),
  Th: ({ children }: React.PropsWithChildren) => React.createElement('th', null, children),
  Td: ({ children }: React.PropsWithChildren) => React.createElement('td', null, children),
  Box: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children),
  Flex: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children),
  HStack: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children),
  Button: ({
    children,
    onClick,
    isLoading
  }: React.PropsWithChildren<{ onClick?: () => void; isLoading?: boolean }>) =>
    React.createElement('button', { 'data-loading': String(Boolean(isLoading)), onClick }, children)
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({
  default: ({ src }: { src?: string }) => React.createElement('img', { src })
}));
vi.mock('@fastgpt/web/components/common/Icon/button', () => ({
  default: ({ onClick }: { onClick?: () => void }) =>
    React.createElement('button', { 'data-testid': 'single-test', onClick }, 'single')
}));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/Tag/index', () => ({
  default: ({ children }: React.PropsWithChildren) => React.createElement('span', null, children)
}));
vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableLayout: ({
    renderHeader,
    renderBody
  }: {
    renderHeader: (ctx: { headerTableWidth: string }) => React.ReactNode;
    renderBody: () => React.ReactNode;
  }) => React.createElement('div', null, renderHeader({ headerTableWidth: '100%' }), renderBody())
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children, footer }: { children: React.ReactNode; footer?: React.ReactNode }) =>
    React.createElement('div', null, children, React.createElement('div', null, footer))
}));

import ModelTest from '@/pageComponents/model/Channel/ModelTest';

describe('Channel ModelTest auto-start', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.testModel.mockResolvedValue(undefined);
    mocks.loadingModels = false;
    mocks.availableModels = [
      { modelId: 'id-1', model: 'gpt-4o', name: 'GPT-4o', provider: 'OpenAI' },
      { modelId: 'id-2', model: 'qwen-plus', name: 'Qwen Plus', provider: 'Aliyun' }
    ];

    dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    container = dom.window.document.createElement('div');
    dom.window.document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      root.unmount();
    });
    dom.window.close();
    vi.unstubAllGlobals();
  });

  const renderModal = async (models: string[], modelMapping?: Record<string, string>) => {
    await act(async () => {
      root.render(
        React.createElement(ModelTest, {
          channelId: 12,
          models,
          modelMapping,
          channelType: 'system',
          onClose: vi.fn()
        })
      );
    });
  };

  it('automatically starts testing once models are ready, renders model ID and configured channel mapping verbatim, and allows manual re-test', async () => {
    const modelMapping = { 'gpt-4o': 'gpt-4o-upstream ' };
    mocks.loadingModels = true;
    await renderModal(['gpt-4o', 'qwen-plus'], modelMapping);
    expect(mocks.testModel).not.toHaveBeenCalled();

    mocks.loadingModels = false;
    await renderModal(['gpt-4o', 'qwen-plus'], modelMapping);
    expect(mocks.testModel).toHaveBeenCalledTimes(2);
    expect(mocks.testModel).toHaveBeenNthCalledWith(1, {
      modelId: 'id-1',
      channelId: 12,
      channelType: 'system'
    });
    expect(mocks.testModel).toHaveBeenNthCalledWith(2, {
      modelId: 'id-2',
      channelId: 12,
      channelType: 'system'
    });

    const headers = [...container.querySelectorAll('th')].map((th) => th.textContent?.trim());
    expect(headers).toEqual([
      'config_model:model.model_id',
      'config_model:channel_configured_mapping',
      'config_model:channel_status',
      ''
    ]);
    const bodyRows = [...container.querySelectorAll('tbody tr')].map((tr) =>
      [...tr.querySelectorAll('td')].slice(0, 2).map((td) => td.textContent)
    );
    expect(bodyRows).toEqual([
      ['gpt-4o', 'gpt-4o-upstream '],
      ['qwen-plus', 'qwen-plus']
    ]);

    // 重渲染不会重复触发自动测试。
    await renderModal(['gpt-4o', 'qwen-plus'], modelMapping);
    expect(mocks.testModel).toHaveBeenCalledTimes(2);

    // 点击底部按钮仍可手动重新批量测试。
    const startBtn = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('config_model:start_test')
    );
    await act(async () => {
      startBtn?.click();
    });
    expect(mocks.testModel).toHaveBeenCalledTimes(4);
  });

  it('skips auto-testing when the channel has no matched models', async () => {
    await renderModal([]);
    expect(mocks.testModel).not.toHaveBeenCalled();
  });

  it('paces 6 fast-returning models within the 5 QPS window and concurrency limit without false failures', async () => {
    vi.useFakeTimers();
    try {
      const sixModels = Array.from({ length: 6 }, (_, idx) => ({
        modelId: `id-${idx + 1}`,
        model: `model-${idx + 1}`,
        name: `Model ${idx + 1}`,
        provider: 'OpenAI'
      }));
      mocks.availableModels = sixModels;

      // 模拟服务端 1s 固定窗口 5 QPS 限流，并在 150ms 后快速返回。
      let windowExpiresAt = 0;
      let windowCount = 0;
      let activeCount = 0;
      let maxActiveCount = 0;
      const executedIds: string[] = [];

      mocks.testModel.mockImplementation(({ modelId }: { modelId: string }) => {
        const now = Date.now();
        if (now > windowExpiresAt) {
          windowExpiresAt = now + 1000;
          windowCount = 0;
        }
        windowCount++;
        if (windowCount > 5) {
          return Promise.reject(ERROR_ENUM.tooManyRequest);
        }

        executedIds.push(modelId);
        activeCount++;
        maxActiveCount = Math.max(maxActiveCount, activeCount);
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            activeCount--;
            resolve();
          }, 150);
        });
      });

      await renderModal(sixModels.map((item) => item.model));
      expect(mocks.testModel).toHaveBeenCalledTimes(5);
      expect(maxActiveCount).toBe(5);

      // 前 5 个模型 150ms 返回后，第 6 个模型应等待窗口开启而非立即撞上 429。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(mocks.testModel).toHaveBeenCalledTimes(5);

      // 推进到下个派发窗口并完成第 6 个请求。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1200);
      });

      expect(mocks.testModel).toHaveBeenCalledTimes(6);
      expect(executedIds).toEqual(sixModels.map((item) => item.modelId));
      expect(mocks.toast).not.toHaveBeenCalled();

      const statusLabels = [...container.querySelectorAll('tbody tr span')].map((el) =>
        el.textContent?.trim()
      );
      expect(statusLabels).toEqual(Array(6).fill('common:Success'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('requeues only the rejected rows when the first five requests reach the server late', async () => {
    vi.useFakeTimers();
    const models = Array.from({ length: 8 }, (_, i) => ({
      modelId: `id-${i}`,
      model: `model-${i}`,
      name: `Model ${i}`,
      provider: 'OpenAI'
    }));
    mocks.availableModels = models;
    const start = Date.now();
    const executed: string[] = [];
    mocks.testModel.mockImplementation(async ({ modelId }: { modelId: string }) => {
      // 首批在 400ms 才进入服务端窗口，1100ms 派发的后三项全部被挡在模型调用之前。
      if (Date.now() - start < 400) await delay(400);
      if (Date.now() - start < 1400 && executed.length >= 5) {
        await delay(modelId === 'id-7' ? 300 : 50);
        throw ERROR_RESPONSE[ERROR_ENUM.tooManyRequest];
      }
      executed.push(modelId);
    });

    await renderModal(models.map((item) => item.model));
    await act(() => vi.advanceTimersByTimeAsync(2400));
    // 最后一条限流响应在 1400ms 返回，同一弹窗内的重试都要等新的派发窗口。
    expect(mocks.testModel).toHaveBeenCalledTimes(8);
    expect(container.querySelectorAll('tbody tr span')[5].textContent).toBe(
      'config_model:waiting_test'
    );
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(mocks.testModel).toHaveBeenCalledTimes(11);
    expect(executed.sort()).toEqual(models.map((item) => item.modelId));
    expect([...container.querySelectorAll('tbody tr span')].map((el) => el.textContent)).toEqual(
      Array(8).fill('common:Success')
    );
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('retries a member limit only once and never replays a provider 429', async () => {
    vi.useFakeTimers();
    mocks.testModel
      .mockRejectedValueOnce({ code: 429, statusText: 'error', message: 'upstream' })
      .mockRejectedValue(ERROR_RESPONSE[ERROR_ENUM.tooManyRequest]);
    await renderModal(['gpt-4o', 'qwen-plus']);
    await act(() => vi.advanceTimersByTimeAsync(3300));
    expect(mocks.testModel.mock.calls.map(([query]) => query.modelId)).toEqual([
      'id-1',
      'id-2',
      'id-2'
    ]);
    expect(mocks.toast).toHaveBeenCalledTimes(1);
    expect([...container.querySelectorAll('tbody tr span')].map((el) => el.textContent)).toEqual([
      'common:failed',
      'common:failed'
    ]);
  });

  it('cancels the pending retry when the modal closes during cooldown', async () => {
    vi.useFakeTimers();
    mocks.testModel.mockRejectedValueOnce(ERROR_RESPONSE[ERROR_ENUM.tooManyRequest]);
    await renderModal(['gpt-4o']);
    expect(container.querySelector('tbody tr span')?.textContent).toBe('config_model:waiting_test');
    await act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    await act(() => vi.advanceTimersByTimeAsync(2200));
    expect(mocks.testModel).toHaveBeenCalledTimes(1);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('cancels queued model tests when the modal unmounts mid-batch', async () => {
    vi.useFakeTimers();
    try {
      const sevenModels = Array.from({ length: 7 }, (_, idx) => ({
        modelId: `cancel-id-${idx + 1}`,
        model: `cancel-model-${idx + 1}`,
        name: `Cancel Model ${idx + 1}`,
        provider: 'OpenAI'
      }));
      mocks.availableModels = sevenModels;
      mocks.testModel.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 100);
          })
      );

      await renderModal(sevenModels.map((item) => item.model));
      expect(mocks.testModel).toHaveBeenCalledTimes(5);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      // 第 6、7 个模型正在等待下一派发窗口；此时卸载弹窗应立即取消剩余派发。
      await act(async () => {
        root.unmount();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(mocks.testModel).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for the next rate-limit slot when immediately re-testing a single row after 5 fast models finish', async () => {
    vi.useFakeTimers();
    try {
      const fiveModels = Array.from({ length: 5 }, (_, idx) => ({
        modelId: `retest-id-${idx + 1}`,
        model: `retest-model-${idx + 1}`,
        name: `Retest Model ${idx + 1}`,
        provider: 'OpenAI'
      }));
      mocks.availableModels = fiveModels;

      let windowExpiresAt = 0;
      let windowCount = 0;
      const executedIds: string[] = [];

      mocks.testModel.mockImplementation(({ modelId }: { modelId: string }) => {
        const now = Date.now();
        if (now > windowExpiresAt) {
          windowExpiresAt = now + 1000;
          windowCount = 0;
        }
        windowCount++;
        if (windowCount > 5) {
          return Promise.reject(ERROR_ENUM.tooManyRequest);
        }
        executedIds.push(modelId);
        return new Promise<void>((resolve) => {
          setTimeout(resolve, 150);
        });
      });

      await renderModal(fiveModels.map((item) => item.model));
      expect(mocks.testModel).toHaveBeenCalledTimes(5);

      // 首批 5 个模型 150ms 完成，立即在 210ms 点击首行单行复测按钮。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(210);
      });
      const firstRowButton = container.querySelector<HTMLButtonElement>(
        'button[data-testid="single-test"]'
      );
      expect(firstRowButton).not.toBeNull();

      await act(async () => {
        firstRowButton?.click();
      });
      // 额度未恢复前，首行应处于等待态而非立刻发出第 6 次请求命中 429。
      expect(mocks.testModel).toHaveBeenCalledTimes(5);
      expect(container.querySelector('tbody tr span')?.textContent?.trim()).toBe(
        'config_model:waiting_test'
      );

      // 推进跨过 1.1s 派发窗口并完成复测，首行应执行第 6 次探测并保持成功。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });
      expect(mocks.testModel).toHaveBeenCalledTimes(6);
      expect(executedIds).toEqual([...fiveModels.map((item) => item.modelId), 'retest-id-1']);
      expect(container.querySelector('tbody tr span')?.textContent?.trim()).toBe('common:Success');
    } finally {
      vi.useRealTimers();
    }
  });
});
