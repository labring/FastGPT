import React, { act } from 'react';
import { describe, expect, it } from 'vitest';
import {
  confirmedPreview,
  contentProps,
  setupContentTest,
  versionValue,
  withChatItemVisibility
} from './contentTestUtils';
import ProcessingGroup, {
  getProcessingGroupSummary
} from '@/components/core/chat/ChatContainer/ChatBox/components/AIChatBubble/ProcessingGroup';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';

describe('AI chat processing group', () => {
  const view = setupContentTest();

  it('opens the latest tool preview using original value indices without duplicating standalone content', async () => {
    const chatValue: AIChatItemValueItemType[] = [
      { text: { content: 'Earlier answer' } },
      { reasoning: { content: 'Thinking' } },
      {
        ...confirmedPreview,
        ...versionValue,
        text: { content: 'Standalone answer' },
        tools: [
          { id: 'tool-1', toolName: 'Tool', toolAvatar: '', functionName: 'tool', params: '{}' }
        ]
      }
    ];
    await view.render(
      React.createElement(ProcessingGroup, {
        ...contentProps({ chatValue, isChatting: true }),
        items: [
          { value: chatValue[1], index: 1 },
          { value: chatValue[2], index: 2 }
        ],
        isProcessing: true
      })
    );

    expect(view.container.querySelector('[data-content="answer"]')).toBeNull();
    expect(view.container.querySelector('[data-content="interactive"]')).toBeNull();
    expect(view.container.querySelector('[data-content="version"]')).toBeNull();

    await act(async () =>
      view.container.querySelector<HTMLButtonElement>('[data-preview-trigger]')!.click()
    );

    const responses = view.container.querySelectorAll('[data-response]');
    expect(responses[0].getAttribute('data-last')).toBe('false');
    expect(responses[0].getAttribute('data-target')).toBeNull();
    expect(responses[1].getAttribute('data-last')).toBe('true');
    expect(JSON.parse(responses[1].getAttribute('data-target')!)).toEqual({
      type: 'tool',
      toolId: 'tool-1'
    });
  });

  it('renders nothing for an empty group', async () => {
    await view.render(
      React.createElement(ProcessingGroup, { ...contentProps(), items: [], isProcessing: false })
    );

    expect(view.container.childElementCount).toBe(0);
  });

  it('aggregates multiple parallel running tools, locks onto the sole running tool, and falls back when not processing', () => {
    const t = (key: string, opts?: Record<string, unknown>) =>
      opts?.count !== undefined ? `${key}:${opts.count}` : key;
    const parallelItems = [
      {
        index: 0,
        value: {
          tools: [
            {
              id: 't1',
              toolName: 'Researcher A',
              toolAvatar: '',
              functionName: 'a',
              params: '{"q":"a"}'
            }
          ]
        }
      },
      {
        index: 1,
        value: {
          tools: [
            {
              id: 't2',
              toolName: 'Researcher B',
              toolAvatar: '',
              functionName: 'b',
              params: '{"q":"b"}'
            }
          ]
        }
      }
    ];

    // 2 running tools in parallel across items while processing
    const parallelSummary = getProcessingGroupSummary({
      items: parallelItems,
      t,
      isProcessing: true
    });
    expect(parallelSummary?.label).toBe('chat:processing_parallel_tools:2');
    expect(parallelSummary?.activeTool?.id).toBe('t2');
    expect(parallelSummary?.previewTarget).toEqual({ type: 'tool', toolId: 't2' });

    // Stopped/historical message with unresolved tools must NOT show parallel running label
    const stoppedSummary = getProcessingGroupSummary({
      items: parallelItems,
      t,
      isProcessing: false
    });
    expect(stoppedSummary?.label).toBe('Researcher B');
    expect(stoppedSummary?.activeTool).toBeUndefined();
    expect(stoppedSummary?.previewItem.index).toBe(1);

    // t2 finished while t1 is still running -> locks onto t1!
    const singleRunningSummary = getProcessingGroupSummary({
      items: [
        parallelItems[0],
        {
          index: 1,
          value: {
            tools: [
              {
                ...parallelItems[1].value.tools[0],
                response: 'done'
              }
            ]
          }
        }
      ],
      t,
      isProcessing: true
    });
    expect(singleRunningSummary?.label).toBe('Researcher A');
    expect(singleRunningSummary?.activeTool?.id).toBe('t1');
    expect(singleRunningSummary?.previewItem.index).toBe(0);
    expect(singleRunningSummary?.previewTarget).toEqual({ type: 'tool', toolId: 't1' });
  });

  it('hides tool-only groups and strips hidden tools from mixed reasoning preview when showRunningStatus is false', async () => {
    const t = (key: string, opts?: Record<string, unknown>) =>
      opts?.count !== undefined ? `${key}:${opts.count}` : key;
    const tool = {
      id: 't1',
      toolName: 'Researcher A',
      toolAvatar: '',
      functionName: 'a',
      params: '{"q":"secret"}'
    };
    const toolOnlyItems = [{ index: 0, value: { tools: [tool] } }];

    expect(
      getProcessingGroupSummary({
        items: toolOnlyItems,
        t,
        isProcessing: true,
        showRunningStatus: false
      })
    ).toBeUndefined();

    await view.render(
      withChatItemVisibility(
        { showRunningStatus: false },
        React.createElement(ProcessingGroup, {
          ...contentProps({ chatValue: [toolOnlyItems[0].value], isChatting: true }),
          items: toolOnlyItems,
          isProcessing: true
        })
      )
    );
    expect(view.container.childElementCount).toBe(0);

    const mixedSummary = getProcessingGroupSummary({
      items: [
        { index: 0, value: { reasoning: { content: 'Deep thinking' }, tools: [tool] } },
        toolOnlyItems[0]
      ],
      t,
      isProcessing: true,
      showRunningStatus: false
    });
    expect(mixedSummary).toMatchObject({
      label: 'chat:history_generating',
      activeTool: undefined,
      previewTarget: { type: 'reasoning' },
      previewValue: { reasoning: { content: 'Deep thinking' } }
    });
    expect(mixedSummary?.previewValue.tools).toBeUndefined();
    expect(mixedSummary?.previewValue.tool).toBeUndefined();
  });
});
