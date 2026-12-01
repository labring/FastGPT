import { JSDOM } from 'jsdom';
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Simulate } from 'react-dom/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import type { TeamMemberItemType } from '@fastgpt/global/support/user/team/type';

const mocks = vi.hoisted(() => ({
  members: [] as TeamMemberItemType[]
}));

vi.mock('@/web/support/user/team/api', () => ({ getTeamMembers: vi.fn() }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useScrollPagination', () => ({
  useScrollPagination: (
    _api: unknown,
    options?: { disabled?: boolean; params?: Record<string, unknown> }
  ) => {
    if (options?.disabled) {
      return {
        data: [],
        isInitialLoading: false,
        ScrollData: ({ children }: { children: React.ReactNode }) =>
          React.createElement('div', { 'data-testid': 'member-scroll' }, children)
      };
    }
    const keyword = String(options?.params?.searchKey ?? '')
      .trim()
      .toLowerCase();
    const data = keyword
      ? mocks.members.filter((item) => item.memberName.toLowerCase().includes(keyword))
      : mocks.members;
    return {
      data,
      isInitialLoading: false,
      ScrollData: ({ children }: { children: React.ReactNode }) =>
        React.createElement('div', { 'data-testid': 'member-scroll' }, children)
    };
  }
}));
vi.mock('@chakra-ui/react', () => {
  const Box = React.forwardRef(function MockBox(
    { children, onClick, onMouseDown, ...rest }: any,
    ref: any
  ) {
    return React.createElement(
      rest.as === 'button' ? 'button' : 'div',
      {
        ref,
        type: rest.as === 'button' ? (rest.type ?? 'button') : undefined,
        role: rest.role,
        'aria-selected': rest['aria-selected'],
        onClick,
        onMouseDown,
        'data-testid': rest['data-testid'],
        'aria-label': rest['aria-label']
      },
      children
    );
  });
  const PopoverContext = React.createContext(false);
  return {
    Box,
    Flex: Box,
    HStack: Box,
    Button: ({ children, onClick, isDisabled, isLoading, variant }: any) =>
      React.createElement(
        'button',
        { onClick, disabled: isDisabled || isLoading, 'data-variant': variant },
        children
      ),
    Input: ({ value, placeholder, onChange, onFocus, onClick, onKeyDown, isDisabled }: any) =>
      React.createElement('input', {
        value,
        placeholder,
        disabled: isDisabled,
        onChange,
        onFocus,
        onClick,
        onKeyDown
      }),
    Popover: ({ isOpen, children }: any) =>
      React.createElement(PopoverContext.Provider, { value: Boolean(isOpen) }, children),
    PopoverAnchor: ({ children }: any) => React.createElement(React.Fragment, null, children),
    PopoverContent: React.forwardRef(function MockPopoverContent({ children }: any, ref: any) {
      const isOpen = React.useContext(PopoverContext);
      if (!isOpen) return null;
      return React.createElement('div', { ref, 'data-testid': 'popover-content' }, children);
    }),
    Portal: ({ children }: any) => React.createElement(React.Fragment, null, children),
    useDisclosure: () => {
      const [isOpen, setIsOpen] = useState(false);
      return {
        isOpen,
        onOpen: () => setIsOpen(true),
        onClose: () => setIsOpen(false)
      };
    }
  };
});
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ title, children, footer }: any) =>
    React.createElement(
      'div',
      { 'data-testid': 'modal' },
      React.createElement('h2', null, title),
      children,
      React.createElement('div', { 'data-testid': 'footer' }, footer)
    )
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({
  default: ({ src }: { src?: string }) => React.createElement('span', { 'data-avatar': src ?? '' })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
}));
vi.mock('@fastgpt/web/components/common/Tag', () => ({
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement('span', { 'data-tag': 'true' }, children)
}));

import MemberTransferLeaveModal from '@/pageComponents/account/team/MemberTransferLeaveModal';

const createMember = (
  tmbId: string,
  memberName: string,
  role: `${TeamMemberRoleEnum}` = TeamMemberRoleEnum.member
): TeamMemberItemType => ({
  userId: `user-${tmbId}`,
  tmbId,
  teamId: 'team-1',
  memberName,
  avatar: `/avatar/${tmbId}.png`,
  role,
  status: TeamMemberStatusEnum.active,
  createTime: new Date('2026-01-01T00:00:00Z'),
  contact: ''
});

describe('MemberTransferLeaveModal', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.members = [
      createMember('tmb-owner', 'Owner Wang', TeamMemberRoleEnum.owner),
      createMember('tmb-self', 'Leaving Zhang'),
      createMember('tmb-target', 'Target Li')
    ];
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

  const renderModal = async ({
    mode = 'leave',
    onConfirm = vi.fn().mockResolvedValue(undefined),
    onClose = vi.fn()
  }: {
    mode?: 'leave' | 'remove';
    onConfirm?: (transferTmbId: string) => Promise<unknown>;
    onClose?: () => void;
  } = {}) => {
    await act(async () => {
      root.render(
        React.createElement(MemberTransferLeaveModal, {
          mode,
          member: { tmbId: 'tmb-self', memberName: 'Leaving Zhang', avatar: '/avatar/self.png' },
          onConfirm,
          onClose
        })
      );
    });
    return { onConfirm, onClose };
  };

  it('omits self member header in leave mode, lists active members excluding self, and disables confirm until selected', async () => {
    await renderModal({ mode: 'leave' });
    expect(container.querySelector('[data-avatar="/avatar/self.png"]')).toBeNull();
    expect(container.textContent).toContain('account_team:leave_team_transfer_tip');

    const confirmBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'account_team:user_team_leave_team'
    );
    expect(confirmBtn?.disabled).toBe(true);
    expect(confirmBtn?.getAttribute('data-variant')).toBe('dangerFill');

    const input = container.querySelector('input')!;
    expect(input.placeholder).toBe('account_team:select_resource_recipient');
    // 仅聚焦不自动展开下拉，防止 FocusLock 回落误弹面板；键盘 ArrowDown 展开并用 Enter 选中。
    await act(async () => {
      Simulate.focus(input);
    });
    expect(container.querySelector('[data-testid="popover-content"]')).toBeNull();

    await act(async () => {
      Simulate.keyDown(input, { key: 'ArrowDown' });
    });

    const optionButtons = Array.from(
      container.querySelectorAll('[data-testid="member-scroll"] button[role="option"]')
    );
    expect(optionButtons.map((el) => el.textContent)).toEqual([
      expect.stringContaining('Owner Wang'),
      expect.stringContaining('Target Li')
    ]);
    const scrollText = container.querySelector('[data-testid="member-scroll"]')?.textContent ?? '';
    expect(scrollText).toContain('account_team:owner');
    expect(scrollText).not.toContain('Leaving Zhang');

    // 分别用原生 KeyboardEvent 验证仅 isComposing=true 与仅 keyCode=229 两种输入法组合态，避免两信号相互掩盖。
    await act(async () => {
      Simulate.keyDown(input, {
        key: 'Enter',
        nativeEvent: new window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true })
      });
    });
    expect(input.value).toBe('');
    expect(confirmBtn?.disabled).toBe(true);

    await act(async () => {
      Simulate.keyDown(input, {
        key: 'Enter',
        keyCode: 229,
        nativeEvent: new window.KeyboardEvent('keydown', { key: 'Enter', keyCode: 229 })
      });
    });
    expect(input.value).toBe('');
    expect(confirmBtn?.disabled).toBe(true);

    // 再按 ArrowDown 切换到第二项 Target Li 并按 Enter 选中，确认按钮变为可用。
    await act(async () => {
      Simulate.keyDown(input, { key: 'ArrowDown' });
    });
    await act(async () => {
      Simulate.keyDown(input, { key: 'Enter' });
    });
    expect(input.value).toBe('Target Li');
    expect(confirmBtn?.disabled).toBe(false);
  });

  it('shows target member header and remove action copy in remove mode, and keeps modal open for retry on failure', async () => {
    const onConfirm = vi
      .fn()
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce(undefined);
    const { onClose } = await renderModal({ mode: 'remove', onConfirm });

    expect(container.querySelector('h2')?.textContent).toBe('account_team:kick_out_team');
    expect(container.querySelector('[data-avatar="/avatar/self.png"]')).not.toBeNull();
    expect(container.textContent).toContain('Leaving Zhang');
    expect(container.textContent).toContain('account_team:remove_member_transfer_tip');

    const input = container.querySelector('input')!;
    await act(async () => {
      input.click();
    });

    const ownerOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="member-scroll"] button[role="option"]'
      )
    ).find((el) => el.textContent?.includes('Owner Wang'))!;
    await act(async () => {
      ownerOption.click();
    });

    const confirmBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'account_team:kick_out_team'
    )!;
    expect(confirmBtn.getAttribute('data-variant')).toBe('dangerFill');
    expect(confirmBtn.disabled).toBe(false);

    // 首次失败后保留弹窗并恢复可重试状态。
    await act(async () => {
      confirmBtn.click();
    });
    expect(onConfirm).toHaveBeenCalledWith('tmb-owner');
    expect(onClose).not.toHaveBeenCalled();
    expect(confirmBtn.disabled).toBe(false);

    // 二次重试成功后关闭弹窗。
    await act(async () => {
      confirmBtn.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('blocks Enter selection before debounced search settles and renders empty state when only self matches', async () => {
    vi.useFakeTimers();
    try {
      await renderModal({ mode: 'leave' });
      const input = container.querySelector('input')!;
      await act(async () => {
        input.click();
      });

      // 快速输入 Target 后在防抖结束前立刻按 Enter，不得误选旧列表首项 Owner Wang。
      await act(async () => {
        input.value = 'Target';
        Simulate.change(input);
      });
      await act(async () => {
        Simulate.keyDown(input, { key: 'Enter' });
      });
      const confirmBtn = Array.from(container.querySelectorAll('button')).find(
        (btn) => btn.textContent === 'account_team:user_team_leave_team'
      )!;
      expect(input.value).toBe('Target');
      expect(confirmBtn.disabled).toBe(true);

      // 等待防抖刷新完成后按 Enter，正确选中 Target Li。
      await act(async () => {
        vi.advanceTimersByTime(250);
      });
      await act(async () => {
        Simulate.keyDown(input, { key: 'Enter' });
      });
      expect(input.value).toBe('Target Li');
      expect(confirmBtn.disabled).toBe(false);

      // 搜索本人时清除已选接收人，防抖完成后展示空态。
      await act(async () => {
        input.value = 'Leaving Zhang';
        Simulate.change(input);
      });
      expect(confirmBtn.disabled).toBe(true);
      await act(async () => {
        vi.advanceTimersByTime(250);
      });
      expect(container.textContent).toContain('account_team:no_transfer_member_found');
    } finally {
      vi.useRealTimers();
    }
  });
});
