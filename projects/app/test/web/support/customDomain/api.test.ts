import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  del: vi.fn(),
  listResult: [] as unknown[]
}));

vi.mock('@/web/common/api/request', () => ({
  GET: mocks.get,
  POST: mocks.post,
  DELETE: mocks.del
}));

vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: () => ({
    data: mocks.listResult,
    refreshAsync: vi.fn(),
    runAsync: vi.fn(),
    loading: false
  })
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@fastgpt/web/hooks/useConfirm', () => ({
  useConfirm: () => ({ openConfirm: () => vi.fn(), ConfirmModal: () => null })
}));

vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ teamPlanStatus: { standard: { customDomain: 3 } } })
}));

vi.mock('next/router', () => ({
  useRouter: () => ({ push: vi.fn() })
}));

vi.mock('next/dynamic', () => ({
  default: () => () => null
}));

vi.mock('@/pageComponents/account/AccountContainer', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children)
}));

vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableContainer: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children)
}));

vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({
  default: () => null
}));

vi.mock('@fastgpt/web/components/common/MyLoading', () => ({
  default: () => null
}));

vi.mock('@fastgpt/web/components/common/Tag', () => ({
  default: ({ colorSchema, children }: { colorSchema?: string; children?: React.ReactNode }) =>
    React.createElement('span', { 'data-tag-color': colorSchema }, children)
}));

vi.mock('@chakra-ui/react', () => {
  const mk = (tag: string) => {
    const MockComponent = ({
      children,
      onClick
    }: {
      children?: React.ReactNode;
      onClick?: () => void;
    }) => React.createElement(tag, { onClick }, children);
    MockComponent.displayName = `Mock_${tag}`;
    return MockComponent;
  };
  return {
    Box: mk('div'),
    Button: mk('button'),
    Flex: mk('div'),
    Table: mk('table'),
    Tbody: mk('tbody'),
    Td: mk('td'),
    Th: mk('th'),
    Thead: mk('thead'),
    Tr: mk('tr'),
    useDisclosure: () => ({ isOpen: false, onOpen: vi.fn(), onClose: vi.fn() })
  };
});

import { listCustomDomain } from '@/web/support/customDomain/api';
import CustomDomainPage from '@/pages/account/customDomain/index';

describe('customDomain HTTP read boundary & page fallback rendering', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listResult = [];
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root!.unmount());
      root = undefined;
    }
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('normalizes raw cross-version status and provider values in listCustomDomain', async () => {
    mocks.get.mockResolvedValue([
      {
        _id: '68ad85a7463006c963799a05',
        teamId: '507f1f77bcf86cd799439011',
        domain: 'ok.example.com',
        cnameDomain: 'cname1.example.com',
        status: 'active',
        provider: 'aliyun'
      },
      {
        _id: '68ad85a7463006c963799a06',
        teamId: '507f1f77bcf86cd799439011',
        domain: 'future.example.com',
        cnameDomain: 'cname2.example.com',
        status: 'pending_ssl',
        provider: 'cloudflare'
      }
    ]);

    const result = await listCustomDomain();

    expect(result).toEqual([
      expect.objectContaining({
        domain: 'ok.example.com',
        status: 'active',
        provider: 'aliyun'
      }),
      expect.objectContaining({
        domain: 'future.example.com',
        status: UNKNOWN_ENUM_VALUE,
        provider: UNKNOWN_ENUM_VALUE
      })
    ]);
  });

  it('renders neutral unknown labels and hides Edit when provider or status is unknown', async () => {
    mocks.listResult = [
      {
        teamId: '507f1f77bcf86cd799439011',
        domain: 'known-inactive.example.com',
        cnameDomain: 'cname-a.example.com',
        status: 'inactive',
        provider: 'aliyun'
      },
      {
        teamId: '507f1f77bcf86cd799439011',
        domain: 'unknown-provider.example.com',
        cnameDomain: 'cname-b.example.com',
        status: 'inactive',
        provider: UNKNOWN_ENUM_VALUE
      },
      {
        teamId: '507f1f77bcf86cd799439011',
        domain: 'unknown-status.example.com',
        cnameDomain: 'cname-c.example.com',
        status: UNKNOWN_ENUM_VALUE,
        provider: 'tencent'
      }
    ];

    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => root!.render(React.createElement(CustomDomainPage)));

    const rows = Array.from(container.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(3);

    // 合法 inactive + known provider 保留 Edit 按钮
    expect(rows[0].textContent).toContain('account_custom_domain:provider.aliyun');
    expect(rows[0].querySelector('[data-tag-color="red"]')?.textContent).toBe(
      'account_custom_domain:status.inactive'
    );
    expect(rows[0].textContent).toContain('common:Edit');

    // inactive + unknown provider 展示中性未知标签并隐藏 Edit 按钮，防止打开弹窗后静默改写提供商
    expect(rows[1].textContent).toContain('common:UnKnow');
    expect(rows[1].textContent).toContain('common:Delete');
    expect(rows[1].textContent).not.toContain('common:Edit');

    // unknown status 展示中性灰标签并隐藏 Edit 按钮
    expect(rows[2].querySelector('[data-tag-color="gray"]')?.textContent).toBe('common:UnKnow');
    expect(rows[2].textContent).toContain('common:Delete');
    expect(rows[2].textContent).not.toContain('common:Edit');
  });
});
