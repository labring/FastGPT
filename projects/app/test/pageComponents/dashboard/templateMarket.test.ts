// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import DashboardContainer from '@/pageComponents/dashboard/Container';

const state = vi.hoisted(() => ({
  router: { asPath: '/dashboard/agent', query: {}, replace: vi.fn() },
  system: { initd: true, feConfigs: { isPlus: false } },
  permission: { hasAppCreatePer: true },
  list: vi.fn(async () => ({ list: [], total: 0 })),
  categories: vi.fn(async () => [])
}));

vi.mock('next/router', () => ({ useRouter: () => state.router }));
vi.mock('next-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/web/common/system/useSystemStore', () => ({ useSystemStore: () => state.system }));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: { team: { permission: state.permission } } })
}));
vi.mock('@/web/core/app/api/template', () => ({ getTemplateMarketItemList: state.list }));
vi.mock('@/web/core/app/templates/api', () => ({ getTemplateTypes: state.categories }));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: true }) }));
vi.mock('@fastgpt/web/hooks/useRequest', async () => {
  const { useRequest } = await import('ahooks');
  return { useRequest };
});
vi.mock('@/components/Layout', () => ({ navbarWidth: 60 }));
vi.mock('@/pageComponents/dashboard/TeamPlanStatusCard', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));

it('hides community template entry points and only loads the market for authorized Plus users', async () => {
  vi.stubGlobal('React', React);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const props = { children: () => 'content' };
  const render = async (path: string) => {
    state.router.asPath = path;
    await act(async () => {
      root.render(React.createElement(DashboardContainer, props));
    });
    return container.textContent;
  };
  try {
    expect(await render('/dashboard/agent')).not.toContain('common:template_market');
    expect(await render('/dashboard/templateMarket')).toBe('');
    expect(state.router.replace).toHaveBeenCalledWith('/dashboard/agent');
    state.system.feConfigs.isPlus = true;
    state.permission.hasAppCreatePer = false;
    expect(await render('/dashboard/templateMarket')).toBe('');
    expect(state.categories).not.toHaveBeenCalled();
    expect(state.list).not.toHaveBeenCalled();

    state.permission.hasAppCreatePer = true;
    expect(await render('/dashboard/templateMarket')).toContain('common:template_market');
    expect(state.categories).toHaveBeenCalledOnce();
    expect(state.list).toHaveBeenCalledWith({ type: 'all' });
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
