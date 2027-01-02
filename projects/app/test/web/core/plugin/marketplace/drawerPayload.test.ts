// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolCardItemType } from '@fastgpt/web/components/core/plugin/tool/ToolCard';
import type {
  ToolDetailFetchResponse,
  ToolDetailVersionType
} from '@fastgpt/web/components/core/plugin/tool/ToolDetail';
import { resolveTeamInstallPackageMetadata } from '@/web/core/plugin/marketplace/utils';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' }
  })
}));

vi.mock('@chakra-ui/react', () => {
  const createEl = (defaultTag: string) => {
    const Comp = React.forwardRef<HTMLElement, any>(({ as, children, isDisabled, ...props }, ref) => {
      const domProps: Record<string, unknown> = { ref };
      if (isDisabled !== undefined) {
        domProps.disabled = Boolean(isDisabled);
      }
      for (const [k, v] of Object.entries(props)) {
        if (k === 'onClick' || k === 'onChange' || k === 'type' || k === 'data-testid') {
          domProps[k] = v;
        }
      }
      return React.createElement(typeof as === 'string' ? as : defaultTag, domProps, children);
    });
    Comp.displayName = defaultTag;
    return Comp;
  };

  return {
    Box: createEl('div'),
    Button: createEl('button'),
    Checkbox: ({ isChecked, onChange }: { isChecked?: boolean; onChange?: () => void }) =>
      React.createElement('input', {
        type: 'checkbox',
        checked: Boolean(isChecked),
        onChange: onChange ?? (() => {})
      }),
    Drawer: ({ isOpen, children }: { isOpen?: boolean; children?: React.ReactNode }) =>
      isOpen ? React.createElement('div', { 'data-testid': 'drawer' }, children) : null,
    DrawerBody: createEl('div'),
    DrawerContent: createEl('div'),
    DrawerHeader: createEl('div'),
    DrawerOverlay: () => null,
    Flex: createEl('div'),
    Grid: createEl('div'),
    Skeleton: createEl('div'),
    SkeletonText: createEl('div'),
    VStack: createEl('div')
  };
});

vi.mock('@fastgpt/web/components/common/Avatar', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({
  default: () => null
}));
vi.mock('@fastgpt/web/components/common/Icon/button', () => ({
  default: ({ onClick }: { onClick?: () => void }) =>
    React.createElement('button', { type: 'button', onClick })
}));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
}));
vi.mock('@fastgpt/web/components/common/MyMenu', () => ({
  default: ({
    Button: triggerButton,
    menuList
  }: {
    Button: React.ReactNode;
    menuList: Array<{
      children: Array<{
        label: React.ReactNode;
        disabled?: boolean;
        onClick?: () => void;
      }>;
    }>;
  }) =>
    React.createElement(
      'div',
      { 'data-testid': 'version-menu' },
      triggerButton,
      menuList.flatMap((group, gi) =>
        group.children.map((item, ii) =>
          React.createElement(
            'button',
            {
              key: `${gi}-${ii}`,
              type: 'button',
              disabled: Boolean(item.disabled),
              'data-testid': `version-option-${typeof item.label === 'string' ? item.label : ii}`,
              onClick: item.onClick
            },
            item.label
          )
        )
      )
    )
}));
vi.mock('@fastgpt/web/hooks/useToast', () => ({
  useToast: () => ({ toast: vi.fn() })
}));
vi.mock('@fastgpt/web/components/core/plugin/tool/ToolDetail/ToolDetailBody', () => {
  const ToolDetailBody = ({
    parentTool,
    actions
  }: {
    parentTool?: { version?: string; etag?: string };
    actions?: React.ReactNode;
  }) =>
    React.createElement(
      'div',
      {
        'data-testid': 'tool-detail-body',
        'data-detail-version': parentTool?.version ?? '',
        'data-detail-etag': parentTool?.etag ?? ''
      },
      actions
    );
  return {
    default: ToolDetailBody,
    ToolDetailBody
  };
});

import ToolDetailDrawer from '@fastgpt/web/components/core/plugin/tool/ToolDetailDrawer';
import BatchUpdateDrawer from '@fastgpt/web/components/core/plugin/tool/BatchUpdateDrawer';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React });

const versionsFixture: ToolDetailVersionType[] = [
  { version: '2.0.0', etag: 'e20', engines: { pluginServer: '>=1.5.0' }, compatible: false },
  { version: '1.1.0', etag: 'e11', engines: { pluginServer: '>=1.3.0' }, compatible: true },
  { version: '1.0.0', etag: 'e10', engines: { pluginServer: '>=1.3.0' }, compatible: true }
];

const createDetailResponse = (version = '1.1.0'): ToolDetailFetchResponse => {
  const matched = versionsFixture.find((item) => item.version === version) ?? versionsFixture[1];
  return {
    downloadCount: 1,
    downloadUrl: `https://cdn.example.com/tool-a/${matched.version}.pkg`,
    tools: [
      {
        type: 'tool',
        id: 'tool-a',
        toolId: 'tool-a',
        pluginId: 'tool-a',
        version: matched.version,
        etag: matched.etag ?? '',
        source: 'official',
        isToolset: false,
        name: { 'zh-CN': 'Tool A', en: 'Tool A' },
        description: { 'zh-CN': 'Desc A', en: 'Desc A' },
        icon: 'logo.svg',
        readme: '',
        downloadCount: 1,
        downloadUrl: `https://cdn.example.com/tool-a/${matched.version}.pkg`,
        isLatestVersion: matched.version === '2.0.0',
        latestVersion: '2.0.0',
        engines: matched.engines,
        compatible: matched.compatible
      }
    ]
  };
};

describe('team marketplace version selection payload consistency', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('passes matching selected version and etag (1.0.0 / e10) on first-time install from ToolDetailDrawer', async () => {
    const cardTool: ToolCardItemType = {
      id: 'tool-a',
      name: 'Tool A',
      description: 'Desc A',
      icon: 'logo.svg',
      author: 'FastGPT',
      tags: [],
      version: '1.1.0',
      etag: 'e11',
      source: 'official',
      installed: false,
      compatible: true,
      downloadCount: 1,
      type: 'tool'
    };

    const capturedPayloads: Array<ReturnType<typeof resolveTeamInstallPackageMetadata>> = [];
    const onFetchVersions = vi.fn(async () => versionsFixture);
    const onFetchDetail = vi.fn(async (_toolId: string, version?: string) =>
      createDetailResponse(version)
    );

    await act(async () => {
      root.render(
        React.createElement(ToolDetailDrawer, {
          onClose: vi.fn(),
          selectedTool: cardTool,
          showPoint: false,
          mode: 'admin',
          showActionButton: true,
          onFetchVersions,
          onFetchDetail,
          onToggleInstall: async (_installed, version, etag) => {
            capturedPayloads.push(
              resolveTeamInstallPackageMetadata({
                tool: cardTool,
                version,
                etag
              })
            );
          }
        })
      );
    });

    // 切到历史兼容版 1.0.0（e10），再点安装
    const option100 = host.querySelector<HTMLButtonElement>('[data-testid="version-option-1.0.0"]');
    expect(option100).not.toBeNull();
    await act(async () => {
      option100!.click();
    });

    const installBtn = Array.from(host.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'app:toolkit_install'
    );
    expect(installBtn).toBeTruthy();
    await act(async () => {
      installBtn!.click();
    });

    expect(onFetchDetail).toHaveBeenLastCalledWith('tool-a', '1.0.0');
    expect(capturedPayloads).toEqual([
      {
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'e10',
        marketplaceToolId: 'tool-a',
        marketplaceSource: 'official'
      }
    ]);
  });

  it('passes matching selected version and etag (1.0.0 / e10) on single-item recovery update from BatchUpdateDrawer', async () => {
    const updatableTool: ToolCardItemType = {
      id: 'tool-a',
      name: 'Tool A',
      description: 'Desc A',
      icon: 'logo.svg',
      author: 'FastGPT',
      tags: [],
      version: '1.1.0',
      etag: 'e11',
      source: 'official',
      installed: true,
      installedVersion: '2.0.0',
      update: true,
      compatible: true,
      downloadCount: 1,
      type: 'tool'
    };

    const capturedPayloads: Array<ReturnType<typeof resolveTeamInstallPackageMetadata>> = [];
    const onFetchVersions = vi.fn(async () => versionsFixture);
    const onFetchDetail = vi.fn(async (_toolId: string, version?: string) =>
      createDetailResponse(version)
    );

    await act(async () => {
      root.render(
        React.createElement(BatchUpdateDrawer, {
          isOpen: true,
          onClose: vi.fn(),
          updatableTools: [updatableTool],
          onBatchUpdate: vi.fn(async () => []),
          onUpdate: async (tool, version, etag) => {
            capturedPayloads.push(
              resolveTeamInstallPackageMetadata({
                tool,
                version,
                etag
              })
            );
          },
          onDelete: vi.fn(),
          isBatchUpdating: false,
          onFetchVersions,
          onFetchDetail
        })
      );
    });

    // 点开单项详情视图
    const viewBtn = Array.from(host.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'Tool A'
    );
    expect(viewBtn).toBeTruthy();
    await act(async () => {
      viewBtn!.click();
    });

    // 默认选中最高兼容版 1.1.0，手工切到 1.0.0（e10），再点单项更新
    const option100 = host.querySelector<HTMLButtonElement>('[data-testid="version-option-1.0.0"]');
    expect(option100).not.toBeNull();
    await act(async () => {
      option100!.click();
    });

    const updateBtn = Array.from(host.querySelectorAll('button')).find(
      (btn) => btn.textContent === 'app:custom_plugin_update'
    );
    expect(updateBtn).toBeTruthy();
    await act(async () => {
      updateBtn!.click();
    });

    expect(onFetchDetail).toHaveBeenLastCalledWith('tool-a', '1.0.0');
    expect(capturedPayloads).toEqual([
      {
        pluginId: 'tool-a',
        version: '1.0.0',
        etag: 'e10',
        marketplaceToolId: 'tool-a',
        marketplaceSource: 'official'
      }
    ]);
  });
});
