// @vitest-environment jsdom

import { ChakraProvider, Grid } from '@chakra-ui/react';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ToolCard, {
  type ToolCardItemType
} from '../../../../../components/core/plugin/tool/ToolCard';
import { theme } from '../../../../../styles/theme';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' }
  })
}));

vi.mock('../../../../../components/common/Icon', async () => {
  const React = await import('react');
  return {
    default: () => React.createElement('span', { 'data-mock-icon': 'true' })
  };
});

vi.mock('../../../../../components/common/Avatar', async () => {
  const React = await import('react');
  const MockAvatar = React.forwardRef<HTMLSpanElement, { w?: string }>(({ w = '1.5rem' }, ref) =>
    React.createElement('span', {
      ref,
      'data-mock-avatar': 'true',
      style: { display: 'inline-block', width: w, height: w }
    })
  );
  MockAvatar.displayName = 'MockAvatar';
  return {
    default: MockAvatar
  };
});

const createTeamToolItem = (overrides: Partial<ToolCardItemType> = {}): ToolCardItemType => ({
  id: 'team-plugin-activecampaign',
  name: 'ActiveCampaign',
  description: '管理 ActiveCampaign 联系人与标签，并查询营销活动。',
  author: 'FastGPT',
  tags: ['工具', '通信'],
  source: 'teamId:67d000000000000000000001',
  registrySource: 'team',
  installed: true,
  teamInstallStatus: 'installed',
  ...overrides
});

describe('ToolCard', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reserves footer height and prevents author wrapping in team default cards so hover uninstall does not jump card height', async () => {
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(
            Grid,
            { gridTemplateColumns: 'repeat(2, 1fr)', alignItems: 'stretch' },
            React.createElement(ToolCard, {
              item: createTeamToolItem({
                author: 'FastGPT Very Long Team Author Name That Could Wrap On Hover'
              }),
              mode: 'team',
              showActionButton: false,
              showDeleteButton: true,
              onDelete: vi.fn()
            }),
            React.createElement(ToolCard, {
              item: createTeamToolItem({
                id: 'system-plugin-airtable',
                name: 'Airtable',
                source: 'system',
                registrySource: 'system',
                teamInstallStatus: undefined
              }),
              mode: 'team',
              showActionButton: false,
              showDeleteButton: true,
              onDelete: vi.fn()
            })
          )
        )
      );
    });

    const authorEls = Array.from(container.querySelectorAll('.author-info')) as HTMLElement[];
    const uninstallBtn = container.querySelector('.install-button') as HTMLButtonElement | null;
    expect(authorEls).toHaveLength(2);
    expect(uninstallBtn).not.toBeNull();

    const [teamAuthorEl, systemAuthorEl] = authorEls;
    const teamFooterEl = teamAuthorEl.parentElement as HTMLElement;
    const systemFooterEl = systemAuthorEl.parentElement as HTMLElement;
    const teamCardEl = teamFooterEl.parentElement as HTMLElement;
    const systemCardEl = systemFooterEl.parentElement as HTMLElement;
    const gridEl = teamCardEl.parentElement as HTMLElement;
    const actionsContainer = uninstallBtn!.parentElement as HTMLElement;

    const teamCardStyle = window.getComputedStyle(teamCardEl);
    const systemCardStyle = window.getComputedStyle(systemCardEl);
    const teamFooterStyle = window.getComputedStyle(teamFooterEl);
    const systemFooterStyle = window.getComputedStyle(systemFooterEl);
    const authorStyle = window.getComputedStyle(teamAuthorEl);
    const buttonStyle = window.getComputedStyle(uninstallBtn!);
    const actionsStyle = window.getComputedStyle(actionsContainer);

    const buttonHeight = Number.parseFloat(buttonStyle.height || buttonStyle.minHeight);
    const teamFooterHeight = Number.parseFloat(teamFooterStyle.height);
    const systemFooterHeight = Number.parseFloat(systemFooterStyle.height);

    expect(Array.from(gridEl.children)).toEqual([teamCardEl, systemCardEl]);
    expect(teamCardStyle.minWidth).toBe('0px');
    expect(systemCardStyle.minWidth).toBe('0px');

    expect(buttonHeight).toBeGreaterThanOrEqual(32);
    expect(teamFooterHeight).toBeGreaterThanOrEqual(buttonHeight);
    expect(systemFooterHeight).toBe(teamFooterHeight);
    expect(teamFooterStyle.flexShrink).toBe('0');

    expect(authorStyle.whiteSpace).toBe('nowrap');
    expect(authorStyle.overflow).toBe('hidden');
    expect(authorStyle.textOverflow).toBe('ellipsis');
    expect(authorStyle.minWidth).toBe('0px');
    expect(actionsStyle.flexShrink).toBe('0');
  });

  it('keeps fixed card and footer heights for marketplace variant cards', async () => {
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(ToolCard, {
            item: createTeamToolItem({ source: 'official', installed: true }),
            mode: 'admin',
            variant: 'marketplace',
            showActionButton: false,
            onDelete: vi.fn()
          })
        )
      );
    });

    const authorEl = container.querySelector('.author-info') as HTMLElement | null;
    expect(authorEl).not.toBeNull();

    const footerEl = authorEl!.parentElement as HTMLElement;
    const cardEl = footerEl.parentElement as HTMLElement;

    expect(window.getComputedStyle(cardEl).height).toBe('178px');
    expect(window.getComputedStyle(cardEl).minWidth).toBe('0px');
    expect(window.getComputedStyle(footerEl).height).toBe('30px');
    expect(window.getComputedStyle(authorEl!).whiteSpace).toBe('nowrap');
  });

  it('renders an accessible labelled checkbox in batch mode without double-toggling and disables unselectable cards', async () => {
    const onToggleSelect = vi.fn();
    const onClickCard = vi.fn();

    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(
            Grid,
            { gridTemplateColumns: 'repeat(2, 1fr)' },
            React.createElement(ToolCard, {
              item: createTeamToolItem({ id: 'tool-selectable', name: 'Selectable Tool' }),
              mode: 'admin',
              variant: 'marketplace',
              isBatchMode: true,
              isSelected: false,
              canSelect: true,
              onToggleSelect,
              onClickCard
            }),
            React.createElement(ToolCard, {
              item: createTeamToolItem({ id: 'tool-disabled', name: 'Disabled Tool' }),
              mode: 'admin',
              variant: 'marketplace',
              isBatchMode: true,
              isSelected: true,
              canSelect: false,
              disabledSelectTip: 'Already installed',
              onToggleSelect,
              onClickCard
            })
          )
        )
      );
    });

    const checkboxes = Array.from(
      container.querySelectorAll('input[type="checkbox"]')
    ) as HTMLInputElement[];
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0].getAttribute('aria-label')).toBe('Selectable Tool');
    expect(checkboxes[0].disabled).toBe(false);
    expect(checkboxes[1].getAttribute('aria-label')).toBe('Disabled Tool');
    expect(checkboxes[1].disabled).toBe(true);
    expect(checkboxes[1].checked).toBe(true);

    await act(async () => {
      checkboxes[0].click();
    });
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
    expect(onClickCard).not.toHaveBeenCalled();

    await act(async () => {
      checkboxes[1].click();
    });
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
  });

  it('hides the marketplace uninstall button when onDelete is unavailable', async () => {
    await act(async () => {
      root.render(
        React.createElement(
          ChakraProvider,
          { theme },
          React.createElement(ToolCard, {
            item: createTeamToolItem({ source: 'official', installed: true }),
            mode: 'admin',
            variant: 'marketplace',
            showActionButton: false,
            onDelete: undefined
          })
        )
      );
    });

    expect(container.querySelector('.install-button')).toBeNull();
  });
});
