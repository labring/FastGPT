import { describe, expect, it, vi } from 'vitest';
import type { ChatItemProjectedDTO } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import { ChatFileTypeEnum, ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  buildClientInteractiveCardFromInterrupt,
  normalizeChatItemsInteractive,
  normalizeCompleteProjectedChatItems,
  parseHistoricalCompleteChatItem,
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

  it('preserves sparse projected keys and feedback three-state at read boundary, and narrows complete messages via Zod schemas', () => {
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

    const parsedHuman = parseHistoricalCompleteChatItem(normalized[0]);
    expect(parsedHuman).toMatchObject({ userGoodFeedback: 'good-on-human' });
    expect(() => parseHistoricalCompleteChatItem(normalized[1])).toThrow(
      /missing required normalized fields/
    );
    expect(() =>
      parseHistoricalCompleteChatItem({
        _id: '65ab7007462ada7dbb899904',
        dataId: 'missing-obj',
        value: [{ text: { content: 'orphan' } }]
      })
    ).toThrow(/missing required normalized fields/);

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

    // 未经归一化的原始字符串、null 及旧格式嵌套 interactive 不得跳过读边界归一化直过 parseHistoricalCompleteChatItem。
    for (const unnormalizedRow of [
      legacyMixedValueRow,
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
      expect(() => parseHistoricalCompleteChatItem(unnormalizedRow)).toThrow(
        /missing required normalized fields/
      );
    }

    const [normalizedLegacyMixed] = normalizeChatItemsInteractive({
      histories: [legacyMixedValueRow]
    });
    const parsedLegacyMixed = parseHistoricalCompleteChatItem(normalizedLegacyMixed);
    expect(parsedLegacyMixed.value[0]).toEqual(
      Object.assign<Record<string, unknown>, unknown>({}, 'corrupted-string-entry')
    );
    expect(parsedLegacyMixed.value[1]).toEqual({});
    expect(parsedLegacyMixed.value[2]).toMatchObject({
      interactive: {
        type: 'userSelect',
        status: 'expired'
      }
    });

    const combinedComplete = normalizeCompleteProjectedChatItems({
      histories: [projectedRows[0], legacyMixedValueRow]
    });
    expect(combinedComplete).toHaveLength(2);
    expect(combinedComplete[0]).toMatchObject({ userGoodFeedback: 'good-on-human' });
    expect(combinedComplete[1].value[0]).toEqual(
      Object.assign<Record<string, unknown>, unknown>({}, 'corrupted-string-entry')
    );
    expect(combinedComplete[1].value[1]).toEqual({});
    expect(() => normalizeCompleteProjectedChatItems({ histories: [projectedRows[1]] })).toThrow();

    // 1. 合法持久化的 null 反馈三态：历史完整读边界统一保留 null 与 responseData: null。
    const nullFeedbackRow: ChatItemProjectedDTO = {
      _id: '65ab7007462ada7dbb899909',
      dataId: 'ai-null-feedback',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'feedback cleared' } }],
      responseData: null,
      userGoodFeedback: null,
      userBadFeedback: null
    };

    const persistedNullFeedback = parseHistoricalCompleteChatItem(nullFeedbackRow);
    if (persistedNullFeedback.obj !== ChatRoleEnum.AI) {
      throw new Error('Expected AI historical item');
    }
    expect(persistedNullFeedback.userGoodFeedback).toBeNull();
    expect(persistedNullFeedback.userBadFeedback).toBeNull();
    expect(persistedNullFeedback.responseData).toBeNull();

    const [normalizedNullFeedback] = normalizeCompleteProjectedChatItems({
      histories: [nullFeedbackRow]
    });
    if (normalizedNullFeedback.obj !== ChatRoleEnum.AI) {
      throw new Error('Expected AI normalized item');
    }
    expect(normalizedNullFeedback.userGoodFeedback).toBeNull();
    expect(normalizedNullFeedback.userBadFeedback).toBeNull();
    expect(normalizedNullFeedback.responseData).toBeNull();

    // 2. 兼容跨版本未知 Human.file.type（降级为 unknown 并保留文件名与 URL/key），以及缺失 url 的私有附件与稀疏 tool。
    const unknownFileWithUrlRow: ChatItemProjectedDTO = {
      _id: '65ab7007462ada7dbb899913',
      dataId: 'human-future-file-url',
      obj: ChatRoleEnum.Human,
      value: [
        {
          type: 'file',
          file: {
            type: 'future_file',
            name: 'archive.bin',
            url: 'https://example.com/archive.bin'
          }
        }
      ]
    };
    const parsedUnknownWithUrl = parseHistoricalCompleteChatItem(unknownFileWithUrlRow);
    expect(parsedUnknownWithUrl.value[0]).toEqual({
      type: 'file',
      file: {
        type: ChatFileTypeEnum.unknown,
        name: 'archive.bin',
        url: 'https://example.com/archive.bin'
      }
    });
    const [normalizedUnknownWithUrl] = normalizeCompleteProjectedChatItems({
      histories: [unknownFileWithUrlRow]
    });
    expect(normalizedUnknownWithUrl.value[0]).toEqual({
      type: 'file',
      file: {
        type: ChatFileTypeEnum.unknown,
        name: 'archive.bin',
        url: 'https://example.com/archive.bin'
      }
    });

    const legacyCompatibleHuman = parseHistoricalCompleteChatItem({
      _id: '65ab7007462ada7dbb899911',
      dataId: 'human-file-no-url',
      obj: ChatRoleEnum.Human,
      value: [
        {
          type: 'file',
          file: { type: 'future_file', key: 'chat/files/spec.bin', name: 'spec.bin' }
        }
      ]
    });
    if (legacyCompatibleHuman.obj !== ChatRoleEnum.Human) {
      throw new Error('Expected Human historical item');
    }
    const inferredUrl: string | null | undefined = legacyCompatibleHuman.value[0]?.file?.url;
    expect(inferredUrl).toBeUndefined();
    expect(legacyCompatibleHuman.value[0]).toEqual({
      type: 'file',
      file: { type: ChatFileTypeEnum.unknown, key: 'chat/files/spec.bin', name: 'spec.bin' }
    });

    const legacyToolAi = parseHistoricalCompleteChatItem({
      _id: '65ab7007462ada7dbb899912',
      dataId: 'ai-legacy-tool',
      obj: ChatRoleEnum.AI,
      value: [{ tool: { id: 'tool-1', hideDetails: true } }],
      responseData: null
    });
    expect(legacyToolAi.value[0]).toEqual({ tool: { id: 'tool-1', hideDetails: true } });

    // 3. 历史消费边界遇到坏子字段（如 text.content: 12）时按降级剥离并保留同条/同行合法字段，不抛 500 阻断读取。
    const invalidInnerFieldRow: ChatItemProjectedDTO = {
      _id: '65ab7007462ada7dbb899910',
      dataId: 'ai-invalid-text-content',
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 12 } }, { text: { content: 'Valid sibling text' } }]
    };
    const degradedParsed = parseHistoricalCompleteChatItem(invalidInnerFieldRow);
    expect(degradedParsed.value[0]).toEqual({});
    expect(degradedParsed.value[1]).toEqual({ text: { content: 'Valid sibling text' } });

    const degradedComplete = normalizeCompleteProjectedChatItems({
      histories: [invalidInnerFieldRow]
    });
    expect(degradedComplete[0].value[0]).toEqual({});
    expect(degradedComplete[0].value[1]).toEqual({ text: { content: 'Valid sibling text' } });
  });
});
