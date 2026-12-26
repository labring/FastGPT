import { describe, expect, it } from 'vitest';
import type { ChatItemProjectedDTO } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import { ChatFileTypeEnum, ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { decryptSecretValue, encryptSecretValue } from '@fastgpt/service/common/secret/utils';
import {
  applyInteractiveAnswerToPersistedCard,
  buildClientInteractiveCardFromInterrupt,
  buildPersistedInteractiveCardFromInterrupt,
  buildTailInteractiveSealPatches,
  formatInterruptAnswersText,
  normalizeAndValidateInterruptAnswer,
  normalizeChatItemsInteractive,
  normalizeCompleteProjectedChatItems,
  parseHistoricalCompleteChatItem,
  stripInternalInteractiveFields,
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
  it('builds slim client/persisted cards, strips internal fields on outbound, and unwraps nested legacy wrappers safely', () => {
    const entry = {
      interruptId: 'int-1',
      scopePath: 'root/select1',
      priority: 1 as const,
      rootEntryNodeId: 'select1',
      sourceNodeId: 'select1',
      parentToolCallId: 'tool-parent-1',
      prompt: {
        type: 'userSelect' as const,
        params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
      }
    };
    const clientCard = buildClientInteractiveCardFromInterrupt({ entry });
    expect(clientCard).toEqual({
      type: 'userSelect',
      interruptId: 'int-1',
      status: 'pending',
      params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
    });
    expect('parentToolCallId' in clientCard).toBe(false);

    const persistedCard = buildPersistedInteractiveCardFromInterrupt({ entry });
    expect(persistedCard).toEqual({
      ...clientCard,
      parentToolCallId: 'tool-parent-1'
    });

    // 4.19 新格式卡片：校验并剥离服务端内部字段 parentToolCallId，不原地修改输入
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
            max: 0
          }
        ]
      },
      interruptId: 'int-new-1',
      status: 'submitted',
      parentToolCallId: 'tool-parent-1'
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
            max: 0
          }
        ],
        submitted: true
      },
      interruptId: 'int-new-1',
      status: 'submitted'
    });
    expect(toClientInteractiveCard(rawNew, { keepInternalFields: true })).toEqual({
      ...parsedNew,
      params: { description: '', inputForm: rawNew.params.inputForm },
      parentToolCallId: 'tool-parent-1'
    });

    // 4.18 存量旧格式 userInput（无 status）：清洗空字符串数值限制并保留 0，剥离编辑器与运行态字段
    const rawLegacyInput = {
      type: 'userInput',
      params: {
        description: null,
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.numberInput,
            key: 'count',
            label: 'Count',
            valueType: WorkflowIOValueTypeEnum.number,
            required: false,
            min: '',
            max: 0
          }
        ],
        submitted: true
      },
      interactiveId: 'int-legacy-input-1',
      entryNodeIds: ['secret'],
      memoryEdges: [],
      nodeOutputs: [{ nodeId: 'http1', key: 'res', value: 'secret' }]
    };
    const parsedLegacyInput = toClientInteractiveCard(rawLegacyInput);
    expect(parsedLegacyInput).toEqual({
      ...parsedNew,
      interruptId: 'int-legacy-input-1'
    });
    expect(
      parsedLegacyInput?.type === 'userInput' &&
        Object.hasOwn(parsedLegacyInput.params.inputForm[0], 'min')
    ).toBe(false);
    expect(rawLegacyInput.params.inputForm[0].min).toBe('');

    // 4 层存量旧包装展开 + 提取 parentToolCallId & legacy submitted + 剔除运行态；畸形与循环结构返回 undefined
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
    const unwrapped = toClientInteractiveCard(legacyNested, {
      chatItemDataId: 'ai-9',
      valueIndex: 1,
      isTailItem: true,
      keepInternalFields: true
    });
    expect(unwrapped).toEqual({
      type: 'userInput',
      params: {
        description: 'Fill',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.input,
            key: 'name',
            label: 'Name',
            required: true
          }
        ]
      },
      interruptId: 'legacy-int-77',
      status: 'submitted',
      parentToolCallId: 'call-parent-99'
    });
    expect(
      unwrapped?.type === 'userInput' && Object.hasOwn(unwrapped.params.inputForm[0], 'maxLength')
    ).toBe(false);
    expect(
      toClientInteractiveCard({
        type: 'userSelect',
        params: { description: 'Future', userSelectOptions: [{ key: 'a', value: 'A' }] },
        interruptId: 'future-status-1',
        status: 'cancelled'
      })?.status
    ).toBe('expired');

    const ui = (
      status: 'expired' | 'pending',
      paramsExtra?: { submitted?: boolean },
      extra?: Record<string, unknown>
    ) => ({
      type: 'userInput' as const,
      interruptId: status,
      status,
      params: { description: status, inputForm: [], ...paramsExtra },
      ...extra
    });
    const stripped = stripInternalInteractiveFields([
      {
        dataId: 'ai-9',
        obj: ChatRoleEnum.AI,
        value: [
          { interactive: unwrapped },
          { interactive: ui('expired') },
          { interactive: ui('pending', undefined, { parentToolCallId: undefined }) },
          { interactive: ui('pending', { submitted: undefined }) }
        ]
      }
    ]);
    const cards =
      stripped[0].obj === ChatRoleEnum.AI ? stripped[0].value.map((v) => v.interactive) : [];
    expect(cards.every((c) => c && !Object.hasOwn(c, 'parentToolCallId'))).toBe(true);
    expect(
      cards.map((c) =>
        c?.type === 'userInput' && 'submitted' in c.params ? c.params.submitted : 'absent'
      )
    ).toEqual([true, true, 'absent', 'absent']);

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

  it('projects historical status for legacy userSelect, paymentPause, pre-submitted userInput, and agentAsk', () => {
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
      status: 'submitted'
    });
    expect(
      toClientInteractiveCard(legacySelect(), { chatItemDataId: 'ai-1', valueIndex: 0 })?.status
    ).toBe('expired');

    const legacyPayment = (
      continued?: boolean,
      description: string | null = 'chat:insufficient_points'
    ) => ({
      type: 'paymentPause',
      entryNodeIds: ['p1'],
      params: { description, ...(continued ? { continue: true } : {}) }
    });
    expect(
      toClientInteractiveCard(legacyPayment(true), { chatItemDataId: 'ai-pay', valueIndex: 0 })
    ).toEqual({
      type: 'paymentPause',
      interruptId: 'legacy:ai-pay:0',
      status: 'submitted',
      params: { description: 'chat:insufficient_points' }
    });
    expect(
      toClientInteractiveCard(legacyPayment(false), { chatItemDataId: 'ai-pay', valueIndex: 0 })
        ?.status
    ).toBe('expired');
    expect(
      toClientInteractiveCard(legacyPayment(false, null), {
        chatItemDataId: 'ai-pay',
        valueIndex: 0,
        keepInternalFields: true
      })?.params
    ).toEqual({ description: '' });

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
      status: 'submitted'
    });
    expect(toClientInteractiveCard(legacyAsk, { hasFollowingHuman: false })?.status).toBe(
      'expired'
    );
  });

  it('flips stale earlier-message pending new-format cards to expired while preserving parallel pending sibling cards on the tail AI message', () => {
    const pendingSelect = {
      type: 'userSelect' as const,
      interruptId: 'int-stale-1',
      status: 'pending' as const,
      params: {
        description: 'Pick',
        userSelectOptions: [{ key: 'a', value: 'A' }]
      }
    };
    const tailPendingSelect = {
      ...pendingSelect,
      interruptId: 'int-tail-2'
    };

    const page = normalizeChatItemsInteractive({
      histories: [
        {
          dataId: 'ai-earlier',
          obj: ChatRoleEnum.AI,
          value: [{ interactive: pendingSelect }]
        },
        {
          dataId: 'human-next',
          obj: ChatRoleEnum.Human,
          value: [{ text: { content: 'New topic' } }]
        },
        {
          dataId: 'ai-tail',
          obj: ChatRoleEnum.AI,
          value: [{ interactive: pendingSelect }, { interactive: tailPendingSelect }]
        }
      ],
      hasMoreNext: false
    });

    expect(page[0].obj === ChatRoleEnum.AI ? page[0].value[0].interactive?.status : undefined).toBe(
      'expired'
    );
    expect(
      page[2].obj === ChatRoleEnum.AI ? page[2].value.map((v) => v.interactive?.status) : []
    ).toEqual(['pending', 'pending']);
  });

  it('builds consistent $set/$unset patches for legacy sealing and soft-delete expiry including malformed non-record values', () => {
    const legacyAsk = {
      type: 'agentAsk',
      params: { toolCallId: 'ask-1', arguments: askArguments }
    };
    const submittedNewAsk = {
      type: 'agentAsk' as const,
      interruptId: 'ask-new',
      status: 'submitted' as const,
      params: { toolCallId: 'ask-new', arguments: askArguments }
    };

    // 1. sealLegacyTailInteractiveInTx mode (expireOpenCards=false): unsets malformed null, seals legacy, leaves new-format untouched
    const sealPatch = buildTailInteractiveSealPatches({
      tailItem: {
        dataId: 'ai-tail',
        obj: ChatRoleEnum.AI,
        value: [{ interactive: null }, { interactive: legacyAsk }, { interactive: submittedNewAsk }]
      }
    });
    expect(sealPatch).toEqual([
      { index: 0, interactive: null },
      {
        index: 1,
        interactive: {
          type: 'agentAsk',
          interruptId: 'ask-1',
          status: 'expired',
          params: { toolCallId: 'ask-1', arguments: askArguments }
        }
      }
    ]);

    // Fast no-op when all cards already have status
    expect(
      buildTailInteractiveSealPatches({
        tailItem: {
          dataId: 'ai-clean',
          obj: ChatRoleEnum.AI,
          value: [{ interactive: submittedNewAsk }]
        }
      })
    ).toEqual([]);

    // 2. expireTailOpenInteractiveOnSoftDelete mode (expireOpenCards=true): also expires query-mode submitted and pending cards
    const expirePatch = buildTailInteractiveSealPatches({
      tailItem: {
        dataId: 'ai-rollback',
        obj: ChatRoleEnum.AI,
        value: [{ interactive: submittedNewAsk }]
      },
      expireOpenCards: true
    });
    expect(expirePatch).toEqual([
      {
        index: 0,
        interactive: {
          ...submittedNewAsk,
          status: 'expired'
        }
      }
    ]);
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

  it('encrypts password answers, rejects secret/ref injection, validates required/whitelist, masks outbound cipher, and cleans flat maxLength empty strings', () => {
    const encryptedExisting = encryptSecretValue({ value: 'existing-secret' });
    const tamperedCipher = {
      secret: '00112233445566778899aabb:deadbeef:00112233445566778899aabbccddeeff'
    };
    const refWrapper = { ref: ['start', 'apiKey'] };
    const passwordForm = [
      { type: FlowNodeInputTypeEnum.password, key: 'plain', label: 'Plain', required: true },
      { type: FlowNodeInputTypeEnum.password, key: 'wrapped', label: 'Wrapped', required: true },
      { type: FlowNodeInputTypeEnum.password, key: 'empty', label: 'Empty', required: false },
      { type: FlowNodeInputTypeEnum.numberInput, key: 'count', label: 'Count', required: true },
      { type: FlowNodeInputTypeEnum.switch, key: 'flag', label: 'Flag', required: true },
      {
        type: FlowNodeInputTypeEnum.input,
        key: 'withDefault',
        label: 'Default',
        required: true,
        defaultValue: 'preset'
      },
      { type: FlowNodeInputTypeEnum.input, key: 'note', label: 'Note', required: false }
    ];
    const formEntry = {
      interruptId: 'int-pw',
      scopePath: 'root/form1',
      priority: 1 as const,
      rootEntryNodeId: 'form1',
      sourceNodeId: 'form1',
      prompt: {
        type: 'userInput' as const,
        params: { description: 'Secrets', inputForm: passwordForm }
      }
    };

    // 合法提交：纯字符串、前端 SecretValueInput `{ value }`、0、false 及 defaultValue 均放行
    const { normalizedPayload } = normalizeAndValidateInterruptAnswer({
      entry: formEntry,
      payload: {
        plain: 'plain-pass',
        wrapped: { value: 'wrapped-pass' },
        empty: '',
        count: 0,
        flag: false,
        note: 'visible-note'
      }
    });
    if (!isPlainRecord(normalizedPayload)) {
      throw new Error('Expected plain record payload');
    }
    expect(normalizedPayload.plain).toMatchObject({ secret: expect.any(String) });
    expect(decryptSecretValue(normalizedPayload.plain)).toBe('plain-pass');
    expect(normalizedPayload.wrapped).toMatchObject({ secret: expect.any(String) });
    expect(decryptSecretValue(normalizedPayload.wrapped)).toBe('wrapped-pass');
    expect(normalizedPayload.empty).toEqual({ value: '' });
    expect(normalizedPayload.count).toBe(0);
    expect(normalizedPayload.flag).toBe(false);
    expect(normalizedPayload.withDefault).toBe('preset');
    expect(normalizedPayload.note).toBe('visible-note');

    // 外发审核文本剔除全部密码字段（既不泄明文也不发密文），保留非密码字段（含补齐后的 defaultValue）
    const moderationText = formatInterruptAnswersText(
      [{ entry: formEntry, payload: normalizedPayload }],
      { omitPasswordFields: true }
    );
    expect(moderationText).toBe(
      JSON.stringify({ count: 0, flag: false, note: 'visible-note', withDefault: 'preset' })
    );
    expect(moderationText).not.toContain('plain-pass');
    expect(moderationText).not.toContain('secret');

    // #5054579517：对象与兼容 JSON 字符串表单经同一 prompt.type 管道过滤密码字段，输出完全一致；不可解析字符串 fail-closed 返回空串
    const objectPreview = formatInterruptAnswersText(
      [
        {
          entry: formEntry,
          payload: {
            plain: 'plain-pass',
            wrapped: { value: 'wrapped-pass' },
            note: 'visible-note'
          }
        }
      ],
      { omitPasswordFields: true }
    );
    const jsonStringPreview = formatInterruptAnswersText(
      [
        {
          entry: formEntry,
          payload: JSON.stringify({
            plain: 'plain-pass',
            wrapped: { value: 'wrapped-pass' },
            note: 'visible-note'
          })
        }
      ],
      { omitPasswordFields: true }
    );
    expect(jsonStringPreview).toBe(objectPreview);
    expect(jsonStringPreview).toBe(JSON.stringify({ note: 'visible-note' }));
    expect(jsonStringPreview).not.toContain('plain-pass');
    expect(jsonStringPreview).not.toContain('wrapped-pass');
    expect(
      formatInterruptAnswersText([{ entry: formEntry, payload: '{"plain":"leak-raw"' }], {
        omitPasswordFields: true
      })
    ).toBe('');

    // #5054579519：必填 fileSelect 传入残缺文件项归一化清洗为 [] 后必须 400 拒绝
    const requiredFileEntry = {
      ...formEntry,
      interruptId: 'int-req-file',
      prompt: {
        type: 'userInput' as const,
        params: {
          description: 'Upload required',
          inputForm: [
            {
              type: FlowNodeInputTypeEnum.fileSelect,
              key: 'attachments',
              label: 'Attachments',
              required: true
            }
          ]
        }
      }
    };
    expect(() =>
      normalizeAndValidateInterruptAnswer({
        entry: requiredFileEntry,
        payload: {
          attachments: [{ name: 'missing-url-and-key.pdf' }, { name: 'blank', url: '  ' }]
        }
      })
    ).toThrow('Required interactive form field is missing: attachments');

    const updated = applyInteractiveAnswerToPersistedCard({
      card: {
        type: 'userInput',
        interruptId: 'int-pw',
        status: 'pending',
        params: {
          description: 'Secrets',
          inputForm: passwordForm
        }
      },
      payload: normalizedPayload
    });

    if (updated.type !== 'userInput') {
      throw new Error('Expected userInput card');
    }
    expect(updated.status).toBe('submitted');
    const byKey = Object.fromEntries(
      updated.params.inputForm.map((item) => [item.key, item.value])
    );
    expect(byKey.plain).toMatchObject({ secret: expect.any(String) });
    expect(decryptSecretValue(byKey.plain)).toBe('plain-pass');
    expect(byKey.wrapped).toMatchObject({ secret: expect.any(String) });
    expect(decryptSecretValue(byKey.wrapped)).toBe('wrapped-pass');
    expect(byKey.empty).toEqual({ value: '' });

    // 出站投影脱敏：getRecords_v2 / SSE 绝不向客户端泄露真实 AES 密文，仅返回固定占位保活 isConfigured
    const clientCard = toClientInteractiveCard(updated);
    expect(clientCard?.type).toBe('userInput');
    if (clientCard?.type === 'userInput') {
      const clientByKey = Object.fromEntries(
        clientCard.params.inputForm.map((item) => [item.key, item.value])
      );
      expect(clientByKey.plain).toEqual({ secret: '__masked__' });
      expect(clientByKey.wrapped).toEqual({ secret: '__masked__' });
      expect(JSON.stringify(clientCard)).not.toContain((byKey.plain as { secret: string }).secret);
    }

    // #2b/#2c：严格拒绝 `{ secret }`（真密文与篡改密文）、`{ ref }` 及非法类型
    for (const badPassword of [
      encryptedExisting,
      tamperedCipher,
      refWrapper,
      123456,
      true,
      ['x'],
      { token: 'sk-leak' }
    ]) {
      expect(() =>
        normalizeAndValidateInterruptAnswer({
          entry: formEntry,
          payload: {
            plain: 'ok',
            wrapped: { value: 'ok' },
            empty: badPassword,
            count: 0,
            flag: false
          }
        })
      ).toThrow('Invalid password field payload: empty');
    }

    // 可选 password 传 null 归一化为空凭据
    const nullNorm = normalizeAndValidateInterruptAnswer({
      entry: formEntry,
      payload: {
        plain: 'ok',
        wrapped: { value: 'ok' },
        empty: null,
        count: 0,
        flag: false
      }
    });
    expect((nullNorm.normalizedPayload as Record<string, unknown>).empty).toEqual({ value: '' });

    // #7：必填字段缺失拒收、userSelect 白名单校验
    expect(() =>
      normalizeAndValidateInterruptAnswer({
        entry: formEntry,
        payload: { plain: 'ok', wrapped: { value: 'ok' }, flag: false }
      })
    ).toThrow('Required interactive form field is missing: count');
    expect(() =>
      normalizeAndValidateInterruptAnswer({
        entry: {
          interruptId: 'int-sel',
          scopePath: 'root/sel1',
          priority: 1,
          rootEntryNodeId: 'sel1',
          sourceNodeId: 'sel1',
          prompt: {
            type: 'userSelect',
            params: {
              description: 'Pick',
              userSelectOptions: [{ key: 'a', value: 'Option A' }]
            }
          }
        },
        payload: 'Injected Option'
      })
    ).toThrow('Interactive selection answer is not in available options');

    // #4b：4.19 扁平格式残留 maxLength: "" 等脏字段不会被静默吞卡
    const dirtyFlat = toClientInteractiveCard({
      type: 'userInput',
      interruptId: 'int-dirty-flat',
      status: 'submitted',
      params: {
        description: 'Legacy dirty',
        inputForm: [
          {
            type: FlowNodeInputTypeEnum.input,
            key: 'q',
            label: 'Q',
            required: false,
            maxLength: '',
            value: 'hello'
          }
        ]
      }
    });
    expect(dirtyFlat?.type).toBe('userInput');
    if (dirtyFlat?.type === 'userInput') {
      expect(dirtyFlat.params.inputForm[0].maxLength).toBeUndefined();
      expect(dirtyFlat.params.inputForm[0].value).toBe('hello');
    }
  });
});
