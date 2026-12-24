import { JSDOM } from 'jsdom';
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, vi } from 'vitest';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import type { TeamMemberItemType } from '@fastgpt/global/support/user/team/type';

const mocks = vi.hoisted(() => ({
  pendingMembers: [] as TeamMemberItemType<{ withOrgs: true }>[],
  pendingInitialTotal: undefined as number | undefined,
  activeMembers: [] as TeamMemberItemType<{ withOrgs: true }>[],
  delRemoveMember: vi.fn(),
  toast: vi.fn(),
  setPendingLeaveCount: vi.fn(),
  invalidatePendingLeaveCount: vi.fn().mockResolvedValue(undefined),
  refreshPendingList: vi.fn(),
  refreshNextMembers: null as TeamMemberItemType<{ withOrgs: true }>[] | null
}));

export const handoverModalMocks = mocks;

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
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/components/common/ScrollList', () => ({
  default: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement('div', props, children)
}));
vi.mock('@fastgpt/web/hooks/useScrollPagination', () => {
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
          removeFromPage: (update: (rows: typeof pendingData) => typeof pendingData) => {
            const data = update(pendingData);
            const total = pendingTotal - (pendingData.length - data.length);
            setPendingData(data);
            setPendingTotal(total);
            return { data, total };
          },
          refreshList: () => {
            mocks.refreshPendingList();
            if (mocks.refreshNextMembers !== null) {
              setPendingData(mocks.refreshNextMembers);
              setPendingTotal(mocks.refreshNextMembers.length);
            }
          },
          scrollProps: { 'data-testid': 'pending-scroll' }
        };
      }
      const kw = String(options?.params?.searchKey ?? '')
        .trim()
        .toLowerCase();
      const data = options?.disabled
        ? []
        : kw
          ? mocks.activeMembers.filter((m) => m.memberName.toLowerCase().includes(kw))
          : mocks.activeMembers;
      return {
        data,
        total: data.length,
        isInitialLoading: false,
        scrollProps: { 'data-testid': 'member-scroll' }
      };
    }
  };
});
vi.mock('@chakra-ui/react', () => {
  const Box = React.forwardRef(function MockBox({ children, ...r }: any, ref: any) {
    return React.createElement(
      r.as === 'button' ? 'button' : r.as === 'span' ? 'span' : 'div',
      {
        ref,
        type: r.as === 'button' ? (r.type ?? 'button') : undefined,
        role: r.role,
        tabIndex: r.tabIndex,
        'aria-hidden': r['aria-hidden'],
        'aria-label': r['aria-label'],
        onClick: r.onClick,
        onMouseDown: r.onMouseDown,
        onMouseEnter: r.onMouseEnter,
        'data-testid': r['data-testid'],
        'data-overflow-item': r['data-overflow-item'],
        'data-overflow-badge': r['data-overflow-badge']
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
    Spinner: () => React.createElement('span', { 'data-testid': 'spinner' }),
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
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children, label, showOnlyWhenOverflow }: any) =>
    React.createElement(
      'div',
      { 'data-overflow-only': String(Boolean(showOnlyWhenOverflow)) },
      children,
      React.createElement('div', { role: 'tooltip' }, label)
    )
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ title, children, footer, onClose, closeOnEsc = true }: any) =>
    React.createElement(
      'div',
      {
        'data-testid': 'modal',
        onKeyDown: (e: React.KeyboardEvent) => {
          if (e.key === 'Escape' && closeOnEsc) onClose?.();
        }
      },
      React.createElement('button', { 'data-testid': 'modal-close', onClick: onClose }, 'x'),
      title && React.createElement('h2', null, title),
      children,
      footer && React.createElement('div', { 'data-testid': 'footer' }, footer)
    )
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
vi.mock('@fastgpt/web/components/common/Avatar', () => ({
  default: ({ src }: { src?: string }) =>
    src ? React.createElement('span', { 'data-avatar': src }) : null
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Tag', () => ({
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement('span', { 'data-tag': 'true' }, children)
}));

export const makeTeamMember = ({
  tmbId,
  memberName,
  role,
  status = TeamMemberStatusEnum.active,
  orgs,
  updateTime
}: {
  tmbId: string;
  memberName: string;
  role?: `${TeamMemberRoleEnum}`;
  status?: TeamMemberStatusEnum;
  orgs?: string[];
  updateTime?: Date;
}): TeamMemberItemType<{ withOrgs: true }> => ({
  userId: `user-${tmbId}`,
  tmbId,
  teamId: 'team-1',
  memberName,
  isSetMemberName: true,
  avatar: `/avatar/${tmbId}.png`,
  role: role ?? TeamMemberRoleEnum.owner,
  status,
  createTime: new Date('2026-01-01T00:00:00Z'),
  updateTime,
  orgs,
  contact: ''
});

/** 离职/移出/交接弹窗单测共享的 JSDOM 与 React Root 夹具。 */
export const setupHandoverModalTest = () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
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

  return {
    get container() {
      return container;
    },
    render: async (element: React.ReactNode) => {
      await act(async () => root.render(element));
    },
    remount: async (element: React.ReactNode) => {
      await act(async () => root.unmount());
      root = createRoot(container);
      await act(async () => root.render(element));
    },
    selectOption: async (scope: Element, name: string) => {
      await act(async () => scope.querySelector('input')!.click());
      const opt = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="member-scroll"] button[role="option"]'
        )
      ).find((el) => el.textContent?.includes(name))!;
      await act(async () => opt.click());
    }
  };
};
