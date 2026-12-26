import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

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
vi.mock('@/web/support/openapi/api', () => ({ delOpenApiById: vi.fn(), copyOpenApiKey: vi.fn() }));

const dom = new JSDOM('<html><body></body></html>', {
  pretendToBeVisual: true,
  url: 'http://localhost'
});
for (const key of [
  'window',
  'localStorage',
  'SVGElement',
  'HTMLIFrameElement',
  'HTMLInputElement',
  'MutationObserver',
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
let container: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  const { createRoot } = await import('react-dom/client');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});
afterAll(() => {
  vi.unstubAllGlobals();
  dom.window.close();
});

const render = async (page: React.ReactElement) => {
  const { ChakraProvider } = await import('@chakra-ui/react');
  const { theme } = await import('@fastgpt/web/styles/theme');
  await act(async () => root.render(React.createElement(ChakraProvider, { theme }, page)));
};

const click = async (key = 'common:Confirm') => {
  const button = Array.from(document.querySelectorAll('button')).find(
    (el) => el.textContent === key
  );
  if (!button) throw new Error(key);
  await act(async () => button.click());
};

const change = async (name: string, value: string) => {
  const { Simulate } = await import('react-dom/test-utils');
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);
  if (!input) throw new Error(name);
  input.value = value;
  await act(async () => Simulate.change(input));
};

const blur = async (name: string) => {
  const { Simulate } = await import('react-dom/test-utils');
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`);
  if (!input) throw new Error(name);
  await act(async () => Simulate.blur(input));
};

const invalidFields = () =>
  Array.from(document.querySelectorAll('[aria-invalid="true"]'), (el) => el.getAttribute('name'));

const checkInvalid = async (field: string, values: string[]) => {
  for (const value of values) {
    await change(field, value);
    const input = document.querySelector<HTMLInputElement>(`[name="${field}"]`);
    expect(input?.value).toBe(value);
    await blur(field);
    expect(input?.value).toBe(value);
    await click();
    expect(invalidFields()).toEqual([field]);
    expect(mocks.submit).not.toHaveBeenCalled();
  }
};

it.each([false, true])(
  'marks invalid publish fields without submitting or toasting (edit=%s)',
  async (isEdit) => {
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
    for (const [modal, fields] of cases) {
      await render(modal);
      await click();
      expect(invalidFields()).toEqual([
        'name',
        ...(fields.length ? ['limit.QPM'] : []),
        'limit.maxUsagePoints',
        ...fields
      ]);
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(mocks.toast).not.toHaveBeenCalled();
    }
  }
);

it.each(['MCP', 'Link'])(
  'marks invalid %s fields and submits after correction',
  async (channel) => {
    const { default: MCP } = await import('@/pageComponents/app/detail/Publish/MCP');
    const { default: Link } = await import('@/pageComponents/app/detail/Publish/Link');
    const props = { appId: 'app', onRefreshOutLinkCounts: async () => undefined };
    const page =
      channel === 'MCP'
        ? React.createElement(MCP, { ...props, appName: '', appIntro: '' })
        : React.createElement(Link, { ...props, type: PublishChannelEnum.share });
    await render(page);
    await click(
      channel === 'MCP' ? 'publish:create_mcp_publish' : 'common:core.app.share.Create link'
    );
    // 等待 Chakra Modal FocusLock 完成首帧聚焦，避免与表单提交后的错误字段聚焦竞态。
    await act(
      async () =>
        await new Promise((resolve) => {
          requestAnimationFrame(() => resolve(undefined));
        })
    );
    expect(document.querySelector('input[name="limit.QPM"]')?.getAttribute('role')).toBe(
      'spinbutton'
    );
    expect(document.querySelector('input[name="limit.maxUsagePoints"]')?.getAttribute('role')).toBe(
      'spinbutton'
    );
    await change('limit.QPM', '-1');
    await click();
    const invalid = invalidFields();
    expect(invalid).toEqual([
      'name',
      'limit.QPM',
      ...(channel === 'MCP' ? ['app.toolName', 'app.description'] : [])
    ]);
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
    const nameInput = document.querySelector('input[name="name"]');
    await vi.waitFor(() => expect(document.activeElement).toBe(nameInput));
    // JSDOM 按声明顺序计算样式，直接检查真实弹窗里命中当前焦点的错误规则。
    const focusRule = Array.from(document.styleSheets)
      .flatMap((sheet) => Array.from(sheet.cssRules))
      .find(
        (rule) =>
          rule instanceof window.CSSStyleRule &&
          rule.selectorText.includes('[aria-invalid="true"]:focus') &&
          nameInput?.matches(rule.selectorText)
      );
    expect(focusRule).toBeDefined();
    expect(focusRule?.cssText).toContain('border-color: var(--chakra-colors-red-600)');
    expect(focusRule?.cssText).toContain('box-shadow: 0 0 0 2.4px rgba(244, 69, 46, 0.15)');

    for (const name of invalid) if (name && name !== 'limit.QPM') await change(name, 'support');
    await checkInvalid('limit.QPM', ['   ', 'abc']);
    await change('limit.QPM', '1');
    await click();
    expect(invalidFields()).toEqual([]);
    expect(mocks.submit).toHaveBeenCalledOnce();
    expect(mocks.submit.mock.calls[0][0].limit).toMatchObject({ QPM: 1, maxUsagePoints: -1 });
  }
);

it.each(['DingTalk', 'Wechat', 'API Key'])(
  'validates %s limits before submitting',
  async (channel) => {
    const { default: DingTalkEditModal } =
      await import('@/pageComponents/app/detail/Publish/DingTalk/DingTalkEditModal');
    const { default: WechatEditModal } =
      await import('@/pageComponents/app/detail/Publish/Wechat/WechatEditModal');
    const { default: ApiKeyTable } = await import('@/components/support/apikey/Table');
    const props = {
      appId: 'app',
      defaultData: { name: 'support', limit: { QPM: 100, maxUsagePoints: -1 } },
      onClose: vi.fn(),
      onCreate: vi.fn(),
      onEdit: vi.fn()
    };
    if (channel === 'API Key') {
      await render(
        React.createElement(ApiKeyTable, {
          mode: 'publish',
          keyType: ApiKeyTypeEnum.app,
          appId: 'app'
        })
      );
      await click('apikey:create_app_key');
      await change('name', 'support');
    } else if (channel === 'Wechat') {
      await render(React.createElement(WechatEditModal, props));
    } else {
      await render(React.createElement(DingTalkEditModal, props));
      await change('app.clientId', 'client');
      await change('app.clientSecret', 'secret');
    }

    const pointsInput = document.querySelector<HTMLInputElement>(
      'input[name="limit.maxUsagePoints"]'
    );
    expect(pointsInput?.getAttribute('role')).toBe('spinbutton');
    expect(pointsInput?.getAttribute('aria-valuemin')).toBe('-1');
    expect(pointsInput?.getAttribute('aria-valuemax')).toBe('10000000');
    if (channel === 'DingTalk') {
      const qpmInput = document.querySelector<HTMLInputElement>('input[name="limit.QPM"]');
      expect(qpmInput?.getAttribute('role')).toBe('spinbutton');
      expect(qpmInput?.getAttribute('aria-valuemin')).toBe('1');
      expect(qpmInput?.getAttribute('aria-valuemax')).toBe('1000');
      await checkInvalid('limit.QPM', ['   ', 'abc', '1a2', '-', '', '0', '1.5', '1001']);
      await change('limit.QPM', '1');
    }
    await checkInvalid('limit.maxUsagePoints', [
      '   ',
      'abc',
      '1,5',
      '-',
      '-2',
      '10000001',
      ...(channel === 'Wechat' ? [] : [''])
    ]);
    await change('limit.maxUsagePoints', '0');
    await click();
    expect(mocks.submit).toHaveBeenCalledOnce();
    expect(mocks.submit.mock.calls[0][0].limit).toMatchObject({
      maxUsagePoints: 0,
      ...(channel === 'DingTalk' ? { QPM: 1 } : {})
    });
    if (channel === 'Wechat') {
      await change('limit.maxUsagePoints', '');
      expect(pointsInput?.value).toBe('');
      await blur('limit.maxUsagePoints');
      expect(pointsInput?.value).toBe('');
      await click();
      expect(mocks.submit).toHaveBeenCalledTimes(2);
      expect(mocks.submit.mock.calls[1][0].limit.maxUsagePoints).toBeUndefined();
    }
  }
);

it('exposes allowAnonymous toggle and warns when authTmbId is enabled on the app', async () => {
  const { default: Link } = await import('@/pageComponents/app/detail/Publish/Link');
  const { AppContext } = await import('@/pageComponents/app/detail/context');

  const AppContextProvider = AppContext.Provider as React.ComponentType<{
    value: unknown;
    children?: React.ReactNode;
  }>;

  await render(
    React.createElement(
      AppContextProvider,
      {
        value: {
          appDetail: {
            permission: { isOwner: true },
            teamId: 'team',
            nodes: [{ inputs: [{ key: 'authTmbId', value: true }] }]
          }
        }
      },
      React.createElement(Link, {
        appId: 'app',
        type: PublishChannelEnum.share,
        onRefreshOutLinkCounts: async () => undefined
      })
    )
  );
  await click('common:core.app.share.Create link');

  const allowAnonymousInput = document.querySelector<HTMLInputElement>(
    'input[name="allowAnonymous"]'
  );
  expect(allowAnonymousInput?.checked).toBe(true);
  expect(document.body.textContent).toContain('publish:allow_anonymous_auth_tmb_warning');

  await act(async () => {
    allowAnonymousInput?.click();
  });
  expect(allowAnonymousInput?.checked).toBe(false);
  expect(document.body.textContent).not.toContain('publish:allow_anonymous_auth_tmb_warning');

  await change('name', 'team-only-link');
  await click();
  expect(mocks.submit).toHaveBeenCalledOnce();
  expect(mocks.submit.mock.calls[0][0]).toMatchObject({
    name: 'team-only-link',
    allowAnonymous: false
  });
});
