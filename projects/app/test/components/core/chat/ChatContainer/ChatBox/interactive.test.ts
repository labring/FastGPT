import { describe, expect, it, vi } from 'vitest';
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
  rewriteHistoriesByInteractiveResponse,
  sendChatInputWithAutoCancel
} from '@/components/core/chat/ChatContainer/ChatBox/utils/interactive';
import {
  canCollapseInterruptDock,
  findAllActivePendingInteractives,
  getActivePendingInteractiveState,
  isInterruptDockCollapsed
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

  it('lets pending paymentPause take priority over early-pushed sibling cards without expiring them, and restores siblings once paymentPause resolves', async () => {
    const selectA = createUserSelectInteractive({ interruptId: 'int-a' });
    const payCard = createPaymentPauseInteractive({ interruptId: 'int-pay' });
    const aiRecord = createAiRecord(undefined, {
      value: [{ interactive: selectA }, { interactive: payCard }]
    });

    // 与服务端 priority=0 规则对齐：欠费卡优先接管，但业务待办仍保留在 mountedDockCards 以保活未提交表单草稿；
    // 且 operableDockCards 为空、hasPendingFormOrSelectInterrupt 为 false，避免欠费期间 ChatInput 误触发自动取消业务断点。
    const stateDuringPay = getActivePendingInteractiveState([aiRecord]);
    expect(stateDuringPay.hasPendingPaymentPause).toBe(true);
    expect(stateDuringPay.operablePending.map((item) => item.card.interruptId)).toEqual([
      'int-pay'
    ]);
    expect(stateDuringPay.operableDockCards).toEqual([]);
    expect(stateDuringPay.mountedDockCards.map((card) => card.interruptId)).toEqual(['int-a']);
    expect(canCollapseInterruptDock(stateDuringPay.operableDockCards)).toBe(false);

    const duringPay = findAllActivePendingInteractives([aiRecord]);
    expect(duringPay.map((item) => item.card.interruptId)).toEqual(['int-pay']);
    expect(duringPay.filter((item) => item.card.type !== 'paymentPause')).toEqual([]);
    const refreshedRecord = createAiRecord(undefined, { value: [{ interactive: payCard }] });
    expect(findAllActivePendingInteractives([refreshedRecord]).map((i) => i.card)).toEqual(
      duringPay.map((i) => i.card)
    );
    // 原业务卡在 chatRecords 中仍保留 pending 状态，不被误标为 expired
    expect(aiRecord.obj).toBe(ChatRoleEnum.AI);
    if (aiRecord.obj === ChatRoleEnum.AI) {
      expect(aiRecord.value[0]?.interactive?.status).toBe('pending');
    }

    // 欠费接管期间通过 ChatInput 发送消息（使用 operableDockCards 派生 hasPendingInterrupts=false）不误删有效业务断点
    const sendPromptDuringPay = vi.fn();
    const cancelDuringPay = vi.fn();
    await sendChatInputWithAutoCancel({
      input: { text: 'Continue', interactive: payCard, interruptId: 'int-pay' },
      hasPendingInterrupts: canCollapseInterruptDock(stateDuringPay.operableDockCards),
      isChatting: false,
      captureSubmittedInput: vi.fn(),
      cancelPendingInterrupts: cancelDuringPay,
      sendPrompt: sendPromptDuringPay,
      onEmptyInput: vi.fn(),
      onBusy: vi.fn()
    });
    expect(cancelDuringPay).not.toHaveBeenCalled();
    expect(sendPromptDuringPay).toHaveBeenCalledWith(
      expect.objectContaining({ interruptId: 'int-pay', interactive: payCard })
    );

    // 充值点击继续运行使 paymentPause 转为 submitted 或清除后，原业务待办自动恢复可见
    const afterPaySubmitted = createAiRecord(undefined, {
      value: [{ interactive: selectA }, { interactive: { ...payCard, status: 'submitted' } }]
    });
    const stateAfterSubmitted = getActivePendingInteractiveState([afterPaySubmitted]);
    expect(stateAfterSubmitted.hasPendingPaymentPause).toBe(false);
    expect(stateAfterSubmitted.operableDockCards.map((card) => card.interruptId)).toEqual([
      'int-a'
    ]);
    expect(
      findAllActivePendingInteractives([afterPaySubmitted]).map((item) => item.card.interruptId)
    ).toEqual(['int-a']);
    const afterPayCleared = createAiRecord(undefined, {
      value: [{ interactive: selectA }]
    });
    expect(
      findAllActivePendingInteractives([afterPayCleared]).map((item) => item.card.interruptId)
    ).toEqual(['int-a']);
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

describe('sendChatInputWithAutoCancel, isInterruptDockCollapsed & expirePendingInterruptsInHistories', () => {
  it('hides dock to expose ChatInput when all current form/select cards are collapsed, auto-reopens on new card, and never hides standalone ask/preview', () => {
    const formA = createUserInputInteractive({ interruptId: 'int-a' });
    const selectB = createUserSelectInteractive({ interruptId: 'int-b' });
    const formC = createUserInputInteractive({ interruptId: 'int-c' });
    const askCard = createAgentAskInteractive({ interruptId: 'int-ask' });
    const previewCard = createPreviewInteractive({ interruptId: 'int-preview' });

    const collapsed = new Set(['int-a', 'int-b']);
    expect(
      isInterruptDockCollapsed({ cards: [formA, selectB], collapsedInterruptIds: collapsed })
    ).toBe(true);
    // 新待办抵达时自动重新展开 Dock，无需 effect 重置状态
    expect(
      isInterruptDockCollapsed({
        cards: [formA, selectB, formC],
        collapsedInterruptIds: collapsed
      })
    ).toBe(false);
    // 点气泡胶囊清空收起集合后立即重新展开
    expect(
      isInterruptDockCollapsed({ cards: [formA, selectB], collapsedInterruptIds: new Set() })
    ).toBe(false);
    // 单张或多张纯追问/方案确认组合（无气泡重开胶囊）均不可收起隐藏
    const askCardB = createAgentAskInteractive({ interruptId: 'int-ask-b' });
    for (const uncollapsible of [
      [askCard],
      [previewCard],
      [askCard, askCardB],
      [askCard, previewCard]
    ]) {
      expect(canCollapseInterruptDock(uncollapsible)).toBe(false);
      expect(
        isInterruptDockCollapsed({
          cards: uncollapsible,
          collapsedInterruptIds: new Set(uncollapsible.map((c) => c.interruptId))
        })
      ).toBe(false);
    }

    // 混合组（表单 + 追问）允许收起；当最后一张表单提交移除仅剩追问时自动恢复面板可见
    expect(canCollapseInterruptDock([formA, askCard])).toBe(true);
    const mixedCollapsed = new Set(['int-a', 'int-ask']);
    expect(
      isInterruptDockCollapsed({ cards: [formA, askCard], collapsedInterruptIds: mixedCollapsed })
    ).toBe(true);
    expect(
      isInterruptDockCollapsed({ cards: [askCard], collapsedInterruptIds: mixedCollapsed })
    ).toBe(false);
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

  it('captures submitted input snapshot before async cancel and starts a clean round on collapsed ChatInput send', async () => {
    const formCard = createUserInputInteractive({ interruptId: 'int-form' });
    const expiredHistory = expirePendingInterruptsInHistories([createAiRecord(formCard)]);
    const callOrder: string[] = [];
    const snapshot = {
      formKey: 'chat-1',
      revision: 'rev-before-cancel',
      epoch: 'epoch-1',
      text: '换个话题',
      files: []
    };
    const captureSubmittedInput = vi.fn(() => {
      callOrder.push('capture');
      return snapshot;
    });
    const cancelPendingInterrupts = vi.fn(async () => {
      callOrder.push('cancel');
      return expiredHistory;
    });
    const sendPrompt = vi.fn(() => {
      callOrder.push('send');
    });
    const onEmptyInput = vi.fn();
    const onBusy = vi.fn();

    const sent = await sendChatInputWithAutoCancel({
      input: {
        text: '换个话题',
        interactive: formCard,
        interruptId: 'int-form',
        clearInput: true
      },
      hasPendingInterrupts: true,
      isChatting: false,
      captureSubmittedInput,
      cancelPendingInterrupts,
      sendPrompt,
      onEmptyInput,
      onBusy
    });

    expect(sent).toBe(true);
    expect(callOrder).toEqual(['capture', 'cancel', 'send']);
    expect(captureSubmittedInput).toHaveBeenCalledTimes(1);
    expect(cancelPendingInterrupts).toHaveBeenCalledTimes(1);
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith({
      text: '换个话题',
      history: expiredHistory,
      submittedInput: snapshot,
      interactive: undefined,
      interruptId: undefined,
      interruptAnswers: undefined,
      clearInput: true
    });
    expect(onEmptyInput).not.toHaveBeenCalled();
    expect(onBusy).not.toHaveBeenCalled();
  });

  it('aborts sending without polluting pending forms when auto-cancel fails, input is empty, or workflow is still running', async () => {
    const sendPrompt = vi.fn();
    const onEmptyInput = vi.fn();
    const onBusy = vi.fn();

    // 取消接口失败：不调用 sendPrompt
    const cancelFailed = vi.fn().mockResolvedValue(undefined);
    expect(
      await sendChatInputWithAutoCancel({
        input: { text: '新消息' },
        hasPendingInterrupts: true,
        isChatting: false,
        cancelPendingInterrupts: cancelFailed,
        sendPrompt,
        onEmptyInput,
        onBusy
      })
    ).toBe(false);
    expect(cancelFailed).toHaveBeenCalledTimes(1);
    expect(sendPrompt).not.toHaveBeenCalled();

    // 空输入：不触发取消接口也不发送
    const cancelEmpty = vi.fn();
    expect(
      await sendChatInputWithAutoCancel({
        input: { text: '   ' },
        hasPendingInterrupts: true,
        isChatting: false,
        cancelPendingInterrupts: cancelEmpty,
        sendPrompt,
        onEmptyInput,
        onBusy
      })
    ).toBe(false);
    expect(cancelEmpty).not.toHaveBeenCalled();
    expect(onEmptyInput).toHaveBeenCalledTimes(1);

    // 慢分支仍在运行（热态）：不取消也不发送
    const cancelBusy = vi.fn();
    expect(
      await sendChatInputWithAutoCancel({
        input: { text: '新消息' },
        hasPendingInterrupts: true,
        isChatting: true,
        cancelPendingInterrupts: cancelBusy,
        sendPrompt,
        onEmptyInput,
        onBusy
      })
    ).toBe(false);
    expect(cancelBusy).not.toHaveBeenCalled();
    expect(onBusy).toHaveBeenCalledTimes(1);

    // 无未决 userInput/userSelect（如普通会话或仅 paymentPause）：不走取消直接透传
    const cancelBypass = vi.fn();
    const payCard = createPaymentPauseInteractive({ interruptId: 'int-pay' });
    expect(
      await sendChatInputWithAutoCancel({
        input: { text: '继续问', interactive: payCard, interruptId: 'int-pay' },
        hasPendingInterrupts: false,
        isChatting: false,
        cancelPendingInterrupts: cancelBypass,
        sendPrompt,
        onEmptyInput,
        onBusy
      })
    ).toBe(true);
    expect(cancelBypass).not.toHaveBeenCalled();
    expect(sendPrompt).toHaveBeenCalledExactlyOnceWith({
      text: '继续问',
      interactive: payCard,
      interruptId: 'int-pay'
    });
  });
});
