import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';

const mocks = vi.hoisted(() => ({
  feConfigs: { isPlus: true } as Record<string, unknown>,
  userInfo: {
    team: { teamId: 'team-1', permission: { hasManagePer: true } }
  } as { team: { teamId: string; permission: { hasManagePer: boolean } } } | undefined,
  getTeamMembers: vi.fn()
}));

vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: mocks.feConfigs })
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({ userInfo: mocks.userInfo })
}));
vi.mock('@/web/support/user/team/api', () => ({
  getTeamMembers: mocks.getTeamMembers
}));

import {
  usePendingLeaveCount,
  usePendingLeaveCountActions
} from '@/web/support/user/team/usePendingLeaveCount';

const Probe = () => {
  const count = usePendingLeaveCount();
  const { setPendingLeaveCount } = usePendingLeaveCountActions();
  return React.createElement(
    'button',
    { type: 'button', onClick: () => setPendingLeaveCount(0) },
    `count:${count}`
  );
};

describe('usePendingLeaveCount', () => {
  let dom: JSDOM;
  let root: Root;
  let container: HTMLDivElement;
  let queryClient: QueryClient;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    mocks.feConfigs = { isPlus: true };
    mocks.userInfo = { team: { teamId: 'team-1', permission: { hasManagePer: true } } };
    mocks.getTeamMembers.mockReset().mockResolvedValue({ total: 2, list: [] });

    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    queryClient.clear();
    container.remove();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  const renderProbe = () =>
    act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(Probe)
        )
      );
    });

  it('fetches pending leave count for plus managers and clears shared cache immediately', async () => {
    await renderProbe();
    await vi.waitFor(() => {
      expect(container.textContent).toBe('count:2');
    });
    expect(mocks.getTeamMembers).toHaveBeenCalledWith({
      status: TeamMemberStatusEnum.pendingLeave,
      offset: 0,
      pageSize: 1
    });

    await act(async () => {
      container.querySelector('button')!.click();
    });
    await vi.waitFor(() => {
      expect(container.textContent).toBe('count:0');
    });
  });

  it('stays disabled for non-managers and non-plus editions', async () => {
    mocks.userInfo = { team: { teamId: 'team-1', permission: { hasManagePer: false } } };
    await renderProbe();
    expect(mocks.getTeamMembers).not.toHaveBeenCalled();
    expect(container.textContent).toBe('count:0');

    mocks.feConfigs = { isPlus: false };
    mocks.userInfo = { team: { teamId: 'team-1', permission: { hasManagePer: true } } };
    await renderProbe();
    expect(mocks.getTeamMembers).not.toHaveBeenCalled();
    expect(container.textContent).toBe('count:0');
  });
});
