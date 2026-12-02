import React, { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import {
  handoverModalMocks,
  makeTeamMember,
  setupHandoverModalTest
} from './handoverModalTestUtils';
import PendingLeaveHandoverModal, {
  parseOrgDisplay
} from '@/pageComponents/account/team/PendingLeaveHandoverModal';

describe('PendingLeaveHandoverModal', () => {
  const ctx = setupHandoverModalTest();

  beforeEach(() => {
    handoverModalMocks.activeMembers = [
      makeTeamMember({ tmbId: 'tmb-target-1', memberName: 'Zhou Ning' }),
      makeTeamMember({ tmbId: 'tmb-target-2', memberName: 'Zhang Yan' })
    ];
    handoverModalMocks.pendingMembers = [
      makeTeamMember({
        tmbId: 'tmb-leave-1',
        memberName: 'Alice',
        status: TeamMemberStatusEnum.pendingLeave,
        orgs: ['/Sealos/SEO', '/Sealos/Product/Design'],
        updateTime: new Date('2026-11-12T08:00:00Z')
      }),
      makeTeamMember({
        tmbId: 'tmb-leave-2',
        memberName: 'Bob',
        status: TeamMemberStatusEnum.pendingLeave,
        updateTime: new Date('2026-11-15T08:00:00Z')
      })
    ];
  });

  const confirmCard = async (card: Element) => {
    await act(async () =>
      card.querySelector<HTMLButtonElement>('[data-testid="popover-confirm"] button')!.click()
    );
    await act(async () =>
      card.querySelector<HTMLButtonElement>('[data-testid="popover-confirm-yes"]')!.click()
    );
  };

  it('shows leaf org names with maxW, focusable full-path tooltip, supports clear, sinks completed cards, and auto-closes on last handover', async () => {
    expect(parseOrgDisplay(undefined)).toEqual({ leafNames: [], fullPaths: [] });
    expect(parseOrgDisplay(['/Sealos/SEO', '/Sealos/Product/Design'])).toEqual({
      leafNames: ['SEO', 'Design'],
      fullPaths: ['Sealos / SEO', 'Sealos / Product / Design']
    });

    const onClose = vi.fn();
    const onHandoverComplete = vi.fn();
    await ctx.render(
      React.createElement(PendingLeaveHandoverModal, { onClose, onHandoverComplete })
    );

    const card1 = ctx.container.querySelector('[data-testid="handover-card-pending-tmb-leave-1"]')!;
    const card2 = ctx.container.querySelector('[data-testid="handover-card-pending-tmb-leave-2"]')!;
    const orgsEl = card1.querySelector<HTMLElement>('[data-testid="handover-member-orgs"]')!;
    expect(orgsEl.textContent).toBe('SEO, Design');
    expect(orgsEl.getAttribute('data-max-w')).toBe('240px');
    expect(orgsEl.tabIndex).toBe(0);
    expect(orgsEl.closest('[data-tooltip-wrapper="true"]')).toBeNull();

    // 含层级/多部门时即使未溢出，键盘聚焦也展示完整路径 Tooltip 且失焦关闭。
    await act(async () => {
      orgsEl.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
    });
    expect(card1.querySelector('[role="tooltip"]')?.textContent).toContain(
      'Sealos / Product / Design'
    );
    await act(async () => {
      orgsEl.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true }));
    });
    expect(card1.querySelector('[role="tooltip"]')).toBeNull();

    expect(card1.querySelector('[data-testid="handover-member-leave-time"]')?.textContent).toBe(
      'account_team:leave_time:2026-11-12'
    );
    expect(card2.querySelector('[data-testid="handover-member-orgs"]')).toBeNull();

    // 选择后可清空；Popover 方向为 bottom-end。
    await ctx.selectOption(card1, 'Zhou Ning');
    expect(
      card1.querySelector('[data-testid="popover-confirm"]')?.getAttribute('data-placement')
    ).toBe('bottom-end');
    await act(async () =>
      card1.querySelector<HTMLButtonElement>('[data-testid="clear-transferee-btn"]')!.click()
    );
    expect(card1.querySelector('[data-testid="popover-confirm"]')).toBeNull();

    // 提交中保留关闭按钮可见但拦截关闭，提交完成后卡片沉底。
    let resolveFirst!: () => void;
    handoverModalMocks.delRemoveMember.mockImplementationOnce(
      () => new Promise<void>((r) => (resolveFirst = r))
    );
    await ctx.selectOption(card1, 'Zhou Ning');
    await confirmCard(card1);
    expect(
      ctx.container.querySelector('[data-testid="modal"]')?.getAttribute('data-show-close-button')
    ).toBe('true');
    await act(async () =>
      ctx.container.querySelector<HTMLButtonElement>('[data-testid="modal-close"]')!.click()
    );
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => resolveFirst());
    expect(handoverModalMocks.delRemoveMember).toHaveBeenCalledWith({
      tmbId: 'tmb-leave-1',
      transferTmbId: 'tmb-target-1',
      action: 'confirmLeave'
    });
    expect(handoverModalMocks.setPendingLeaveCount).toHaveBeenCalledWith(1);
    expect(handoverModalMocks.invalidatePendingLeaveCount).not.toHaveBeenCalled();
    expect(
      Array.from(ctx.container.querySelectorAll('[data-testid^="handover-card-"]')).map((el) =>
        el.getAttribute('data-testid')
      )
    ).toEqual(['handover-card-pending-tmb-leave-2', 'handover-card-completed-tmb-leave-1']);

    // 交接最后一位自动关闭并归零计数。
    const remainingCard = ctx.container.querySelector(
      '[data-testid="handover-card-pending-tmb-leave-2"]'
    )!;
    await ctx.selectOption(remainingCard, 'Zhang Yan');
    await confirmCard(remainingCard);
    expect(handoverModalMocks.setPendingLeaveCount).toHaveBeenCalledWith(0);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onHandoverComplete).toHaveBeenCalledTimes(2);
  });

  it('handles error fallback, retryable 409 lock conflict, memberStatusChanged removal, and empty refill auto-close', async () => {
    handoverModalMocks.pendingMembers = [
      makeTeamMember({
        tmbId: 'tmb-leave-1',
        memberName: 'Alice',
        status: TeamMemberStatusEnum.pendingLeave,
        orgs: ['/技术部']
      })
    ];
    handoverModalMocks.delRemoveMember
      .mockRejectedValueOnce({})
      .mockRejectedValueOnce({ code: 409, statusText: '', message: 'Operation in progress' })
      .mockRejectedValueOnce({ statusText: TeamErrEnum.memberStatusChanged });

    const onClose = vi.fn();
    await ctx.render(
      React.createElement(PendingLeaveHandoverModal, { onClose, onHandoverComplete: vi.fn() })
    );
    const card = ctx.container.querySelector('[data-testid="handover-card-pending-tmb-leave-1"]')!;
    const flatOrgEl = card.querySelector<HTMLElement>('[data-testid="handover-member-orgs"]')!;
    expect(flatOrgEl.textContent).toBe('技术部');
    Object.defineProperty(flatOrgEl, 'scrollWidth', { configurable: true, value: 60 });
    Object.defineProperty(flatOrgEl, 'clientWidth', { configurable: true, value: 200 });
    await act(async () => {
      flatOrgEl.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
    });
    expect(card.querySelector('[role="tooltip"]')).toBeNull();
    Object.defineProperty(flatOrgEl, 'scrollWidth', { configurable: true, value: 300 });
    await act(async () => {
      flatOrgEl.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
    });
    expect(card.querySelector('[role="tooltip"]')?.textContent).toContain('技术部');

    await ctx.selectOption(card, 'Zhou Ning');

    await confirmCard(card);
    expect(handoverModalMocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', title: 'common:request_error' })
    );

    // 409 锁繁忙冲突保留卡片可重试，不提前清角标或关窗。
    await confirmCard(card);
    expect(handoverModalMocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', title: 'Operation in progress' })
    );
    expect(
      ctx.container.querySelector('[data-testid="handover-card-pending-tmb-leave-1"]')
    ).not.toBeNull();
    expect(handoverModalMocks.setPendingLeaveCount).not.toHaveBeenCalled();

    // memberStatusChanged 自动移除过期卡片并归零关闭。
    await confirmCard(card);
    expect(handoverModalMocks.setPendingLeaveCount).toHaveBeenCalledWith(0);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 补页返回空列表时即使已有已完成卡片也自动关闭。
    const onCloseRefill = vi.fn();
    handoverModalMocks.delRemoveMember.mockReset().mockResolvedValue(undefined);
    handoverModalMocks.pendingInitialTotal = 2;
    handoverModalMocks.refreshNextMembers = [];
    await ctx.remount(
      React.createElement(PendingLeaveHandoverModal, {
        onClose: onCloseRefill,
        onHandoverComplete: vi.fn()
      })
    );
    const refillCard = ctx.container.querySelector(
      '[data-testid="handover-card-pending-tmb-leave-1"]'
    )!;
    await ctx.selectOption(refillCard, 'Zhou Ning');
    await confirmCard(refillCard);
    expect(handoverModalMocks.refreshPendingList).toHaveBeenCalledTimes(1);
    expect(onCloseRefill).toHaveBeenCalledTimes(1);
  });
});
