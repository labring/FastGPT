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
  activeMembers: [] as TeamMemberItemType[],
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
vi.mock('@fastgpt/web/hooks/useScrollPagination', () => {
  const Scroll = (testId: string) => {
    const Comp = ({ children }: { children: React.ReactNode }) =>
      React.createElement('div', { 'data-testid': testId }, children);
    return Comp;
  };
  const PendingScroll = Scroll('pending-scroll');
  const MemberScroll = Scroll('member-scroll');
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
      const keyword = String(options?.params?.searchKey ?? '')
        .trim()
        .toLowerCase();
      const data = options?.disabled
        ? []
        : keyword
          ? mocks.activeMembers.filter((item) => item.memberName.toLowerCase().includes(keyword))
          : mocks.activeMembers;
      return { data, total: data.length, isInitialLoading: false, ScrollData: MemberScroll };
    }
  };
});
vi.mock('@chakra-ui/react', () => {
  const Box = React.forwardRef(function MockBox(
    { children, onClick, onMouseDown, onMouseEnter, onMouseLeave, onFocus, onBlur, ...rest }: any,
    ref: any
  ) {
    return React.createElement(
      rest.as === 'button' ? 'button' : 'div',
      {
        ref,
        type: rest.as === 'button' ? (rest.type ?? 'button') : undefined,
        role: rest.role,
        tabIndex: rest.tabIndex,
        'aria-selected': rest['aria-selected'],
        'aria-label': rest['aria-label'],
        onClick,
        onMouseDown,
        onMouseEnter,
        onMouseLeave,
        onFocus,
        onBlur,
        'data-max-w': rest.maxW,
        'data-testid': rest['data-testid']
      },
      children
    );
  });
  const useMergeRefs =
    (...refs: Array<React.Ref<HTMLElement> | undefined>) =>
    (node: HTMLElement | null) => {
      refs.forEach((ref) => {
        if (typeof ref === 'function') ref(node);
        else if (ref) (ref as React.MutableRefObject<HTMLElement | null>).current = node;
      });
    };
  const Tooltip = ({ children, label, isDisabled, shouldWrapChildren = false }: any) => {
    const [open, setOpen] = useState(false);
    const wrap = (handler: any, nextOpen: boolean) => (event: any) => {
      handler?.(event);
      setOpen(nextOpen);
    };
    const trigger = shouldWrapChildren
      ? React.createElement(
          'span',
          {
            tabIndex: 0,
            'data-tooltip-wrapper': 'true',
            onMouseEnter: () => setOpen(true),
            onMouseLeave: () => setOpen(false),
            onFocus: () => setOpen(true),
            onBlur: () => setOpen(false)
          },
          children
        )
      : React.isValidElement(children)
        ? React.cloneElement(children as React.ReactElement<any>, {
            onMouseEnter: wrap((children as any).props?.onMouseEnter, true),
            onMouseLeave: wrap((children as any).props?.onMouseLeave, false),
            onFocus: wrap((children as any).props?.onFocus, true),
            onBlur: wrap((children as any).props?.onBlur, false)
          })
        : children;
    return React.createElement(
      React.Fragment,
      null,
      trigger,
      open && !isDisabled ? React.createElement('div', { role: 'tooltip' }, label) : null
    );
  };
  const PopoverCtx = React.createContext(false);
  return {
    Box,
    Flex: Box,
    HStack: Box,
    VStack: Box,
    Tooltip,
    useMergeRefs,
    Button: ({ children, onClick, isDisabled, isLoading, variant, size }: any) =>
      React.createElement(
        'button',
        { onClick, disabled: isDisabled || isLoading, 'data-variant': variant, 'data-size': size },
        children
      ),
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
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ title, children, footer, showCloseButton = true, onClose }: any) =>
    React.createElement(
      'div',
      { 'data-testid': 'modal', 'data-show-close-button': String(showCloseButton) },
      showCloseButton &&
        React.createElement('button', { 'data-testid': 'modal-close', onClick: onClose }, 'x'),
      title && React.createElement('h2', null, title),
      children,
      footer && React.createElement('div', { 'data-testid': 'footer' }, footer)
    )
}));
vi.mock('@fastgpt/web/components/common/MyPopover/PopoverConfirm', () => ({
  default: ({ Trigger, onConfirm, placement }: any) => {
    const [open, setOpen] = useState(false);
    return React.createElement(
      'div',
      { 'data-testid': 'popover-confirm', 'data-placement': placement },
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
  role = TeamMemberRoleEnum.member,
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
  avatar: `/avatar/${tmbId}.png`,
  role,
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
