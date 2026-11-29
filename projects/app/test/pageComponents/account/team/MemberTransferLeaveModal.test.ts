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
  members: [] as TeamMemberItemType[],
  isInitialLoading: false,
  lastParams: undefined as Record<string, unknown> | undefined
}));

vi.mock('@/web/support/user/team/api', () => ({ getTeamMembers: vi.fn() }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useScrollPagination', () => ({
  useScrollPagination: (_api: unknown, options?: { params?: Record<string, unknown> }) => {
    mocks.lastParams = options?.params;
    const keyword = String(options?.params?.searchKey ?? '')
      .trim()
      .toLowerCase();
    const data = keyword
      ? mocks.members.filter((item) => item.memberName.toLowerCase().includes(keyword))
      : mocks.members;
    return {
      data,
      isInitialLoading: mocks.isInitialLoading,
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
      'div',
      { ref, onClick, onMouseDown, 'data-testid': rest['data-testid'] },
      children
    );
  });
  return {
    Box,
    Flex: Box,
    HStack: Box,
    Button: ({ children, onClick, isDisabled, isLoading }: any) =>
      React.createElement('button', { onClick, disabled: isDisabled || isLoading }, children),
    Input: ({ value, placeholder, onChange, onFocus, onClick }: any) =>
      React.createElement('input', {
        value,
        placeholder,
        onChange,
        onFocus,
        onClick
      }),
    useDisclosure: () => {
      const [isOpen, setIsOpen] = useState(false);
      return {
        isOpen,
        onOpen: () => setIsOpen(true),
        onClose: () => setIsOpen(false)
      };
    },
    useOutsideClick: () => undefined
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
  default: ({
    src,
    zIndex,
    pointerEvents
  }: {
    src?: string;
    zIndex?: number;
    pointerEvents?: string;
  }) =>
    React.createElement('span', {
      'data-avatar': src ?? '',
      'data-z-index': zIndex !== undefined ? String(zIndex) : undefined,
      'data-pointer-events': pointerEvents
    })
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name })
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
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.isInitialLoading = false;
    mocks.lastParams = undefined;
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

  const renderModal = async (
    onConfirm = vi.fn().mockResolvedValue(undefined),
    onClose = vi.fn()
  ) => {
    await act(async () => {
      root.render(
        React.createElement(MemberTransferLeaveModal, {
          mode: 'leave',
          member: { tmbId: 'tmb-self', memberName: 'Leaving Zhang', avatar: '' },
          onConfirm,
          onClose
        })
      );
    });
    return { onConfirm, onClose };
  };

  it('lists only real members excluding self, marks the owner, and disables confirm until selected', async () => {
    await renderModal();
    const confirmBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'account_team:user_team_leave_team'
    );
    expect(confirmBtn?.disabled).toBe(true);

    const input = container.querySelector('input')!;
    expect(input.value).toBe('');
    await act(async () => {
      input.click();
    });

    const scrollText = container.querySelector('[data-testid="member-scroll"]')?.textContent ?? '';
    expect(scrollText).toContain('Owner Wang');
    expect(scrollText).toContain('account_team:owner');
    expect(scrollText).toContain('Target Li');
    expect(scrollText).not.toContain('Leaving Zhang');
    expect(scrollText).not.toContain('default_transfer_to_team_owner');
  });

  it('submits the selected member tmbId (including owner) and closes on success', async () => {
    const { onConfirm, onClose } = await renderModal();
    const input = container.querySelector('input')!;
    await act(async () => {
      input.click();
    });

    const ownerOption = Array.from(
      container.querySelectorAll('[data-testid="member-scroll"] > div')
    ).find((el) => el.textContent?.includes('Owner Wang')) as HTMLElement;
    expect(ownerOption).toBeDefined();

    await act(async () => {
      ownerOption.click();
    });

    expect(input.value).toBe('Owner Wang');
    const selectedAvatar = container.querySelector('[data-avatar="/avatar/tmb-owner.png"]');
    expect(selectedAvatar?.getAttribute('data-z-index')).toBe('2');
    expect(selectedAvatar?.getAttribute('data-pointer-events')).toBe('none');
    const confirmBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'account_team:user_team_leave_team'
    )!;
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      confirmBtn.click();
    });

    expect(onConfirm).toHaveBeenCalledWith('tmb-owner');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('clears selection when searching and renders empty state when only self or nobody matches', async () => {
    await renderModal();
    const input = container.querySelector('input')!;
    await act(async () => {
      input.click();
    });

    const targetOption = Array.from(
      container.querySelectorAll('[data-testid="member-scroll"] > div')
    ).find((el) => el.textContent?.includes('Target Li')) as HTMLElement;
    await act(async () => {
      targetOption.click();
    });
    expect(input.value).toBe('Target Li');

    await act(async () => {
      input.value = 'Leaving Zhang';
      Simulate.change(input);
    });

    const confirmBtn = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'account_team:user_team_leave_team'
    )!;
    expect(confirmBtn.disabled).toBe(true);
    expect(container.textContent).toContain('account_team:no_transfer_member_found');
  });
});
