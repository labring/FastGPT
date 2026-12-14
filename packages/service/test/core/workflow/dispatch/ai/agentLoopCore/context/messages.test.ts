import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import { ChatFileTypeEnum, ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import {
  buildAgentLoopCoreInputFilesPrompt,
  buildAgentLoopCoreInput,
  buildAgentLoopCoreSkillsPrompt,
  buildAgentLoopCoreUserReminderInput
} from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/application/context';
import { buildAgentLoopCoreRequestMessages } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/application/context/messages';
import { createAgentLoopCoreAssistantEventCollector } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/assistantResponses/eventCollector';
import { pruneHistoryMessages } from '@fastgpt/service/core/ai/llm/compress/prune';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@fastgpt/service/common/string/tiktoken', () => ({
  countGptMessagesTokens: vi.fn(async ({ messages }: { messages: unknown[] }) =>
    Math.ceil(JSON.stringify(messages).length / 4)
  )
}));

describe('buildAgentLoopCoreRequestMessages', () => {
  it('keeps tool context and removes system messages by default', () => {
    const messages = buildAgentLoopCoreRequestMessages({
      messages: [
        {
          obj: ChatRoleEnum.System,
          value: [
            {
              text: {
                content: 'system prompt'
              }
            }
          ]
        },
        {
          obj: ChatRoleEnum.AI,
          value: [
            {
              tools: [
                {
                  id: 'call_search',
                  functionName: 'search',
                  params: '{"q":"FastGPT"}',
                  response: 'tool result'
                }
              ]
            }
          ]
        }
      ]
    });

    expect(messages.map((message) => message.role)).toEqual([
      ChatCompletionRequestMessageRoleEnum.Assistant,
      ChatCompletionRequestMessageRoleEnum.Tool
    ]);
    expect(messages[0]).toEqual(
      expect.objectContaining({
        tool_calls: [
          expect.objectContaining({
            id: 'call_search',
            function: expect.objectContaining({
              name: 'search',
              arguments: '{"q":"FastGPT"}'
            })
          })
        ]
      })
    );
    expect(messages[1]).toEqual(
      expect.objectContaining({
        tool_call_id: 'call_search',
        content: 'tool result'
      })
    );
  });

  it('restores legacy tool text without rewriting data URIs in its business content', () => {
    const response = JSON.stringify({
      jobId: 'legacy',
      content: 'data:image/png;base64,aW1hZ2U='
    });
    const collector = createAgentLoopCoreAssistantEventCollector();
    const call = {
      id: 'legacy',
      type: 'function' as const,
      function: { name: 'legacy_tool', arguments: '{}' }
    };
    collector.emitEvent({
      type: 'llm_request_end',
      requestIndex: 1,
      requestId: 'request',
      modelName: 'Model',
      finishReason: 'tool_calls',
      toolCalls: [call],
      seconds: 0
    });
    collector.emitEvent({
      type: 'tool_run_end',
      call,
      response,
      seconds: 0
    });

    const messages = buildAgentLoopCoreRequestMessages({
      messages: [
        {
          obj: ChatRoleEnum.AI,
          value: collector.assistantResponses
        }
      ]
    });

    expect(messages.at(-1)).toMatchObject({
      role: ChatCompletionRequestMessageRoleEnum.Tool,
      tool_call_id: 'legacy',
      content: response
    });
  });

  it('can keep system messages for ToolCall-compatible input', () => {
    expect(
      buildAgentLoopCoreRequestMessages({
        messages: [
          {
            obj: ChatRoleEnum.System,
            value: [
              {
                text: {
                  content: 'system prompt'
                }
              }
            ]
          }
        ],
        removeSystemMessages: false
      })
    ).toEqual([
      {
        role: ChatCompletionRequestMessageRoleEnum.System,
        content: 'system prompt'
      }
    ]);
  });

  it('preserves dataId across sliding history windows so pruned call_0 from Turn 1 never overwrites Turn 2 call_0', async () => {
    const turn1User = {
      dataId: 'u-1',
      obj: ChatRoleEnum.Human as const,
      value: [{ text: { content: 'Turn 1 question' } }]
    };
    const turn1Ai = {
      dataId: 'ai-1',
      obj: ChatRoleEnum.AI as const,
      value: [
        {
          tools: [
            {
              id: 'call_0',
              toolName: 'search',
              toolAvatar: '',
              functionName: 'search',
              params: '{"q":"turn1"}',
              response: 'OLD_TURN_1_HEAVY_PAYLOAD '.repeat(200)
            }
          ]
        },
        { text: { content: 'Turn 1 answer' } }
      ]
    };
    const turn2User = {
      dataId: 'u-2',
      obj: ChatRoleEnum.Human as const,
      value: [{ text: { content: 'Turn 2 question' } }]
    };
    const turn2Ai = {
      dataId: 'ai-2',
      obj: ChatRoleEnum.AI as const,
      value: [
        {
          tools: [
            {
              id: 'call_0',
              toolName: 'search',
              toolAvatar: '',
              functionName: 'search',
              params: '{"q":"turn2"}',
              response: 'FRESH_TURN_2_RESULT'
            }
          ]
        },
        { text: { content: 'Turn 2 answer' } }
      ]
    };
    const turn3User = {
      dataId: 'u-3',
      obj: ChatRoleEnum.Human as const,
      value: [{ text: { content: 'Turn 3 question' } }]
    };

    // Round A: window contains Turns 1-3; L2 prunes Turn 1's call_0 and records persisted prunedToolCalls keyed by dataId='ai-1'.
    const initialRequestMessages = buildAgentLoopCoreRequestMessages({
      messages: [turn1User, turn1Ai, turn2User, turn2Ai, turn3User]
    });
    const pruned = await pruneHistoryMessages({
      messages: initialRequestMessages,
      triggerTokens: 500,
      targetTokens: 200,
      currentTextTokens: 1500
    });
    expect(Object.keys(pruned.prunedToolCalls)).toContain('d:ai-1:call_0#0');

    // Round B: history window slides to Turns 2-4 (Turn 1 dropped), with Turn 3 carrying Turn 1's prunedToolCalls.
    const turn3Ai = {
      dataId: 'ai-3',
      obj: ChatRoleEnum.AI as const,
      value: [
        {
          contextPrunedToolCalls: pruned.prunedToolCalls
        },
        { text: { content: 'Turn 3 answer' } }
      ]
    };
    const slidWindowMessages = buildAgentLoopCoreRequestMessages({
      messages: [turn2User, turn2Ai, turn3User, turn3Ai]
    });
    const turn2ToolMsg = slidWindowMessages.find(
      (msg) =>
        msg.role === ChatCompletionRequestMessageRoleEnum.Tool && msg.tool_call_id === 'call_0'
    );
    expect(turn2ToolMsg?.content).toBe('FRESH_TURN_2_RESULT');
  });
});

describe('buildAgentLoopCoreInput', () => {
  it('keeps resume and child interactive fields inside one core input boundary', () => {
    const childrenInteractiveParams = {
      toolCallId: 'call_tool'
    };

    expect(
      buildAgentLoopCoreInput({
        messages: [
          {
            role: ChatCompletionRequestMessageRoleEnum.User,
            content: 'answer'
          }
        ],
        systemPrompt: 'system prompt',
        userAnswer: 'confirmed',
        childrenInteractiveParams
      })
    ).toEqual({
      messages: [
        {
          role: ChatCompletionRequestMessageRoleEnum.User,
          content: 'answer'
        }
      ],
      systemPrompt: 'system prompt',
      userAnswer: 'confirmed',
      childrenInteractiveParams
    });
  });
});

describe('agentLoopCore reminder helpers', () => {
  it('builds escaped file and skill reminder blocks', () => {
    const filePrompt = buildAgentLoopCoreInputFilesPrompt([
      {
        name: `a<b>&"c"'d.pdf`,
        type: ChatFileTypeEnum.document,
        url: '/guide.pdf'
      },
      {
        name: 'image.png',
        type: ChatFileTypeEnum.image,
        url: '/image.png'
      }
    ]);

    expect(filePrompt).toContain('<url>/guide.pdf</url>');
    expect(filePrompt).toContain('<name>a&lt;b&gt;&amp;&quot;c&quot;&apos;d.pdf</name>');
    expect(filePrompt).toContain('<url>/image.png</url>');
    expect(filePrompt).not.toContain('<id>');

    const skillPrompt = buildAgentLoopCoreSkillsPrompt([
      {
        id: 'skill_report',
        name: 'Report <R&D>',
        description: 'Write & review',
        directory: '/workspace/Report & Review',
        skillMdPath: '/workspace/Report & Review/SKILL.md'
      }
    ]);

    expect(skillPrompt).toContain('<name>Report &lt;R&amp;D&gt;</name>');
    expect(skillPrompt).toContain('<description>Write &amp; review</description>');
    expect(skillPrompt).toContain('<available_skills>');
    expect(skillPrompt).toContain('<location>/workspace/Report &amp; Review/SKILL.md</location>');
  });

  it('builds current user reminder in stable section order', () => {
    const result = buildAgentLoopCoreUserReminderInput({
      query: '帮我总结',
      filesInfo: [
        {
          name: 'guide.pdf',
          type: ChatFileTypeEnum.document,
          url: '/guide.pdf'
        }
      ],
      selectedDataset: [
        {
          datasetId: 'dataset_1',
          name: '产品知识库',
          intro: '产品 <FAQ> & 售后说明'
        }
      ],
      currentWorkingDirectory: '/workspace',
      currentTime: '2026-05-14 10:00:00 Thursday'
    });

    expect(result).toContain('<system-reminder>');
    expect(result.indexOf('## 文件')).toBeLessThan(result.indexOf('## 知识库'));
    expect(result.indexOf('## 知识库')).toBeLessThan(result.indexOf('## 背景信息'));
    expect(result).toContain('<description>产品 &lt;FAQ&gt; &amp; 售后说明</description>');
    expect(result).toContain('当前沙盒的工作目录: /workspace');
    expect(result).toContain('帮我总结');
  });
});
