import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { FlowNodeTemplateTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { TeamAppTemplateListItemType } from '@/web/core/app/api/tool';

const mocks = vi.hoisted(() => ({
  getNewToolPreviewNode: vi.fn(),
  getTeamAppTemplatesV2: vi.fn(),
  getAppToolTemplates: vi.fn(async () => []),
  getAppToolPaths: vi.fn(async () => []),
  getAppFolderPath: vi.fn(async () => []),
  getPluginToolTags: vi.fn(async () => []),
  toast: vi.fn(),
  teamTemplates: [] as TeamAppTemplateListItemType[]
}));

vi.mock('next/router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } })
}));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({
  useRequest: (fn: (...args: unknown[]) => unknown) => ({
    runAsync: fn,
    data: [],
    loading: false
  })
}));
vi.mock('@fastgpt/web/hooks/useScrollPagination', () => ({
  useScrollPagination: () => ({
    data: mocks.teamTemplates,
    isInitialLoading: false,
    ScrollData: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children)
  })
}));
vi.mock('@fastgpt/web/hooks/useVirtualGridList', () => ({
  useVirtualGridList: ({ list }: { list: unknown[] }) => ({
    gridRef: { current: null },
    renderVirtualGridItems: (renderItem: (item: unknown) => React.ReactNode) =>
      list.map((item) => renderItem(item))
  })
}));
vi.mock('@/web/common/system/useSystemStore', () => ({
  useSystemStore: () => ({ feConfigs: { systemTitle: 'FastGPT' } })
}));
vi.mock('@/web/core/plugin/toolTag/api', () => ({
  getPluginToolTags: mocks.getPluginToolTags
}));
vi.mock('@/web/core/app/api/app', () => ({
  getAppFolderPath: mocks.getAppFolderPath
}));
vi.mock('@/web/core/app/api/tool', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/web/core/app/api/tool')>();
  return {
    ...actual,
    getNewToolPreviewNode: mocks.getNewToolPreviewNode,
    getTeamAppTemplatesV2: mocks.getTeamAppTemplatesV2,
    getAppToolTemplates: mocks.getAppToolTemplates,
    getAppToolPaths: mocks.getAppToolPaths
  };
});
vi.mock('@/pageComponents/app/detail/context', async () => {
  const { createContext } = await import('use-context-selector');
  return { AppContext: createContext({ appDetail: { _id: 'current-app' } }) };
});
vi.mock('@xyflow/react', () => ({
  useReactFlow: () => ({ screenToFlowPosition: () => ({ x: 0, y: 0 }) })
}));
vi.mock(
  '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/useWorkflowDocument',
  () => ({
    useDocumentGetNodeById: () => () => undefined
  })
);
vi.mock('@/pageComponents/app/detail/WorkflowComponents/Flow/panels/workflowPanelState', () => ({
  useWorkflowModalValue: () => undefined
}));
vi.mock('@/pageComponents/app/detail/WorkflowComponents/Flow/canvas/workflowCanvasContext', () => ({
  useWorkflowCanvasRendererValue: () => () => [],
  useWorkflowCanvasValue: () => () => undefined
}));
vi.mock('@/pageComponents/app/detail/WorkflowComponents/Flow/hooks/useUtils', () => ({
  useWorkflowUtils: () => ({ createNodeNameAllocator: () => (name: string) => name })
}));
vi.mock('@fastgpt/web/components/v2/common/MyModal', async () => {
  const React = await import('react');
  return {
    default: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children)
  };
});
vi.mock('@fastgpt/web/components/common/MyBox', async () => {
  const React = await import('react');
  return {
    default: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', null, children)
  };
});
vi.mock('@fastgpt/web/components/common/MyTooltip', async () => {
  const React = await import('react');
  return {
    default: ({ children }: { children?: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children)
  };
});
vi.mock('@fastgpt/web/components/common/Tabs/FillRowTabs', async () => {
  const React = await import('react');
  return {
    default: ({
      list,
      onChange
    }: {
      list: { label: string; value: string }[];
      onChange: (value: string) => void;
    }) =>
      React.createElement(
        'div',
        null,
        list.map((tab) =>
          React.createElement(
            'button',
            {
              key: tab.value,
              type: 'button',
              'data-testid': `tab-${tab.value}`,
              onClick: () => onChange(tab.value)
            },
            tab.label
          )
        )
      )
  };
});
vi.mock('@fastgpt/web/components/common/Input/SearchInput', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/core/plugin/tool/TagFilterBox', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/core/plugin/tool/DebugToolTag', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/core/plugin/tool/SystemToolTag', () => ({ default: () => null }));
vi.mock('@/components/core/app/tool/CostTooltip', () => ({ default: () => null }));
vi.mock('@/components/common/folder/Path', () => ({ default: () => null }));
vi.mock('@chakra-ui/react', async () => {
  const React = await import('react');
  const Div = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    function MockDiv({ children, onClick, ...rest }, ref) {
      return React.createElement(
        'div',
        { ref, onClick, 'aria-disabled': rest['aria-disabled'] },
        children
      );
    }
  );
  const MockButton = ({
    children,
    onClick,
    isDisabled,
    'aria-label': ariaLabel
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    isDisabled?: boolean;
    'aria-label'?: string;
  }) =>
    React.createElement(
      'button',
      {
        type: 'button',
        disabled: isDisabled,
        onClick: isDisabled ? undefined : onClick,
        'aria-label': ariaLabel
      },
      children
    );
  return {
    Box: Div,
    Flex: Div,
    Grid: Div,
    HStack: Div,
    Accordion: Div,
    AccordionItem: Div,
    AccordionButton: MockButton,
    AccordionPanel: Div,
    AccordionIcon: () => null,
    Button: MockButton,
    IconButton: MockButton,
    css: () => ({})
  };
});

import ToolSelectModal from '@/pageComponents/app/detail/Edit/FormComponent/ToolSelector/ToolSelectModal';
import NodeTemplateList from '@/pageComponents/app/detail/WorkflowComponents/Flow/components/NodeTemplates/list';
import { TemplateTypeEnum } from '@/pageComponents/app/detail/WorkflowComponents/Flow/components/NodeTemplates/header';

const unknownTemplate: TeamAppTemplateListItemType = {
  id: 'unknown-app-id',
  name: 'Future Team App',
  intro: 'Future intro',
  avatar: '',
  flowNodeType: FlowNodeTypeEnum.pluginModule,
  templateType: FlowNodeTemplateTypeEnum.teamApp,
  isFolder: false,
  isTool: false,
  appType: UNKNOWN_ENUM_VALUE
};

const knownTemplate: TeamAppTemplateListItemType = {
  id: 'known-tool-id',
  name: 'Known Workflow Tool',
  intro: 'Known intro',
  avatar: '',
  flowNodeType: FlowNodeTypeEnum.pluginModule,
  templateType: FlowNodeTemplateTypeEnum.teamApp,
  isFolder: false,
  isTool: true,
  appType: AppTypeEnum.workflowTool
};

describe('ToolSelectModal and NodeTemplateList unknown appType guards', () => {
  let dom: JSDOM;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('MouseEvent', dom.window.MouseEvent);
    vi.stubGlobal('React', React);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    container = document.getElementById('root') as HTMLDivElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    vi.unstubAllGlobals();
  });

  it('disables Add button in ToolSelectModal for unknown appType and triggers zero preview/add calls', async () => {
    mocks.teamTemplates = [unknownTemplate, knownTemplate];
    const onAddTool = vi.fn();

    await act(async () => {
      root.render(
        React.createElement(ToolSelectModal, {
          selectedTools: [],
          fileSelectConfig: undefined,
          onAddTool,
          onRemoveTool: vi.fn(),
          onClose: vi.fn()
        })
      );
    });

    const myToolsTab = container.querySelector<HTMLButtonElement>('[data-testid="tab-myTools"]');
    expect(myToolsTab).not.toBeNull();
    await act(async () => {
      myToolsTab?.click();
    });

    const addButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[aria-label="common:Add"]')
    );
    expect(addButtons).toHaveLength(2);
    expect(addButtons[0].disabled).toBe(true);
    expect(addButtons[1].disabled).toBe(false);

    await act(async () => {
      addButtons[0].click();
    });
    expect(mocks.getNewToolPreviewNode).not.toHaveBeenCalled();
    expect(onAddTool).not.toHaveBeenCalled();
  });

  it('blocks clicking unknown appType item in NodeTemplateList with zero preview and zero onAddNode calls', async () => {
    const onAddNode = vi.fn(async () => undefined);
    const onUpdateParentId = vi.fn();

    await act(async () => {
      root.render(
        React.createElement(NodeTemplateList, {
          onAddNode,
          templates: [unknownTemplate],
          templateType: TemplateTypeEnum.myTools,
          onUpdateParentId
        })
      );
    });

    const disabledItem = container.querySelector<HTMLDivElement>('[aria-disabled="true"]');
    expect(disabledItem).not.toBeNull();

    await act(async () => {
      disabledItem?.click();
    });
    expect(mocks.getNewToolPreviewNode).not.toHaveBeenCalled();
    expect(onAddNode).not.toHaveBeenCalled();
    expect(onUpdateParentId).not.toHaveBeenCalled();
  });
});
