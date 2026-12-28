// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

const mocks = vi.hoisted(() => ({
  tooltipCalls: [] as Array<{
    label: unknown;
    showOnlyWhenOverflow?: boolean;
    placement?: string;
    childClassName?: string;
  }>,
  onOpenCiteModal: vi.fn()
}));

vi.mock('@chakra-ui/react', () => ({
  Box: ({ children, className }: { children?: React.ReactNode; className?: string }) =>
    React.createElement('div', { className }, children),
  Flex: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  Button: ({
    children,
    onClick,
    'aria-disabled': ariaDisabled,
    'aria-label': ariaLabel
  }: {
    children?: React.ReactNode;
    onClick?: React.MouseEventHandler<HTMLButtonElement>;
    'aria-disabled'?: boolean;
    'aria-label'?: string;
  }) =>
    React.createElement(
      'button',
      {
        type: 'button',
        onClick,
        'aria-disabled': ariaDisabled ? 'true' : undefined,
        'aria-label': ariaLabel
      },
      children
    ),
  useDisclosure: () => ({ isOpen: false, onOpen: vi.fn(), onClose: vi.fn() })
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@fastgpt/web/components/common/Tag/index', () => ({
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('span', null, children)
}));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: () => null }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({
  default: ({
    label,
    showOnlyWhenOverflow,
    placement,
    children
  }: {
    label?: unknown;
    showOnlyWhenOverflow?: boolean;
    placement?: string;
    children?: React.ReactNode;
  }) => {
    const childClassName = React.isValidElement<{ className?: string }>(children)
      ? children.props.className
      : undefined;
    mocks.tooltipCalls.push({ label, showOnlyWhenOverflow, placement, childClassName });
    return React.createElement(
      'span',
      {
        'data-tooltip-label': typeof label === 'string' ? label : '',
        'data-overflow-only': showOnlyWhenOverflow ? 'true' : 'false',
        'data-placement': placement ?? ''
      },
      children
    );
  }
}));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({
  useSystem: () => ({ isPc: true })
}));
vi.mock('ahooks', () => ({
  useSize: () => ({ width: 240, height: 40 })
}));
vi.mock('use-context-selector', () => ({
  createContext: <T>(defaultValue: T) => ({ _currentValue: defaultValue }),
  useContextSelector: (_ctx: unknown, selector: (v: Record<string, unknown>) => unknown) =>
    selector({
      chatId: 'chat-1',
      appId: 'app-1',
      outLinkAuthData: undefined,
      showNodeStatus: true,
      isShowCite: true,
      isShowReadRawSource: true,
      isShowFullText: true,
      onOpenCiteModal: mocks.onOpenCiteModal
    })
}));

import ResponseTags from '@/components/core/chat/ChatContainer/ChatBox/components/ResponseTags';
import type { ChatSiteItemType } from '@/components/core/chat/ChatContainer/ChatBox/type';

describe('ResponseTags CitationListCard overflow tooltip and keyboard accessibility (#15)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tooltipCalls = [];
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it('wraps truncated sourceName with showOnlyWhenOverflow tooltip separately from disabled/action tooltip and keeps disabled external item keyboard-focusable', async () => {
    const longDisabledName =
      'very-long-external-knowledge-base-architecture-specification-document-v2.pdf';
    const longReadableName = 'very-long-readable-external-manual-document-2026.md';

    const chatItem: ChatSiteItemType = {
      dataId: 'ai-1',
      status: 'finish',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'cited [q-disabled](CITE) and [q-readable](CITE)' } }],
      responseData: [
        {
          id: 'ds-1',
          nodeId: 'ds-node',
          moduleName: 'Dataset Search',
          moduleType: FlowNodeTypeEnum.datasetSearchNode,
          quoteList: [
            {
              id: 'q-disabled',
              datasetId: 'ds-ext-1',
              collectionId: 'external:ds-ext-1:doc-disabled',
              sourceName: longDisabledName,
              q: 'snippet 1',
              chunkIndex: 0,
              score: [],
              isExternalDataset: true,
              canReadExternalSource: false
            },
            {
              id: 'q-readable',
              datasetId: 'ds-ext-2',
              collectionId: 'external:ds-ext-2:doc-readable',
              sourceName: longReadableName,
              q: 'snippet 2',
              chunkIndex: 0,
              score: [],
              isExternalDataset: true,
              canReadExternalSource: true,
              remoteDocumentId: 'remote-doc-2'
            }
          ]
        }
      ]
    };

    await act(async () => {
      root.render(
        React.createElement(ResponseTags, {
          showTags: true,
          historyItem: chatItem,
          onOpenCiteModal: mocks.onOpenCiteModal
        })
      );
    });

    // 截断文本节点上必须包裹独立的 showOnlyWhenOverflow Tooltip，不与外层操作/禁用原因提示互相覆盖
    const overflowTooltips = mocks.tooltipCalls.filter(
      (call) => call.showOnlyWhenOverflow === true && call.childClassName === 'textEllipsis'
    );
    expect(overflowTooltips.map((t) => t.label)).toEqual([longDisabledName, longReadableName]);
    expect(overflowTooltips.every((t) => t.placement === 'bottom')).toBe(true);

    // 外层提示保留禁用原因与阅读动作提示，且位于不同 placement
    const disabledOuter = mocks.tooltipCalls.find(
      (call) => call.label === 'chat:external_dataset_no_full_text_tip'
    );
    expect(disabledOuter?.placement).toBe('top');
    const readableOuter = mocks.tooltipCalls.find(
      (call) => call.label === 'common:core.chat.quote.Read Quote'
    );
    expect(readableOuter?.placement).toBe('top');

    // 禁用态外部来源使用 aria-disabled（非 HTML disabled）保持键盘可聚焦，点击不触发弹窗；可读项点击正常打开
    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons).toHaveLength(2);
    expect(buttons[0].disabled).toBe(false);
    expect(buttons[0].getAttribute('aria-disabled')).toBe('true');
    expect(buttons[0].getAttribute('aria-label')).toContain(longDisabledName);
    expect(buttons[0].getAttribute('aria-label')).toContain(
      'chat:external_dataset_no_full_text_tip'
    );

    await act(async () => {
      buttons[0].click();
    });
    expect(mocks.onOpenCiteModal).not.toHaveBeenCalled();

    await act(async () => {
      buttons[1].click();
    });
    expect(mocks.onOpenCiteModal).toHaveBeenCalledTimes(1);
    expect(mocks.onOpenCiteModal).toHaveBeenCalledWith(
      expect.objectContaining({
        isExternalDataset: true,
        remoteDocumentId: 'remote-doc-2',
        sourceName: longReadableName
      })
    );
  });
});
