import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  ModerationExceptionActionEnum,
  ModerationRiskActionEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import {
  DefaultSystemModerationPolicy,
  type AdminModerationPluginItemType,
  type SystemModerationPolicyReadType,
  type SystemModerationPolicyType
} from '@fastgpt/global/core/plugin/moderation/type';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  push: vi.fn(),
  policyData: undefined as SystemModerationPolicyReadType | undefined,
  pluginsData: [] as AdminModerationPluginItemType[],
  lastHeaderTitle: undefined as string | undefined,
  lastTocItems: [] as Array<{ id: string; label: string }>,
  lastIsLoading: false,
  lastIsSaving: false,
  lastOnSave: undefined as (() => void | Promise<unknown>) | undefined,
  lastNumberInputVariant: undefined as string | undefined,
  getModerationPolicy: vi.fn(),
  getModerationPluginList: vi.fn(),
  deleteModerationPlugin: vi.fn(),
  saveModerationConfig: vi.fn(),
  updateModerationPolicy: vi.fn(),
  lastModalOnSuccess: undefined as
    | ((savedPlugin: AdminModerationPluginItemType) => void)
    | undefined
}));

vi.mock('next/router', () => ({
  useRouter: () => ({ push: mocks.push })
}));
vi.mock('next/dynamic', () => ({
  default: () => () => null
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string) => key
  })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    i18n: { language: 'zh-CN' },
    t: (key: string) => key
  })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));
vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({
    openConfirm: () => () => undefined,
    ConfirmModal: () => null
  })
}));
vi.mock('@/web/core/plugin/admin/moderation/api', () => ({
  getAdminModerationPolicy: (...args: any[]) => mocks.getModerationPolicy(...args),
  getAdminModerationPluginList: (...args: any[]) => mocks.getModerationPluginList(...args),
  postAdminDeleteModerationPlugin: (...args: any[]) => mocks.deleteModerationPlugin(...args),
  postAdminSaveModerationConfig: mocks.saveModerationConfig,
  postAdminUpdateModerationPolicy: mocks.updateModerationPolicy
}));
vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children),
  Button: ({ children, onClick }: React.PropsWithChildren<{ onClick?: () => void }>) =>
    React.createElement('button', { onClick }, children),
  Flex: ({
    as,
    type,
    children,
    onClick,
    onKeyDown,
    role,
    tabIndex,
    'aria-expanded': ariaExpanded
  }: React.PropsWithChildren<{
    as?: 'button';
    type?: 'button' | 'submit' | 'reset';
    onClick?: () => void;
    onKeyDown?: React.KeyboardEventHandler<HTMLElement>;
    role?: string;
    tabIndex?: number;
    'aria-expanded'?: boolean;
  }>) =>
    React.createElement(
      as || 'div',
      { type, onClick, onKeyDown, role, tabIndex, 'aria-expanded': ariaExpanded },
      children
    ),
  HStack: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children),
  SimpleGrid: ({ children }: React.PropsWithChildren) => React.createElement('div', null, children),
  Text: ({ children }: React.PropsWithChildren) => React.createElement('span', null, children),
  useDisclosure: () => ({ isOpen: false, onOpen: vi.fn(), onClose: vi.fn() })
}));
vi.mock('@/pageComponents/admin/settings/AdminSettingPage', () => ({
  default: ({
    headerTitle,
    tocItems,
    isLoading,
    isSaving,
    onSave,
    children
  }: React.PropsWithChildren<{
    headerTitle?: string;
    tocItems: Array<{ id: string; label: string }>;
    isLoading?: boolean;
    isSaving?: boolean;
    onSave?: () => void | Promise<unknown>;
  }>) => {
    mocks.lastHeaderTitle = headerTitle;
    mocks.lastTocItems = tocItems;
    mocks.lastIsLoading = Boolean(isLoading);
    mocks.lastIsSaving = Boolean(isSaving);
    mocks.lastOnSave = onSave;
    return React.createElement(
      'div',
      {
        'data-admin-setting-page': 'true',
        'data-header-title': headerTitle,
        'data-is-loading': String(Boolean(isLoading)),
        'data-is-saving': String(Boolean(isSaving))
      },
      children
    );
  }
}));
vi.mock('@/pageComponents/admin/settings/AdminSettingSection', () => ({
  default: ({
    id,
    title,
    showDivider,
    children
  }: React.PropsWithChildren<{ id: string; title: string; showDivider?: boolean }>) =>
    React.createElement(
      'section',
      {
        id,
        'data-setting-section': id,
        'data-section-title': title,
        'data-show-divider': String(Boolean(showDivider))
      },
      React.createElement('h2', null, title),
      children
    )
}));
vi.mock('@/pageComponents/admin/settings/AdminSwitchRow', () => ({
  default: ({
    label,
    isChecked,
    isDisabled,
    onChange
  }: {
    label: string;
    isChecked?: boolean;
    isDisabled?: boolean;
    onChange?: (checked: boolean) => void;
  }) =>
    React.createElement(
      'label',
      { 'data-switch-row': label },
      React.createElement('span', null, label),
      React.createElement('input', {
        type: 'checkbox',
        checked: Boolean(isChecked),
        disabled: Boolean(isDisabled),
        onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange?.(e.target.checked)
      })
    )
}));
vi.mock('@/pageComponents/admin/settings/AdminFormItem', () => ({
  default: ({ label, children }: React.PropsWithChildren<{ label: string }>) =>
    React.createElement('div', { 'data-form-item': label }, children)
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ 'aria-label': ariaLabel }: { 'aria-label'?: string }) =>
    ariaLabel ? React.createElement('span', { 'aria-label': ariaLabel }) : null
}));
vi.mock('@fastgpt/web/components/common/Input/NumberInput', () => ({
  default: ({
    variant,
    value,
    isDisabled
  }: {
    variant?: string;
    value?: number;
    isDisabled?: boolean;
  }) => {
    mocks.lastNumberInputVariant = variant;
    return React.createElement('input', {
      'data-number-input': 'true',
      'data-variant': variant,
      value,
      disabled: Boolean(isDisabled),
      readOnly: true
    });
  }
}));
vi.mock('@fastgpt/web/components/common/MySelect', () => ({
  default: ({
    isDisabled,
    value,
    placeholder,
    list = [],
    onChange
  }: {
    isDisabled?: boolean;
    value?: string;
    placeholder?: string;
    list?: Array<{ label: string; value: string }>;
    onChange?: (val: string) => void;
  }) =>
    React.createElement(
      'div',
      {
        'data-my-select': 'true',
        'data-disabled': String(Boolean(isDisabled)),
        'data-value': value ?? '',
        'data-placeholder': placeholder ?? ''
      },
      list.map((item) =>
        React.createElement(
          'button',
          {
            key: item.value,
            type: 'button',
            'data-select-option': item.value,
            disabled: Boolean(isDisabled),
            onClick: () => onChange?.(item.value)
          },
          item.label
        )
      )
    )
}));
vi.mock('@/pageComponents/admin/moderation/policy/PluginItemRow', () => ({
  default: ({
    plugin,
    isActive,
    isDisabled,
    onActivate,
    onEdit,
    onDelete
  }: {
    plugin: AdminModerationPluginItemType;
    isActive: boolean;
    isDisabled?: boolean;
    onActivate: () => void;
    onEdit: () => void;
    onDelete: () => void;
  }) =>
    React.createElement(
      'div',
      {
        'data-plugin-row': plugin.pluginId,
        'data-plugin-disabled': String(Boolean(isDisabled))
      },
      React.createElement(
        'button',
        { 'data-plugin-activate': plugin.pluginId, disabled: isActive, onClick: onActivate },
        isActive ? 'in_use' : 'enable'
      ),
      React.createElement(
        'button',
        { 'data-plugin-edit': plugin.pluginId, onClick: onEdit },
        'edit'
      ),
      React.createElement(
        'button',
        { 'data-plugin-delete': plugin.pluginId, onClick: onDelete },
        'delete'
      )
    )
}));
vi.mock('@/pageComponents/admin/moderation/policy/EditPluginModal', () => ({
  default: ({ onSuccess }: { onSuccess: (savedPlugin: AdminModerationPluginItemType) => void }) => {
    mocks.lastModalOnSuccess = onSuccess;
    return React.createElement('div', { 'data-edit-modal': 'true' });
  }
}));
vi.mock('@/pageComponents/admin/moderation/policy/ModerationTestCard', () => ({
  default: ({ activePlugin }: { activePlugin?: AdminModerationPluginItemType }) =>
    React.createElement('div', {
      'data-test-card': activePlugin?.pluginId ?? 'none'
    })
}));

import ModerationPolicy from '@/pageComponents/admin/moderation/policy';

describe('ModerationPolicy page', () => {
  let dom: JSDOM;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.policyData = {
      ...DefaultSystemModerationPolicy,
      enabled: true
    };
    mocks.pluginsData = [];
    mocks.lastHeaderTitle = undefined;
    mocks.lastTocItems = [];
    mocks.lastIsLoading = false;
    mocks.lastIsSaving = false;
    mocks.lastOnSave = undefined;
    mocks.lastNumberInputVariant = undefined;
    mocks.lastModalOnSuccess = undefined;
    mocks.getModerationPolicy
      .mockReset()
      .mockImplementation(() => Promise.resolve(mocks.policyData));
    mocks.getModerationPluginList
      .mockReset()
      .mockImplementation(() => Promise.resolve(mocks.pluginsData));
    mocks.deleteModerationPlugin.mockReset();
    mocks.saveModerationConfig.mockReset();
    mocks.updateModerationPolicy.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
    dom?.window.close();
    vi.unstubAllGlobals();
  });

  it('enables all three hooks by default, uses whiteOutline on streamInterval, and hides test section when no active service exists', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // 1 total switch + 3 hook switches = 4 switches, all checked by default when policy.enabled is true
    const switches = Array.from(
      host.querySelectorAll('input[type="checkbox"]')
    ) as HTMLInputElement[];
    expect(switches).toHaveLength(4);
    expect(switches.every((el) => el.checked)).toBe(true);

    // Stream check interval input uses whiteOutline variant and defaults to 100
    const numberInput = host.querySelector('input[data-number-input="true"]') as HTMLInputElement;
    expect(mocks.lastNumberInputVariant).toBe('whiteOutline');
    expect(numberInput.value).toBe('100');

    // Uses unified AdminSettingPage header title and AdminSettingSection layout
    expect(mocks.lastHeaderTitle).toBe('admin:page_title_moderation_policy');
    expect(
      host.querySelector('[data-setting-section="service"]')?.getAttribute('data-show-divider')
    ).toBe('false');
    expect(
      host.querySelector('[data-setting-section="hooks"]')?.getAttribute('data-show-divider')
    ).toBe('true');
    expect(
      host.querySelector('[data-setting-section="strategy"]')?.getAttribute('data-show-divider')
    ).toBe('true');

    // Test section and TOC anchor are completely hidden when there is no active service
    expect(host.querySelector('[data-test-card]')).toBeNull();
    expect(host.querySelector('[data-setting-section="test"]')).toBeNull();
    expect(mocks.lastTocItems).toEqual([
      { id: 'service', label: 'admin:moderation.service_title' },
      { id: 'hooks', label: 'admin:moderation.hooks_title' },
      { id: 'strategy', label: 'admin:moderation.strategy_title' }
    ]);

    await act(async () => {
      root.unmount();
    });
  });

  it('activates a configured plugin via the action button, forbids un-enabling, and shows test section', async () => {
    const baiduPlugin: AdminModerationPluginItemType = {
      pluginId: 'baidu',
      source: 'system',
      name: 'Baidu Moderation',
      provider: 'baidu',
      enabled: false,
      hasConfiguredSecrets: true
    };
    mocks.pluginsData = [baiduPlugin];
    mocks.saveModerationConfig.mockResolvedValueOnce({ ...baiduPlugin, enabled: true });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Still hidden before activating a plugin
    expect(host.querySelector('[data-test-card]')).toBeNull();

    // Activate plugin via action button
    const activateBtn = host.querySelector('[data-plugin-activate="baidu"]') as HTMLButtonElement;
    expect(activateBtn.disabled).toBe(false);
    await act(async () => {
      activateBtn.click();
    });

    expect(mocks.saveModerationConfig).toHaveBeenCalledWith({
      pluginId: 'baidu',
      enabled: true
    });
    expect(activateBtn.disabled).toBe(true);
    expect(activateBtn.textContent).toBe('in_use');
    expect(host.querySelector('[data-test-card="baidu"]')).not.toBeNull();
    expect(
      host.querySelector('[data-setting-section="test"]')?.getAttribute('data-show-divider')
    ).toBe('true');
    expect(mocks.lastTocItems).toEqual([
      { id: 'service', label: 'admin:moderation.service_title' },
      { id: 'hooks', label: 'admin:moderation.hooks_title' },
      { id: 'strategy', label: 'admin:moderation.strategy_title' },
      { id: 'test', label: 'admin:moderation.test_title' }
    ]);

    // Clicking an already active plugin button cannot un-enable it
    await act(async () => {
      activateBtn.click();
    });
    expect(mocks.saveModerationConfig).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-test-card="baidu"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('auto-enables the first configured plugin upon saving configuration and persists policy switch', async () => {
    mocks.policyData = {
      ...DefaultSystemModerationPolicy,
      enabled: false
    };
    const unconfiguredPlugin: AdminModerationPluginItemType = {
      pluginId: 'keyword',
      source: 'system',
      name: 'Keyword Moderation',
      provider: 'keyword',
      enabled: false,
      hasConfiguredSecrets: false
    };
    mocks.pluginsData = [unconfiguredPlugin];
    mocks.updateModerationPolicy.mockResolvedValue({
      ...DefaultSystemModerationPolicy,
      enabled: true,
      activePluginId: 'keyword'
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Turn on global moderation switch before configuring the first plugin
    const totalSwitch = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      totalSwitch.click();
    });

    // Open EditPluginModal and simulate backend returning auto-enabled first plugin
    const editBtn = host.querySelector('[data-plugin-edit="keyword"]') as HTMLButtonElement;
    await act(async () => {
      editBtn.click();
    });
    expect(host.querySelector('[data-edit-modal="true"]')).not.toBeNull();

    mocks.pluginsData = [{ ...unconfiguredPlugin, hasConfiguredSecrets: true, enabled: true }];
    await act(async () => {
      mocks.lastModalOnSuccess?.({
        ...unconfiguredPlugin,
        hasConfiguredSecrets: true,
        enabled: true
      });
    });

    expect(mocks.updateModerationPolicy).toHaveBeenCalledWith({
      ...DefaultSystemModerationPolicy,
      enabled: true,
      activePluginId: 'keyword'
    });
    expect(host.querySelector('[data-test-card="keyword"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('preserves draft edits made while plugin activation probe and policy sync are pending', async () => {
    mocks.policyData = {
      ...DefaultSystemModerationPolicy,
      enabled: false
    };
    const baiduPlugin: AdminModerationPluginItemType = {
      pluginId: 'baidu',
      source: 'system',
      name: 'Baidu Moderation',
      provider: 'baidu',
      enabled: false,
      hasConfiguredSecrets: true
    };
    mocks.pluginsData = [baiduPlugin];

    let resolveSave!: (value: AdminModerationPluginItemType) => void;
    mocks.saveModerationConfig.mockReturnValueOnce(
      new Promise<AdminModerationPluginItemType>((resolve) => {
        resolveSave = resolve;
      })
    );
    let resolvePolicyUpdate!: (value: SystemModerationPolicyType) => void;
    mocks.updateModerationPolicy.mockReturnValueOnce(
      new Promise<SystemModerationPolicyType>((resolve) => {
        resolvePolicyUpdate = resolve;
      })
    );

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // 1. 打开总开关并点击启用插件（此时探测请求处于等待中）
    const totalSwitch = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      totalSwitch.click();
    });
    const activateBtn = host.querySelector('[data-plugin-activate="baidu"]') as HTMLButtonElement;
    await act(async () => {
      activateBtn.click();
    });

    // 2. 在探测返回前关闭“用户输入”审核开关
    const checkboxesDuringSave = host.querySelectorAll('input[type="checkbox"]');
    const userInputSwitch = checkboxesDuringSave[1] as HTMLInputElement;
    expect(userInputSwitch.checked).toBe(true);
    await act(async () => {
      userInputSwitch.click();
    });
    expect(userInputSwitch.checked).toBe(false);

    // 3. 探测返回后应保留 userInput: false 并将其提交给策略接口
    await act(async () => {
      resolveSave({ ...baiduPlugin, enabled: true });
      await Promise.resolve();
    });
    expect(mocks.updateModerationPolicy).toHaveBeenCalledWith({
      ...DefaultSystemModerationPolicy,
      enabled: true,
      activePluginId: 'baidu',
      hooks: {
        ...DefaultSystemModerationPolicy.hooks,
        userInput: false
      }
    });

    // 4. 在策略接口返回前继续关闭“模型输入”开关，返回后不应被旧响应覆盖
    const checkboxesDuringSync = host.querySelectorAll('input[type="checkbox"]');
    const modelInputSwitch = checkboxesDuringSync[2] as HTMLInputElement;
    await act(async () => {
      modelInputSwitch.click();
    });
    expect(modelInputSwitch.checked).toBe(false);

    await act(async () => {
      resolvePolicyUpdate({
        ...DefaultSystemModerationPolicy,
        enabled: true,
        activePluginId: 'baidu',
        hooks: {
          ...DefaultSystemModerationPolicy.hooks,
          userInput: false,
          modelInput: true
        }
      });
      await Promise.resolve();
    });

    const finalCheckboxes = host.querySelectorAll('input[type="checkbox"]');
    expect((finalCheckboxes[0] as HTMLInputElement).checked).toBe(true);
    expect((finalCheckboxes[1] as HTMLInputElement).checked).toBe(false);
    expect((finalCheckboxes[2] as HTMLInputElement).checked).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it('keeps global switch disabled and skips policy persistence when user turns it off while activation probe is pending', async () => {
    mocks.policyData = {
      ...DefaultSystemModerationPolicy,
      enabled: false
    };
    const baiduPlugin: AdminModerationPluginItemType = {
      pluginId: 'baidu',
      source: 'system',
      name: 'Baidu Moderation',
      provider: 'baidu',
      enabled: false,
      hasConfiguredSecrets: true
    };
    mocks.pluginsData = [baiduPlugin];

    let resolveSave!: (value: AdminModerationPluginItemType) => void;
    mocks.saveModerationConfig.mockReturnValueOnce(
      new Promise<AdminModerationPluginItemType>((resolve) => {
        resolveSave = resolve;
      })
    );

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const totalSwitch = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      totalSwitch.click();
    });
    const activateBtn = host.querySelector('[data-plugin-activate="baidu"]') as HTMLButtonElement;
    await act(async () => {
      activateBtn.click();
    });

    // 在探测返回前关闭总开关
    await act(async () => {
      totalSwitch.click();
    });
    expect(totalSwitch.checked).toBe(false);

    await act(async () => {
      resolveSave({ ...baiduPlugin, enabled: true });
      await Promise.resolve();
    });

    expect(mocks.updateModerationPolicy).not.toHaveBeenCalled();
    expect((host.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it('exposes only the service TOC item when disabled and wires AdminSettingPage onSave validation', async () => {
    mocks.policyData = {
      ...DefaultSystemModerationPolicy,
      enabled: false
    };
    mocks.updateModerationPolicy.mockResolvedValue({
      ...DefaultSystemModerationPolicy,
      enabled: false
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.lastTocItems).toEqual([
      { id: 'service', label: 'admin:moderation.service_title' }
    ]);

    // Saving while disabled succeeds without requiring an active plugin
    await act(async () => {
      await mocks.lastOnSave?.();
    });
    expect(mocks.updateModerationPolicy).toHaveBeenCalledWith({
      ...DefaultSystemModerationPolicy,
      enabled: false
    });

    // Turning on moderation without an active plugin blocks save with an error toast
    const totalSwitch = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      totalSwitch.click();
    });
    mocks.updateModerationPolicy.mockClear();

    await act(async () => {
      await mocks.lastOnSave?.();
    });
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'error',
      title: 'admin:moderation.select_plugin_required'
    });
    expect(mocks.updateModerationPolicy).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });

  it('keeps AdminSettingPage loading and form controls disabled throughout save and post-save refetch', async () => {
    const baiduPlugin: AdminModerationPluginItemType = {
      pluginId: 'baidu',
      source: 'system',
      name: 'Baidu Moderation',
      provider: 'baidu',
      enabled: true,
      hasConfiguredSecrets: true
    };
    const initialPolicy: SystemModerationPolicyType = {
      ...DefaultSystemModerationPolicy,
      enabled: true,
      activePluginId: 'baidu'
    };
    mocks.policyData = initialPolicy;
    mocks.pluginsData = [baiduPlugin];

    let resolveUpdate!: (value: SystemModerationPolicyType) => void;
    mocks.updateModerationPolicy.mockReturnValueOnce(
      new Promise<SystemModerationPolicyType>((resolve) => {
        resolveUpdate = resolve;
      })
    );
    let resolveRefetchPolicy!: (value: SystemModerationPolicyType) => void;
    let resolveRefetchPlugins!: (value: AdminModerationPluginItemType[]) => void;

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.lastIsLoading).toBe(false);
    expect(mocks.lastIsSaving).toBe(false);

    // Prepare deferred post-save refetch promises before submitting
    mocks.getModerationPolicy.mockReturnValueOnce(
      new Promise<SystemModerationPolicyType>((resolve) => {
        resolveRefetchPolicy = resolve;
      })
    );
    mocks.getModerationPluginList.mockReturnValueOnce(
      new Promise<AdminModerationPluginItemType[]>((resolve) => {
        resolveRefetchPlugins = resolve;
      })
    );

    // Trigger save without awaiting completion
    let savePromise!: Promise<unknown> | void;
    await act(async () => {
      savePromise = mocks.lastOnSave?.();
      await Promise.resolve();
    });

    // 1. While update request is pending: AdminSettingPage is loading & saving, switches are disabled
    expect(mocks.lastIsLoading).toBe(true);
    expect(mocks.lastIsSaving).toBe(true);
    const switchesDuringUpdate = Array.from(
      host.querySelectorAll('input[type="checkbox"]')
    ) as HTMLInputElement[];
    expect(switchesDuringUpdate.length).toBeGreaterThan(1);
    expect(switchesDuringUpdate.every((input) => input.disabled)).toBe(true);

    // Clicking a disabled switch during save does not mutate state
    await act(async () => {
      switchesDuringUpdate[1].click();
    });
    expect(switchesDuringUpdate[1].checked).toBe(true);

    // 2. After update resolves, while post-save refetch is still pending: page MUST remain busy
    await act(async () => {
      resolveUpdate(initialPolicy);
      await Promise.resolve();
    });
    expect(mocks.lastIsLoading).toBe(true);
    expect(mocks.lastIsSaving).toBe(true);
    const switchesDuringRefetch = Array.from(
      host.querySelectorAll('input[type="checkbox"]')
    ) as HTMLInputElement[];
    expect(switchesDuringRefetch.every((input) => input.disabled)).toBe(true);

    // 3. Once post-save refetch finishes: busy state clears and controls re-enable
    await act(async () => {
      resolveRefetchPolicy(initialPolicy);
      resolveRefetchPlugins([baiduPlugin]);
      await savePromise;
    });
    expect(mocks.lastIsLoading).toBe(false);
    expect(mocks.lastIsSaving).toBe(false);
    const switchesAfterSave = Array.from(
      host.querySelectorAll('input[type="checkbox"]')
    ) as HTMLInputElement[];
    expect(switchesAfterSave.every((input) => !input.disabled)).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it('does not overwrite newer draft edits when a stale getAdminModerationPolicy response resolves', async () => {
    let resolveInitialFetch!: (value: SystemModerationPolicyType) => void;
    mocks.getModerationPolicy.mockReturnValueOnce(
      new Promise<SystemModerationPolicyType>((resolve) => {
        resolveInitialFetch = resolve;
      })
    );

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });

    // Simulate a draft edit happening before the stale policy fetch completes
    // (e.g., via programmatic update or race while fetchPolicy is still pending)
    const totalSwitch = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(totalSwitch.checked).toBe(false);
    expect(totalSwitch.disabled).toBe(true);

    // Even if an event fires directly (bypassing disabled attribute), draftRevisionRef protects it
    totalSwitch.disabled = false;
    await act(async () => {
      totalSwitch.click();
    });
    expect(totalSwitch.checked).toBe(true);

    // Stale fetch returns enabled: false — must NOT clobber the newer enabled: true draft
    await act(async () => {
      resolveInitialFetch({
        ...DefaultSystemModerationPolicy,
        enabled: false
      });
      await Promise.resolve();
    });

    expect((host.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it('serializes overlapping plugin activation and policy save under real useRequest without locking the page', async () => {
    const baiduPlugin: AdminModerationPluginItemType = {
      pluginId: 'baidu',
      source: 'system',
      name: 'Baidu Moderation',
      provider: 'baidu',
      enabled: true,
      hasConfiguredSecrets: true
    };
    const keywordPlugin: AdminModerationPluginItemType = {
      pluginId: 'keyword',
      source: 'system',
      name: 'Keyword Moderation',
      provider: 'keyword',
      enabled: false,
      hasConfiguredSecrets: true
    };
    const initialPolicy: SystemModerationPolicyType = {
      ...DefaultSystemModerationPolicy,
      enabled: true,
      activePluginId: 'baidu'
    };
    mocks.policyData = initialPolicy;
    mocks.pluginsData = [baiduPlugin, keywordPlugin];

    let resolveActivate!: (value: AdminModerationPluginItemType) => void;
    mocks.saveModerationConfig.mockReturnValueOnce(
      new Promise<AdminModerationPluginItemType>((resolve) => {
        resolveActivate = resolve;
      })
    );

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.lastIsLoading).toBe(false);
    expect(mocks.lastIsSaving).toBe(false);
    // Initial load has completed; reset counters to track post-mount calls cleanly
    mocks.getModerationPolicy.mockClear();
    mocks.getModerationPluginList.mockClear();

    const updatedPlugins: AdminModerationPluginItemType[] = [
      { ...baiduPlugin, enabled: false },
      { ...keywordPlugin, enabled: true }
    ];
    const savedPolicy: SystemModerationPolicyType = {
      ...initialPolicy,
      activePluginId: 'keyword'
    };

    let resolveActivationRefresh!: (value: AdminModerationPluginItemType[]) => void;
    let resolveSaveUpdate!: (value: SystemModerationPolicyType) => void;
    let resolveSavePolicyRefresh!: (value: SystemModerationPolicyType) => void;
    let resolveSavePluginsRefresh!: (value: AdminModerationPluginItemType[]) => void;

    mocks.getModerationPluginList
      .mockReturnValueOnce(
        new Promise<AdminModerationPluginItemType[]>((resolve) => {
          resolveActivationRefresh = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise<AdminModerationPluginItemType[]>((resolve) => {
          resolveSavePluginsRefresh = resolve;
        })
      );
    mocks.updateModerationPolicy.mockReturnValueOnce(
      new Promise<SystemModerationPolicyType>((resolve) => {
        resolveSaveUpdate = resolve;
      })
    );
    mocks.getModerationPolicy.mockReturnValueOnce(
      new Promise<SystemModerationPolicyType>((resolve) => {
        resolveSavePolicyRefresh = resolve;
      })
    );

    // Expand collapsed plugin list (activePluginId is already set so list defaults to collapsed)
    const expandIcon = host.querySelector(
      '[aria-label="admin:moderation.expand_list"]'
    ) as HTMLElement;
    await act(async () => {
      expandIcon.click();
    });

    // 1. Trigger plugin activation for keyword (in-flight)
    const activateKeywordBtn = host.querySelector(
      '[data-plugin-activate="keyword"]'
    ) as HTMLButtonElement;
    await act(async () => {
      activateKeywordBtn.click();
    });
    expect(mocks.saveModerationConfig).toHaveBeenCalledWith({
      pluginId: 'keyword',
      enabled: true
    });
    expect(
      host.querySelector('[data-plugin-row="baidu"]')?.getAttribute('data-plugin-disabled')
    ).toBe('true');

    // 2. Before activation returns, click Save -> save queues behind activation and locks controls
    let savePromise!: Promise<unknown> | void;
    await act(async () => {
      savePromise = mocks.lastOnSave?.();
      await Promise.resolve();
    });
    expect(mocks.lastIsLoading).toBe(true);
    expect(mocks.lastIsSaving).toBe(true);
    expect(mocks.updateModerationPolicy).not.toHaveBeenCalled();

    // 3. Activation config request finishes -> triggers activation's fetchPlugins; save must still wait
    await act(async () => {
      resolveActivate({ ...keywordPlugin, enabled: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.getModerationPluginList).toHaveBeenCalledTimes(1);
    expect(mocks.updateModerationPolicy).not.toHaveBeenCalled();

    // 4. Activation's fetchPlugins resolves -> queued save now runs with activePluginId = 'keyword'
    await act(async () => {
      resolveActivationRefresh(updatedPlugins);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.updateModerationPolicy).toHaveBeenCalledWith(savedPolicy);

    // 5. Save update resolves -> post-save refetch runs non-overlapping fetchPolicy & fetchPlugins
    await act(async () => {
      resolveSaveUpdate(savedPolicy);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.getModerationPolicy).toHaveBeenCalledTimes(1);
    expect(mocks.getModerationPluginList).toHaveBeenCalledTimes(2);
    expect(mocks.lastIsLoading).toBe(true);
    expect(mocks.lastIsSaving).toBe(true);

    // 6. Both post-save refetches resolve -> save settles cleanly and page unlocks
    await act(async () => {
      resolveSavePolicyRefresh(savedPolicy);
      resolveSavePluginsRefresh(updatedPlugins);
      await savePromise;
    });
    expect(mocks.lastIsLoading).toBe(false);
    expect(mocks.lastIsSaving).toBe(false);
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'success',
      title: 'admin:moderation.save_success'
    });
    const switchesAfterSave = Array.from(
      host.querySelectorAll('input[type="checkbox"]')
    ) as HTMLInputElement[];
    expect(switchesAfterSave.every((input) => !input.disabled)).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it('still completes a queued policy save and unlocks the page if the preceding plugin activation fails', async () => {
    const baiduPlugin: AdminModerationPluginItemType = {
      pluginId: 'baidu',
      source: 'system',
      name: 'Baidu Moderation',
      provider: 'baidu',
      enabled: true,
      hasConfiguredSecrets: true
    };
    const keywordPlugin: AdminModerationPluginItemType = {
      pluginId: 'keyword',
      source: 'system',
      name: 'Keyword Moderation',
      provider: 'keyword',
      enabled: false,
      hasConfiguredSecrets: true
    };
    const initialPolicy: SystemModerationPolicyType = {
      ...DefaultSystemModerationPolicy,
      enabled: true,
      activePluginId: 'baidu'
    };
    mocks.policyData = initialPolicy;
    mocks.pluginsData = [baiduPlugin, keywordPlugin];

    let rejectActivate!: (reason?: unknown) => void;
    mocks.saveModerationConfig.mockReturnValueOnce(
      new Promise<AdminModerationPluginItemType>((_resolve, reject) => {
        rejectActivate = reject;
      })
    );
    mocks.updateModerationPolicy.mockResolvedValueOnce(initialPolicy);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const expandIcon = host.querySelector(
      '[aria-label="admin:moderation.expand_list"]'
    ) as HTMLElement;
    await act(async () => {
      expandIcon.click();
    });

    const activateKeywordBtn = host.querySelector(
      '[data-plugin-activate="keyword"]'
    ) as HTMLButtonElement;
    await act(async () => {
      activateKeywordBtn.click();
    });

    let savePromise!: Promise<unknown> | void;
    await act(async () => {
      savePromise = mocks.lastOnSave?.();
      await Promise.resolve();
    });
    expect(mocks.lastIsLoading).toBe(true);
    expect(mocks.lastIsSaving).toBe(true);

    // Reject activation -> queue must recover so the queued save finishes with previous activePluginId
    await act(async () => {
      rejectActivate(new Error('probe failed'));
      await savePromise;
    });

    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'error',
      title: 'probe failed'
    });
    expect(mocks.updateModerationPolicy).toHaveBeenCalledWith(initialPolicy);
    expect(mocks.lastIsLoading).toBe(false);
    expect(mocks.lastIsSaving).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it('preserves unsaved policy draft edits when deleting an inactive plugin', async () => {
    const baiduPlugin: AdminModerationPluginItemType = {
      pluginId: 'baidu',
      source: 'system',
      name: 'Baidu Moderation',
      provider: 'baidu',
      enabled: true,
      hasConfiguredSecrets: true
    };
    const keywordPlugin: AdminModerationPluginItemType = {
      pluginId: 'keyword',
      source: 'system',
      name: 'Keyword Moderation',
      provider: 'keyword',
      enabled: false,
      hasConfiguredSecrets: true
    };
    const persistedPolicy: SystemModerationPolicyType = {
      ...DefaultSystemModerationPolicy,
      enabled: true,
      activePluginId: 'baidu',
      hooks: {
        ...DefaultSystemModerationPolicy.hooks,
        userInput: true
      }
    };
    mocks.policyData = persistedPolicy;
    mocks.pluginsData = [baiduPlugin, keywordPlugin];
    mocks.deleteModerationPlugin.mockResolvedValueOnce(undefined);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Make an unsaved draft edit: turn off the userInput moderation hook switch
    const inputHookCheckbox = host.querySelector(
      '[data-switch-row="admin:moderation.hook_user_input"] input[type="checkbox"]'
    ) as HTMLInputElement;
    expect(inputHookCheckbox.checked).toBe(true);
    await act(async () => {
      inputHookCheckbox.click();
    });
    expect(inputHookCheckbox.checked).toBe(false);

    // Expand plugin list and delete the inactive keyword plugin
    const expandIcon = host.querySelector(
      '[aria-label="admin:moderation.expand_list"]'
    ) as HTMLElement;
    await act(async () => {
      expandIcon.click();
    });

    mocks.pluginsData = [baiduPlugin];
    const deleteKeywordBtn = host.querySelector(
      '[data-plugin-delete="keyword"]'
    ) as HTMLButtonElement;
    await act(async () => {
      deleteKeywordBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.deleteModerationPlugin).toHaveBeenCalledWith({
      pluginId: 'keyword',
      source: 'system'
    });
    // Server still returns hooks.userInput = true, but the unsaved draft edit (false) must be preserved
    expect(
      (
        host.querySelector(
          '[data-switch-row="admin:moderation.hook_user_input"] input[type="checkbox"]'
        ) as HTMLInputElement
      ).checked
    ).toBe(false);
    expect(mocks.lastIsLoading).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it('does not show save_success toast when queued save fails active-plugin validation', async () => {
    mocks.policyData = {
      ...DefaultSystemModerationPolicy,
      enabled: true,
      activePluginId: undefined
    };
    mocks.pluginsData = [];

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      await mocks.lastOnSave?.();
    });

    expect(mocks.updateModerationPolicy).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'error',
      title: 'admin:moderation.select_plugin_required'
    });
    expect(mocks.toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'success', title: 'admin:moderation.save_success' })
    );

    await act(async () => {
      root.unmount();
    });
  });

  it('renders the active-service row as a native button that toggles the plugin list when plugins exist, and keeps chevron single-toggle', async () => {
    const keywordPlugin: AdminModerationPluginItemType = {
      pluginId: 'keyword',
      source: 'system',
      name: 'Keyword Moderation',
      provider: 'keyword',
      enabled: false,
      hasConfiguredSecrets: false
    };
    mocks.policyData = {
      ...DefaultSystemModerationPolicy,
      enabled: true,
      activePluginId: undefined
    };
    mocks.pluginsData = [keywordPlugin];

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Initially expanded (no activePluginId)
    expect(host.querySelector('[data-plugin-row="keyword"]')).not.toBeNull();
    const activeServiceLabel = Array.from(host.querySelectorAll('span')).find(
      (el) => el.textContent === 'admin:moderation.active_service'
    ) as HTMLElement;
    expect(activeServiceLabel).toBeTruthy();

    const rowButton = activeServiceLabel.closest('button') as HTMLButtonElement;
    expect(rowButton).not.toBeNull();
    expect(rowButton.getAttribute('type')).toBe('button');
    expect(rowButton.getAttribute('role')).toBeNull();
    expect(rowButton.getAttribute('aria-expanded')).toBe('true');

    // Clicking the left label collapses the list
    await act(async () => {
      activeServiceLabel.click();
    });
    expect(host.querySelector('[data-plugin-row="keyword"]')).toBeNull();
    expect(rowButton.getAttribute('aria-expanded')).toBe('false');

    // Clicking the chevron icon expands it cleanly (no double toggle)
    const expandIcon = host.querySelector(
      '[aria-label="admin:moderation.expand_list"]'
    ) as HTMLElement;
    await act(async () => {
      expandIcon.click();
    });
    expect(host.querySelector('[data-plugin-row="keyword"]')).not.toBeNull();
    expect(rowButton.getAttribute('aria-expanded')).toBe('true');

    // Holding Space (repeated keydown) does not fire manual toggle handlers on a native button
    await act(async () => {
      rowButton.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true })
      );
    });
    expect(host.querySelector('[data-plugin-row="keyword"]')).not.toBeNull();

    // Activating the native button directly collapses the list
    await act(async () => {
      rowButton.click();
    });
    expect(host.querySelector('[data-plugin-row="keyword"]')).toBeNull();
    expect(rowButton.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      root.unmount();
    });
  });

  it('renders a static row and does not collapse the empty state when no plugins exist', async () => {
    mocks.policyData = {
      ...DefaultSystemModerationPolicy,
      enabled: true,
      activePluginId: undefined
    };
    mocks.pluginsData = [];

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const activeServiceLabel = Array.from(host.querySelectorAll('span')).find(
      (el) => el.textContent === 'admin:moderation.active_service'
    ) as HTMLElement;
    expect(activeServiceLabel).toBeTruthy();
    expect(activeServiceLabel.closest('button')).toBeNull();
    expect(activeServiceLabel.closest('[role="button"]')).toBeNull();
    expect(host.textContent).toContain('admin:moderation.empty_plugins');

    await act(async () => {
      activeServiceLabel.click();
    });
    expect(host.textContent).toContain('admin:moderation.empty_plugins');

    await act(async () => {
      root.unmount();
    });
  });

  it('displays unknown policy actions neutrally, omits untouched unknown actions on save, and sends explicitly selected known actions', async () => {
    const baiduPlugin: AdminModerationPluginItemType = {
      pluginId: 'baidu',
      source: 'system',
      name: 'Baidu Moderation',
      provider: 'baidu',
      enabled: true,
      hasConfiguredSecrets: true
    };
    const unknownPolicy: SystemModerationPolicyReadType = {
      enabled: true,
      activePluginId: 'baidu',
      hooks: { userInput: true, modelInput: false, finalOutput: true },
      strategy: {
        streamInterval: 40,
        suspectedRiskAction: UNKNOWN_ENUM_VALUE,
        serviceExceptionAction: UNKNOWN_ENUM_VALUE
      }
    };
    mocks.policyData = unknownPolicy;
    mocks.pluginsData = [baiduPlugin];
    mocks.updateModerationPolicy.mockResolvedValue({
      ...unknownPolicy,
      enabled: false
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const riskSelect = host.querySelector(
      '[data-form-item="admin:moderation.suspected_risk"] [data-my-select="true"]'
    ) as HTMLElement;
    const exceptionSelect = host.querySelector(
      '[data-form-item="admin:moderation.service_exception"] [data-my-select="true"]'
    ) as HTMLElement;
    expect(riskSelect.getAttribute('data-value')).toBe('');
    expect(riskSelect.getAttribute('data-placeholder')).toBe(
      'admin:moderation.unknown_action_keep_current'
    );
    expect(exceptionSelect.getAttribute('data-value')).toBe('');
    expect(exceptionSelect.getAttribute('data-placeholder')).toBe(
      'admin:moderation.unknown_action_keep_current'
    );

    // 1. 仅关闭总开关后保存：两个未修改的未知动作必须从 POST 载荷中省略
    const disabledUnknownPolicy: SystemModerationPolicyReadType = {
      ...unknownPolicy,
      enabled: false
    };
    mocks.policyData = disabledUnknownPolicy;
    mocks.updateModerationPolicy.mockResolvedValueOnce(disabledUnknownPolicy);
    const totalSwitch = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      totalSwitch.click();
    });
    await act(async () => {
      await mocks.lastOnSave?.();
    });
    expect(mocks.updateModerationPolicy).toHaveBeenLastCalledWith({
      enabled: false,
      activePluginId: 'baidu',
      hooks: { userInput: true, modelInput: false, finalOutput: true },
      strategy: {
        streamInterval: 40
      }
    });

    // 2. 重新开启并显式选择疑似风险动作，仅发送已显式选择的动作，保留另一个未修改的未知动作省略
    const partialKnownPolicy: SystemModerationPolicyReadType = {
      ...unknownPolicy,
      strategy: {
        streamInterval: 40,
        suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
        serviceExceptionAction: UNKNOWN_ENUM_VALUE
      }
    };
    mocks.policyData = partialKnownPolicy;
    mocks.updateModerationPolicy.mockResolvedValueOnce(partialKnownPolicy);
    await act(async () => {
      totalSwitch.click();
    });
    const passAndLogOption = host.querySelector(
      `[data-form-item="admin:moderation.suspected_risk"] [data-select-option="${ModerationRiskActionEnum.passAndLog}"]`
    ) as HTMLButtonElement;
    await act(async () => {
      passAndLogOption.click();
    });
    await act(async () => {
      await mocks.lastOnSave?.();
    });
    expect(mocks.updateModerationPolicy).toHaveBeenLastCalledWith({
      enabled: true,
      activePluginId: 'baidu',
      hooks: { userInput: true, modelInput: false, finalOutput: true },
      strategy: {
        streamInterval: 40,
        suspectedRiskAction: ModerationRiskActionEnum.passAndLog
      }
    });
    expect(mocks.updateModerationPolicy.mock.calls.at(-1)?.[0]?.strategy).not.toHaveProperty(
      'serviceExceptionAction'
    );

    // 3. 继续显式选择服务异常动作，两个已知动作均包含在 POST 载荷中
    const fullyKnownPolicy: SystemModerationPolicyReadType = {
      ...partialKnownPolicy,
      strategy: {
        streamInterval: 40,
        suspectedRiskAction: ModerationRiskActionEnum.passAndLog,
        serviceExceptionAction: ModerationExceptionActionEnum.block
      }
    };
    mocks.policyData = fullyKnownPolicy;
    mocks.updateModerationPolicy.mockResolvedValueOnce(fullyKnownPolicy);
    const exceptionBlockOption = host.querySelector(
      `[data-form-item="admin:moderation.service_exception"] [data-select-option="${ModerationExceptionActionEnum.block}"]`
    ) as HTMLButtonElement;
    await act(async () => {
      exceptionBlockOption.click();
    });
    await act(async () => {
      await mocks.lastOnSave?.();
    });
    expect(mocks.updateModerationPolicy).toHaveBeenLastCalledWith(fullyKnownPolicy);

    await act(async () => {
      root.unmount();
    });
  });

  it('blocks saving an enabled policy when the active plugin is incompatible, while still allowing disabling', async () => {
    const incompatiblePlugin: AdminModerationPluginItemType = {
      pluginId: 'future-moderation',
      source: 'system',
      name: 'Future Moderation',
      provider: 'future',
      enabled: false,
      compatible: false,
      engines: { pluginServer: '>=1.4.0' },
      hasConfiguredSecrets: true
    };
    mocks.policyData = {
      ...DefaultSystemModerationPolicy,
      enabled: true,
      activePluginId: 'future-moderation'
    };
    mocks.pluginsData = [incompatiblePlugin];
    mocks.updateModerationPolicy.mockResolvedValue({
      ...DefaultSystemModerationPolicy,
      enabled: false,
      activePluginId: 'future-moderation'
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(React.createElement(ModerationPolicy));
    });
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      await mocks.lastOnSave?.();
    });

    expect(mocks.updateModerationPolicy).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith({
      status: 'error',
      title: 'app:toolkit_plugin_version_too_low'
    });

    // 关闭总开关后应允许保存停用
    const totalSwitch = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => {
      totalSwitch.click();
    });
    await act(async () => {
      await mocks.lastOnSave?.();
    });
    expect(mocks.updateModerationPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        enabled: false,
        activePluginId: 'future-moderation'
      })
    );

    await act(async () => {
      root.unmount();
    });
  });
});
