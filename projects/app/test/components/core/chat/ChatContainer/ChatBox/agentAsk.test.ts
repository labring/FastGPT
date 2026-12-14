import { describe, expect, it } from 'vitest';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import { type AgentAskInteractive } from '@fastgpt/global/core/ai/agent/type';
import type { WorkflowBuilderPreviewInteractive } from '@fastgpt/global/core/workflow/builder/type';
import { getAIChatDisplayGroups } from '@/components/core/chat/ChatContainer/ChatBox/utils/agentAsk';

const ask: AgentAskInteractive = {
  type: 'agentAsk',

  params: {
    toolCallId: 'ask-1',
    arguments: JSON.stringify({
      reason: 'Choose a direction',
      blockerType: 'user_choice',
      questions: [{ question: 'Which direction?', options: [{ summary: 'Option A', value: 'a' }] }]
    })
  }
};
const askValue = {
  interactive: {
    ...ask,
    interruptId: 'int-ask-1',
    status: 'pending'
  }
} satisfies AIChatItemValueItemType;
const before: AIChatItemValueItemType = { text: { content: 'Before ask' } };
const after: AIChatItemValueItemType = { text: { content: 'After ask' } };
const preview: WorkflowBuilderPreviewInteractive = {
  type: 'workflowBuilderPreview',

  params: {
    toolCallId: 'preview-1',
    arguments: JSON.stringify({
      title: 'Confirm this workflow?',
      mermaid: 'flowchart LR\n  A --> B',
      sections: [{ title: 'Goal', content: 'Build the workflow' }]
    })
  }
};
const previewValue = {
  interactive: {
    ...preview,
    interruptId: 'int-preview-1',
    status: 'pending'
  }
} satisfies AIChatItemValueItemType;

describe('getAIChatDisplayGroups', () => {
  it('ignores invalid old Ask payloads without losing surrounding text', () => {
    const legacy = {
      interactive: { type: 'agentAsk', params: { options: ['A', 'B'] } }
    };
    const result: ReturnType<typeof getAIChatDisplayGroups> = Reflect.apply(
      getAIChatDisplayGroups,
      undefined,
      [
        {
          chatValue: [before, legacy, after],
          isLastChild: true,
          isChatting: false
        }
      ]
    );
    expect(result.flatMap((group) => group.values).filter((value) => value.text)).toEqual([
      before,
      after
    ]);
  });

  const getGroups = (
    chatValue: AIChatItemValueItemType[],
    overrides: Partial<Parameters<typeof getAIChatDisplayGroups>[0]> = {}
  ) => getAIChatDisplayGroups({ chatValue, isLastChild: true, isChatting: false, ...overrides });

  it('preserves ordinary output, independent AI placeholders, and other interactions', () => {
    expect(getGroups([before, after])).toEqual([
      { type: 'ai', values: [before] },
      { type: 'ai', values: [after] }
    ]);
    expect(getGroups([])).toEqual([{ type: 'ai', values: [{ text: { content: '' } }] }]);
    const select: AIChatItemValueItemType = {
      interactive: {
        type: 'userSelect',
        interruptId: 'int-select-1',
        status: 'pending',
        params: { description: '', userSelectOptions: [] }
      }
    };
    expect(getGroups([select])).toEqual([{ type: 'ai', values: [select] }]);
    expect(getGroups([{ ...select, hideInUI: true }])).toEqual([
      { type: 'ai', values: [{ ...select, hideInUI: true }] }
    ]);
    expect(getGroups([{ ...askValue, hideInUI: true }, before])).toEqual([
      { type: 'ai', values: [before] }
    ]);
    expect(getGroups([{ ...askValue, ...before, hideInUI: true }, after])).toEqual([
      { type: 'ai', values: [after] }
    ]);
  });

  it('never projects a user bubble or a waiting label from Agent Ask', () => {
    const value = askValue;
    const original = structuredClone(value);
    for (const isLastChild of [true, false]) {
      for (const isChatting of [true, false]) {
        expect(getGroups([value], { isLastChild, isChatting })).toEqual([]);
        expect(getGroups([before, value, after], { isLastChild, isChatting })).toEqual([
          { type: 'ai', values: [before] },
          { type: 'ai', values: [after] }
        ]);
      }
    }
    expect(value).toEqual(original);
  });

  it('preserves the workflow plan body across historical and streaming positions', () => {
    for (const isLastChild of [true, false]) {
      for (const isChatting of [true, false]) {
        expect(getGroups([previewValue], { isLastChild, isChatting })).toEqual([
          { type: 'ai', values: [previewValue] }
        ]);
        expect(getGroups([before, previewValue, after], { isLastChild, isChatting })).toEqual([
          { type: 'ai', values: [before] },
          { type: 'ai', values: [previewValue] },
          { type: 'ai', values: [after] }
        ]);
      }
    }
  });

  it('hides pending, consecutive, and historical Ask interactions', () => {
    const pending = askValue;
    expect(getGroups([pending])).toEqual([]);
    expect(getGroups([pending], { isLastChild: false })).toEqual([]);
    expect(getGroups([askValue, askValue])).toEqual([]);
    expect(getGroups([pending, { text: { content: '' } }], { isChatting: true })).toEqual([]);
  });

  it('preserves mixed text, processing and version output around the interaction', () => {
    const processing: AIChatItemValueItemType = { reasoning: { content: 'Thinking' } };
    const version: AIChatItemValueItemType = {
      workflowBuilderVersion: {
        versionNo: 1,
        name: 'Workflow v1',
        filename: 'workflow.json',
        checksum: `sha256:${'0'.repeat(64)}`,
        generatedAt: '2026-08-12T10:00:00.000Z'
      }
    };
    const mixed = { ...askValue, ...before };
    expect(getGroups([processing, mixed, version])).toEqual([
      { type: 'ai', values: [processing] },
      { type: 'ai', values: [mixed] },
      { type: 'ai', values: [version] }
    ]);
  });

  it.each([askValue, previewValue])(
    'preserves sub-tool $interactive.type plan bodies while hiding Ask interactions',
    (value) => {
      const subToolValue: AIChatItemValueItemType = {
        interactive: {
          ...value.interactive,
          parentToolCallId: 'parent-call-1'
        }
      };
      const previewGroups =
        value.interactive.type === 'workflowBuilderPreview'
          ? [{ type: 'ai', values: [subToolValue] }]
          : [];
      expect(getGroups([subToolValue])).toEqual(previewGroups);
      expect(getGroups([before, subToolValue, after])).toEqual([
        { type: 'ai', values: [before] },
        ...previewGroups,
        { type: 'ai', values: [after] }
      ]);
    }
  );
  it('does not render an empty bubble for hidden internal tools and preserves mixed visible text', () => {
    const tool = {
      id: 'internal',
      functionName: 'ask_user',
      params: 'invalid',
      response: 'validation failed',
      toolName: 'Ask',
      toolAvatar: '',
      hideInUI: true
    };
    expect(
      getGroups([{ modelResponseId: 'hidden-response', hideInUI: true, tools: [tool] }])
    ).toEqual([]);
    const groups = getGroups([
      { modelResponseId: 'mixed-response', text: { content: 'Visible' }, tools: [tool] }
    ]);
    expect(groups.flatMap((group) => group.values)).toMatchObject([
      { text: { content: 'Visible' }, tools: [] }
    ]);
  });

  it('omits empty tool-only bubble before Ask when showRunningStatus is false', () => {
    const visibleTool = {
      id: 'sub-1',
      functionName: 'researcher',
      params: '{}',
      response: 'ok',
      toolName: 'Researcher',
      toolAvatar: ''
    };
    expect(getGroups([{ tools: [visibleTool] }, askValue], { showRunningStatus: false })).toEqual(
      []
    );
  });
});
