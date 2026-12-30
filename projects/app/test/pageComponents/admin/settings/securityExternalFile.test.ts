import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveDomainEffectiveConfig } from '@fastgpt/global/common/system/config/schema';

const mocks = vi.hoisted(() => ({
  patch: vi.fn(),
  effectiveConfig: {} as Record<string, unknown>,
  save: undefined as undefined | (() => Promise<unknown>)
}));
vi.mock('@/web/common/system/useDomainConfig', () => ({
  useDomainConfig: () => ({
    effectiveConfig: mocks.effectiveConfig,
    isLoading: false,
    isUpdating: false,
    patchConfig: mocks.patch
  })
}));
vi.mock('@/pageComponents/admin/useAdminPermission', () => ({
  useAdminPermission: () => ({ isFieldVisible: () => false })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string, options?: { count: number }) => (options ? key + ':' + options.count : key)
  })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@chakra-ui/react', () => ({
  Flex: ({ children }: any) => React.createElement('div', null, children),
  IconButton: ({ onClick, 'aria-label': label }: any) =>
    React.createElement('button', { onClick, 'aria-label': label }),
  Input: React.forwardRef(function Input({ isInvalid, ...props }: any, ref: any) {
    return React.createElement('input', { ...props, ref, 'aria-invalid': isInvalid });
  }),
  Button: ({ children, onClick, isDisabled, 'aria-haspopup': popup }: any) =>
    React.createElement(
      'button',
      { onClick, disabled: isDisabled, 'aria-haspopup': popup },
      children
    ),
  Text: ({ children, role }: any) => React.createElement('p', { role }, children),
  Textarea: React.forwardRef(function Textarea({ isInvalid, ...props }: any, ref: any) {
    return React.createElement('textarea', { ...props, ref, 'aria-invalid': isInvalid });
  }),
  Box: ({ children }: any) => React.createElement('div', null, children),
  SimpleGrid: ({ children }: any) => React.createElement('div', { 'data-grid': '' }, children)
}));
vi.mock('@/pageComponents/admin/settings/AdminSettingPage', () => ({
  default: ({ children, onSave }: any) => {
    mocks.save = onSave;
    return React.createElement('div', null, children);
  }
}));
vi.mock('@/pageComponents/admin/settings/AdminSettingSection', () => ({
  default: ({ children }: any) => children
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children, footer }: any) =>
    React.createElement('div', { role: 'dialog' }, children, footer)
}));
vi.mock('@/pageComponents/admin/settings/AdminSwitchRow', () => ({
  default: ({ label, isChecked, onChange, beforeSwitch }: any) =>
    React.createElement(
      React.Fragment,
      null,
      beforeSwitch,
      React.createElement(
        'button',
        {
          'data-label': label,
          'aria-checked': isChecked,
          onClick: () => onChange(!isChecked)
        },
        label
      )
    )
}));

import SecuritySettings from '@/pageComponents/admin/settings/security';

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement;
let dom: JSDOM;

beforeEach(() => {
  // 共享 setup 先在 Node 环境加载服务端配置，再为表单交互挂载 DOM。
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
  // React DOM 在挂载 JSDOM 之前已加载，新增行自动聚焦会进入旧版事件兼容分支。
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent: vi.fn(), detachEvent: vi.fn() });
  vi.stubGlobal('window', dom.window);
  vi.stubGlobal('document', dom.window.document);
  vi.stubGlobal('navigator', dom.window.navigator);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mocks.patch.mockReset().mockResolvedValue(undefined);
  mocks.save = undefined;
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  container?.remove();
  dom.window.close();
  vi.unstubAllGlobals();
});

/** 挂载真实表单并等待配置初始化，以验证隐藏输入与提交值之间的关系。 */
const renderSettings = async (overrides: Record<string, unknown>) => {
  mocks.effectiveConfig = resolveDomainEffectiveConfig({
    domain: 'security',
    overrides,
    options: { strict: false }
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(React.createElement(SecuritySettings)));
};

/** 通过 React change 事件更新受 react-hook-form 管理的输入框。 */
const changeInput = async (input: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  await act(async () => {
    input.value = value;
    Simulate.change(input);
  });
};

const dialogButton = (label: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
    (el) => el.textContent === label || el.getAttribute('aria-label') === label
  )!;

describe('security allowlist controls', () => {
  it('保留超限旧名单供修正，删至 100 条可确认，少于 100 条才可新增', async () => {
    await renderSettings({
      checkInternalIp: true,
      internalIpAllowlist: Array.from({ length: 101 }, (_, i) => `https://api${i}.example.org`)
    });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click()
    );
    expect(container.querySelectorAll('[role="dialog"] input')).toHaveLength(101);
    expect(container.querySelector<HTMLInputElement>('[role="dialog"] input')?.maxLength).toBe(
      1000
    );
    expect(dialogButton('common:Confirm').disabled).toBe(true);
    await act(async () => dialogButton('common:Delete 1').click());
    expect(dialogButton('common:Confirm').disabled).toBe(false);
    expect(dialogButton('admin:add').disabled).toBe(true);
    await act(async () => dialogButton('common:Delete 1').click());
    expect(dialogButton('admin:add').disabled).toBe(false);
  });

  it('开启才显示白名单入口，取消不修改，确认后按非空行计数并随页面保存', async () => {
    const rule = 'https://*.apps.example.org';
    await renderSettings({ checkInternalIp: false, internalIpAllowlist: [rule] });
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-label="admin:internal_ip_access_blocking_ssrf"]'
    )!;
    const entry = () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]');
    const fields = () => container.querySelectorAll<HTMLInputElement>('[role="dialog"] input');
    const clickAction = async (label: string) => {
      await act(async () => dialogButton(label).click());
    };

    expect(entry()).toBeNull();
    await act(async () => toggle.click());
    expect(entry()?.textContent).toBe('admin:internal_ip_allowlist_count:1');
    expect(fields()).toHaveLength(0);
    await act(async () => entry()!.click());
    await clickAction('common:Delete 1');
    await clickAction('common:Cancel');
    expect(fields()).toHaveLength(0);
    await act(async () => entry()!.click());
    expect(fields()[0].value).toBe(rule);

    await clickAction('admin:add');
    await changeInput(fields()[1], 'https://*');
    await clickAction('common:Confirm');
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'admin:internal_ip_allowlist_invalid'
    );
    expect(fields()[1].getAttribute('aria-invalid')).toBe('true');
    await changeInput(fields()[1], ' http://10.20.30.40:8080 ');
    await clickAction('admin:add');
    await clickAction('common:Confirm');
    expect(fields()).toHaveLength(0);
    expect(entry()?.textContent).toBe('admin:internal_ip_allowlist_count:2');
    expect(mocks.patch).not.toHaveBeenCalled();
    await act(async () => {
      await mocks.save!();
    });
    expect(mocks.patch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        checkInternalIp: true,
        internalIpAllowlist: [rule, 'http://10.20.30.40:8080']
      })
    );

    await act(async () => entry()!.click());
    await clickAction('common:Delete 1');
    expect(fields()[0].value).toBe('http://10.20.30.40:8080');
    await clickAction('common:Delete 1');
    await clickAction('common:Confirm');
    expect(entry()?.textContent).toBe('admin:internal_ip_allowlist_count:0');
    await act(async () => {
      await mocks.save!();
    });
    expect(mocks.patch).toHaveBeenLastCalledWith(
      expect.objectContaining({ internalIpAllowlist: [] })
    );
    await act(async () => toggle.click());
    expect(entry()).toBeNull();
    await act(async () => {
      await mocks.save!();
    });
    expect(mocks.patch.mock.calls.at(-1)?.[0]).not.toHaveProperty('internalIpAllowlist');
  });

  it.each([
    { value: 'https://legacy.example.com', text: 'https://legacy.example.com' },
    { value: { legacy: 'invalid' }, text: '{"legacy":"invalid"}' },
    {
      value: ['https://legacy.example.com', { legacy: 'invalid' }],
      text: 'https://legacy.example.com\n{"legacy":"invalid"}'
    }
  ])('keeps malformed legacy lists editable: $text', async ({ value, text }) => {
    await renderSettings({
      allowedOriginsEnabled: true,
      checkExternalFile: true,
      allowedOrigins: value,
      fileUrlWhitelist: value
    });

    const origins = container.querySelector<HTMLTextAreaElement>('[name="allowedOriginsText"]')!;
    const whitelist = container.querySelector<HTMLTextAreaElement>(
      '[name="fileUrlWhitelistText"]'
    )!;
    expect(origins.value).toBe(text);
    expect(whitelist.value).toBe(text);

    await changeInput(origins, 'https://repaired.example.com');
    await changeInput(whitelist, 'cdn.example.com');
    await act(async () => {
      await mocks.save!();
    });
    expect(mocks.patch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        allowedOrigins: ['https://repaired.example.com'],
        fileUrlWhitelist: ['cdn.example.com']
      })
    );
  });

  it('shows the allowlist only when enabled and retains it across disabling and saving', async () => {
    await renderSettings({ checkExternalFile: false, fileUrlWhitelist: ['cdn.example.com'] });
    const switchButton = container.querySelector<HTMLButtonElement>(
      '[data-label="admin:check_external_file"]'
    )!;
    expect(switchButton.closest('[data-grid]')?.querySelectorAll('button')).toHaveLength(1);
    expect(switchButton.getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('[name="fileUrlWhitelistText"]')).toBeNull();

    await act(async () => switchButton.click());
    expect(
      container.querySelector<HTMLTextAreaElement>('[name="fileUrlWhitelistText"]')?.value
    ).toBe('cdn.example.com');
    await act(async () => {
      await mocks.save!();
    });
    expect(mocks.patch).toHaveBeenLastCalledWith(
      expect.objectContaining({ checkExternalFile: true, fileUrlWhitelist: ['cdn.example.com'] })
    );

    await changeInput(
      container.querySelector<HTMLTextAreaElement>('[name="fileUrlWhitelistText"]')!,
      'cdn.example.com\nstatic.example.com'
    );
    await act(async () => switchButton.click());
    expect(container.querySelector('[name="fileUrlWhitelistText"]')).toBeNull();
    await act(async () => {
      await mocks.save!();
    });
    expect(mocks.patch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        checkExternalFile: false,
        fileUrlWhitelist: ['cdn.example.com', 'static.example.com']
      })
    );

    await act(async () => switchButton.click());
    const textarea = container.querySelector<HTMLTextAreaElement>('[name="fileUrlWhitelistText"]');
    expect(textarea?.value).toBe('cdn.example.com\nstatic.example.com');
    expect(textarea?.getAttribute('aria-label')).toBe('admin:external_resource_domain_whitelist');
  });

  it('retains allowed origins while disabled and restores them on re-enabling', async () => {
    const allowedOrigins = ['https://app.example.com', 'https://chat.example.com'];
    await renderSettings({ allowedOriginsEnabled: false, allowedOrigins });

    const switchButton = container.querySelector<HTMLButtonElement>(
      '[data-label="admin:allowed_origins"]'
    )!;
    expect(switchButton.closest('[data-grid]')?.querySelectorAll('button')).toHaveLength(1);
    expect(switchButton.getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('[name="allowedOriginsText"]')).toBeNull();

    await act(async () => {
      await mocks.save!();
    });
    expect(mocks.patch).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowedOriginsEnabled: false, allowedOrigins })
    );

    await act(async () => switchButton.click());
    let textarea = container.querySelector<HTMLTextAreaElement>('[name="allowedOriginsText"]');
    expect(textarea?.value).toBe(allowedOrigins.join('\n'));
    expect(textarea?.getAttribute('aria-label')).toBe('admin:allowed_origins');
    const editedOrigins = [...allowedOrigins, 'https://new.example.com'];
    await changeInput(textarea!, editedOrigins.join('\n'));
    await act(async () => {
      await mocks.save!();
    });
    expect(mocks.patch).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowedOriginsEnabled: true, allowedOrigins: editedOrigins })
    );

    await act(async () => switchButton.click());
    expect(container.querySelector('[name="allowedOriginsText"]')).toBeNull();
    await act(async () => {
      await mocks.save!();
    });
    expect(mocks.patch).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowedOriginsEnabled: false, allowedOrigins: editedOrigins })
    );

    await act(async () => switchButton.click());
    textarea = container.querySelector<HTMLTextAreaElement>('[name="allowedOriginsText"]');
    expect(textarea?.value).toBe(editedOrigins.join('\n'));
  });

  it.each([
    { origins: [], expectedEnabled: false },
    { origins: ['https://legacy.example.com'], expectedEnabled: true }
  ])(
    'initializes legacy allowlists from their content: $origins',
    async ({ origins, expectedEnabled }) => {
      await renderSettings({ allowedOrigins: origins });

      const switchButton = container.querySelector<HTMLButtonElement>(
        '[data-label="admin:allowed_origins"]'
      )!;
      expect(switchButton.getAttribute('aria-checked')).toBe(String(expectedEnabled));
      const textarea = container.querySelector<HTMLTextAreaElement>('[name="allowedOriginsText"]');
      expect(textarea?.value ?? null).toBe(expectedEnabled ? origins.join('\n') : null);
    }
  );

  it('allows the origins switch to be explicitly enabled with an empty list', async () => {
    await renderSettings({ allowedOriginsEnabled: true, allowedOrigins: [] });

    expect(
      container.querySelector('[data-label="admin:allowed_origins"]')?.getAttribute('aria-checked')
    ).toBe('true');
    expect(container.querySelector<HTMLTextAreaElement>('[name="allowedOriginsText"]')?.value).toBe(
      ''
    );
    await act(async () => {
      await mocks.save!();
    });
    expect(mocks.patch).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowedOriginsEnabled: true, allowedOrigins: [] })
    );
  });
});
