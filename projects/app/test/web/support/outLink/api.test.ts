import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
  wechatList: [] as unknown[]
}));

vi.mock('@/web/common/api/request', () => ({
  GET: mocks.get,
  POST: mocks.post,
  PUT: mocks.put,
  DELETE: mocks.del
}));

vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: () => ({
    data: mocks.wechatList,
    loading: false,
    runAsync: vi.fn()
  })
}));

vi.mock('@fastgpt/web/hooks/useLoading', () => ({
  useLoading: () => ({
    Loading: () => null,
    setIsLoading: vi.fn()
  })
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: {} })
}));

vi.mock('next/dynamic', () => ({
  default: () => () => null
}));

vi.mock('@fastgpt/web/components/common/FixedTable', () => ({
  FixedTableContainer: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children)
}));

vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: ({ name }: { name: string }) => React.createElement('span', { 'data-icon': name })
}));

vi.mock('@fastgpt/web/components/common/MyMenu', () => ({
  default: () => React.createElement('div', { 'data-testid': 'menu' })
}));

vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({
  default: () => null
}));

vi.mock('@fastgpt/web/components/common/Tag/index', () => ({
  default: ({ colorSchema, children }: { colorSchema?: string; children?: React.ReactNode }) =>
    React.createElement('span', { 'data-tag-color': colorSchema }, children)
}));

vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ label, children }: { label?: string; children?: React.ReactNode }) =>
    React.createElement('span', { 'data-tooltip': label }, children)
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
    HStack: mk('div'),
    Image: mk('img'),
    IconButton: mk('button'),
    Link: mk('a'),
    Table: mk('table'),
    Tbody: mk('tbody'),
    Td: mk('td'),
    Th: mk('th'),
    Thead: mk('thead'),
    Tr: mk('tr')
  };
});

import { getShareChatList, updateShareChat } from '@/web/support/outLink/api';
import WechatPublish from '@/pageComponents/app/detail/Publish/Wechat/index';

describe('outLink HTTP read boundary & WeChat UI fallback rendering', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.wechatList = [];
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

  it('normalizes raw cross-version WeChat status and errorReason in the WeChat getShareChatList overload', async () => {
    mocks.get.mockResolvedValue([
      {
        _id: '68ad85a7463006c963799a01',
        shareId: 's1',
        teamId: '507f1f77bcf86cd799439011',
        tmbId: '507f1f77bcf86cd799439012',
        appId: '507f1f77bcf86cd799439013',
        name: 'Future Status Bot',
        usagePoints: 0,
        type: PublishChannelEnum.wechat,
        app: { status: 'reconnecting', isBound: true, errorReason: 'future_reason' }
      },
      {
        _id: '68ad85a7463006c963799a02',
        shareId: 's2',
        teamId: '507f1f77bcf86cd799439011',
        tmbId: '507f1f77bcf86cd799439012',
        appId: '507f1f77bcf86cd799439013',
        name: 'Unknown Status Bot',
        usagePoints: 0,
        type: PublishChannelEnum.wechat,
        app: { status: UNKNOWN_ENUM_VALUE, isBound: true }
      },
      {
        _id: '68ad85a7463006c963799a03',
        shareId: 's3',
        teamId: '507f1f77bcf86cd799439011',
        tmbId: '507f1f77bcf86cd799439012',
        appId: '507f1f77bcf86cd799439013',
        name: 'Error Bot',
        usagePoints: 0,
        type: PublishChannelEnum.wechat,
        app: { status: 'error', isBound: true, errorReason: 'future_reason' }
      },
      {
        _id: '68ad85a7463006c963799a04',
        shareId: 's4',
        teamId: '507f1f77bcf86cd799439011',
        tmbId: '507f1f77bcf86cd799439012',
        appId: '507f1f77bcf86cd799439013',
        name: 'Known Error Bot',
        usagePoints: 0,
        type: PublishChannelEnum.wechat,
        app: { status: 'error', isBound: true, errorReason: 'private_address' }
      },
      {
        _id: '68ad85a7463006c963799a05',
        shareId: 's5',
        teamId: '507f1f77bcf86cd799439011',
        tmbId: '507f1f77bcf86cd799439012',
        appId: '507f1f77bcf86cd799439013',
        name: 'Fresh Bot',
        usagePoints: 0,
        type: PublishChannelEnum.wechat,
        app: {}
      }
    ]);

    const result = await getShareChatList({
      appId: '507f1f77bcf86cd799439013',
      type: PublishChannelEnum.wechat
    });

    expect(result.every((item) => item.type === PublishChannelEnum.wechat)).toBe(true);
    expect(result[0].app).toEqual({ status: UNKNOWN_ENUM_VALUE, isBound: true });
    expect(result[1].app).toEqual({ status: UNKNOWN_ENUM_VALUE, isBound: true });
    expect(result[2].app).toEqual({ status: 'error', isBound: true });
    expect(result[2].app).not.toHaveProperty('errorReason');
    expect(result[3].app).toEqual({
      status: 'error',
      isBound: true,
      errorReason: 'private_address'
    });
    expect(result[4].app).toEqual({ status: 'offline', isBound: false });
  });

  it('normalizes mixed and unknown channel types in the union-returning getShareChatList entry', async () => {
    mocks.get.mockResolvedValue([
      {
        _id: '68ad85a7463006c963799a11',
        shareId: 's1',
        teamId: '507f1f77bcf86cd799439011',
        tmbId: '507f1f77bcf86cd799439012',
        appId: '507f1f77bcf86cd799439013',
        name: 'Feishu Bot',
        usagePoints: 0,
        type: PublishChannelEnum.feishu
      },
      {
        _id: '68ad85a7463006c963799a12',
        shareId: 's2',
        teamId: '507f1f77bcf86cd799439011',
        tmbId: '507f1f77bcf86cd799439012',
        appId: '507f1f77bcf86cd799439013',
        name: 'Wechat Bot',
        usagePoints: 0,
        type: PublishChannelEnum.wechat,
        app: { status: 'reconnecting', isBound: true }
      },
      {
        _id: '68ad85a7463006c963799a13',
        shareId: 's3',
        teamId: '507f1f77bcf86cd799439011',
        tmbId: '507f1f77bcf86cd799439012',
        appId: '507f1f77bcf86cd799439013',
        name: 'Future Channel',
        usagePoints: 0,
        type: 'future_channel'
      }
    ]);

    const unionQuery: { appId: string; type: PublishChannelEnum } = {
      appId: '507f1f77bcf86cd799439013',
      type: PublishChannelEnum.feishu
    };
    const result = await getShareChatList(unionQuery);

    expect(result[0].type).toBe(PublishChannelEnum.feishu);
    expect(result[1]).toMatchObject({
      type: PublishChannelEnum.wechat,
      app: { status: UNKNOWN_ENUM_VALUE, isBound: true }
    });
    expect(result[2].type).toBe(UNKNOWN_ENUM_VALUE);
  });

  it('shows the creator first and hides login/logout actions for unknown WeChat status', async () => {
    mocks.wechatList = [
      {
        _id: '68ad85a7463006c963799a01',
        shareId: 's1',
        name: 'Online Bot',
        sourceMember: { name: 'Alice', status: 'active' },
        usagePoints: 10,
        type: PublishChannelEnum.wechat,
        app: { status: 'online', isBound: true }
      },
      {
        _id: '68ad85a7463006c963799a02',
        shareId: 's2',
        name: 'Unknown Status Bot',
        usagePoints: 5,
        type: PublishChannelEnum.wechat,
        app: { status: UNKNOWN_ENUM_VALUE, isBound: true }
      }
    ];

    container = document.createElement('div');
    root = createRoot(container);
    await act(async () =>
      root!.render(
        React.createElement(WechatPublish, {
          appId: '507f1f77bcf86cd799439013',
          onRefreshOutLinkCounts: async () => undefined
        })
      )
    );

    const rows = Array.from(container.querySelectorAll('tbody tr'));
    expect(rows).toHaveLength(2);
    expect(container.querySelector('thead th')?.textContent).toBe('app:list_filter.creator');
    expect(rows.map((row) => row.querySelector('td')?.textContent)).toEqual(['Alice', '-']);

    expect(rows[0].querySelector('[data-tag-color="green"]')?.textContent).toBe(
      'publish:wechat.status.online'
    );
    expect(rows[0].textContent).toContain('publish:wechat.logout');

    expect(rows[1].querySelector('[data-tag-color="gray"]')?.textContent).toBe('common:UnKnow');
    expect(rows[1].textContent).not.toContain('publish:wechat.logout');
    expect(rows[1].textContent).not.toContain('publish:wechat.relogin');
    expect(rows[1].textContent).not.toContain('publish:wechat.login');
  });
});

it('sends only edited limits instead of saving displayed defaults', async () => {
  const initial = { QPM: 100, maxUsagePoints: 15, expiredTime: new Date('2035-01-01') };
  const data = { _id: 'id', name: 'renamed' };
  const submit = async (limit: typeof initial) => {
    await updateShareChat({ ...data, limit }, initial);
    return mocks.put.mock.lastCall?.[0].data;
  };
  expect(await submit({ ...initial, expiredTime: new Date(initial.expiredTime) })).toStrictEqual(
    data
  );
  expect(await submit({ ...initial, maxUsagePoints: 0 })).toStrictEqual({
    ...data,
    limit: { maxUsagePoints: 0 }
  });
  await updateShareChat(
    { ...data, limit: { ...initial, hookUrl: '' } },
    { ...initial, hookUrl: 'https://example.com' }
  );
  expect(mocks.put.mock.lastCall?.[0].data).toStrictEqual({ ...data, limit: { hookUrl: '' } });
  expect(await submit({ ...initial, QPM: 5 })).toStrictEqual({ ...data, limit: { QPM: 5 } });
  expect(await submit({ ...initial, expiredTime: new Date('') })).toStrictEqual({
    ...data,
    limit: { expiredTime: null }
  });

  await updateShareChat({ ...data, allowAnonymous: false, limit: initial }, initial);
  expect(mocks.put.mock.lastCall?.[0].data).toStrictEqual({ ...data, allowAnonymous: false });

  await updateShareChat({ ...data, limit: initial }, initial);
  expect(mocks.put.mock.lastCall?.[0].data).toStrictEqual(data);
  expect('allowAnonymous' in mocks.put.mock.lastCall?.[0].data).toBe(false);
});
