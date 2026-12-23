import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';

const mocks = vi.hoisted(() => ({
  useModelCollaborators: vi.fn(),
  collaboratorProviderSpy: vi.fn()
}));

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@/web/support/user/useUserStore', () => ({
  useUserStore: () => ({
    userInfo: {
      team: {
        tmbId: 'tmb-owner',
        teamName: 'Demo Team',
        permission: { hasManagePer: true }
      }
    }
  })
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { isPlus: true } })
}));
vi.mock('@/web/core/ai/model/useModelCollaborators', () => ({
  useModelCollaborators: mocks.useModelCollaborators,
  clearModelCollaboratorsCache: vi.fn(),
  updateModelCollaboratorsCache: vi.fn()
}));
vi.mock('@/components/support/permission/MemberManager/context', () => ({
  LazyCollaboratorProvider: ({
    children
  }: {
    children: (ctx: { onOpenManageModal: () => void }) => React.ReactNode;
  }) => {
    mocks.collaboratorProviderSpy();
    return React.createElement(
      'div',
      { 'data-testid': 'manage-provider' },
      children({ onOpenManageModal: vi.fn() })
    );
  }
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: () => null
}));

import ModelScopeCell, { type ModelScopeCellProps } from '@/components/core/ai/ModelScopeCell';

const renderCell = (props: ModelScopeCellProps) => {
  const markup = renderToStaticMarkup(
    React.createElement(ChakraProvider, null, React.createElement(ModelScopeCell, props))
  );
  const dom = new JSDOM(markup);
  try {
    dom.window.document.querySelectorAll('style').forEach((style) => style.remove());
    return {
      text: dom.window.document.body.textContent?.trim() ?? '',
      hasManageProvider: Boolean(
        dom.window.document.querySelector('[data-testid="manage-provider"]')
      )
    };
  } finally {
    dom.window.close();
  }
};

describe('ModelScopeCell', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.useModelCollaborators.mockReturnValue({ clbs: [], failed: false });
  });

  it.each([UNKNOWN_ENUM_VALUE, undefined] as const)(
    'fails closed on unrecognized scope %s without fetching collaborators or exposing manage modal',
    (scope) => {
      const { text, hasManageProvider } = renderCell({
        modelId: 'model-1',
        scope,
        ownerTmbId: 'tmb-owner',
        hasManagePer: true,
        isAccountConfig: false
      });

      expect(mocks.useModelCollaborators).toHaveBeenCalledWith(undefined);
      expect(mocks.collaboratorProviderSpy).not.toHaveBeenCalled();
      expect(hasManageProvider).toBe(false);
      expect(text).toBe('-');
    }
  );

  it('allows system scope management when permitted and not in account config mode', () => {
    const { text, hasManageProvider } = renderCell({
      modelId: 'model-sys',
      scope: ModelScopeEnum.system,
      hasManagePer: true,
      isAccountConfig: false
    });

    expect(mocks.useModelCollaborators).toHaveBeenCalledWith('model-sys');
    expect(hasManageProvider).toBe(true);
    expect(text).toBe('config_model:available_to_all');
  });

  it('keeps team owner manageable and shared team recipient read-only without fetching collaborators', () => {
    const ownerView = renderCell({
      modelId: 'model-team',
      scope: ModelScopeEnum.team,
      ownerTmbId: 'tmb-owner',
      hasManagePer: false
    });
    expect(mocks.useModelCollaborators).toHaveBeenLastCalledWith('model-team');
    expect(ownerView.hasManageProvider).toBe(true);
    expect(ownerView.text).toBe('config_model:only_available_to_self');

    mocks.collaboratorProviderSpy.mockClear();
    const sharedView = renderCell({
      modelId: 'model-team',
      scope: ModelScopeEnum.team,
      ownerTmbId: 'tmb-other',
      hasManagePer: true
    });
    expect(mocks.useModelCollaborators).toHaveBeenLastCalledWith(undefined);
    expect(sharedView.hasManageProvider).toBe(false);
    expect(sharedView.text).toBe('config_model:shared_with_me');
  });
});
