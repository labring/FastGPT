import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TeamMemberRoleEnum } from '@fastgpt/global/support/user/team/constant';

const state = vi.hoisted(() => ({
  username: 'member',
  role: '',
  isOwner: false,
  enableTeamModel: false
}));
vi.stubGlobal('React', React);
vi.mock('next/router', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({
    initd: true,
    feConfigs: { isPlus: true, enable_team_model: state.enableTeamModel }
  })
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({
    userInfo: {
      username: state.username,
      team: { teamId: 'current-team', role: state.role, permission: { isOwner: state.isOwner } }
    }
  })
}));
vi.mock('@/pageComponents/account/AccountContainer', () => ({
  default: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children)
}));
vi.mock('@/components/core/ai/ModelTable', () => ({
  default: ({ actions }: { actions?: React.ReactNode }) => actions ?? null
}));
vi.mock('@/web/core/ai/model/useModelQuery', () => ({
  useModelQuery: () => ({ data: undefined, loading: false, error: undefined, refresh: vi.fn() })
}));
vi.mock('@/pageComponents/model/ModelManagementContainer', () => ({ default: () => null }));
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

  it('keeps the page title when team model is disabled and hides it when enabled', () => {
    state.username = 'member';
    state.role = '';
    state.isOwner = false;

    state.enableTeamModel = false;
    expect(render()).toContain('common:model.provider_title');

    state.enableTeamModel = true;
    expect(render()).not.toContain('common:model.provider_title');
  });
});
