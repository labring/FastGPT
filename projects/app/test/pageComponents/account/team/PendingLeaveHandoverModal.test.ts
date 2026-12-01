import { JSDOM } from 'jsdom';
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import type { TeamMemberItemType } from '@fastgpt/global/support/user/team/type';

const mocks = vi.hoisted(() => ({
  pendingMembers: [] as TeamMemberItemType<{ withOrgs: true }>[],
  pendingInitialTotal: undefined as number | undefined,
  activeMembers: [] as TeamMemberItemType[],
  delRemoveMember: vi.fn(),
  toast: vi.fn(),
  setPendingLeaveCount: vi.fn(),
  invalidatePendingLeaveCount: vi.fn().mockResolvedValue(undefined),
  refreshPendingList: vi.fn(),
  refreshNextMembers: null as TeamMemberItemType<{ withOrgs: true }>[] | null
}));

vi.mock('@/web/support/user/team/api', () => ({
  getTeamMembers: vi.fn(),
  delRemoveMember: mocks.delRemoveMember
}));
vi.mock('@/web/support/user/team/usePendingLeaveCount', () => ({
  usePendingLeaveCountActions: () => ({
    setPendingLeaveCount: mocks.setPendingLeaveCount,
    invalidatePendingLeaveCount: mocks.invalidatePendingLeaveCount
  })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params?.time ? `${key}:${params.time}` : key
  })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: mocks.toast })
}));
vi.mock('@fastgpt/web/hooks/useScrollPagination', () => {
  const PendingScroll = ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'pending-scroll' }, children);
  const ActiveScroll = ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'active-scroll' }, children);

  return {
    useScrollPagination: (
      _api: unknown,
      options?: { disabled?: boolean; params?: Record<string, unknown> }
    ) => {
      const [pendingData, setPendingData] = useState(() => mocks.pendingMembers);
      const [pendingTotal, setPendingTotal] = useState(
        () => mocks.pendingInitialTotal ?? mocks.pendingMembers.length
      );

      if (options?.params?.status === TeamMemberStatusEnum.pendingLeave) {
        return {
          data: pendingData,
          total: pendingTotal,
          isEmpty: pendingTotal === 0 && pendingData.length === 0,
          error: null,
          isInitialLoading: false,
          setData: setPendingData,
          setTotal: setPendingTotal,
          refreshList: () => {
            mocks.refreshPendingList();
            if (mocks.refreshNextMembers !== null) {
              setPendingData(mocks.refreshNextMembers);
              setPendingTotal(mocks.refreshNextMembers.length);
            }
          },
          ScrollData: PendingScroll
        };
      }

      const data = options?.disabled ? [] : mocks.activeMembers;
      return { data, total: data.length, isInitialLoading: false, ScrollData: ActiveScroll };
    }
  };
});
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
        onClick,
        onMouseDown,
        'data-testid': rest['data-testid']
      },
      children
    );
  });
  const PopoverCtx = React.createContext(false);
  return {
    Box,
    Flex: Box,
    HStack: Box,
    VStack: Box,
    Button: ({ children, onClick, isDisabled, isLoading }: any) =>
      React.createElement('button', { onClick, disabled: isDisabled || isLoading }, children),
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
      React.createElement(PopoverCtx.Provider, { value: Boolean(isOpen) }, children),
    PopoverAnchor: ({ children }: any) => React.createElement(React.Fragment, null, children),
    PopoverContent: React.forwardRef(function MockPopoverContent({ children }: any, ref: any) {
      return React.useContext(PopoverCtx)
        ? React.createElement('div', { ref, 'data-testid': 'popover-content' }, children)
        : null;
    }),
    Portal: ({ children }: any) => React.createElement(React.Fragment, null, children),
    useDisclosure: () => {
      const [isOpen, setIsOpen] = useState(false);
      return { isOpen, onOpen: () => setIsOpen(true), onClose: () => setIsOpen(false) };
    }
  };
});
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children }: any) => React.createElement('div', null, children)
}));
vi.mock('@fastgpt/web/components/common/MyPopover/PopoverConfirm', () => ({
  default: ({ Trigger, onConfirm }: any) => {
    const [open, setOpen] = useState(false);
    return React.createElement(
      'div',
      { 'data-testid': 'popover-confirm' },
      React.createElement('span', { onClick: () => setOpen(true) }, Trigger),
      open &&
        React.createElement(
          'button',
          {
            'data-testid': 'popover-confirm-yes',
            onClick: () => {
              setOpen(false);
              onConfirm();
            }
          },
          'yes'
        )
    );
  }
}));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children: React.ReactNode }) => children
}));
vi.mock('@fastgpt/web/components/common/Tag', () => ({
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement('span', null, children)
}));

import PendingLeaveHandoverModal, {
  extractLeafOrgNames
} from '@/pageComponents/account/team/PendingLeaveHandoverModal';

const makeMember = (
  tmbId: string,
  memberName: string,
  status: TeamMemberStatusEnum,
  orgs?: string[],
  updateTime?: Date
): TeamMemberItemType<{ withOrgs: true }> => ({
  userId: `user-${tmbId}`,
  tmbId,
  teamId: 'team-1',
  memberName,
  avatar: '',
  role: TeamMemberRoleEnum.member,
  status,
  createTime: new Date('2025-01-01T00:00:00Z'),
  updateTime,
  orgs,
  contact: ''
});

describe('PendingLeaveHandoverModal', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    mocks.delRemoveMember.mockReset().mockResolvedValue(undefined);
    mocks.toast.mockReset();
    mocks.setPendingLeaveCount.mockReset();
    mocks.invalidatePendingLeaveCount.mockReset();
    mocks.refreshPendingList.mockReset();
    mocks.pendingInitialTotal = undefined;
    mocks.refreshNextMembers = null;
    mocks.activeMembers = [
      makeMember('tmb-target-1', 'Zhou Ning', TeamMemberStatusEnum.active),
      makeMember('tmb-target-2', 'Zhang Yan', TeamMemberStatusEnum.active)
    ];
    mocks.pendingMembers = [
      makeMember(
        'tmb-leave-1',
        'Alice',
        TeamMemberStatusEnum.pendingLeave,
        ['/Sealos/SEO', '/Sealos/Product/Design'],
        new Date('2026-11-12T08:00:00Z')
      ),
      makeMember(
        'tmb-leave-2',
        'Bob',
        TeamMemberStatusEnum.pendingLeave,
        undefined,
        new Date('2026-11-15T08:00:00Z')
      )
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

  const selectOption = async (card: Element, name: string) => {
    await act(async () => card.querySelector('input')!.click());
    const opt = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="active-scroll"] button[role="option"]'
      )
    ).find((el) => el.textContent?.includes(name))!;
    await act(async () => opt.click());
  };

  const confirmCard = async (card: Element) => {
    await act(async () =>
      card.querySelector<HTMLButtonElement>('[data-testid="popover-confirm"] button')!.click()
    );
    await act(async () =>
      card.querySelector<HTMLButtonElement>('[data-testid="popover-confirm-yes"]')!.click()
    );
  };

  it('extracts leaf department names and hides empty orgs', () => {
    expect(extractLeafOrgNames(undefined)).toEqual([]);
    expect(extractLeafOrgNames(['/Sealos/SEO', '/Sealos/Product/Design'])).toEqual([
      'SEO',
      'Design'
    ]);
  });

  it('supports clear, moves completed cards to bottom, and auto-closes after the last handover', async () => {
    const onClose = vi.fn();
    const onHandoverComplete = vi.fn();
    await act(async () =>
      root.render(React.createElement(PendingLeaveHandoverModal, { onClose, onHandoverComplete }))
    );

    const card1 = container.querySelector('[data-testid="handover-card-pending-tmb-leave-1"]')!;
    const card2 = container.querySelector('[data-testid="handover-card-pending-tmb-leave-2"]')!;
    expect(card1.querySelector('[data-testid="handover-member-orgs"]')?.textContent).toBe(
      'SEO, Design'
    );
    expect(card1.querySelector('[data-testid="handover-member-leave-time"]')?.textContent).toBe(
      'account_team:leave_time:2026-11-12'
    );
    expect(card2.querySelector('[data-testid="handover-member-orgs"]')).toBeNull();

    // 选择后可清空；重选并确认后沉底为只读。
    await selectOption(card1, 'Zhou Ning');
    expect(card1.querySelector('[data-testid="popover-confirm"]')).not.toBeNull();
    await act(async () =>
      card1.querySelector<HTMLButtonElement>('[data-testid="clear-transferee-btn"]')!.click()
    );
    expect(card1.querySelector('[data-testid="popover-confirm"]')).toBeNull();

    await selectOption(card1, 'Zhou Ning');
    await confirmCard(card1);
    expect(mocks.delRemoveMember).toHaveBeenCalledWith(
      'tmb-leave-1',
      'tmb-target-1',
      'confirmLeave'
    );
    expect(mocks.setPendingLeaveCount).toHaveBeenCalledWith(1);
    expect(mocks.invalidatePendingLeaveCount).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    const cards = Array.from(container.querySelectorAll('[data-testid^="handover-card-"]'));
    expect(cards.map((el) => el.getAttribute('data-testid'))).toEqual([
      'handover-card-pending-tmb-leave-2',
      'handover-card-completed-tmb-leave-1'
    ]);

    // 交接最后一位自动关闭并归零计数。
    await selectOption(
      container.querySelector('[data-testid="handover-card-pending-tmb-leave-2"]')!,
      'Zhang Yan'
    );
    await confirmCard(
      container.querySelector('[data-testid="handover-card-pending-tmb-leave-2"]')!
    );
    expect(mocks.setPendingLeaveCount).toHaveBeenCalledWith(0);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onHandoverComplete).toHaveBeenCalledTimes(2);
  });

  it('uses common:request_error fallback on failure, removes stale card on 409, and auto-closes on empty refill', async () => {
    mocks.pendingMembers = [makeMember('tmb-leave-1', 'Alice', TeamMemberStatusEnum.pendingLeave)];
    mocks.delRemoveMember
      .mockRejectedValueOnce({})
      .mockRejectedValueOnce({ statusText: TeamErrEnum.memberStatusChanged });

    const onClose = vi.fn();
    await act(async () =>
      root.render(
        React.createElement(PendingLeaveHandoverModal, { onClose, onHandoverComplete: vi.fn() })
      )
    );
    const card = container.querySelector('[data-testid="handover-card-pending-tmb-leave-1"]')!;
    await selectOption(card, 'Zhou Ning');

    await confirmCard(card);
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'error', title: 'common:request_error' })
    );
    expect(onClose).not.toHaveBeenCalled();

    await confirmCard(card);
    expect(mocks.setPendingLeaveCount).toHaveBeenCalledWith(0);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 补页返回空列表时即使已有已完成卡片也应幂等自动关闭。
    await act(async () => root.unmount());
    root = createRoot(container);
    const onCloseRefill = vi.fn();
    mocks.delRemoveMember.mockReset().mockResolvedValue(undefined);
    mocks.pendingInitialTotal = 2;
    mocks.refreshNextMembers = [];
    await act(async () =>
      root.render(
        React.createElement(PendingLeaveHandoverModal, {
          onClose: onCloseRefill,
          onHandoverComplete: vi.fn()
        })
      )
    );
    const refillCard = container.querySelector(
      '[data-testid="handover-card-pending-tmb-leave-1"]'
    )!;
    await selectOption(refillCard, 'Zhou Ning');
    await confirmCard(refillCard);
    expect(mocks.refreshPendingList).toHaveBeenCalledTimes(1);
    expect(onCloseRefill).toHaveBeenCalledTimes(1);
  });
});
