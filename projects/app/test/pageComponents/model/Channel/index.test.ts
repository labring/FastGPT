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
  selectedItems: [] as ChannelListItem[],
  loading: false,
  toast: vi.fn(),
  postBatchUpdateChannelStatus: vi.fn(),
  setSelectedItems: vi.fn(),
  refresh: vi.fn()
}));
vi.mock('@/web/core/ai/model/channel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/web/core/ai/model/channel')>()),
  postBatchUpdateChannelStatus: mocks.postBatchUpdateChannelStatus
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
vi.mock('@fastgpt/web/hooks/usePagination', () => ({
  usePagination: () => ({
    data: mocks.list,
    total: mocks.list.length,
    pageSize: 20,
    refresh: mocks.refresh,
    isLoading: false
  })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({ openConfirm: vi.fn(), ConfirmModal: () => null })
}));
vi.mock('@fastgpt/web/hooks/useTableMultipleSelect', () => ({
  useTableMultipleSelect: () => ({
    selectedItems: mocks.selectedItems,
    isSelected: (item: ChannelListItem) => mocks.selectedItems.some((s) => s.id === item.id),
    setSelectedItems: mocks.setSelectedItems,
    FloatingActionBar: ({ Controler }: { Controler: React.ReactNode }) => Controler
  })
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
vi.mock('@fastgpt/web/components/common/Input/SearchInput', () => ({ default: () => null }));
vi.mock('@/components/core/ai/ModelTabHeader', () => ({ default: () => null }));

import ChannelTable from '@/pageComponents/model/Channel';

describe('ChannelTable protocol display', () => {
  beforeEach(() => {
    mocks.loading = false;
    mocks.selectedItems = [];
    mocks.toast.mockReset();
    mocks.postBatchUpdateChannelStatus.mockReset().mockResolvedValue(undefined);
    mocks.setSelectedItems.mockReset();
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

  it('excludes ChannelStatusUnknown rows from batch status updates and aligns toast count with actually updated channels', async () => {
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
    mocks.selectedItems = [knownChannel, unknownChannel];

    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;
    const prevRAF = globalThis.requestAnimationFrame;
    const prevCAF = globalThis.cancelAnimationFrame;
    Object.assign(globalThis, {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        cb(0);
        return 0;
      },
      cancelAnimationFrame: () => {},
      IS_REACT_ACT_ENVIRONMENT: true
    });

    const container = dom.window.document.getElementById('root')!;
    const root = createRoot(container);
    try {
      // 1. 混合选中已知 + 未知渠道：批量启用仅提交已知渠道 ID=1，且 toast 计数为 1
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(ChannelTable, { Tab: null, channelType: 'system' })
          )
        );
      });

      const batchEnableBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('config_model:channel.batch_enable')
      );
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

      // 2. 仅选中未知状态渠道：批量启用与禁用按钮均置灰禁用，点击不发出状态更新请求
      mocks.postBatchUpdateChannelStatus.mockClear();
      mocks.selectedItems = [unknownChannel];
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(ChannelTable, { Tab: null, channelType: 'system' })
          )
        );
      });

      const enableOnlyUnknown = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('config_model:channel.batch_enable')
      );
      const disableOnlyUnknown = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('config_model:channel.batch_disable')
      );
      expect(enableOnlyUnknown?.disabled).toBe(true);
      expect(disableOnlyUnknown?.disabled).toBe(true);
      await act(async () => {
        enableOnlyUnknown?.click();
        disableOnlyUnknown?.click();
      });
      expect(mocks.postBatchUpdateChannelStatus).not.toHaveBeenCalled();

      // 3. 已勾选时为停用态的渠道 27，列表刷新后变为未知态：批量启用/禁用按最新状态对齐为禁用且零请求
      const staleSelectedChannel27: ChannelListItem = {
        id: 27,
        type: 1,
        name: 'Channel 27',
        models: [],
        status: ChannelStatusEnum.ChannelStatusDisabled,
        priority: 1,
        relatedModelCount: 0
      };
      const refreshedUnknownChannel27: ChannelListItem = {
        ...staleSelectedChannel27,
        status: ChannelStatusEnum.ChannelStatusUnknown
      };
      mocks.list = [refreshedUnknownChannel27];
      mocks.selectedItems = [staleSelectedChannel27];
      await act(async () => {
        root.render(
          React.createElement(
            ChakraProvider,
            null,
            React.createElement(ChannelTable, { Tab: null, channelType: 'system' })
          )
        );
      });

      const enableAfterRefresh = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('config_model:channel.batch_enable')
      );
      const disableAfterRefresh = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('config_model:channel.batch_disable')
      );
      expect(enableAfterRefresh?.disabled).toBe(true);
      expect(disableAfterRefresh?.disabled).toBe(true);
      await act(async () => {
        enableAfterRefresh?.click();
        disableAfterRefresh?.click();
      });
      expect(mocks.postBatchUpdateChannelStatus).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.window.close();
      Object.assign(globalThis, {
        window: prevWindow,
        document: prevDocument,
        HTMLElement: prevHTMLElement,
        requestAnimationFrame: prevRAF,
        cancelAnimationFrame: prevCAF
      });
    }
  });
});
