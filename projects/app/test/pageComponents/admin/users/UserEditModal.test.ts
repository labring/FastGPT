import { JSDOM } from 'jsdom';
import React, {
  act,
  forwardRef,
  useState,
  type ChangeEventHandler,
  type FocusEventHandler,
  type ReactNode
} from 'react';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import zhAdmin from '@fastgpt/web/i18n/zh-CN/admin.json';
import zhCommon from '@fastgpt/web/i18n/zh-CN/common.json';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';

const mocks = vi.hoisted(() => ({
  updateUser: vi.fn(),
  deleteUser: vi.fn(),
  toast: vi.fn(),
  passwordAvailable: true
}));

const zhResources: Record<string, Record<string, string>> = {
  admin: zhAdmin,
  common: zhCommon
};

const translateZh = (key: string) => {
  const [ns, ...rest] = key.split(':');
  const k = rest.join(':');
  return zhResources[ns]?.[k] ?? key;
};

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: translateZh })
}));
vi.mock('@/web/admin/user/api', () => ({
  updateUser: mocks.updateUser,
  deleteUser: mocks.deleteUser
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (fn: (...args: unknown[]) => unknown, opts?: { onSuccess?: () => void }) => ({
    runAsync: async (...args: unknown[]) => {
      const result = await fn(...args);
      opts?.onSuccess?.();
      return result;
    },
    loading: false
  })
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({
    isOpen,
    children,
    footer
  }: {
    isOpen: boolean;
    children?: ReactNode;
    footer?: ReactNode;
  }) => (isOpen ? React.createElement('section', { role: 'dialog' }, children, footer) : null)
}));
vi.mock('@fastgpt/web/components/common/MyPopover/PopoverConfirm', () => ({
  default: ({ Trigger }: { Trigger: ReactNode }) => React.createElement('span', {}, Trigger)
}));
vi.mock('@/pageComponents/admin/users/components/useAdminPasswordAvailability', () => ({
  useAdminPasswordAvailability: () => mocks.passwordAvailable,
  useAdminEditPasswordAvailability: () => (mocks.passwordAvailable ? 'available' : 'sso'),
  SsoPasswordUnavailableTip: () => React.createElement('div', {}, 'sso-tip')
}));

vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: { children?: ReactNode }) => React.createElement('div', {}, children),
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) =>
    React.createElement('button', { type: 'button', onClick }, children),
  FormControl: ({ children }: { children?: ReactNode }) => React.createElement('div', {}, children),
  FormLabel: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) =>
    React.createElement('label', { htmlFor }, children),
  HStack: ({ children }: { children?: ReactNode }) => React.createElement('div', {}, children),
  Input: forwardRef<
    HTMLInputElement,
    {
      id?: string;
      name?: string;
      onChange?: ChangeEventHandler<HTMLInputElement>;
      onBlur?: FocusEventHandler<HTMLInputElement>;
    }
  >(function MockInput({ id, name, onChange, onBlur }, ref) {
    return React.createElement('input', { id, name, onChange, onBlur, ref });
  }),
  RadioGroup: ({ children, defaultValue }: { children?: ReactNode; defaultValue?: string }) =>
    React.createElement(
      'div',
      { role: 'radiogroup', 'data-default-value': defaultValue },
      children
    ),
  Radio: forwardRef<
    HTMLInputElement,
    {
      name?: string;
      value: string;
      isDisabled?: boolean;
      onChange?: ChangeEventHandler<HTMLInputElement>;
      onBlur?: FocusEventHandler<HTMLInputElement>;
      children?: ReactNode;
    }
  >(function MockRadio({ name, value, isDisabled, onChange, onBlur, children }, ref) {
    return React.createElement(
      'label',
      { 'data-testid': `status-radio-${value}` },
      React.createElement('input', {
        type: 'radio',
        name,
        value,
        disabled: isDisabled,
        onChange,
        onBlur,
        ref
      }),
      React.createElement('span', {}, children)
    );
  }),
  useDisclosure: () => {
    const [isOpen, setOpen] = useState(false);
    return { isOpen, onOpen: () => setOpen(true), onClose: () => setOpen(false) };
  }
}));

describe('UserEditModal status options', () => {
  let dom: JSDOM;
  let createRoot: typeof import('react-dom/client').createRoot;
  let UserEditModal: typeof import('@/pageComponents/admin/users/components/UserEditModal').default;
  let container: HTMLDivElement;
  let root: Root;

  beforeAll(async () => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('HTMLInputElement', dom.window.HTMLInputElement);
    vi.stubGlobal('FileList', dom.window.FileList);
    vi.stubGlobal('Event', dom.window.Event);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    ({ createRoot } = await import('react-dom/client'));
    ({ default: UserEditModal } =
      await import('@/pageComponents/admin/users/components/UserEditModal'));
  });

  afterAll(() => {
    dom.window.close();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    mocks.updateUser.mockReset().mockResolvedValue(undefined);
    mocks.deleteUser.mockReset().mockResolvedValue(undefined);
    mocks.toast.mockReset();
    mocks.passwordAvailable = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const openModal = async (userData: { _id: string; username: string; status: string }) => {
    const getData = vi.fn();
    await act(async () => {
      root.render(React.createElement(UserEditModal, { data: userData, getData }));
    });
    const editBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === zhAdmin.edit
    );
    expect(editBtn).toBeTruthy();
    await act(async () => editBtn!.click());
    return { getData };
  };

  it('renders localized status labels while preserving enum radio values and submission payload', async () => {
    await openModal({ _id: 'u1', username: 'alice', status: UserStatusEnum.active });

    const radios = Array.from(
      container.querySelectorAll<HTMLLabelElement>('label[data-testid^="status-radio-"]')
    );
    expect(
      radios.map((label) => ({
        value: label.querySelector<HTMLInputElement>('input[type="radio"]')?.value,
        text: label.textContent
      }))
    ).toEqual([
      { value: UserStatusEnum.active, text: zhAdmin.user_status_active },
      { value: UserStatusEnum.forbidden, text: zhAdmin.user_status_forbidden },
      { value: UserStatusEnum.inactive, text: zhAdmin.user_status_inactive }
    ]);

    const forbiddenInput = container.querySelector<HTMLInputElement>(
      `input[type="radio"][value="${UserStatusEnum.forbidden}"]`
    )!;
    await act(async () => {
      forbiddenInput.click();
    });

    const confirmBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === zhAdmin.ok
    );
    expect(confirmBtn).toBeTruthy();
    await act(async () => confirmBtn!.click());

    expect(mocks.updateUser).toHaveBeenCalledWith({
      _id: 'u1',
      username: 'alice',
      status: UserStatusEnum.forbidden,
      password: undefined
    });
  });

  it('disables inactive option for restricted SSO users unless already inactive', async () => {
    mocks.passwordAvailable = false;
    await openModal({ _id: 'u2', username: 'sso-alice', status: UserStatusEnum.active });
    const inactiveForActive = container.querySelector<HTMLInputElement>(
      `input[type="radio"][value="${UserStatusEnum.inactive}"]`
    )!;
    expect(inactiveForActive.disabled).toBe(true);

    await openModal({ _id: 'u3', username: 'sso-bob', status: UserStatusEnum.inactive });
    const inactiveForInactive = container.querySelector<HTMLInputElement>(
      `input[type="radio"][value="${UserStatusEnum.inactive}"]`
    )!;
    expect(inactiveForInactive.disabled).toBe(false);
  });

  it('omits status on submit when initial status is unknown and admin does not change it', async () => {
    await openModal({ _id: 'u4', username: 'legacy', status: UNKNOWN_ENUM_VALUE });

    const confirmBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === zhAdmin.ok
    );
    await act(async () => confirmBtn!.click());

    expect(mocks.updateUser).toHaveBeenCalledWith({
      _id: 'u4',
      username: 'legacy',
      status: undefined,
      password: undefined
    });
  });
});
