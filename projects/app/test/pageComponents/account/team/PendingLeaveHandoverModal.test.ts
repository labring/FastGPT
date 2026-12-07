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

  it('shows leaf orgs with full-path tooltip, supports clear, sinks completed cards, and auto-closes on last handover', async () => {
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
    expect(orgsEl.tabIndex).toBe(0);
    expect(orgsEl.parentElement?.querySelector('[role="tooltip"]')?.textContent).toContain(
      'Sealos / Product / Design'
    );
    expect(card1.querySelector('[data-testid="handover-member-leave-time"]')?.textContent).toBe(
      'account_team:leave_time:2026-11-12'
    );
    expect(card2.querySelector('[data-testid="handover-member-orgs"]')).toBeNull();

    await ctx.selectOption(card1, 'Zhou Ning');
    await act(async () =>
      card1.querySelector<HTMLButtonElement>('[data-testid="clear-transferee-btn"]')!.click()
    );
    expect(card1.querySelector('[data-testid="popover-confirm"]')).toBeNull();

    // 提交中拦截关闭，提交完成后卡片沉底并更新角标。
    let resolveFirst!: () => void;
    handoverModalMocks.delRemoveMember.mockImplementationOnce(
      () => new Promise<void>((r) => (resolveFirst = r))
    );
    await ctx.selectOption(card1, 'Zhou Ning');
    await confirmCard(card1);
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

    const remainingCard = ctx.container.querySelector(
      '[data-testid="handover-card-pending-tmb-leave-2"]'
    )!;
    await ctx.selectOption(remainingCard, 'Zhang Yan');
    await confirmCard(remainingCard);
    expect(handoverModalMocks.setPendingLeaveCount).toHaveBeenCalledWith(0);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onHandoverComplete).toHaveBeenCalledTimes(2);
  });

  it('handles errors (fallback, 409 lock, memberStatusChanged), empty refill auto-close, and +N org overflow badge', async () => {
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
    expect(card.querySelector('[data-overflow-only="true"]')).not.toBeNull();

    await ctx.selectOption(card, 'Zhou Ning');
    await confirmCard(card);
    expect(handoverModalMocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', title: 'common:request_error' })
    );

    // 409 锁冲突保留卡片可重试，不提前清角标；memberStatusChanged 移除过期卡片并归零关闭。
    await confirmCard(card);
    expect(handoverModalMocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', title: 'Operation in progress' })
    );
    expect(handoverModalMocks.setPendingLeaveCount).not.toHaveBeenCalled();

    await confirmCard(card);
    expect(handoverModalMocks.setPendingLeaveCount).toHaveBeenCalledWith(0);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 补页返回空列表自动关闭 + 超宽多部门折叠为 +2 徽标且完整路径留在 Tooltip。
    const widthSpy = vi
      .spyOn(window.HTMLElement.prototype, 'offsetWidth', 'get')
      .mockImplementation(function (this: HTMLElement) {
        if (this.dataset.overflowBadge) return 26;
        if (this.dataset.overflowItem) return this.textContent?.includes('AI产品部') ? 68 : 74;
        return 0;
      });
    try {
      const onCloseRefill = vi.fn();
      handoverModalMocks.delRemoveMember.mockReset().mockResolvedValue(undefined);
      handoverModalMocks.pendingInitialTotal = 2;
      handoverModalMocks.refreshNextMembers = [];
      handoverModalMocks.pendingMembers = [
        makeTeamMember({
          tmbId: 'tmb-leave-1',
          memberName: 'F3',
          status: TeamMemberStatusEnum.pendingLeave,
          orgs: [
            '/总公司/智能引擎组',
            '/总公司/AI产品部',
            '/总公司/企业增长部',
            '/总公司/安全合规部'
          ]
        })
      ];
      await ctx.remount(
        React.createElement(PendingLeaveHandoverModal, {
          onClose: onCloseRefill,
          onHandoverComplete: vi.fn()
        })
      );
      const refillCard = ctx.container.querySelector(
        '[data-testid="handover-card-pending-tmb-leave-1"]'
      )!;
      const orgsEl = refillCard.querySelector<HTMLElement>('[data-testid="handover-member-orgs"]')!;
      expect(
        refillCard.querySelector('[data-testid="handover-member-orgs-overflow"]')?.textContent
      ).toBe('+2');
      expect(orgsEl.textContent).toContain('智能引擎组, AI产品部');
      expect(orgsEl.textContent).not.toContain('企业增长部');
      expect(orgsEl.parentElement?.querySelector('[role="tooltip"]')?.textContent).toContain(
        '总公司 / 安全合规部'
      );

      await ctx.selectOption(refillCard, 'Zhou Ning');
      await confirmCard(refillCard);
      expect(handoverModalMocks.refreshPendingList).toHaveBeenCalledTimes(1);
      expect(onCloseRefill).toHaveBeenCalledTimes(1);
    } finally {
      widthSpy.mockRestore();
    }
  });
});
