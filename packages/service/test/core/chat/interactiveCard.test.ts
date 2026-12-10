import { describe, expect, it, vi } from 'vitest';
import type { ChatItemProjectedDTO } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  assertCompleteProjectedChatItem,
  buildClientInteractiveCardFromInterrupt,
  isCompleteProjectedChatItem,
  normalizeChatItemsInteractive,
  normalizeCompleteProjectedChatItems,
  reconcilePendingInteractiveCards,
  toClientInteractiveCard
} from '@fastgpt/service/core/chat/interactiveCard';

const askArguments = JSON.stringify({
  reason: 'Need clarification',
  blockerType: 'user_choice',
  questions: [
    {
      question: 'Which env?',
      options: [
        { summary: 'Prod', value: 'prod' },
        { summary: 'Staging', value: 'staging' }
      ]
    }
  ]
});

describe('buildClientInteractiveCardFromInterrupt & toClientInteractiveCard', () => {
  it('builds flat cards, strips stray runtime fields on new cards, and unwraps nested legacy wrappers safely', () => {
    const entry = {
      interruptId: 'int-1',
      scopePath: 'root/select1',
      continuationMode: 'submit' as const,
      priority: 1 as const,
      rootEntryNodeId: 'select1',
      sourceNodeId: 'select1',
      parentToolCallId: 'tool-parent-1',
      prompt: {
        type: 'userSelect' as const,
        params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
      }
    };
    const single = buildClientInteractiveCardFromInterrupt({ entry, pendingInterruptCount: 1 });
    expect(single).toMatchObject({
      type: 'userSelect',
      interruptId: 'int-1',
      status: 'pending',
      parentToolCallId: 'tool-parent-1'
    });
    expect('pendingInterruptCount' in single).toBe(false);
    expect(
      buildClientInteractiveCardFromInterrupt({ entry, pendingInterruptCount: 3 })
        .pendingInterruptCount
    ).toBe(3);

    // 新格式卡片：归一化 legacy userInput 字段并剥离残余运行态字段，不原地修改输入
    const rawNew = {
      type: 'userInput',
      params: {
        description: null,
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.numberInput,
            key: 'count',
            label: 'Count',
            required: false,
            min: '',
            max: 0
          }
        ],
        submitted: true
      },
      interruptId: 'int-new-1',
      continuationMode: 'submit',
      status: 'submitted',
      sourceNodeId: 'form-1',
      entryNodeIds: ['secret'],
      memoryEdges: [],
      nodeOutputs: [{ nodeId: 'http1', key: 'res', value: 'secret' }]
    };
    const parsedNew = toClientInteractiveCard(rawNew);
    expect(parsedNew).toEqual({
      type: 'userInput',
      params: {
        description: '',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.numberInput,
            key: 'count',
            label: 'Count',
            required: false,
            min: undefined,
            max: 0,
            valueType: WorkflowIOValueTypeEnum.number
          }
        ],
        submitted: true
      },
      interruptId: 'int-new-1',
      continuationMode: 'submit',
      status: 'submitted',
      sourceNodeId: 'form-1'
    });
    expect(rawNew.params.inputForm[0].min).toBe('');

    // 4 层存量旧包装展开 + 提取 parentToolCallId/sourceNodeId + 剔除运行态；畸形与循环结构返回 undefined
    const legacyNested = {
      type: 'loopRunInteractive',
      nodeOutputs: [{ nodeId: 'secret', key: 'pw', value: '123' }],
      params: {
        loopHistory: [{ idx: 0 }],
        childrenResponse: {
          type: 'toolChildrenInteractive',
          params: {
            toolParams: { toolCallId: 'call-parent-99' },
            childrenResponse: {
              type: 'childrenInteractive',
              params: {
                childrenResponse: {
                  type: 'userInput',
                  interactiveId: 'legacy-int-77',
                  entryNodeIds: ['inner-form'],
                  params: {
                    description: 'Fill',
                    inputForm: [
                      {
                        type: FlowNodeInputTypeEnum.input,
                        key: 'name',
                        label: 'Name',
                        required: true,
                        maxLength: null
                      }
                    ],
                    submitted: true
                  }
                }
              }
            }
          }
        }
      }
    };
    expect(
      toClientInteractiveCard(legacyNested, {
        chatItemDataId: 'ai-9',
        valueIndex: 1,
        isTailItem: true
      })
    ).toEqual({
      type: 'userInput',
      params: {
        description: 'Fill',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.input,
            key: 'name',
            label: 'Name',
            required: true,
            maxLength: undefined,
            valueType: WorkflowIOValueTypeEnum.string
          }
        ],
        submitted: true
      },
      interruptId: 'legacy-int-77',
      continuationMode: 'submit',
      status: 'submitted',
      sourceNodeId: 'inner-form',
      parentToolCallId: 'call-parent-99'
    });

    const malformed = {
      type: 'toolChildrenInteractive',
      params: {
        childrenResponse: {
          type: 'agentAsk',
          params: { toolCallId: 'ask-inner', arguments: askArguments }
        }
      }
    };
    const cyclic: Record<string, unknown> = { type: 'childrenInteractive', params: {} };
    (cyclic.params as Record<string, unknown>).childrenResponse = cyclic;
    expect(toClientInteractiveCard(malformed)).toBeUndefined();
    expect(toClientInteractiveCard(cyclic)).toBeUndefined();
  });

  it('projects historical status for legacy userSelect, pre-submitted userInput, and agentAsk', () => {
    const legacySelect = (userSelectedVal?: string) => ({
      type: 'userSelect',
      entryNodeIds: ['s1'],
      params: {
        description: '',
        userSelectOptions: [{ key: 'a', value: 'A' }],
        ...(userSelectedVal ? { userSelectedVal } : {})
      }
    });
    expect(
      toClientInteractiveCard(legacySelect('A'), { chatItemDataId: 'ai-1', valueIndex: 0 })
    ).toMatchObject({
      interruptId: 'legacy:ai-1:0',
      status: 'submitted',
      sourceNodeId: 's1'
    });
    expect(
      toClientInteractiveCard(legacySelect(), { chatItemDataId: 'ai-1', valueIndex: 0 })?.status
    ).toBe('expired');

    const legacyForm = {
      type: 'userInput',
      entryNodeIds: ['f1'],
      params: { description: '', inputForm: [] }
    };
    expect(toClientInteractiveCard(legacyForm, { isTailItem: false })?.status).toBe('submitted');
    expect(
      toClientInteractiveCard(legacyForm, { isTailItem: true, hasMoreNext: true })?.status
    ).toBe('submitted');
    expect(
      toClientInteractiveCard(legacyForm, { isTailItem: true, hasMoreNext: false })?.status
    ).toBe('expired');

    const normalized = normalizeChatItemsInteractive({
      histories: [
        {
          dataId: 'ai-multi',
          obj: ChatRoleEnum.AI,
          value: [{ interactive: legacyForm }, { interactive: legacyForm }]
        }
      ],
      hasMoreNext: false
    });
    const aiValues = normalized[0].obj === ChatRoleEnum.AI ? normalized[0].value : [];
    expect(aiValues.map((v) => v.interactive?.status)).toEqual(['submitted', 'expired']);

    const legacyAsk = {
      type: 'agentAsk',
      entryNodeIds: ['a1'],
      params: { toolCallId: 'ask-call-1', arguments: askArguments }
    };
    expect(toClientInteractiveCard(legacyAsk, { hasFollowingHuman: true })).toMatchObject({
      interruptId: 'ask-call-1',
      continuationMode: 'query',
      status: 'submitted'
    });
    expect(toClientInteractiveCard(legacyAsk, { hasFollowingHuman: false })?.status).toBe(
      'expired'
    );
  });

  it('reconciles pending cards authoritatively without flipping expired Ask back to submitted on subsequent Human replay', async () => {
    const loadActiveInterruptId = vi.fn().mockResolvedValue(null);

    await reconcilePendingInteractiveCards({
      histories: [
        { dataId: 'ai-done', obj: ChatRoleEnum.AI, value: [{ text: { content: 'Done' } }] }
      ],
      hasMoreNext: false,
      loadActiveInterruptId
    });
    expect(loadActiveInterruptId).not.toHaveBeenCalled();

    const askPending: ClientInteractiveCard = {
      type: 'agentAsk',
      params: { toolCallId: 'ask-1', arguments: askArguments },
      interruptId: 'int-ask-1',
      continuationMode: 'query',
      status: 'pending'
    };
    const askSubmitted: ClientInteractiveCard = {
      ...askPending,
      interruptId: 'int-ask-done',
      status: 'submitted'
    };
    const selectPending: ClientInteractiveCard = {
      type: 'userSelect',
      params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] },
      interruptId: 'int-sel-1',
      continuationMode: 'submit',
      status: 'pending'
    };

    const nonTail = await reconcilePendingInteractiveCards({
      histories: [
        { dataId: 'ai-1', obj: ChatRoleEnum.AI, value: [{ interactive: askPending }] },
        { dataId: 'ai-2', obj: ChatRoleEnum.AI, value: [{ interactive: selectPending }] },
        { dataId: 'ai-3', obj: ChatRoleEnum.AI, value: [{ interactive: askSubmitted }] }
      ],
      hasMoreNext: true,
      loadActiveInterruptId
    });
    expect(loadActiveInterruptId).not.toHaveBeenCalled();
    expect(
      nonTail.map((m) => (m.obj === ChatRoleEnum.AI ? m.value[0].interactive?.status : undefined))
    ).toEqual(['expired', 'expired', 'submitted']);

    // 过期 Ask 后跟普通 Human 提问仍投影为 expired，chats2GPTMessages 保留独立 user 消息而非吞作 ask_user 结果
    const expiredHistories: ChatItemMiniType[] = [
      { dataId: 'ai-ask', obj: ChatRoleEnum.AI, value: [{ interactive: askPending }] },
      {
        dataId: 'human-1',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'Fresh question' } }]
      },
      { dataId: 'ai-sel', obj: ChatRoleEnum.AI, value: [{ interactive: selectPending }] }
    ];
    const tailExpired = await reconcilePendingInteractiveCards({
      histories: expiredHistories,
      hasMoreNext: false,
      loadActiveInterruptId
    });
    expect(loadActiveInterruptId).toHaveBeenCalledTimes(1);
    expect(
      tailExpired[0].obj === ChatRoleEnum.AI && tailExpired[0].value[0].interactive?.status
    ).toBe('expired');
    expect(
      tailExpired[2].obj === ChatRoleEnum.AI && tailExpired[2].value[0].interactive?.status
    ).toBe('expired');

    const gptMessages = chats2GPTMessages({
      messages: tailExpired.slice(0, 2),
      reserveId: false,
      reserveTool: true
    });
    expect(gptMessages).toContainEqual({
      dataId: undefined,
      role: 'tool',
      tool_call_id: 'ask-1',
      content: 'Prompt expired or cancelled by user.'
    });
    expect(gptMessages).toContainEqual({
      dataId: undefined,
      hideInUI: undefined,
      role: 'user',
      content: 'Fresh question'
    });

    loadActiveInterruptId.mockResolvedValueOnce('int-ask-1');
    const tailActive = await reconcilePendingInteractiveCards({
      histories: [{ dataId: 'ai-ask', obj: ChatRoleEnum.AI, value: [{ interactive: askPending }] }],
      hasMoreNext: false,
      loadActiveInterruptId
    });
    expect(
      tailActive[0].obj === ChatRoleEnum.AI && tailActive[0].value[0].interactive?.status
    ).toBe('pending');
  });

  it('preserves sparse projected keys (e.g. Human feedback, obj-only rows) and validates complete messages explicitly', () => {
    const projectedRows: ChatItemProjectedDTO[] = [
      {
        _id: '65ab7007462ada7dbb899901',
        dataId: 'h-fb',
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'hi' } }],
        userGoodFeedback: 'good-on-human'
      },
      {
        _id: '65ab7007462ada7dbb899902',
        dataId: 'ai-obj-only',
        obj: ChatRoleEnum.AI
      },
      {
        _id: '65ab7007462ada7dbb899903',
        dataId: 'ai-full',
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'userSelect',
              params: { description: 'pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
            }
          }
        ]
      }
    ];

    const normalized = normalizeChatItemsInteractive({ histories: projectedRows });
    expect(normalized[0].userGoodFeedback).toBe('good-on-human');
    expect(Object.hasOwn(normalized[1], 'value')).toBe(false);
    expect(normalized[1].value).toBeUndefined();
    expect(normalized[2].value?.[0]).toMatchObject({
      interactive: {
        type: 'userSelect',
        status: 'expired'
      }
    });

    const completeHuman = assertCompleteProjectedChatItem(normalized[0]);
    expect(completeHuman.userGoodFeedback).toBe('good-on-human');
    expect(() => assertCompleteProjectedChatItem(normalized[1])).toThrow(
      /missing required complete-message fields/
    );
    expect(() =>
      assertCompleteProjectedChatItem({
        _id: '65ab7007462ada7dbb899904',
        dataId: 'missing-obj',
        value: [{ text: { content: 'orphan' } }]
      })
    ).toThrow(/missing required complete-message fields/);

    const legacyMixedValueRow: ChatItemProjectedDTO = {
      _id: '65ab7007462ada7dbb899905',
      dataId: 'ai-legacy-corrupted-entry',
      obj: ChatRoleEnum.AI,
      value: [
        'corrupted-string-entry',
        null,
        {
          interactive: {
            type: 'userSelect',
            params: { description: 'pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
          }
        }
      ]
    };

    // 未经归一化的原始字符串、null 及旧格式嵌套 interactive 不得通过完整消息守卫。
    expect(isCompleteProjectedChatItem(legacyMixedValueRow)).toBe(false);
    expect(() => assertCompleteProjectedChatItem(legacyMixedValueRow)).toThrow(
      /missing required complete-message fields/
    );
    for (const unnormalizedRow of [
      {
        _id: '65ab7007462ada7dbb899906',
        obj: ChatRoleEnum.AI,
        value: ['corrupted-string-entry']
      },
      {
        _id: '65ab7007462ada7dbb899907',
        obj: ChatRoleEnum.AI,
        value: [null]
      },
      {
        _id: '65ab7007462ada7dbb899908',
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'childrenInteractive',
              params: {
                childrenResponse: {
                  type: 'userSelect',
                  params: { description: 'pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
                }
              }
            }
          }
        ]
      }
    ] satisfies ChatItemProjectedDTO[]) {
      expect(isCompleteProjectedChatItem(unnormalizedRow)).toBe(false);
      expect(() => assertCompleteProjectedChatItem(unnormalizedRow)).toThrow(
        /missing required complete-message fields/
      );
    }

    const [normalizedLegacyMixed] = normalizeChatItemsInteractive({
      histories: [legacyMixedValueRow]
    });
    expect(isCompleteProjectedChatItem(normalizedLegacyMixed)).toBe(true);
    const completeLegacyMixed = assertCompleteProjectedChatItem(normalizedLegacyMixed);
    expect(completeLegacyMixed.value[0]).toEqual(
      Object.assign<Record<string, unknown>, unknown>({}, 'corrupted-string-entry')
    );
    expect(completeLegacyMixed.value[1]).toEqual({});
    expect(completeLegacyMixed.value[2]).toMatchObject({
      interactive: {
        type: 'userSelect',
        status: 'expired'
      }
    });

    const combinedComplete = normalizeCompleteProjectedChatItems({
      histories: [projectedRows[0], legacyMixedValueRow]
    });
    expect(combinedComplete).toHaveLength(2);
    expect(combinedComplete[0].userGoodFeedback).toBe('good-on-human');
    expect(combinedComplete[1].value[0]).toEqual(
      Object.assign<Record<string, unknown>, unknown>({}, 'corrupted-string-entry')
    );
    expect(combinedComplete[1].value[1]).toEqual({});
    expect(() => normalizeCompleteProjectedChatItems({ histories: [projectedRows[1]] })).toThrow(
      /missing required complete-message fields/
    );
  });
});
