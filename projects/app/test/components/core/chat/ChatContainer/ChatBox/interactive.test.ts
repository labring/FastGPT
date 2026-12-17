import { describe, expect, it } from 'vitest';
import { ChatRoleEnum, ChatStatusEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import type {
  ClientInteractiveCard,
  InteractiveCardStatus
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import type { ChatSiteItemType } from '@/components/core/chat/ChatContainer/ChatBox/type';
import {
  applyClientInteractiveAnswer,
  findInteractiveByInterruptId,
  getInteractiveByHistories,
  refreshSubmittedFormInteractiveValues,
  isPendingAgentAsk,
  isPendingWorkflowBuilderPreview,
  resolveInteractiveResponseChatItemId,
  rewriteHistoriesByInteractiveResponse
} from '@/components/core/chat/ChatContainer/ChatBox/utils/interactive';
import {
  findAllActivePendingInteractives,
  mergeActiveInterruptCards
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

describe('getInteractiveByHistories', () => {
  it.each([false, true])(
    'derives pending Ask from the adjacent user (answered: %s)',
    (answered) => {
      const interactive = createAgentAskInteractive();
      const records = [createAiRecord(interactive), ...(answered ? [createHumanRecord()] : [])];
      expect(getInteractiveByHistories(records)).toEqual({
        interactive: answered ? undefined : interactive,
        canSendQuery: true
      });
    }
  );

  it('unlocks normal input for expired interactive cards across all types', () => {
    for (const card of [
      createUserSelectInteractive({ status: 'expired' }),
      createUserInputInteractive({ status: 'expired' }),
      createPaymentPauseInteractive({ status: 'expired' }),
      createAgentAskInteractive({ status: 'expired' }),
      createPreviewInteractive({ status: 'expired' })
    ]) {
      expect(getInteractiveByHistories([createAiRecord(card)])).toEqual({
        interactive: undefined,
        canSendQuery: true
      });
    }
  });

  it.each(['userSelect', 'userInput', 'paymentPause', 'agentAsk', 'workflowBuilderPreview'])(
    'allows ordinary input for invalid historical %s interactions',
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
        expect(getInteractiveByHistories(histories)).toEqual({
          interactive: undefined,
          canSendQuery: true
        });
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

  it('allows normal chat when no pending interactive exists', () => {
    expect(getInteractiveByHistories([createAiRecord()])).toEqual({
      interactive: undefined,
      canSendQuery: true
    });
  });

  it('blocks normal query for unselected userSelect interactive even with trailing displayOnly item', () => {
    const interactive = createUserSelectInteractive();
    const record = createAiRecord(undefined, {
      value: [{ interactive }, { displayOnly: true, text: { content: 'sub-tool log' } }]
    });

    expect(getInteractiveByHistories([record])).toEqual({
      interactive,
      canSendQuery: false
    });
  });

  it('allows normal query after userSelect has been answered', () => {
    expect(
      getInteractiveByHistories([
        createAiRecord(createUserSelectInteractive({ userSelectedVal: 'A' }))
      ])
    ).toEqual({
      interactive: undefined,
      canSendQuery: true
    });
  });

  it('blocks the normal input while a workflow builder preview awaits confirmation', () => {
    const interactive = createPreviewInteractive();

    const pending = getInteractiveByHistories([createAiRecord(interactive)]);
    expect(pending).toEqual({ interactive, canSendQuery: false });
    expect(isPendingWorkflowBuilderPreview(pending.interactive)).toBe(true);

    expect(getInteractiveByHistories([createAiRecord(interactive), createHumanRecord()])).toEqual({
      interactive: undefined,
      canSendQuery: true
    });
  });
});

describe('isPendingAgentAsk', () => {
  it('matches only pending agentAsk records', () => {
    expect(isPendingAgentAsk(createAgentAskInteractive())).toBe(true);
    expect(isPendingAgentAsk(createAgentAskInteractive({ status: 'expired' }))).toBe(false);
    expect(isPendingAgentAsk(createUserInputInteractive())).toBe(false);
    expect(isPendingAgentAsk()).toBe(false);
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
    const afterSelectBSubmitted = createAiRecord(undefined, {
      value: [{ interactive: formA }, { interactive: applyClientInteractiveAnswer(selectB, 'A') }]
    });
    expect(
      findAllActivePendingInteractives([afterSelectBSubmitted]).map((item) => item.card.interruptId)
    ).toEqual(['int-a']);
    expect(getInteractiveByHistories([afterSelectBSubmitted])).toEqual({
      interactive: formA,
      canSendQuery: false
    });
  });

  it('enforces paymentPause dominance over sibling pending cards', () => {
    const formA = createUserInputInteractive({ interruptId: 'int-a' });
    const payCard = createPaymentPauseInteractive({ interruptId: 'int-pay' });
    const aiRecord = createAiRecord(undefined, {
      value: [{ interactive: formA }, { interactive: payCard }]
    });

    expect(
      findAllActivePendingInteractives([aiRecord]).map((item) => item.card.interruptId)
    ).toEqual(['int-pay']);
    expect(
      mergeActiveInterruptCards({
        histories: [createAiRecord(formA)],
        initInterrupts: [payCard]
      }).map((card) => card.interruptId)
    ).toEqual(['int-pay']);
  });

  it('merges init activeInterrupts without resurrecting closed, non-tail, or Human-followed cards', () => {
    const cardA = createUserInputInteractive({ interruptId: 'int-a' });
    const cardB = createUserSelectInteractive({ interruptId: 'int-b' });
    const closedA = applyClientInteractiveAnswer(cardA, { name: 'Alice' });

    // 热态刷新场景：chatRecords 仅含已提交的 A，init 快照仍带 A+B 时，仅保留未决的 B
    expect(
      mergeActiveInterruptCards({
        histories: [createAiRecord(closedA)],
        initInterrupts: [cardA, cardB]
      }).map((card) => card.interruptId)
    ).toEqual(['int-b']);

    // 本地乐观关闭 ID 立即生效
    expect(
      mergeActiveInterruptCards({
        histories: [createAiRecord(cardA)],
        initInterrupts: [cardA, cardB],
        locallyClosedIds: new Set(['int-a'])
      }).map((card) => card.interruptId)
    ).toEqual(['int-b']);

    // 末尾已是 Human 回复（新轮次已发出）时，不复活陈旧 init 卡片
    expect(
      mergeActiveInterruptCards({
        histories: [createAiRecord(cardA), createHumanRecord()],
        initInterrupts: [cardA]
      })
    ).toEqual([]);

    // 非末尾历史轮次的旧卡不复活
    expect(
      mergeActiveInterruptCards({
        histories: [
          createAiRecord(cardA, { dataId: 'ai-old' }),
          createHumanRecord(),
          createAiRecord(undefined, { dataId: 'ai-new' })
        ],
        initInterrupts: [cardA]
      })
    ).toEqual([]);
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
