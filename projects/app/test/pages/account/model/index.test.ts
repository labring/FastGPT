import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';

const state = vi.hoisted(() => ({
  username: 'member',
  role: '',
  isOwner: false,
  enableTeamModel: false,
  subPlans: undefined as Record<string, unknown> | undefined,
  teamPlanStatus: null as {
    standard?: { teamId?: string; teamModelRequestsPerMinute?: number };
  } | null,
  initTeamPlanStatus: vi.fn().mockResolvedValue(undefined)
}));
vi.stubGlobal('React', React);
vi.mock('next/router', () => ({
  useRouter: () => ({ replace: vi.fn(), isReady: true, query: {} })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({
    initd: true,
    feConfigs: { isPlus: true, enable_team_model: state.enableTeamModel },
    subPlans: state.subPlans
  })
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({
    userInfo: {
      username: state.username,
      team: { teamId: 'current-team', role: state.role, permission: { isOwner: state.isOwner } }
    },
    teamPlanStatus: state.teamPlanStatus,
    initTeamPlanStatus: state.initTeamPlanStatus
  })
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

import ModelProvider from '@/pages/account/model';

describe('model account replacement entry', () => {
  beforeEach(() => {
    state.username = 'member';
    state.role = '';
    state.isOwner = false;
    state.enableTeamModel = false;
    state.subPlans = undefined;
    state.teamPlanStatus = null;
  });

  const render = () =>
    renderToStaticMarkup(
      React.createElement(ChakraProvider, null, React.createElement(ModelProvider))
    );

  it('shows the replacement entry to the actual team owner', () => {
    state.username = 'member';
    state.role = TeamMemberRoleEnum.owner;
    state.isOwner = true;
    expect(render()).toContain('config_model:replace_entry');
  });

  it('shows the replacement entry to root in a managed foreign team where role is empty', () => {
    state.username = 'root';
    state.role = '';
    state.isOwner = true;
    expect(render()).toContain('config_model:replace_entry');
  });

  it('hides the replacement entry from other members', () => {
    state.username = 'member';
    state.role = '';
    state.isOwner = false;
    state.enableTeamModel = false;
    expect(render()).not.toContain('config_model:replace_entry');
  });

  it('keeps the page title when team model is disabled and hides it when enabled without commercial plans', () => {
    state.username = 'member';
    state.role = '';
    state.isOwner = false;

    state.enableTeamModel = false;
    expect(render()).toContain('common:model.provider_title');
    expect(render()).not.toContain('team-model-tabs');

    state.enableTeamModel = true;
    expect(render()).not.toContain('common:model.provider_title');
    expect(render()).toContain('team-model-tabs');
  });

  it('hides team model management tabs when commercial plan leaves teamModelRequestsPerMinute unset or 0, and shows them when positive', () => {
    state.enableTeamModel = true;
    state.subPlans = { standard: { free: {} } };

    // Waiting for team plan status on initial load avoids flashing team model tabs.
    state.teamPlanStatus = null;
    expect(render()).toContain('data-loading="true"');
    expect(render()).not.toContain('team-model-tabs');

    // Unset quota -> prohibited, hide management tabs and render plain title/table.
    state.teamPlanStatus = { standard: { teamId: 'current-team' } };
    expect(render()).toContain('common:model.provider_title');
    expect(render()).not.toContain('team-model-tabs');

    // Explicit 0 override -> prohibited, hide management tabs.
    state.teamPlanStatus = { standard: { teamId: 'current-team', teamModelRequestsPerMinute: 0 } };
    expect(render()).toContain('common:model.provider_title');
    expect(render()).not.toContain('team-model-tabs');

    // Stale plan from a different team -> keep loading until current team plan loads.
    state.teamPlanStatus = { standard: { teamId: 'other-team', teamModelRequestsPerMinute: 60 } };
    expect(render()).toContain('data-loading="true"');
    expect(render()).not.toContain('team-model-tabs');

    // Positive quota for current team -> show team model management tabs.
    state.teamPlanStatus = { standard: { teamId: 'current-team', teamModelRequestsPerMinute: 60 } };
    expect(render()).toContain('team-model-tabs');
    expect(render()).not.toContain('common:model.provider_title');

    // Commercial plans turned off while subPlans cache is stale -> teamPlanStatus.standard is absent, allow tabs.
    state.teamPlanStatus = { standard: undefined };
    expect(render()).toContain('team-model-tabs');

    // Commercial plans active while subPlans is not yet hydrated -> teamPlanStatus.standard=0 still hides tabs.
    state.subPlans = undefined;
    state.teamPlanStatus = { standard: { teamId: 'current-team', teamModelRequestsPerMinute: 0 } };
    expect(render()).toContain('common:model.provider_title');
    expect(render()).not.toContain('team-model-tabs');
  });
});
