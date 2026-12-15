import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ submit: vi.fn(), toast: vi.fn() }));
vi.mock('@fastgpt/web/components/common/MyBox/FormLabel', () => ({ default: () => null }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: () => ({ runAsync: mocks.submit })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@/web/common/system/doc', () => ({ getDocPath: () => '' }));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { isPlus: true } })
}));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({ default: () => null }));
vi.mock('@/web/support/outLink/api', () => ({ putShareChat: vi.fn() }));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({ ConfirmModal: () => null })
}));
vi.mock('@fastgpt/web/hooks/useCopyData', () => ({ useCopyData: () => ({ copyData: vi.fn() }) }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyMenu', () => ({ default: () => null }));
vi.mock('@/web/support/user/useUserStore', () => ({ useUserStore: () => false }));
vi.mock('@/pageComponents/app/detail/context', async () => {
  const { createContext } = await import('use-context-selector');
  return {
    AppContext: createContext({ appDetail: { permission: { isOwner: false }, teamId: 'team' } })
  };
});
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: [{ _id: 'id', name: 'existing' }] })
}));
vi.mock('@/pageComponents/app/detail/Publish/Link/useShareLinkSelection', () => ({
  useShareLinkSelection: () => ({ shareChatList: [{ _id: 'id', name: 'existing' }] })
}));
vi.mock('@/pageComponents/app/detail/Publish/components/showShareLinkModal', () => ({}));
vi.mock('@fastgpt/web/hooks/useStep', () => ({
  useMyStep: () => ({ activeStep: 0, MyStep: () => null })
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children, footer }: { children: React.ReactNode; footer: React.ReactNode }) =>
    React.createElement('div', null, children, footer)
}));

const dom = new JSDOM('<html><body></body></html>', {
  pretendToBeVisual: true,
  url: 'http://localhost'
});
for (const key of [
  'window',
  'document',
  'HTMLElement',
  'FileList',
  'Blob',
  'location',
  'Node',
  'Element',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame'
] as const)
  vi.stubGlobal(key, dom.window[key]);
vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableContainer: ({ children }: { children: React.ReactNode }) => children
}));
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
afterEach(() => {
  vi.clearAllMocks();
});
afterAll(() => {
  vi.unstubAllGlobals();
  dom.window.close();
});

it.each([false, true])(
  'marks invalid publish fields without submitting or toasting (edit=%s)',
  async (isEdit) => {
    const { ChakraProvider } = await import('@chakra-ui/react');
    const { default: DingTalkEditModal } =
      await import('@/pageComponents/app/detail/Publish/DingTalk/DingTalkEditModal');
    const { default: FeiShuEditModal } =
      await import('@/pageComponents/app/detail/Publish/FeiShu/FeiShuEditModal');
    const { default: OffiAccountEditModal } =
      await import('@/pageComponents/app/detail/Publish/OffiAccount/OffiAccountEditModal');
    const { default: WechatEditModal } =
      await import('@/pageComponents/app/detail/Publish/Wechat/WechatEditModal');
    const { default: WecomEditModal } =
      await import('@/pageComponents/app/detail/Publish/Wecom/WecomEditModal');
    const container = document.createElement('div');
    const root = createRoot(container);
    const props = {
      isEdit,
      appId: 'app',
      defaultData: { name: '', limit: { QPM: -1, maxUsagePoints: -2 } },
      onClose: vi.fn(),
      onCreate: vi.fn(),
      onEdit: vi.fn()
    };
    const cases = [
      [React.createElement(DingTalkEditModal, props), ['app.clientId', 'app.clientSecret']],
      [React.createElement(FeiShuEditModal, props), ['app.appId', 'app.appSecret']],
      [
        React.createElement(OffiAccountEditModal, props),
        ['app.appId', 'app.secret', 'app.CallbackToken']
      ],
      [
        React.createElement(WecomEditModal, props),
        ['app.CallbackToken', 'app.CallbackEncodingAesKey']
      ],
      [React.createElement(WechatEditModal, props), []]
    ] as const;
    try {
      for (const [modal, fields] of cases) {
        await act(async () => root.render(React.createElement(ChakraProvider, null, modal)));
        const confirm = Array.from(container.querySelectorAll('button')).find(
          (el) => el.textContent === 'common:Confirm'
        );
        expect(confirm).toBeDefined();
        await act(async () => confirm?.click());
        const invalid = Array.from(container.querySelectorAll('[aria-invalid="true"]'), (el) =>
          el.getAttribute('name')
        );
        expect(invalid).toEqual([
          'name',
          ...(fields.length ? ['limit.QPM'] : []),
          'limit.maxUsagePoints',
          ...fields
        ]);
        expect(mocks.submit).not.toHaveBeenCalled();
        expect(mocks.toast).not.toHaveBeenCalled();
      }
    } finally {
      await act(async () => root.unmount());
    }
  }
);

it.each(['MCP', 'Link'])(
  'marks invalid %s fields and submits after correction',
  async (channel) => {
    const { ChakraProvider } = await import('@chakra-ui/react');
    const { default: MCP } = await import('@/pageComponents/app/detail/Publish/MCP');
    const { default: Link } = await import('@/pageComponents/app/detail/Publish/Link');
    const container = document.createElement('div');
    const root = createRoot(container);
    const render = async () => {
      const props = { appId: 'app', onRefreshOutLinkCounts: async () => undefined };
      const page =
        channel === 'MCP'
          ? React.createElement(MCP, { ...props, appName: '', appIntro: '' })
          : React.createElement(Link, { ...props, type: PublishChannelEnum.share });
      await act(async () => root.render(React.createElement(ChakraProvider, null, page)));
    };
    const button = (key: string) => {
      const el = Array.from(container.querySelectorAll('button')).find(
        (el) => el.textContent === key
      );
      if (!el) throw new Error(key);
      return el;
    };
    const change = async (name: string, value: string) => {
      const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        `[name="${name}"]`
      );
      if (!input) throw new Error(name);
      input.value = value;
      await act(async () => Simulate.change(input));
    };
    try {
      const create =
        channel === 'MCP' ? 'publish:create_mcp_publish' : 'common:core.app.share.Create link';
      await render();
      await act(async () => button(create).click());
      await change('limit.QPM', '-1');
      await act(async () => button('common:Confirm').click());
      const invalid = Array.from(container.querySelectorAll('[aria-invalid="true"]'), (el) =>
        el.getAttribute('name')
      );
      expect(invalid).toEqual([
        'name',
        'limit.QPM',
        ...(channel === 'MCP' ? ['app.toolName', 'app.description'] : [])
      ]);
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(mocks.toast).not.toHaveBeenCalled();
      for (const name of invalid)
        if (name) await change(name, name === 'limit.QPM' ? '1' : 'support');
      await act(async () => button('common:Confirm').click());
      expect(container.querySelector('[aria-invalid="true"]')).toBeNull();
      expect(mocks.submit).toHaveBeenCalledOnce();
    } finally {
      await act(async () => root.unmount());
    }
  }
);
