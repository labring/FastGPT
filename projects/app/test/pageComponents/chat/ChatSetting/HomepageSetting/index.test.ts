import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateChatSetting } from '@/web/core/chat/api';

const mocks = vi.hoisted(() => ({
  refreshChatSetting: vi.fn(),
  chatSettings: undefined as any
}));

vi.mock('@/web/core/chat/api', () => ({
  updateChatSetting: vi.fn()
}));
vi.mock('@/web/core/chat/context/chatPageContext', () => ({ ChatPageContext: {} }));
vi.mock('use-context-selector', () => ({
  useContextSelector: (_ctx: unknown, selector: (v: any) => any) =>
    selector({
      chatSettings: mocks.chatSettings,
      refreshChatSetting: mocks.refreshChatSetting
    })
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@fastgpt/web/hooks/useRequest', async () => {
  const { useRequest } = await import('ahooks');
  return {
    useRequest: (service: any, options: any) => useRequest(service, { manual: true, ...options })
  };
});
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: true }) }));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { hideChatCopyrightSetting: true } })
}));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@/components/MyInput', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/ChatSetting/ImageUpload', () => ({ default: () => null }));
vi.mock('@/pageComponents/chat/ChatSetting/ToolSelectModal', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@chakra-ui/react', async () => {
  const { createElement, forwardRef } = await import('react');
  const Box = ({ children, onClick }: any) => createElement('div', { onClick }, children);
  return {
    Box,
    Flex: Box,
    Grid: Box,
    IconButton: () => null,
    Button: ({ children, onClick, isLoading, isDisabled }: any) =>
      createElement('button', { onClick, disabled: Boolean(isLoading || isDisabled) }, children),
    Input: forwardRef(({ name, placeholder, onChange, onBlur }: any, ref: any) =>
      createElement('input', { name, placeholder, onChange, onBlur, ref })
    ),
    Switch: forwardRef(({ name, onChange, onBlur }: any, ref: any) =>
      createElement('input', { type: 'checkbox', name, onChange, onBlur, ref })
    ),
    useDisclosure: () => ({ isOpen: false, onOpen: vi.fn(), onClose: vi.fn() })
  };
});

import HomepageSetting from '@/pageComponents/chat/ChatSetting/HomepageSetting';

describe('HomepageSetting', () => {
  let root: Root;
  let container: HTMLDivElement;

  const baseSettings = {
    enableHome: true,
    slogan: 'Initial Slogan',
    dialogTips: 'Initial Tips',
    homeTabTitle: 'FastGPT',
    quickAppList: [],
    selectedTools: [
      {
        pluginId: 'systemTool-a',
        source: 'system',
        name: 'Tool A',
        avatar: '',
        inputs: {}
      }
    ]
  };

  beforeEach(() => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement);
    vi.stubGlobal('Event', dom.window.Event);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    mocks.chatSettings = baseSettings;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    window.close();
    vi.unstubAllGlobals();
  });

  it('preserves edits made to non-tool fields while post-save refresh is still in flight', async () => {
    const postSaveRefresh = Promise.withResolvers<typeof baseSettings>();
    mocks.refreshChatSetting
      .mockResolvedValueOnce(baseSettings)
      .mockImplementationOnce(() => postSaveRefresh.promise)
      .mockResolvedValueOnce({ ...baseSettings, enableHome: false, slogan: 'New Slogan' });
    vi.mocked(updateChatSetting).mockResolvedValue({});

    await act(async () => {
      root.render(
        React.createElement(HomepageSetting, {
          Header: ({ children }: { children: React.ReactNode }) =>
            React.createElement('header', null, children),
          onDiagramShow: vi.fn()
        })
      );
    });

    const getSaveButton = () =>
      Array.from(container.querySelectorAll('button')).find(
        (btn) => btn.textContent === 'chat:setting.save'
      )!;
    const enableHomeInput = container.querySelector<HTMLInputElement>('input[name="enableHome"]')!;
    const sloganInput = container.querySelector<HTMLInputElement>('input[name="slogan"]')!;

    expect(enableHomeInput.checked).toBe(true);
    expect(sloganInput.value).toBe('Initial Slogan');

    // Trigger first save; updateChatSetting resolves immediately, refreshChatSetting stays pending.
    await act(async () => {
      getSaveButton().click();
    });
    expect(updateChatSetting).toHaveBeenCalledTimes(1);
    expect(mocks.refreshChatSetting).toHaveBeenCalledTimes(2);

    // User toggles enableHome off and edits slogan while post-save refresh is still in flight.
    await act(async () => {
      enableHomeInput.click();
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )!.set!;
      setter.call(sloganInput, 'New Slogan');
      sloganInput.dispatchEvent(new window.Event('input', { bubbles: true }));
      sloganInput.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    expect(enableHomeInput.checked).toBe(false);
    expect(sloganInput.value).toBe('New Slogan');

    // Post-save refresh resolves with stale enableHome: true & slogan: 'Initial Slogan'.
    await act(async () => {
      postSaveRefresh.resolve({
        ...baseSettings,
        selectedTools: [
          {
            pluginId: 'systemTool-a',
            source: 'system',
            name: 'Tool A Refreshed',
            avatar: '',
            inputs: {}
          }
        ]
      });
    });

    // Non-tool edits must remain intact after refresh finishes.
    expect(enableHomeInput.checked).toBe(false);
    expect(sloganInput.value).toBe('New Slogan');

    // Second save must submit the user's new edits.
    await act(async () => {
      getSaveButton().click();
    });
    expect(updateChatSetting).toHaveBeenCalledTimes(2);
    expect(vi.mocked(updateChatSetting).mock.calls[1][0]).toMatchObject({
      enableHome: false,
      slogan: 'New Slogan'
    });
  });
});
