import React, { act } from 'react';
import { Simulate } from 'react-dom/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';
import {
  handoverModalMocks,
  makeTeamMember,
  setupHandoverModalTest
} from './handoverModalTestUtils';
import MemberTransferLeaveModal from '@/pageComponents/account/team/MemberTransferLeaveModal';

describe('MemberTransferLeaveModal', () => {
  const ctx = setupHandoverModalTest();

  beforeEach(() => {
    handoverModalMocks.activeMembers = [
      makeTeamMember({
        tmbId: 'tmb-owner',
        memberName: 'Owner Wang',
        role: TeamMemberRoleEnum.owner
      }),
      makeTeamMember({ tmbId: 'tmb-self', memberName: 'Leaving Zhang' }),
      makeTeamMember({ tmbId: 'tmb-target', memberName: 'Target Li' })
    ];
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
    await ctx.render(
      React.createElement(MemberTransferLeaveModal, {
        mode,
        member: { tmbId: 'tmb-self', memberName: 'Leaving Zhang', avatar: '/avatar/self.png' },
        onConfirm,
        onClose
      })
    );
    return { onConfirm, onClose };
  };

  const buttonByText = (text: string) =>
    Array.from(ctx.container.querySelectorAll('button')).find((btn) => btn.textContent === text);

  it('omits self header in leave mode, filters self, guards IME composition, and supports keyboard selection', async () => {
    await renderModal({ mode: 'leave' });
    expect(ctx.container.querySelector('[data-avatar="/avatar/self.png"]')).toBeNull();
    expect(ctx.container.textContent).toContain('account_team:leave_team_transfer_tip');

    const cancelBtn = buttonByText('common:Cancel');
    const confirmBtn = buttonByText('account_team:user_team_leave_team')!;
    expect(cancelBtn?.getAttribute('data-size')).toBe('sm');
    expect(confirmBtn.getAttribute('data-size')).toBe('sm');
    expect(confirmBtn.getAttribute('data-variant')).toBe('dangerFill');
    expect(confirmBtn.disabled).toBe(true);

    const input = ctx.container.querySelector('input')!;
    expect(input.placeholder).toBe('account_team:select_resource_recipient');
    await act(async () => Simulate.focus(input));
    expect(ctx.container.querySelector('[data-testid="popover-content"]')).toBeNull();

    await act(async () => Simulate.keyDown(input, { key: 'ArrowDown' }));
    const options = Array.from(
      ctx.container.querySelectorAll('[data-testid="member-scroll"] button[role="option"]')
    );
    expect(options.map((el) => el.textContent)).toEqual([
      expect.stringContaining('Owner Wang'),
      expect.stringContaining('Target Li')
    ]);
    const scrollText =
      ctx.container.querySelector('[data-testid="member-scroll"]')?.textContent ?? '';
    expect(scrollText).toContain('account_team:owner');
    expect(scrollText).not.toContain('Leaving Zhang');

    // 验证 isComposing=true 与 keyCode=229 两种输入法组合态均不提前触发选中。
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      await act(async () =>
        Simulate.keyDown(input, {
          key: 'Enter',
          ...(init.keyCode ? { keyCode: init.keyCode } : {}),
          nativeEvent: new window.KeyboardEvent('keydown', { key: 'Enter', ...init })
        })
      );
      expect(input.value).toBe('');
      expect(confirmBtn.disabled).toBe(true);
    }

    await act(async () => Simulate.keyDown(input, { key: 'ArrowDown' }));
    await act(async () => Simulate.keyDown(input, { key: 'Enter' }));
    expect(input.value).toBe('Target Li');
    expect(confirmBtn.disabled).toBe(false);
  });

  it('shows target header in remove mode, keeps modal open for retry, and blocks close while submitting', async () => {
    let resolveSecond!: () => void;
    const onConfirm = vi
      .fn()
      .mockRejectedValueOnce(new Error('network error'))
      .mockImplementationOnce(() => new Promise<void>((r) => (resolveSecond = r)));
    const { onClose } = await renderModal({ mode: 'remove', onConfirm });

    expect(ctx.container.querySelector('h2')?.textContent).toBe('account_team:kick_out_team');
    expect(ctx.container.querySelector('[data-avatar="/avatar/self.png"]')).not.toBeNull();
    expect(ctx.container.textContent).toContain('account_team:remove_member_transfer_tip');

    await ctx.selectOption(ctx.container, 'Owner Wang');
    const confirmBtn = buttonByText('account_team:kick_out_team')!;
    expect(confirmBtn.disabled).toBe(false);

    // 首次失败保留弹窗并恢复可重试。
    await act(async () => confirmBtn.click());
    expect(onConfirm).toHaveBeenCalledWith('tmb-owner');
    expect(onClose).not.toHaveBeenCalled();
    expect(confirmBtn.disabled).toBe(false);

    // 提交中保留关闭按钮可见但拦截关闭，提交完成后关闭弹窗。
    await act(async () => confirmBtn.click());
    expect(
      ctx.container.querySelector('[data-testid="modal"]')?.getAttribute('data-show-close-button')
    ).toBe('true');
    await act(async () =>
      ctx.container.querySelector<HTMLButtonElement>('[data-testid="modal-close"]')!.click()
    );
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => resolveSecond());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows loading spinner during debounce, blocks stale Enter selection, and shows empty state when only self matches', async () => {
    vi.useFakeTimers();
    try {
      await renderModal({ mode: 'leave' });
      const input = ctx.container.querySelector('input')!;
      await act(async () => input.click());

      await act(async () => {
        input.value = 'Target';
        Simulate.change(input);
      });
      expect(ctx.container.querySelector('[data-testid="transferee-loading"]')).not.toBeNull();
      await act(async () => Simulate.keyDown(input, { key: 'Enter' }));
      const confirmBtn = buttonByText('account_team:user_team_leave_team')!;
      expect(confirmBtn.disabled).toBe(true);

      await act(async () => vi.advanceTimersByTime(250));
      await act(async () => Simulate.keyDown(input, { key: 'Enter' }));
      expect(input.value).toBe('Target Li');
      expect(confirmBtn.disabled).toBe(false);

      await act(async () => {
        input.value = 'Leaving Zhang';
        Simulate.change(input);
      });
      expect(confirmBtn.disabled).toBe(true);
      await act(async () => vi.advanceTimersByTime(250));
      expect(ctx.container.textContent).toContain('account_team:no_transfer_member_found');
    } finally {
      vi.useRealTimers();
    }
  });
});
