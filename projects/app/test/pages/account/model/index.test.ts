import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';

const state = vi.hoisted(() => ({
  initd: true,
  isPlus: true,
  enableTeamModel: false,
  username: 'member',
  role: '',
  isOwner: false,
  teamId: 'current-team' as string | undefined,
  routerIsReady: true,
  routerQuery: {} as Record<string, string>,
  routerReplace: vi.fn(),
  getTeamPlanEntitlements: vi.fn()
}));

vi.stubGlobal('React', React);
vi.mock('next/router', () => ({
  useRouter: () => ({
    pathname: '/account/model',
    replace: state.routerReplace,
    isReady: state.routerIsReady,
    query: state.routerQuery
  })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({
    initd: state.initd,
    feConfigs: { isPlus: state.isPlus, enable_team_model: state.enableTeamModel }
  })
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({
    userInfo: state.teamId
      ? {
          username: state.username,
          team: { teamId: state.teamId, role: state.role, permission: { isOwner: state.isOwner } }
        }
      : null
  })
}));
vi.mock('@/web/support/user/team/api', () => ({
  getTeamPlanEntitlements: state.getTeamPlanEntitlements
}));
vi.mock('@chakra-ui/react', () => ({
  Box: ({ children }: any) => React.createElement('div', null, children),
  Flex: ({ children }: any) => React.createElement('div', null, children),
  Button: ({ children, onClick }: any) => React.createElement('button', { onClick }, children)
}));
vi.mock('@/components/Badge', () => ({
  default: ({ children }: any) => React.createElement('span', null, children)
}));
vi.mock('@/pageComponents/account/AccountContainer', () => ({
  default: ({ children, isLoading }: { children: React.ReactNode; isLoading?: boolean }) =>
    React.createElement('div', { 'data-loading': isLoading ? 'true' : 'false' }, children)
}));
vi.mock('@/components/core/ai/ModelTable', () => ({
  default: ({ actions }: { actions?: React.ReactNode }) => actions ?? null
}));
vi.mock('@/web/core/ai/model/useModelQuery', () => ({
  useModelQuery: () => ({ data: undefined, loading: false, error: undefined, refresh: vi.fn() })
}));
vi.mock('@/pageComponents/model/ModelManagementContainer', () => ({
  default: () => React.createElement('div', null, 'team-model-tabs')
}));
vi.mock('@/pageComponents/model/ReplaceModelsModal', () => ({
  default: () => null,
  loadModelReferenceStatus: vi.fn()
}));

let dom: JSDOM;
let container: HTMLDivElement;
let root: import('react-dom/client').Root;
let createRoot: typeof import('react-dom/client').createRoot;
let ModelProvider: typeof import('@/pages/account/model').default;

beforeAll(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' });
  for (const key of [
    'window',
    'document',
    'Element',
    'Node',
    'HTMLElement',
    'Event',
    'MouseEvent'
  ] as const) {
    vi.stubGlobal(key, key === 'window' ? dom.window : dom.window[key]);
  }
  vi.stubGlobal('navigator', dom.window.navigator);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  ({ createRoot } = await import('react-dom/client'));
  ({ default: ModelProvider } = await import('@/pages/account/model'));
});

beforeEach(() => {
  state.initd = true;
  state.isPlus = true;
  state.enableTeamModel = false;
  state.username = 'member';
  state.role = '';
  state.isOwner = false;
  state.teamId = 'current-team';
  state.routerIsReady = true;
  state.routerQuery = {};
  state.routerReplace.mockReset();
  state.getTeamPlanEntitlements.mockReset().mockResolvedValue({
    scope: 'entitlements',
    canHideShareBrand: false,
    canUseTeamModel: true
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

afterAll(() => {
  dom.window.close();
  vi.unstubAllGlobals();
});

const renderPage = async () => {
  await act(async () => {
    root.render(React.createElement(ModelProvider));
  });
};

describe('account model page replacement entry, entitlements, and URL cleanup', () => {
  it('shows the replacement entry to the actual team owner and root, and hides it from other members', async () => {
    state.username = 'member';
    state.role = TeamMemberRoleEnum.owner;
    state.isOwner = true;
    await renderPage();
    expect(container.innerHTML).toContain('config_model:replace_entry');

    state.username = 'root';
    state.role = '';
    state.isOwner = true;
    await renderPage();
    expect(container.innerHTML).toContain('config_model:replace_entry');

    state.username = 'member';
    state.role = '';
    state.isOwner = false;
    await renderPage();
    expect(container.innerHTML).not.toContain('config_model:replace_entry');
  });

  it('does not strip valid modelTab=channel during cold start before initd and team entitlements resolve', async () => {
    const entitlementDeferred = Promise.withResolvers<{
      scope: 'entitlements';
      canHideShareBrand: boolean;
      canUseTeamModel: boolean;
    }>();
    state.getTeamPlanEntitlements.mockReturnValueOnce(entitlementDeferred.promise);
    state.initd = false;
    state.enableTeamModel = false;
    state.teamId = undefined;
    state.routerQuery = { modelTab: 'channel', foo: 'bar' };

    // 冷启动阶段（initd=false）：只渲染加载态，绝不提前清理 URL。
    await renderPage();
    expect(container.innerHTML).toContain('data-loading="true"');
    expect(state.routerReplace).not.toHaveBeenCalled();

    // 初始化完成、开关开启且团队就绪，但权益接口仍在途：保持加载态，仍不清理 URL。
    state.initd = true;
    state.enableTeamModel = true;
    state.teamId = 'team-allowed';
    await renderPage();
    expect(container.innerHTML).toContain('data-loading="true"');
    expect(state.routerReplace).not.toHaveBeenCalled();
    expect(state.getTeamPlanEntitlements).toHaveBeenCalledTimes(1);

    // 权益确认允许后直接展示管理页签，并完整保留原始 modelTab=channel。
    await act(async () => {
      entitlementDeferred.resolve({
        scope: 'entitlements',
        canHideShareBrand: false,
        canUseTeamModel: true
      });
      await entitlementDeferred.promise;
    });
    expect(container.innerHTML).toContain('team-model-tabs');
    expect(container.innerHTML).not.toContain('common:model.provider_title');
    expect(state.routerReplace).not.toHaveBeenCalled();
  });

  it('hides tabs and strips only modelTab when entitlements explicitly deny team models, including across team switches', async () => {
    state.enableTeamModel = true;
    state.teamId = 'team-a';
    state.routerQuery = { modelTab: 'channel', foo: 'bar' };
    state.getTeamPlanEntitlements.mockResolvedValueOnce({
      scope: 'entitlements',
      canHideShareBrand: false,
      canUseTeamModel: true
    });

    await renderPage();
    expect(container.innerHTML).toContain('team-model-tabs');
    expect(state.routerReplace).not.toHaveBeenCalled();

    // 切换到受限团队 B：等待期间保持加载且不清理 URL，响应返回 canUseTeamModel=false 后隐藏页签并清理一次 modelTab。
    const teamBDeferred = Promise.withResolvers<{
      scope: 'entitlements';
      canHideShareBrand: boolean;
      canUseTeamModel: boolean;
    }>();
    state.getTeamPlanEntitlements.mockReturnValueOnce(teamBDeferred.promise);
    state.teamId = 'team-b';
    await renderPage();
    expect(container.innerHTML).toContain('data-loading="true"');
    expect(container.innerHTML).not.toContain('team-model-tabs');
    expect(state.routerReplace).not.toHaveBeenCalled();

    await act(async () => {
      teamBDeferred.resolve({
        scope: 'entitlements',
        canHideShareBrand: false,
        canUseTeamModel: false
      });
      await teamBDeferred.promise;
    });
    expect(container.innerHTML).toContain('common:model.provider_title');
    expect(container.innerHTML).not.toContain('team-model-tabs');
    expect(state.routerReplace).toHaveBeenCalledTimes(1);
    expect(state.routerReplace).toHaveBeenCalledWith(
      { pathname: '/account/model', query: { foo: 'bar' } },
      undefined,
      { shallow: true }
    );
  });

  it('fails closed on entitlements request failure without stripping the URL query', async () => {
    state.enableTeamModel = true;
    state.routerQuery = { modelTab: 'channel', foo: 'bar' };
    state.getTeamPlanEntitlements.mockRejectedValueOnce(new Error('network error'));

    await renderPage();
    expect(container.innerHTML).toContain('common:model.provider_title');
    expect(container.innerHTML).not.toContain('team-model-tabs');
    expect(state.routerReplace).not.toHaveBeenCalled();
  });
});
