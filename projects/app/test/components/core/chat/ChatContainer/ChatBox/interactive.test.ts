import { describe, expect, it } from 'vitest';
import { ChatRoleEnum, ChatStatusEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type {
  ClientInteractiveCard,
  InteractiveCardStatus
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { ChatSiteItemType } from '@/components/core/chat/ChatContainer/ChatBox/type';
import {
  expirePendingInterruptsInHistories,
  findInteractiveByInterruptId,
  refreshSubmittedFormInteractiveValues,
  resolveInteractiveResponseChatItemId,
  rewriteHistoriesByInteractiveResponse
} from '@/components/core/chat/ChatContainer/ChatBox/utils/interactive';
import {
  findAllActivePendingInteractives,
  getActivePendingInteractiveState,
  reconcileActiveInterruptSelection,
  resolveNextActiveInterruptId
} from '@/components/core/chat/ChatContainer/ChatBox/utils/interactiveCard';

const createAiRecord = (
  interactive?: ClientInteractiveCard,
  override: Partial<ChatSiteItemType> = {}
): ChatSiteItemType =>
  ({
    id: override.id ?? 'ai-1',
    dataId: override.dataId ?? 'ai-1',
    obj: ChatRoleEnum.AI,
    status: ChatStatusEnum.finish,
    value: interactive
      ? [
          {
            interactive
          }
        ]
      : [
          {
            text: {
              content: 'done'
            }
          }
        ],
    ...override
  }) as ChatSiteItemType;

const createHumanRecord = (id = 'human-1'): ChatSiteItemType =>
  ({
    id,
    dataId: id,
    obj: ChatRoleEnum.Human,
    status: ChatStatusEnum.finish,
    value: [
      {
        text: {
          content: id
        }
      }
    ]
  }) as ChatSiteItemType;

const createAiPlaceholder = (id = 'ai-placeholder'): ChatSiteItemType =>
  createAiRecord(undefined, {
    id,
    dataId: id,
    status: ChatStatusEnum.loading,
    value: [
      {
        text: {
          content: ''
        }
      }
    ]
  });

const createUserSelectInteractive = ({
  userSelectedVal,
  status = userSelectedVal ? 'submitted' : 'pending',
  interruptId = 'int-select-1'
}: {
  userSelectedVal?: string;
  status?: InteractiveCardStatus;
  interruptId?: string;
} = {}): Extract<ClientInteractiveCard, { type: 'userSelect' }> => ({
  type: 'userSelect',
  interruptId,
  status,
  params: {
    description: 'choose one',
    userSelectOptions: [
      {
        key: 'A',
        value: 'A'
      },
      {
        key: 'B',
        value: 'B'
      }
    ],
    ...(userSelectedVal ? { userSelectedVal } : {})
  }
});

const createUserInputInteractive = ({
  submitted = false,
  status = submitted ? 'submitted' : 'pending',
  interruptId = 'int-form-1'
}: {
  submitted?: boolean;
  status?: InteractiveCardStatus;
  interruptId?: string;
} = {}): Extract<ClientInteractiveCard, { type: 'userInput' }> => ({
  type: 'userInput',
  interruptId,
  status,
  params: {
    description: 'fill form',
    inputForm: [
      {
        type: FlowNodeInputTypeEnum.input,
        key: 'name',
        label: 'Name',
        value: '',
        required: false
      }
    ]
  }
});

const createPaymentPauseInteractive = ({
  continued = false,
  status = continued ? 'submitted' : 'pending',
  interruptId = 'int-pay-1'
}: {
  continued?: boolean;
  status?: InteractiveCardStatus;
  interruptId?: string;
} = {}): Extract<ClientInteractiveCard, { type: 'paymentPause' }> => ({
  type: 'paymentPause',
  interruptId,
  status,
  params: {
    description: 'insufficient points'
  }
});

const createAgentAskInteractive = ({
  status = 'pending',
  interruptId = 'int-ask-1'
}: {
  status?: InteractiveCardStatus;
  interruptId?: string;
} = {}): Extract<ClientInteractiveCard, { type: 'agentAsk' }> => ({
  type: 'agentAsk',
  interruptId,
  status,
  params: {
    toolCallId: 'ask-1',
    arguments: JSON.stringify({
      reason: '',
      blockerType: 'user_choice',
      questions: [
        {
          question: 'Choose?',
          options: [
            { summary: 'A', value: 'A' },
            { summary: 'B', value: 'B' }
          ]
        }
      ]
    })
  }
});

const createPreviewInteractive = ({
  status = 'pending',
  interruptId = 'int-preview-1'
}: {
  status?: InteractiveCardStatus;
  interruptId?: string;
} = {}): Extract<ClientInteractiveCard, { type: 'workflowBuilderPreview' }> => ({
  type: 'workflowBuilderPreview',
  interruptId,
  status,
  params: {
    toolCallId: 'preview-1',
    arguments: JSON.stringify({
      title: 'Confirm workflow',
      mermaid: 'flowchart LR\n  A --> B',
      sections: [{ title: 'Goal', content: 'Build the workflow' }]
    })
  }
});

describe('findAllActivePendingInteractives', () => {
  it.each([false, true])(
    'derives pending Ask from the adjacent user (answered: %s)',
    (answered) => {
      const interactive = createAgentAskInteractive();
      const records = [createAiRecord(interactive), ...(answered ? [createHumanRecord()] : [])];
      expect(findAllActivePendingInteractives(records).map((item) => item.card)).toEqual(
        answered ? [] : [interactive]
      );
    }
  );

  it('filters out expired interactive cards across all types', () => {
    for (const card of [
      createUserSelectInteractive({ status: 'expired' }),
      createUserInputInteractive({ status: 'expired' }),
      createPaymentPauseInteractive({ status: 'expired' }),
      createAgentAskInteractive({ status: 'expired' }),
      createPreviewInteractive({ status: 'expired' })
    ]) {
      expect(findAllActivePendingInteractives([createAiRecord(card)])).toEqual([]);
    }
  });

  it.each(['userSelect', 'userInput', 'paymentPause', 'agentAsk', 'workflowBuilderPreview'])(
    'ignores invalid historical %s interactions without breaking hydration',
    (type) => {
      for (const params of [undefined, null, 'legacy']) {
        const interactive = {
          interruptId: 'int-invalid',
          status: 'pending',
          type,
          params
        };
        const record: ReturnType<typeof createAiRecord> = Reflect.apply(createAiRecord, undefined, [
          interactive
        ]);
        const histories = [record];
        expect(findAllActivePendingInteractives(histories)).toEqual([]);
        expect(
          refreshSubmittedFormInteractiveValues({
            histories,
            nodeResponse: { nodeId: 'node-1', formInputResult: { name: 'Alice' } } as any
          })
        ).toBe(histories);
      }
    }
  );

  it('ignores submitted historical forms without a field array during hydration', () => {
    const interactive = {
      interruptId: 'int-broken-form',
      status: 'submitted',
      type: 'userInput',
      params: {}
    };
    const record: ReturnType<typeof createAiRecord> = Reflect.apply(createAiRecord, undefined, [
      interactive
    ]);
    const histories = [record];
    expect(
      refreshSubmittedFormInteractiveValues({
        histories,
        nodeResponse: { nodeId: 'node-1', formInputResult: { name: 'Alice' } } as any
      })
    ).toBe(histories);
  });
});

describe('findInteractiveByInterruptId', () => {
  it('locates a card by interruptId regardless of its position in AI values', () => {
    const first = createUserSelectInteractive({
      interruptId: 'int-1',
      userSelectedVal: 'A'
    });
    const second = createUserInputInteractive({ interruptId: 'int-2' });
    const records = [
      createAiRecord(undefined, {
        value: [{ interactive: first }, { interactive: second }, { text: { content: 'trailing' } }]
      })
    ];

    expect(findInteractiveByInterruptId(records, 'int-2')).toEqual(second);
    expect(findInteractiveByInterruptId(records, 'int-1')).toEqual(first);
    expect(findInteractiveByInterruptId(records, 'missing')).toBeUndefined();
  });
});

describe('rewriteHistoriesByInteractiveResponse', () => {
  it('writes userSelect answer by interruptId even when not at the end of value array', () => {
    const earlier = createUserSelectInteractive({
      interruptId: 'int-earlier',
      userSelectedVal: 'A'
    });
    const target = createUserSelectInteractive({ interruptId: 'int-target' });
    const aiRecord = createAiRecord(undefined, {
      value: [
        { interactive: earlier },
        { interactive: target },
        { displayOnly: true, text: { content: 'presentation' } }
      ]
    });

    const result = rewriteHistoriesByInteractiveResponse({
      histories: [aiRecord, createHumanRecord(), createAiPlaceholder()],
      interactive: target,
      interactiveVal: 'B'
    });

    expect(result).toHaveLength(1);
    expect(result[0].status).toBe(ChatStatusEnum.loading);
    expect((result[0].value[0] as any).interactive.params.userSelectedVal).toBe('A');
    expect((result[0].value[1] as any).interactive.status).toBe('submitted');
    expect((result[0].value[1] as any).interactive.params.userSelectedVal).toBe('B');
    expect(result[0].value[2]).toEqual({ displayOnly: true, text: { content: 'presentation' } });
  });

  it('writes parsed userInput values into the submitted form', () => {
    const interactive = createUserInputInteractive();
    const result = rewriteHistoriesByInteractiveResponse({
      histories: [createAiRecord(interactive), createHumanRecord(), createAiPlaceholder()],
      interactive,
      interactiveVal: JSON.stringify({
        name: 'FastGPT'
      })
    });

    expect(result).toHaveLength(1);
    expect((result[0].value[0] as any).interactive.status).toBe('submitted');
    expect((result[0].value[0] as any).interactive.params).not.toHaveProperty('submitted');
    expect((result[0].value[0] as any).interactive.params.inputForm[0].value).toBe('FastGPT');
  });

  it('marks paymentPause as submitted and removes temporary round records', () => {
    const interactive = createPaymentPauseInteractive();

    const result = rewriteHistoriesByInteractiveResponse({
      histories: [createAiRecord(interactive), createHumanRecord(), createAiPlaceholder()],
      interactive,
      interactiveVal: ''
    });

    expect(result).toHaveLength(1);
    expect((result[0].value[0] as any).interactive.status).toBe('submitted');
    expect((result[0].value[0] as any).interactive.params).not.toHaveProperty('continue');
  });
});

describe('resolveInteractiveResponseChatItemId', () => {
  it('uses the previous AI dataId for interactive submit', () => {
    const interactive = createUserSelectInteractive();

    expect(
      resolveInteractiveResponseChatItemId({
        histories: [
          createAiRecord(undefined, { dataId: 'old-ai-1' }),
          createHumanRecord('human-2'),
          createAiRecord(interactive, { dataId: 'old-ai-2' })
        ],
        interactive,
        responseChatItemId: 'new-response-id'
      })
    ).toBe('old-ai-2');
  });

  it('keeps the new responseChatItemId for agentAsk', () => {
    const interactive = createAgentAskInteractive();

    expect(
      resolveInteractiveResponseChatItemId({
        histories: [createAiRecord(interactive, { dataId: 'old-ai-1' })],
        interactive,
        responseChatItemId: 'new-response-id'
      })
    ).toBe('new-response-id');
  });

  it('falls back to the new responseChatItemId when no previous AI item exists', () => {
    const interactive = createUserInputInteractive();

    expect(
      resolveInteractiveResponseChatItemId({
        histories: [createHumanRecord('human-1')],
        interactive,
        responseChatItemId: 'new-response-id'
      })
    ).toBe('new-response-id');
  });
});

describe('Ask and Preview immutable questions', () => {
  it.each(['agentAsk', 'workflowBuilderPreview'] as const)(
    'keeps the original %s and the new structured user round unchanged',
    (type) => {
      const interactive =
        type === 'agentAsk' ? createAgentAskInteractive() : createPreviewInteractive();
      const human: ChatSiteItemType = {
        ...createHumanRecord(),
        obj: ChatRoleEnum.Human,
        value: [
          {
            select:
              type === 'agentAsk'
                ? { type, questions: [{ question: 'Choose?', value: 'A' }] }
                : { type, action: 'confirm' }
          }
        ]
      };
      const histories = [createAiRecord(interactive), human, createAiPlaceholder()];
      const original = structuredClone(histories);
      const result = rewriteHistoriesByInteractiveResponse({
        histories,
        interactive,
        interactiveVal: ''
      });
      expect(result).toEqual(original);
      expect(histories).toEqual(original);
      expect(result[1].value[0]).not.toHaveProperty('askId');
      expect(result[1].value[0]).not.toHaveProperty('interactiveReply');
    }
  );
});

describe('parallel multi-interrupt card collection and batch rewrite', () => {
  it('collects multiple parallel pending cards and keeps remaining pending card active when a later sibling is submitted', () => {
    const formA = createUserInputInteractive({ interruptId: 'int-a' });
    const selectB = createUserSelectInteractive({ interruptId: 'int-b' });
    const aiRecord = createAiRecord(undefined, {
      value: [{ interactive: formA }, { interactive: selectB }]
    });

    expect(
      findAllActivePendingInteractives([aiRecord]).map((item) => item.card.interruptId)
    ).toEqual(['int-a', 'int-b']);

    // 即使后面的 sibling selectB 已 submitted，前面的 pending formA 仍保持活跃。
    const submittedSelectB = {
      ...selectB,
      status: 'submitted' as const,
      params: { ...selectB.params, userSelectedVal: 'A' }
    };
    const afterSelectBSubmitted = createAiRecord(undefined, {
      value: [{ interactive: formA }, { interactive: submittedSelectB }]
    });
    expect(
      findAllActivePendingInteractives([afterSelectBSubmitted]).map((item) => item.card.interruptId)
    ).toEqual(['int-a']);
  });

  it('enforces strict 3-tier priority (paymentPause > workflow interactive > head query card) and preserves drafts across paymentPause takeover', () => {
    const selectA = createUserSelectInteractive({ interruptId: 'int-a' });
    const formB = createUserInputInteractive({ interruptId: 'int-b' });
    const ask1 = createAgentAskInteractive({ interruptId: 'int-ask-1' });
    const ask2 = createAgentAskInteractive({ interruptId: 'int-ask-2' });
    const previewCard = createPreviewInteractive({ interruptId: 'int-preview' });
    const payCard = createPaymentPauseInteractive({ interruptId: 'int-pay' });

    // Priority 0（paymentPause）压制 Priority 1/2，同时保留 Priority 1 在 mountedDockCards 保活草稿。
    const duringPayRecord = createAiRecord(undefined, {
      value: [{ interactive: selectA }, { interactive: ask1 }, { interactive: payCard }]
    });
    const stateDuringPay = getActivePendingInteractiveState([duringPayRecord]);
    expect(stateDuringPay.hasPendingPaymentPause).toBe(true);
    expect(stateDuringPay.operablePending.map((item) => item.card.interruptId)).toEqual([
      'int-pay'
    ]);
    expect(stateDuringPay.operableDockCards).toEqual([]);
    expect(stateDuringPay.mountedDockCards.map((card) => card.interruptId)).toEqual(['int-a']);
    expect(findAllActivePendingInteractives([duringPayRecord]).map((i) => i.card)).toEqual([
      payCard
    ]);
    expect(duringPayRecord.obj).toBe(ChatRoleEnum.AI);
    if (duringPayRecord.obj === ChatRoleEnum.AI) {
      expect(duringPayRecord.value[0]?.interactive?.status).toBe('pending');
    }

    // Priority 0 解除后：Priority 1（userSelect/userInput）严格优先于 Priority 2（agentAsk），绝不混入分页器。
    const mixedRecord = createAiRecord(undefined, {
      value: [
        { interactive: selectA },
        { interactive: formB },
        { interactive: ask1 },
        { interactive: { ...payCard, status: 'submitted' } }
      ]
    });
    const mixedState = getActivePendingInteractiveState([mixedRecord]);
    expect(mixedState.hasPendingPaymentPause).toBe(false);
    expect(mixedState.mountedDockCards.map((c) => c.interruptId)).toEqual(['int-a', 'int-b']);
    expect(mixedState.operableDockCards.map((c) => c.interruptId)).toEqual(['int-a', 'int-b']);
    expect(mixedState.operablePending.map((i) => i.card.interruptId)).toEqual(['int-a', 'int-b']);

    // Priority 1 全部消费或过期后，仅暴露 Priority 2 队首单张（多张 agentAsk/preview 并发也不混装分页器）。
    const priority2OnlyRecord = createAiRecord(undefined, {
      value: [
        {
          interactive: {
            ...selectA,
            status: 'submitted',
            params: { ...selectA.params, userSelectedVal: 'A' }
          }
        },
        { interactive: { ...formB, status: 'expired' } },
        { interactive: ask1 },
        { interactive: ask2 },
        { interactive: previewCard }
      ]
    });
    const priority2State = getActivePendingInteractiveState([priority2OnlyRecord]);
    expect(priority2State.mountedDockCards.map((c) => c.interruptId)).toEqual(['int-ask-1']);
    expect(priority2State.operableDockCards.map((c) => c.interruptId)).toEqual(['int-ask-1']);
    expect(priority2State.operablePending.map((i) => i.card.interruptId)).toEqual(['int-ask-1']);
  });

  it('batch-rewrites multiple submitted cards via interruptAnswers on cold chatTest resume', () => {
    const formA = createUserInputInteractive({ interruptId: 'int-a' });
    const selectB = createUserSelectInteractive({ interruptId: 'int-b' });
    const formC = createUserInputInteractive({ interruptId: 'int-c' });
    const histories: ChatSiteItemType[] = [
      createAiRecord(undefined, {
        value: [{ interactive: formA }, { interactive: selectB }, { interactive: formC }]
      }),
      createHumanRecord(),
      createAiPlaceholder()
    ];

    const rewritten = rewriteHistoriesByInteractiveResponse({
      histories,
      interactive: formA,
      interactiveVal: '',
      interruptAnswers: [
        { interruptId: 'int-a', payload: { name: 'Bob' } },
        { interruptId: 'int-b', payload: 'A' }
      ]
    });

    expect(rewritten).toHaveLength(1);
    const ai = rewritten[0];
    expect(ai.obj).toBe(ChatRoleEnum.AI);
    if (ai.obj !== ChatRoleEnum.AI) throw new Error('Expected AI item');

    const cardA = ai.value[0]?.interactive;
    const cardB = ai.value[1]?.interactive;
    const cardC = ai.value[2]?.interactive;
    expect(cardA?.status).toBe('submitted');
    if (cardA?.type === 'userInput') {
      expect(cardA.params.inputForm[0]?.value).toBe('Bob');
    }
    expect(cardB?.status).toBe('submitted');
    if (cardB?.type === 'userSelect') {
      expect(cardB.params.userSelectedVal).toBe('A');
    }
    expect(cardC?.status).toBe('pending');
  });
});

describe('resolveNextActiveInterruptId & expirePendingInterruptsInHistories', () => {
  it('advances to the next card on middle submit, clamps on last submit, returns undefined when empty, and resets on disjoint transition', () => {
    const formA = createUserInputInteractive({ interruptId: 'int-a' });
    const formB = createUserInputInteractive({ interruptId: 'int-b' });
    const formC = createUserInputInteractive({ interruptId: 'int-c' });
    const askCard = createAgentAskInteractive({ interruptId: 'int-ask' });

    // [A, B, C] 提交中间卡 B（index 1）后顺延切至 C（不跳回 A）
    expect(
      resolveNextActiveInterruptId({
        prevCards: [formA, formB, formC],
        nextCards: [formA, formC],
        activeInterruptId: 'int-b'
      })
    ).toBe('int-c');

    // [A, B, C] 提交末卡 C（index 2）后回退至 B（index 1）
    expect(
      resolveNextActiveInterruptId({
        prevCards: [formA, formB, formC],
        nextCards: [formA, formB],
        activeInterruptId: 'int-c'
      })
    ).toBe('int-b');

    // 提交唯一卡 [A] 后返回 undefined
    expect(
      resolveNextActiveInterruptId({
        prevCards: [formA],
        nextCards: [],
        activeInterruptId: 'int-a'
      })
    ).toBeUndefined();

    // 仍在队列中的激活卡保持不变；跨优先级/新轮次无交集时回到队首
    expect(
      resolveNextActiveInterruptId({
        prevCards: [formA, formB],
        nextCards: [formA, formB, formC],
        activeInterruptId: 'int-b'
      })
    ).toBe('int-b');
    expect(
      resolveNextActiveInterruptId({
        prevCards: [formA, formB, formC],
        nextCards: [askCard],
        activeInterruptId: 'int-c'
      })
    ).toBe('int-ask');

    // 提交 B 后落定至 A，随后热流新增并行卡 C 不得复用旧锚点 B 跳走抢焦点
    const selectedB = { interruptId: 'int-b', cardIds: ['int-a', 'int-b'] };
    const afterSubmitB = reconcileActiveInterruptSelection({
      selection: selectedB,
      nextCards: [formA]
    });
    expect(afterSubmitB).toEqual({ interruptId: 'int-a', cardIds: ['int-a'] });
    expect(reconcileActiveInterruptSelection({ selection: afterSubmitB, nextCards: [formA] })).toBe(
      afterSubmitB
    );

    const afterHotPushC = reconcileActiveInterruptSelection({
      selection: afterSubmitB,
      nextCards: [formA, formC]
    });
    expect(afterHotPushC).toEqual({ interruptId: 'int-a', cardIds: ['int-a', 'int-c'] });

    // 队列清空后归零
    const cleared = reconcileActiveInterruptSelection({
      selection: afterHotPushC,
      nextCards: []
    });
    expect(cleared).toEqual({ interruptId: '', cardIds: [] });
    expect(reconcileActiveInterruptSelection({ selection: cleared, nextCards: [] })).toBe(cleared);
  });

  it('marks only pending cards on the tail AI message as expired and keeps submitted cards intact', () => {
    const baseSelect = createUserSelectInteractive({ interruptId: 'int-done' });
    const submittedSelect = {
      ...baseSelect,
      status: 'submitted' as const,
      params: { ...baseSelect.params, userSelectedVal: 'A' }
    };
    const pendingForm = createUserInputInteractive({ interruptId: 'int-open' });
    const histories = [
      createHumanRecord(),
      createAiRecord(undefined, {
        value: [{ interactive: submittedSelect }, { interactive: pendingForm }]
      })
    ];

    const expired = expirePendingInterruptsInHistories(histories);
    const ai = expired[1];
    expect(ai.obj).toBe(ChatRoleEnum.AI);
    if (ai.obj !== ChatRoleEnum.AI) throw new Error('Expected AI item');
    expect(ai.value[0]?.interactive?.status).toBe('submitted');
    expect(ai.value[1]?.interactive?.status).toBe('expired');
    // 无待处理卡片时返回原引用，避免多余重渲染
    expect(expirePendingInterruptsInHistories(expired)).toBe(expired);
  });
});
