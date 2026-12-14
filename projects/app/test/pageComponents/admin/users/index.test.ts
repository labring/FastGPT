import React, { act, type ReactNode } from 'react';
import { JSDOM } from 'jsdom';
import type { Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { UserItemType } from '@fastgpt/global/openapi/admin/user/api';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';

const mocks = vi.hoisted(() => ({
  users: [] as UserItemType[],
  getData: vi.fn()
}));

vi.mock('@/web/admin/user/api', () => ({
  getUsers: vi.fn()
}));
vi.mock('@fastgpt/web/hooks/usePagination', () => ({
  usePagination: () => ({
    data: mocks.users,
    isLoading: false,
    Pagination: () => null,
    total: mocks.users.length,
    pageSize: 20,
    getData: mocks.getData
  })
}));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@/components/admin/BoxContainer/PageRoot', () => ({
  default: ({ children }: { children: ReactNode }) => children
}));
vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableContainer: React.forwardRef<HTMLDivElement, { children: ReactNode }>(
    function MockFixedTableContainer({ children }, ref) {
      return React.createElement('div', { ref }, children);
    }
  )
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Tag', () => ({
  default: ({ children, colorSchema }: { children?: ReactNode; colorSchema?: string }) =>
    React.createElement(
      'span',
      { 'data-testid': 'status-tag', 'data-color-schema': colorSchema },
      children
    )
}));
vi.mock('@fastgpt/web/components/common/TagFilter/SingleSelectFilter', () => ({
  default: () => null
}));
vi.mock('@/components/admin/CompositeSearch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/admin/CompositeSearch')>();
  return {
    ...actual,
    default: () => null
  };
});
vi.mock('@/pageComponents/account/styles', () => ({ accountTitleTextStyles: {} }));
vi.mock('@/pageComponents/admin/users/components/UserAddModal', () => ({
  default: () => null
}));
vi.mock('@/pageComponents/admin/users/components/UserEditModal', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({
  default: ({ children }: { children?: ReactNode }) =>
    React.createElement('section', { 'data-testid': 'user-detail-modal' }, children)
}));
vi.mock('@chakra-ui/react', () => {
  const element = (tag: string) => {
    return function MockElement({
      children,
      onClick
    }: {
      children?: ReactNode;
      onClick?: React.MouseEventHandler;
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

describe('Admin UserTable detail modal status display', () => {
  let dom: JSDOM;
  let createRoot: typeof import('react-dom/client').createRoot;
  let UserTable: typeof import('@/pageComponents/admin/users').default;
  let root: Root;
  let container: HTMLDivElement;

  const baseUser: UserItemType = {
    _id: 'user-1',
    username: 'user-5',
    contact: null,
    teams: [],
    status: UserStatusEnum.forbidden,
    createTime: new Date('2026-12-14T13:05:31Z'),
    isSsoUser: false
  };

  beforeAll(async () => {
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    for (const key of ['window', 'document', 'Event'] as const) {
      vi.stubGlobal(key, key === 'window' ? dom.window : dom.window[key]);
    }
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    ({ createRoot } = await import('react-dom/client'));
    ({ default: UserTable } = await import('@/pageComponents/admin/users'));
  });

  afterAll(() => {
    dom.window.close();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.users = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const render = () => act(async () => root.render(React.createElement(UserTable)));

  it.each([
    {
      name: 'active user',
      user: { ...baseUser, username: 'alice', status: UserStatusEnum.active },
      expectedLabelKey: 'admin:user_status_active',
      expectedColor: 'green'
    },
    {
      name: 'inactive user',
      user: { ...baseUser, username: 'bob', status: UserStatusEnum.inactive },
      expectedLabelKey: 'admin:user_status_inactive',
      expectedColor: 'yellow'
    },
    {
      name: 'forbidden user',
      user: { ...baseUser, username: 'user-5', status: UserStatusEnum.forbidden },
      expectedLabelKey: 'admin:user_status_forbidden',
      expectedColor: 'red'
    },
    {
      name: 'anonymized cancelled user',
      user: {
        ...baseUser,
        username: `deleted-${'a'.repeat(32)}`,
        status: UserStatusEnum.forbidden
      },
      expectedLabelKey: 'admin:user_status_cancelled',
      expectedColor: 'gray'
    },
    {
      name: 'cross-version unknown status user',
      user: { ...baseUser, username: 'legacy-user', status: UNKNOWN_ENUM_VALUE },
      expectedLabelKey: 'common:UnKnow',
      expectedColor: 'gray'
    }
  ])(
    'renders localized status tag consistent with the table row for $name',
    async ({ user, expectedLabelKey, expectedColor }) => {
      mocks.users = [user];
      await render();

      const tableTag = container.querySelector('tbody [data-testid="status-tag"]');
      expect(tableTag?.textContent).toBe(expectedLabelKey);
      expect(tableTag?.getAttribute('data-color-schema')).toBe(expectedColor);

      const detailButton = Array.from(container.querySelectorAll('button')).find(
        (element) => element.textContent === 'admin:details'
      );
      if (!detailButton) throw new Error('Missing details button');
      await act(async () => detailButton.click());

      const modal = container.querySelector('[data-testid="user-detail-modal"]');
      expect(modal).not.toBeNull();
      const modalTag = modal?.querySelector('[data-testid="status-tag"]');
      expect(modalTag?.textContent).toBe(expectedLabelKey);
      expect(modalTag?.getAttribute('data-color-schema')).toBe(expectedColor);
      expect(modalTag?.parentElement?.textContent).toBe(`admin:status_2${expectedLabelKey}`);
    }
  );
});
