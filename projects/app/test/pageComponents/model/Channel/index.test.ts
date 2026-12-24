import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { ChakraProvider } from '@chakra-ui/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProviderMetasResponse,
  ChannelListItem
} from '@fastgpt/global/openapi/core/ai/model/channel/api';
import { ChannelStatusEnum } from '@fastgpt/global/core/ai/model/channel';
import { getChannelProviders } from '@/web/core/ai/model/channel';

const mocks = vi.hoisted(() => ({
  metadata: {} as ProviderMetasResponse,
  list: [] as ChannelListItem[],
  loading: false,
  toast: vi.fn(),
  postBatchUpdateChannelStatus: vi.fn(),
  refresh: vi.fn()
}));
vi.mock('@/web/core/ai/model/channel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/web/core/ai/model/channel')>()),
  postBatchUpdateChannelStatus: mocks.postBatchUpdateChannelStatus
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params && 'count' in params ? `${key}:${String(params.count)}` : key,
    i18n: { language: 'zh-CN' }
  })
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: { username: 'member' } })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (request: unknown) => ({
    data: request === getChannelProviders ? mocks.metadata : undefined,
    loading: request === getChannelProviders && mocks.loading,
    runAsync: vi.fn()
  })
}));
vi.mock('@fastgpt/web/components/common/Pagination', () => ({ default: () => null }));
vi.mock('@fastgpt/web/hooks/usePagination', () => ({
  usePagination: (_fn: unknown, options?: { params?: { search?: string } }) => {
    const search = options?.params?.search?.toLowerCase();
    const filtered = search
      ? mocks.list.filter((item) => item.name.toLowerCase().includes(search))
      : mocks.list;
    return {
      data: filtered,
      total: filtered.length,
      pageSize: 20,
      refresh: mocks.refresh,
      isLoading: false
    };
  }
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({ openConfirm: vi.fn(), ConfirmModal: () => null })
}));
vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableLayout: ({
    renderBody,
    footer
  }: {
    renderBody: () => React.ReactNode;
    footer?: React.ReactNode;
  }) => React.createElement(React.Fragment, null, renderBody(), footer)
}));
vi.mock('@fastgpt/web/components/common/MyBox', () => ({
  default: ({ children, isLoading }: { children: React.ReactNode; isLoading: boolean }) =>
    React.createElement('div', { 'data-loading': isLoading }, children)
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({
  default: ({ src }: { src: string }) => React.createElement('img', { src })
}));
vi.mock('@fastgpt/web/components/common/Icon/button', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Input/NumberInput', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Input/SearchInput', () => ({
  default: ({
    value,
    onChange
  }: {
    value?: string;
    onChange?: React.ChangeEventHandler<HTMLInputElement>;
  }) =>
    React.createElement('input', {
      'data-testid': 'channel-search',
      value,
      onChange,
      onInput: onChange
    })
}));
vi.mock('@/components/core/ai/ModelTabHeader', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children)
}));

import ChannelTable from '@/pageComponents/model/Channel';

describe('ChannelTable protocol display', () => {
  beforeEach(() => {
    mocks.loading = false;
    mocks.toast.mockReset();
    mocks.postBatchUpdateChannelStatus.mockReset().mockResolvedValue(undefined);
    mocks.refresh.mockReset();
    mocks.metadata = {
      1: {
        name: 'Upstream',
        displayName: { en: 'Protocol', 'zh-CN': '渠道协议' },
        avatar: 'protocol.svg',
        defaultBaseUrl: '',
        keyHelp: '',
        canCreate: false
      },
      2: { name: 'Name Only', defaultBaseUrl: '', keyHelp: '', canCreate: false }
    };
    mocks.list = [1, 2, 99].map((type) => ({
      id: type,
      type,
      name: `Channel ${type}`,
      models: [],
      status: 1,
      priority: 1,
      relatedModelCount: 0
    }));
  });

  const render = (channelType: 'system' | 'team') =>
    renderToStaticMarkup(
      React.createElement(
        ChakraProvider,
        null,
        React.createElement(ChannelTable, { Tab: null, channelType })
      )
    );

  it.each(['system', 'team'] as const)(
    'renders %s channel protocols from metadata with legacy and unknown-type fallbacks',
    (channelType) => {
      const html = render(channelType);
      expect(html).toContain('渠道协议');
      expect(html).toContain('protocol.svg');
      expect(html).toContain('Name Only');
      expect(html).toContain('Invalid provider');
      expect(html).toContain('model/huggingface');
    }
  );

  it('waits for metadata even when the channel list has finished loading', () => {
    mocks.loading = true;
    expect(render('team')).toContain('data-loading="true"');
  });

  it('renders neutral unknown status tag without interactive switch for ChannelStatusUnknown while keeping switches for known statuses', () => {
    mocks.list = [
      {
        id: 1,
        type: 1,
        name: 'Enabled Channel',
        models: [],
        status: ChannelStatusEnum.ChannelStatusEnabled,
        priority: 1,
        relatedModelCount: 0
      },
      {
        id: 2,
        type: 1,
        name: 'Disabled Channel',
        models: [],
        status: ChannelStatusEnum.ChannelStatusDisabled,
        priority: 1,
        relatedModelCount: 0
      },
      {
        id: 3,
        type: 1,
        name: 'Unknown Channel',
        models: [],
        status: ChannelStatusEnum.ChannelStatusUnknown,
        priority: 1,
        relatedModelCount: 0
      }
    ];

    const html = render('system');
    expect(html).toContain('config_model:channel_status_unknown');
    // 仅已知的 2 行渲染 Switch，未知状态行不渲染可切换开关
    const switchMatches = html.match(/class="chakra-switch__input"/g) ?? [];
    expect(switchMatches).toHaveLength(2);
  });

  it('excludes ChannelStatusUnknown rows from batch status updates across refresh and search hiding while aligning toast count', async () => {
    const knownChannel: ChannelListItem = {
      id: 1,
      type: 1,
      name: 'Known Disabled Channel',
      models: [],
      status: ChannelStatusEnum.ChannelStatusDisabled,
      priority: 1,
      relatedModelCount: 0
    };
    const unknownChannel: ChannelListItem = {
      id: 2,
      type: 1,
      name: 'Unknown Channel',
      models: [],
      status: ChannelStatusEnum.ChannelStatusUnknown,
      priority: 1,
      relatedModelCount: 0
    };
    mocks.list = [knownChannel, unknownChannel];

    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;
    const prevHTMLInputElement = globalThis.HTMLInputElement;
    const prevRAF = globalThis.requestAnimationFrame;
    const prevCAF = globalThis.cancelAnimationFrame;
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      HTMLInputElement: dom.window.HTMLInputElement,
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        cb(0);
        return 0;
      },
      cancelAnimationFrame: () => {},
      IS_REACT_ACT_ENVIRONMENT: true
    });

    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);
    const renderTable = () =>
      React.createElement(
        ChakraProvider,
        null,
        React.createElement(ChannelTable, { Tab: null, channelType: 'system' })
      );
    const findRowCheckboxByName = (name: string) => {
      const row = Array.from(container.querySelectorAll('tbody tr')).find((tr) =>
        tr.textContent?.includes(name)
      );
      return row?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;
    };
    const findBatchButton = (key: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(key));
    const setSearchValue = async (next: string) => {
      const input = container.querySelector<HTMLInputElement>('[data-testid="channel-search"]');
      expect(input).not.toBeNull();
      const setter = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        'value'
      )?.set;
      await act(async () => {
        setter?.call(input, next);
        input!.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        input!.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      });
    };

    try {
      // 1. 真实多选勾选已知停用渠道 1 + 未知渠道 2：批量启用仅提交 ID=1，toast 计数为 1
      await act(async () => {
        root.render(renderTable());
      });
      await act(async () => {
        findRowCheckboxByName('Known Disabled Channel')!.click();
        findRowCheckboxByName('Unknown Channel')!.click();
      });

      const batchEnableBtn = findBatchButton('config_model:channel.batch_enable');
      expect(batchEnableBtn).not.toBeUndefined();
      expect(batchEnableBtn!.disabled).toBe(false);

      await act(async () => {
        batchEnableBtn!.click();
      });

      expect(mocks.postBatchUpdateChannelStatus).toHaveBeenCalledTimes(1);
      expect(mocks.postBatchUpdateChannelStatus).toHaveBeenCalledWith({
        ids: [1],
        status: 1,
        channelType: 'system'
      });
      expect(mocks.toast).toHaveBeenCalledWith({
        status: 'success',
        title: 'config_model:channel.batch_status_enabled:1'
      });

      // 2. 仅勾选未知渠道 2：批量启用与禁用按钮均禁用，点击零请求
      mocks.postBatchUpdateChannelStatus.mockClear();
      await act(async () => {
        findRowCheckboxByName('Unknown Channel')!.click();
      });
      expect(findBatchButton('config_model:channel.batch_enable')?.disabled).toBe(true);
      expect(findBatchButton('config_model:channel.batch_disable')?.disabled).toBe(true);
      await act(async () => {
        findBatchButton('config_model:channel.batch_enable')?.click();
        findBatchButton('config_model:channel.batch_disable')?.click();
      });
      expect(mocks.postBatchUpdateChannelStatus).not.toHaveBeenCalled();

      // 取消勾选渠道 2，进入搜索隐藏场景
      await act(async () => {
        findRowCheckboxByName('Unknown Channel')!.click();
      });

      // 3. 勾选停用态渠道 27 -> 列表刷新后渠道 27 变为未知态 -> 按钮禁用且零请求
      const channel27Disabled: ChannelListItem = {
        id: 27,
        type: 1,
        name: 'Channel 27',
        models: [],
        status: ChannelStatusEnum.ChannelStatusDisabled,
        priority: 1,
        relatedModelCount: 0
      };
      const channel28Disabled: ChannelListItem = {
        id: 28,
        type: 1,
        name: 'Channel 28',
        models: [],
        status: ChannelStatusEnum.ChannelStatusDisabled,
        priority: 1,
        relatedModelCount: 0
      };
      mocks.list = [channel27Disabled, channel28Disabled];
      await act(async () => {
        root.render(renderTable());
      });
      await act(async () => {
        findRowCheckboxByName('Channel 27')!.click();
      });
      expect(findBatchButton('config_model:channel.batch_enable')?.disabled).toBe(false);

      // 刷新列表：渠道 27 变为未知态
      mocks.list = [
        { ...channel27Disabled, status: ChannelStatusEnum.ChannelStatusUnknown },
        channel28Disabled
      ];
      await act(async () => {
        root.render(renderTable());
      });
      expect(findBatchButton('config_model:channel.batch_enable')?.disabled).toBe(true);
      expect(findBatchButton('config_model:channel.batch_disable')?.disabled).toBe(true);
      await act(async () => {
        findBatchButton('config_model:channel.batch_enable')?.click();
        findBatchButton('config_model:channel.batch_disable')?.click();
      });
      expect(mocks.postBatchUpdateChannelStatus).not.toHaveBeenCalled();

      // 4. 搜索隐藏渠道 27（结果仅剩渠道 28）：已确认未知的渠道 27 不得回退旧状态，按钮保持禁用且零请求
      await setSearchValue('Channel 28');
      expect(findRowCheckboxByName('Channel 27')).toBeNull();
      expect(findRowCheckboxByName('Channel 28')).not.toBeNull();
      expect(findBatchButton('config_model:channel.batch_enable')?.disabled).toBe(true);
      expect(findBatchButton('config_model:channel.batch_disable')?.disabled).toBe(true);
      await act(async () => {
        findBatchButton('config_model:channel.batch_enable')?.click();
        findBatchButton('config_model:channel.batch_disable')?.click();
      });
      expect(mocks.postBatchUpdateChannelStatus).not.toHaveBeenCalled();

      // 5. 继续在搜索结果中勾选有效渠道 28：批量启用仅提交 [28]，仍持续排除隐藏的未知渠道 27
      mocks.toast.mockClear();
      await act(async () => {
        findRowCheckboxByName('Channel 28')!.click();
      });
      expect(findBatchButton('config_model:channel.batch_enable')?.disabled).toBe(false);
      await act(async () => {
        findBatchButton('config_model:channel.batch_enable')!.click();
      });
      expect(mocks.postBatchUpdateChannelStatus).toHaveBeenCalledTimes(1);
      expect(mocks.postBatchUpdateChannelStatus).toHaveBeenCalledWith({
        ids: [28],
        status: 1,
        channelType: 'system'
      });
      expect(mocks.toast).toHaveBeenCalledWith({
        status: 'success',
        title: 'config_model:channel.batch_status_enabled:1'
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
        requestAnimationFrame: prevRAF,
        cancelAnimationFrame: prevCAF
      });
    }
  });
});
