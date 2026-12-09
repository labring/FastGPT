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

  it('filters self, guards IME composition, blocks stale Enter during debounce, and supports keyboard selection', async () => {
    vi.useFakeTimers();
    try {
      const { onClose } = await renderModal({ mode: 'leave' });
      expect(ctx.container.querySelector('[data-avatar="/avatar/self.png"]')).toBeNull();
      const confirmBtn = buttonByText('account_team:user_team_leave_team')!;
      expect(confirmBtn.disabled).toBe(true);

      const input = ctx.container.querySelector('input')!;
      await act(async () => Simulate.focus(input));
      expect(ctx.container.querySelector('[data-testid="popover-content"]')).toBeNull();

      await act(async () => Simulate.keyDown(input, { key: 'ArrowDown' }));
      const scrollText =
        ctx.container.querySelector('[data-testid="member-scroll"]')?.textContent ?? '';
      expect(scrollText).toContain('Owner Wang');
      expect(scrollText).toContain('Target Li');
      expect(scrollText).not.toContain('Leaving Zhang');

      // 菜单展开时首次按 Esc 仅收起候选并阻断冒泡，菜单已收起时再次按 Esc 允许关闭外层弹窗。
      await act(async () => Simulate.keyDown(input, { key: 'Escape' }));
      expect(ctx.container.querySelector('[data-testid="popover-content"]')).toBeNull();
      expect(onClose).toHaveBeenCalledTimes(0);

      await act(async () => Simulate.keyDown(input, { key: 'Escape' }));
      expect(onClose).toHaveBeenCalledTimes(1);

      await act(async () => Simulate.keyDown(input, { key: 'ArrowDown' }));

      for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
        await act(async () =>
          Simulate.keyDown(input, {
            key: 'Enter',
            ...(init.keyCode ? { keyCode: init.keyCode } : {}),
            nativeEvent: new window.KeyboardEvent('keydown', { key: 'Enter', ...init })
          })
        );
        expect(confirmBtn.disabled).toBe(true);
      }

      // 防抖期间回车不得误选旧候选，待防抖落定后回车选中匹配项。
      await act(async () => {
        input.value = 'Target';
        Simulate.change(input);
      });
      expect(ctx.container.querySelector('[data-testid="transferee-loading"]')).not.toBeNull();
      await act(async () => Simulate.keyDown(input, { key: 'Enter' }));
      expect(confirmBtn.disabled).toBe(true);

      await act(async () => vi.advanceTimersByTime(250));
      await act(async () => Simulate.keyDown(input, { key: 'Enter' }));
      expect(input.value).toBe('Target Li');
      expect(confirmBtn.disabled).toBe(false);

      // 仅匹配自身时展示空态。
      await act(async () => {
        input.value = 'Leaving Zhang';
        Simulate.change(input);
      });
      await act(async () => vi.advanceTimersByTime(250));
      expect(ctx.container.textContent).toContain('account_team:no_transfer_member_found');
    } finally {
      vi.useRealTimers();
    }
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

    await ctx.selectOption(ctx.container, 'Owner Wang');
    const confirmBtn = buttonByText('account_team:kick_out_team')!;

    await act(async () => confirmBtn.click());
    expect(onConfirm).toHaveBeenCalledWith('tmb-owner');
    expect(onClose).not.toHaveBeenCalled();
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => confirmBtn.click());
    await act(async () =>
      ctx.container.querySelector<HTMLButtonElement>('[data-testid="modal-close"]')!.click()
    );
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => resolveSecond());
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
