import { JSDOM } from 'jsdom';
import React, { act, forwardRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import zhAdmin from '@fastgpt/web/i18n/zh-CN/admin.json';
import zhCommon from '@fastgpt/web/i18n/zh-CN/common.json';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import type { UserItemType } from '@fastgpt/global/openapi/admin/user/api';
import UserTable from '@/pageComponents/admin/users';

const mocks = vi.hoisted(() => ({
  users: [] as UserItemType[],
  filterOptions: [] as { label: string; value: unknown }[]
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
  getUsers: vi.fn()
}));
vi.mock('@fastgpt/web/components/common/Pagination', () => ({
  default: () => null,
  PaginationFooter: () => null
}));
vi.mock('@fastgpt/web/hooks/usePagination', () => ({
  usePagination: () => ({
    data: mocks.users,
    isLoading: false,
    paginationProps: {},
    total: mocks.users.length,
    pageSize: 20,
    getData: vi.fn()
  })
}));
vi.mock('@/components/admin/BoxContainer/PageRoot', () => ({
  default: ({ children }: { children?: ReactNode }) => React.createElement('div', {}, children)
}));
vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableContainer: forwardRef<HTMLDivElement, { children?: ReactNode }>(
    function MockFixedTableContainer({ children }, ref) {
      return React.createElement('div', { ref }, children);
    }
  )
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@/pageComponents/account/styles', () => ({ accountTitleTextStyles: {} }));
vi.mock('@/components/admin/CompositeSearch', () => ({
  default: () => null,
  useAdminCompositeSearch: () => ({
    searchField: 'username',
    inputValue: '',
    isInvalid: false,
    searchParams: {},
    onFieldChange: vi.fn(),
    onInputChange: vi.fn()
  })
}));
vi.mock('@fastgpt/web/components/common/TagFilter/SingleSelectFilter', () => ({
  default: ({ options }: { options: { label: string; value: unknown }[] }) => {
    mocks.filterOptions = options;
    return null;
  }
}));
vi.mock('@fastgpt/web/components/common/Tag', () => ({
  default: ({ colorSchema, children }: { colorSchema?: string; children?: ReactNode }) =>
    React.createElement(
      'span',
      { 'data-testid': 'status-tag', 'data-color': colorSchema },
      children
    )
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children?: ReactNode }) =>
    isOpen ? React.createElement('section', { 'data-testid': 'user-detail-modal' }, children) : null
}));
vi.mock('@/pageComponents/admin/users/components/UserEditModal', () => ({
  default: () => null
}));
vi.mock('@/pageComponents/admin/users/components/UserAddModal', () => ({
  default: () => null
}));
vi.mock('@chakra-ui/react', () => {
  const element = (tag: string) => {
    return function MockElement({
      children,
      onClick
    }: {
      children?: ReactNode;
      onClick?: () => void;
    }) {
      return React.createElement(tag, { onClick }, children);
    };
  };
  return {
    Table: element('table'),
    Thead: element('thead'),
    Tbody: element('tbody'),
    Tr: element('tr'),
    Th: element('th'),
    Td: element('td'),
    Flex: element('div'),
    Box: element('div'),
    Button: element('button')
  };
});

describe('UserTable and UserDetailModal localized status display', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.filterOptions = [];
    mocks.users = [
      {
        _id: 'u1',
        username: 'alice',
        contact: 'alice@example.com',
        teams: [],
        status: UserStatusEnum.active,
        createTime: new Date('2026-01-01T00:00:00Z'),
        isSsoUser: false
      },
      {
        _id: 'u2',
        username: 'bob',
        contact: null,
        teams: [],
        status: UserStatusEnum.forbidden,
        createTime: new Date('2026-01-02T00:00:00Z'),
        isSsoUser: true
      },
      {
        _id: 'u3',
        username: `deleted-${'a'.repeat(32)}`,
        contact: null,
        teams: [],
        status: UserStatusEnum.forbidden,
        createTime: new Date('2026-01-03T00:00:00Z'),
        isSsoUser: false
      },
      {
        _id: 'u4',
        username: 'future-status',
        contact: null,
        teams: [],
        status: UNKNOWN_ENUM_VALUE,
        createTime: new Date('2026-01-04T00:00:00Z'),
        isSsoUser: false
      }
    ];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('uses consistent localized status labels across filter, table rows, and detail modal', async () => {
    await act(async () => {
      root.render(React.createElement(UserTable));
    });

    expect(mocks.filterOptions).toEqual([
      { label: zhCommon.All, value: undefined },
      { label: zhAdmin.user_status_active, value: UserStatusEnum.active },
      { label: zhAdmin.user_status_inactive, value: UserStatusEnum.inactive },
      { label: zhAdmin.user_status_forbidden, value: UserStatusEnum.forbidden },
      { label: zhAdmin.user_status_cancelled, value: 'cancelled' }
    ]);

    const expectedStatuses = [
      { label: zhAdmin.user_status_active, color: 'green' },
      { label: zhAdmin.user_status_forbidden, color: 'red' },
      { label: zhAdmin.user_status_cancelled, color: 'gray' },
      { label: zhCommon.UnKnow, color: 'gray' }
    ];

    const rows = Array.from(container.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(expectedStatuses.length);

    for (const [index, expected] of expectedStatuses.entries()) {
      const row = rows[index]!;
      const rowTag = row.querySelector('[data-testid="status-tag"]');
      expect(rowTag?.textContent).toBe(expected.label);
      expect(rowTag?.getAttribute('data-color')).toBe(expected.color);

      const detailBtn = row.querySelector('button');
      expect(detailBtn?.textContent).toBe(zhAdmin.details);
      await act(async () => detailBtn!.click());

      const modal = container.querySelector('[data-testid="user-detail-modal"]');
      const modalTag = modal?.querySelector('[data-testid="status-tag"]');
      expect(modalTag?.textContent).toBe(expected.label);
      expect(modalTag?.getAttribute('data-color')).toBe(expected.color);
    }
  });
});
