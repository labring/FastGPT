import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ChakraProvider } from '@chakra-ui/react';
import { theme } from '@fastgpt/web/styles/theme';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  routerQuery: { appId: 'app-1' } as Record<string, string>,
  routerReplace: vi.fn(),
  contextValue: {
    currentTab: 'appEdit',
    appDetail: {
      type: 'chatAgent' as AppTypeEnum,
      permission: {
        hasWritePer: true,
        hasManagePer: true,
        hasReadChatLogPer: true
      }
    }
  }
}));

vi.mock('next/router', () => ({
  useRouter: () => ({
    query: mocks.routerQuery,
    replace: mocks.routerReplace
  })
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));

vi.mock('use-context-selector', () => ({
  useContextSelector: (_ctx: unknown, selector: (value: typeof mocks.contextValue) => unknown) =>
    selector(mocks.contextValue)
}));

vi.mock('@/pageComponents/app/detail/context', () => ({
  TabEnum: {
    appEdit: 'appEdit',
    publish: 'publish',
    logs: 'logs'
  },
  AppContext: {}
}));

import RouteTab from '@/pageComponents/app/detail/RouteTab';
import { TabEnum } from '@/pageComponents/app/detail/context';

describe('App detail RouteTab', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('navigator', dom.window.navigator);
    vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    container = document.createElement('div');
    document.body.appendChild(container);
    mocks.routerQuery = { appId: 'app-1' };
    mocks.routerReplace.mockReset();
  });

  afterEach(() => {
    container.remove();
    dom.window.close();
    vi.unstubAllGlobals();
  });

  const renderRouteTab = async ({
    currentTab = TabEnum.appEdit,
    type = AppTypeEnum.chatAgent,
    permission = {
      hasWritePer: true,
      hasManagePer: true,
      hasReadChatLogPer: true
    }
  }: {
    currentTab?: TabEnum;
    type?: AppTypeEnum;
    permission?: {
      hasWritePer: boolean;
      hasManagePer: boolean;
      hasReadChatLogPer: boolean;
    };
  } = {}) => {
    mocks.contextValue = {
      currentTab,
      appDetail: {
        type,
        permission
      }
    };

    const root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(ChakraProvider, { theme }, React.createElement(RouteTab)));
    });

    return root;
  };

  const getTabContainer = () => {
    const gridContainer = Array.from(container.children).find(
      (el): el is HTMLElement => el.tagName === 'DIV' && el.children.length > 0
    );
    expect(gridContainer).toBeDefined();
    return gridContainer!;
  };

  const getTabItems = (gridContainer: HTMLElement) =>
    Array.from(gridContainer.children).filter((el): el is HTMLElement => el.tagName === 'DIV');

  it('uses 14px (sm) font size while keeping the inline-grid layout and active tab styling', async () => {
    const root = await renderRouteTab();

    try {
      const gridContainer = getTabContainer();
      const containerStyle = dom.window.getComputedStyle(gridContainer);
      expect(containerStyle.display).toBe('inline-grid');
      expect(containerStyle.gridAutoFlow).toBe('column');
      expect(containerStyle.gridAutoColumns).toBe('1fr');

      const tabElements = getTabItems(gridContainer);
      expect(tabElements.map((el) => el.textContent)).toEqual([
        'app:setting_app',
        'app:publish_channel',
        'app:chat_logs'
      ]);

      expect(theme.fontSizes.sm).toBe('0.875rem');
      for (const tabEl of tabElements) {
        const style = dom.window.getComputedStyle(tabEl);
        expect(style.fontSize).toBe('var(--chakra-fontSizes-sm)');
        expect(style.whiteSpace).toBe('nowrap');
      }

      const activeStyle = dom.window.getComputedStyle(tabElements[0]);
      expect(activeStyle.borderRadius).toBe('2px');

      await act(async () => {
        tabElements[0].click();
      });
      expect(mocks.routerReplace).not.toHaveBeenCalled();

      await act(async () => {
        tabElements[1].click();
      });
      expect(mocks.routerReplace).toHaveBeenCalledWith({
        query: {
          appId: 'app-1',
          currentTab: TabEnum.publish
        }
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('renders plugin label and filters tabs by permission with 14px (sm) font size', async () => {
    const root = await renderRouteTab({
      type: AppTypeEnum.workflowTool,
      permission: {
        hasWritePer: true,
        hasManagePer: false,
        hasReadChatLogPer: true
      }
    });

    try {
      const gridContainer = getTabContainer();
      const tabElements = getTabItems(gridContainer);

      expect(tabElements.map((el) => el.textContent)).toEqual([
        'app:setting_plugin',
        'app:chat_logs'
      ]);

      for (const tabEl of tabElements) {
        expect(dom.window.getComputedStyle(tabEl).fontSize).toBe('var(--chakra-fontSizes-sm)');
      }
    } finally {
      await act(async () => root.unmount());
    }
  });
});
