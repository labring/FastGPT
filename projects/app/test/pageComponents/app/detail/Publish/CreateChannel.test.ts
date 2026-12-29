import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { OutLinkQpmReadSchema } from '@fastgpt/global/support/outLink/type';
import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  submit: vi.fn().mockResolvedValue('id'),
  toast: vi.fn(),
  list: vi.fn(),
  isPlus: true
}));
vi.mock('@fastgpt/web/components/common/MyBox/FormLabel', () => ({ default: () => null }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (request: () => Promise<unknown>, options?: { manual?: boolean }) => ({
    runAsync: request,
    data: options?.manual === false ? mocks.list() : undefined
  })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@/web/common/system/doc', () => ({ getDocPath: () => '' }));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { isPlus: mocks.isPlus } })
}));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({ default: () => null }));
// 在 HTTP 边界观察真实提交内容，保留各渠道的增量更新逻辑。
vi.mock('@/web/common/api/request', () => ({
  POST: ({ data }: { data: unknown }) => mocks.submit(data),
  PUT: ({ data, url }: { data: unknown; url: string }) => mocks.submit(data, url)
}));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({ ConfirmModal: () => null })
}));
vi.mock('@fastgpt/web/hooks/useCopyData', () => ({ useCopyData: () => ({ copyData: vi.fn() }) }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyMenu', () => ({
  default: ({
    menuList
  }: {
    menuList: { children: { label: string; onClick: () => void }[] }[];
  }) => {
    const edit = menuList
      .flatMap((group) => group.children)
      .find((item) => item.label === 'common:Edit');
    return edit && React.createElement('button', { onClick: edit.onClick }, edit.label);
  }
}));
vi.mock('@/web/support/user/useUserStore', () => ({ useUserStore: () => false }));
vi.mock('@/pageComponents/app/detail/context', async () => {
  const { createContext } = await import('use-context-selector');
  return {
    AppContext: createContext({ appDetail: { permission: { isOwner: false }, teamId: 'team' } })
  };
});
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: mocks.list() })
}));
vi.mock('@/pageComponents/app/detail/Publish/Link/useShareLinkSelection', () => ({
  useShareLinkSelection: () => ({ shareChatList: mocks.list() })
}));
vi.mock('@/pageComponents/app/detail/Publish/components/showShareLinkModal', () => ({
  ShareLinkContainer: () => null
}));
vi.mock('@/web/support/openapi/api', () => ({
  delOpenApiById: vi.fn(),
  copyOpenApiKey: vi.fn(),
  createAOpenApiKey: mocks.submit
}));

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
  mocks.isPlus = true;
  mocks.list.mockReturnValue([]);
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
      expect(invalidFields()).toEqual(['name', 'limit.QPM', 'limit.maxUsagePoints', ...fields]);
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
    expect(document.querySelector<HTMLInputElement>('input[name="limit.QPM"]')?.value).toBe('100');
    expect(document.body.textContent).not.toContain('publish:qpm_unset_tips');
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

const editors = {
  Link: {
    load: () => import('@/pageComponents/app/detail/Publish/Link'),
    app: undefined
  },
  MCP: {
    load: () => import('@/pageComponents/app/detail/Publish/MCP'),
    app: { toolName: 'support', description: 'help', authProxy: false }
  },
  Wecom: {
    load: () => import('@/pageComponents/app/detail/Publish/Wecom'),
    app: { CallbackToken: 'token', CallbackEncodingAesKey: 'key' }
  },
  Wechat: {
    load: () => import('@/pageComponents/app/detail/Publish/Wechat'),
    app: { status: 'offline', isBound: false }
  },
  OffiAccount: {
    load: () => import('@/pageComponents/app/detail/Publish/OffiAccount'),
    app: { appId: 'app', secret: 'secret', CallbackToken: 'token' }
  },
  FeiShu: {
    load: () => import('@/pageComponents/app/detail/Publish/FeiShu'),
    app: { appId: 'app', appSecret: 'secret' }
  },
  DingTalk: {
    load: () => import('@/pageComponents/app/detail/Publish/DingTalk'),
    app: { clientId: 'client', clientSecret: 'secret' }
  }
};

const openEditor = async ({ load, app }: (typeof editors)[keyof typeof editors], QPM?: number) => {
  mocks.list.mockReturnValue([
    {
      _id: 'id',
      name: 'existing',
      usagePoints: 0,
      limit: { maxUsagePoints: 0, QPM },
      app
    }
  ]);
  const pageProps = {
    appId: 'app',
    onRefreshOutLinkCounts: async () => undefined,
    type: PublishChannelEnum.share,
    appName: '',
    appIntro: ''
  };
  const Page: React.ComponentType<typeof pageProps> = (await load()).default;
  await render(React.createElement(Page, pageProps));
  await click('common:Edit');
  await vi.waitFor(() => expect(document.querySelector('input[name="name"]')).toBeTruthy());
  return document.querySelector<HTMLInputElement>('input[name="limit.QPM"]');
};

it.each(Object.entries(editors))(
  'can save a missing QPM directly in %s',
  async (channel, editor) => {
    if (channel === 'Wechat') mocks.isPlus = false;
    const qpm = await openEditor(editor);
    expect(qpm?.value).toBe('100');
    const helperId = qpm?.getAttribute('aria-describedby');
    expect(helperId && document.getElementById(helperId)?.textContent).toBe(
      'publish:qpm_unset_tips'
    );
    expect(mocks.submit).not.toHaveBeenCalled();
    await click();
    expect(mocks.submit).toHaveBeenCalledOnce();
    expect(mocks.submit).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'id', limit: { QPM: 100 } }),
      '/support/outLink/update'
    );
  }
);

it.each(['Link', 'MCP'] as const)('saves the edited QPM on a legacy %s', async (channel) => {
  await openEditor(editors[channel]);
  await checkInvalid('limit.QPM', ['']);
  await change('limit.QPM', '36');
  await click();
  expect(mocks.submit.mock.calls[0][0].limit).toStrictEqual({ QPM: 36 });
});

it.each(['Link', 'MCP'] as const)(
  'keeps hidden limits unchanged on a community %s',
  async (channel) => {
    mocks.isPlus = false;
    expect(await openEditor(editors[channel])).toBeNull();
    expect(document.body.textContent).not.toContain('publish:qpm_unset_tips');
    await change('name', 'renamed');
    await click();
    expect(mocks.submit.mock.calls[0][0]).not.toHaveProperty('limit');
  }
);

it.each([
  ['Link', 0],
  ['Link', 1000],
  ['MCP', 0],
  ['MCP', 1000],
  ['Wechat', 1001]
] as const)('omits unchanged limits when renaming %s with QPM %s', async (channel, QPM) => {
  const qpm = await openEditor(editors[channel], OutLinkQpmReadSchema.parse(QPM));
  expect(qpm?.value).toBe(QPM === 0 ? '100' : String(QPM));
  expect(document.body.textContent).not.toContain('publish:qpm_unset_tips');
  await change('name', 'renamed');
  await click();
  expect(invalidFields()).toEqual([]);
  expect(mocks.submit).toHaveBeenCalledOnce();
  expect(mocks.submit.mock.calls[0][0]).toMatchObject({ _id: 'id', name: 'renamed' });
  expect(mocks.submit.mock.calls[0][0]).not.toHaveProperty('limit');
});

it('only accepts the original QPM above the editor maximum', async () => {
  await openEditor(editors.MCP, 1500);
  await checkInvalid('limit.QPM', ['1001', '1501']);
  await change('limit.QPM', '1500');
  await change('name', 'renamed');
  await click();
  expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
    { _id: 'id', name: 'renamed' },
    '/support/outLink/update'
  );
});

it('does not backfill the same Wecom QPM after returning to the first step', async () => {
  await openEditor(editors.Wecom);
  await change('limit.QPM', '36');
  await click();
  expect(mocks.submit.mock.calls[0][0].limit).toStrictEqual({ QPM: 36 });

  await click('common:last_step');
  expect(document.querySelector<HTMLInputElement>('input[name="limit.QPM"]')?.value).toBe('36');
  expect(document.body.textContent).not.toContain('publish:qpm_unset_tips');
  await change('name', 'renamed');
  await click();
  expect(mocks.submit.mock.calls[1][0]).not.toHaveProperty('limit');
});

it('includes only changed MCP fields when updating a saved QPM', async () => {
  await openEditor(editors.MCP, 1000);
  await change('limit.QPM', '42');
  await change('limit.QPM', '1000');
  await click();
  expect(mocks.submit).not.toHaveBeenCalled();
  await change('limit.QPM', '42');
  await change('limit.maxUsagePoints', '10');
  await click();
  expect(mocks.submit.mock.calls[0][0]).toStrictEqual({
    _id: 'id',
    limit: { QPM: 42, maxUsagePoints: 10 }
  });
});
