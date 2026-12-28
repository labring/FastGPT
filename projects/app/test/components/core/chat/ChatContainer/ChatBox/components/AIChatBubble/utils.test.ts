import { describe, expect, it } from 'vitest';
import type { AIChatItemValueItemType } from '@fastgpt/global/core/chat/type';
import {
  getVisibleChatValueTools,
  groupAIChatResponseValues,
  hasAiFoldableProcessingContent,
  hasAiProcessingContent,
  hasAiStandaloneProcessingContent,
  shouldFilterAiValue
} from '@/components/core/chat/ChatContainer/ChatBox/components/AIChatBubble/utils';

const textValue = (content: string): AIChatItemValueItemType => ({
  text: { content }
});

const sampleTool = {
  id: 'tool-1',
  toolName: 'Researcher',
  toolAvatar: '',
  functionName: 'researcher',
  params: '{}',
  response: 'ok'
};

describe('Workflow Builder version content', () => {
  const versionValue = {
    workflowBuilderVersion: {
      versionNo: 1,
      name: 'AI 生成版本 1',
      filename: 'AI 生成版本 1.json',
      checksum: `sha256:${'0'.repeat(64)}`,
      generatedAt: '2026-08-12T10:00:00.000Z'
    }
  } as const;

  it('keeps a standalone version card visible in an AI bubble', () => {
    expect(shouldFilterAiValue(versionValue)).toBe(false);
  });

  it('continues filtering an empty text placeholder', () => {
    expect(shouldFilterAiValue({ text: { content: '' } })).toBe(true);
  });

  it('continues preserving normal answer text', () => {
    expect(shouldFilterAiValue({ text: { content: 'Done' } })).toBe(false);
  });
});

describe('showRunningStatus and showSkillReferences visibility', () => {
  const toolOnly: AIChatItemValueItemType = { tools: [sampleTool] };
  const toolAndReasoning: AIChatItemValueItemType = {
    reasoning: { content: 'Thinking' },
    tools: [sampleTool]
  };
  it('filters hidden tools/skills while keeping reasoning, plan, and answer text', () => {
    const skillOnly: AIChatItemValueItemType = {
      skills: [
        {
          id: 'sk-1',
          skillName: 'Skill',
          skillAvatar: '',
          description: '',
          skillMdPath: '/a/SKILL.md'
        }
      ]
    };
    const planOnly: AIChatItemValueItemType = { plan: { planId: 'p1', name: 'Plan', steps: [] } };
    const noStatus = { showRunningStatus: false };
    const noSkills = { showSkillReferences: false };

    expect(getVisibleChatValueTools(toolOnly, noStatus)).toEqual([]);
    expect([
      hasAiFoldableProcessingContent(toolOnly, noStatus),
      hasAiProcessingContent(toolOnly, noStatus),
      shouldFilterAiValue(toolOnly, noStatus)
    ]).toEqual([false, false, true]);
    expect([
      hasAiFoldableProcessingContent(toolAndReasoning, noStatus),
      shouldFilterAiValue(toolAndReasoning, noStatus),
      hasAiStandaloneProcessingContent(planOnly, noStatus),
      shouldFilterAiValue({ tools: [sampleTool], text: { content: 'Answer' } }, noStatus)
    ]).toEqual([true, false, true, false]);
    expect([
      hasAiStandaloneProcessingContent(skillOnly, noStatus),
      hasAiStandaloneProcessingContent(skillOnly, noSkills),
      shouldFilterAiValue(skillOnly, noSkills),
      shouldFilterAiValue(skillOnly, { showRunningStatus: true, showSkillReferences: true })
    ]).toEqual([false, false, true, false]);
  });
});

describe('groupAIChatResponseValues', () => {
  const chatValue = [textValue('Round one'), textValue('Final answer')];

  it('keeps the existing response groups for ordinary chats', () => {
    expect(
      groupAIChatResponseValues({
        chatValue,
        isLastChild: true,
        isChatting: false
      })
    ).toEqual([[chatValue[0]], [chatValue[1]]]);
  });

  it('preserves the ordinary pending-interaction placeholder behavior', () => {
    const interactiveValue = {
      interactive: { type: 'workflowBuilderPreview', params: {} } as any
    };
    expect(
      groupAIChatResponseValues({
        chatValue: [chatValue[0], interactiveValue],
        isLastChild: true,
        isChatting: true
      })
    ).toEqual([[chatValue[0]], [interactiveValue], [{ text: { content: '' } }]]);
  });

  it('drops hidden tool-only values before text, interactive, or empty fallback when showRunningStatus is false', () => {
    const toolOnly: AIChatItemValueItemType = { tools: [sampleTool] };
    const interactiveValue: AIChatItemValueItemType = {
      interactive: {
        type: 'userSelect',
        interruptId: 'int-1',
        status: 'pending',
        params: { description: '', userSelectOptions: [] }
      }
    };
    const base = { isLastChild: true, isChatting: false, showRunningStatus: false };
    expect(
      groupAIChatResponseValues({ ...base, chatValue: [toolOnly, textValue('Final')] })
    ).toEqual([[textValue('Final')]]);
    expect(groupAIChatResponseValues({ ...base, chatValue: [toolOnly, interactiveValue] })).toEqual(
      [[interactiveValue]]
    );
    const secondInteractiveValue: AIChatItemValueItemType = {
      interactive: {
        type: 'userInput',
        interruptId: 'int-2',
        status: 'pending',
        params: { description: '', inputForm: [] }
      }
    };
    expect(
      groupAIChatResponseValues({
        ...base,
        chatValue: [toolOnly, interactiveValue, secondInteractiveValue]
      })
    ).toEqual([[interactiveValue, secondInteractiveValue]]);
    expect(groupAIChatResponseValues({ ...base, chatValue: [toolOnly] })).toEqual([
      [{ text: { content: '' } }]
    ]);
  });
});
