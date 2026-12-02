import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';

const mocks = vi.hoisted(() => ({
  isPlus: true,
  hasManagePer: true,
  getTeamMembers: vi.fn()
}));

vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { isPlus: mocks.isPlus } })
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({
    userInfo: { team: { teamId: 'team-1', permission: { hasManagePer: mocks.hasManagePer } } }
  })
}));
vi.mock('@/web/support/user/team/api', () => ({ getTeamMembers: mocks.getTeamMembers }));

import {
  usePendingLeaveCount,
  usePendingLeaveCountActions
} from '@/web/support/user/team/usePendingLeaveCount';

const Probe = () => {
  const count = usePendingLeaveCount();
  const { setPendingLeaveCount } = usePendingLeaveCountActions();
  return React.createElement(
    'button',
    { onClick: () => setPendingLeaveCount(0) },
    `count:${count}`
  );
};

describe('usePendingLeaveCount', () => {
  let root: Root;
  let container: HTMLDivElement;
  let queryClient: QueryClient;

  beforeEach(() => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    mocks.isPlus = true;
    mocks.hasManagePer = true;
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
    window.close();
    vi.unstubAllGlobals();
  });

  const renderProbe = () =>
    act(async () =>
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(Probe)
        )
      )
    );

  it('fetches for plus managers, updates shared cache, and stays disabled otherwise', async () => {
    for (const [isPlus, hasManagePer] of [
      [true, false],
      [false, true]
    ] as const) {
      mocks.isPlus = isPlus;
      mocks.hasManagePer = hasManagePer;
      await renderProbe();
      expect(mocks.getTeamMembers).not.toHaveBeenCalled();
      expect(container.textContent).toBe('count:0');
    }

    mocks.isPlus = true;
    mocks.hasManagePer = true;
    await renderProbe();
    await vi.waitFor(() => expect(container.textContent).toBe('count:2'));
    expect(mocks.getTeamMembers).toHaveBeenCalledWith({
      status: TeamMemberStatusEnum.pendingLeave,
      offset: 0,
      pageSize: 1
    });

    await act(async () => container.querySelector('button')!.click());
    await vi.waitFor(() => expect(container.textContent).toBe('count:0'));
  });
});
